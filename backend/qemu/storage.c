/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"
#include <glib/gstdio.h>

#define SMF1 0x31464d53u
#define REG(d, n) SM_REG(d, n)

typedef struct {
    unsigned n, boundary[SM_MAX_SECTORS + 1];
    uint32_t code_mask, saved_mask, vector;
    uint8_t id;
    uint8_t *saved;
} FlashImage;

static FlashImage image;
static bool unlocked_step;
static unsigned pending;
static QEMUTimer *writeback;
static char *nv_path, *elf_path, *spi_path;

static void init_layout(void)
{
    image.id = qdict_get_int(sm.profile, "storageId");
    const QListEntry *p;
    QLIST_FOREACH_ENTRY(qdict_get_qlist(sm.profile, "sectorSizesKiB"), p) {
        uint64_t n = qnum_get_uint(qobject_to(QNum, qlist_entry_obj(p)));
        if (image.n == SM_MAX_SECTORS || n == 0 || n > sm.flash_size / KiB) {
            sm_fail("invalid flash sectors");
        }
        image.boundary[image.n + 1] = image.boundary[image.n] + n * KiB;
        image.n++;
    }
    if (image.boundary[image.n] != sm.flash_size) {
        sm_fail("flash size differs from sector table");
    }
    image.saved = g_malloc(sm.flash_size);
    memset(image.saved, 0xff, sm.flash_size);
    nv_path = g_build_filename(sm.store, "flash_nv.bin", NULL);
    elf_path = g_build_filename(sm.store, "firmware.elf", NULL);
    spi_path = g_build_filename(sm.store, "w25q64.bin", NULL);
}

static bool restore(void)
{
    if (!g_file_test(nv_path, G_FILE_TEST_EXISTS)) {
        return true;
    }
    g_autofree char *buf = NULL;
    size_t size;
    if (!g_file_get_contents(nv_path, &buf, &size, NULL) || size < 6) {
        return false;
    }
    uint8_t *p = (uint8_t *)buf;
    if (ldl_le_p(p) != SMF1 || p[4] != image.id || p[5] > image.n) {
        return false;
    }
    size_t pos = 6;
    for (unsigned i = 0; i < p[5]; ++i) {
        if (pos >= size) {
            return false;
        }
        unsigned n = p[pos++];
        if (n >= image.n || (image.saved_mask & (1u << n))) {
            return false;
        }
        unsigned start = image.boundary[n];
        unsigned length = image.boundary[n + 1] - start;
        if (pos + length > size) {
            return false;
        }
        memcpy(image.saved + start, p + pos, length);
        image.saved_mask |= 1u << n;
        pos += length;
    }
    return pos == size;
}

static bool install(const char *path, const uint8_t *data, size_t size, Error **errp)
{
    GError *error = NULL;
    if (g_file_set_contents_full(path, (const char *)data, size,
             G_FILE_SET_CONTENTS_CONSISTENT | G_FILE_SET_CONTENTS_DURABLE, 0600, &error)) {
        return true;
    }
    error_setg(errp, "%s", error->message);
    g_error_free(error);
    return false;
}

/* ELF32 p_paddr, not the RAM VMA. Erase only sectors intersecting a LOAD
 * segment. The historical SMF1 sidecar survives an ELF that overlaps it. */
static bool overlay(FlashImage *next, uint8_t *dst, const uint8_t *elf, size_t size)
{
    if (size < 52 || memcmp(elf, "\177ELF\1\1", 6) || lduw_le_p(elf + 18) != 40) {
        return false;
    }
    uint64_t table = ldl_le_p(elf + 28);
    unsigned width = lduw_le_p(elf + 42), count = lduw_le_p(elf + 44);
    if (width < 32 || table + (uint64_t)width * count > size) {
        return false;
    }
    next->vector = UINT32_MAX;
    next->code_mask = 0;
    for (unsigned i = 0; i < count; ++i) {
        const uint8_t *ph = elf + table + (uint64_t)i * width;
        unsigned addr = ldl_le_p(ph + 12), length = ldl_le_p(ph + 16);
        unsigned src = ldl_le_p(ph + 4);
        if (ldl_le_p(ph) != 1 || !length) {
            continue;
        }
        if ((uint64_t)src + length > size) {
            return false;
        }
        unsigned off = addr - sm.flash_base;
        if (off >= sm.flash_size) {
            continue;
        }
        if (length > sm.flash_size - off) {
            return false;
        }
        for (unsigned s = 0; s < next->n; ++s) {
            unsigned begin = next->boundary[s], end = next->boundary[s + 1];
            if (!(next->code_mask & (1u << s)) && off < end && off + length > begin) {
                memset(dst + begin, 0xff, end - begin);
                next->code_mask |= 1u << s;
            }
        }
        memcpy(dst + off, elf + src, length);
        next->vector = MIN(next->vector, addr);
    }
    return next->vector - sm.flash_base <= sm.flash_size - 8;
}

static bool remove_file(const char *path, Error **errp)
{
    if (g_unlink(path) == 0 || errno == ENOENT) {
        return true;
    }
    error_setg_errno(errp, errno, "Could not delete %s", path);
    return false;
}

bool sm_storage_load(unsigned action, const uint8_t *elf, size_t size, Error **errp)
{
    bool clear = action == 0xc0, program = elf != NULL;
    if (!image.saved) {
        init_layout();
        if (!restore()) {
            error_setg(errp, "Invalid SMF1 flash data");
            return false;
        }
        if (sm_device(SM_OCTOSPI)) {
            sm_nor_init(spi_path);
        }
    }
    sm_storage_flush();
    bool user = program || (action != 0xa0 && g_file_test(elf_path, G_FILE_TEST_EXISTS));
    /* Both filenames come from the UTF-8 Wire handshake. Windows argv uses
     * the process code page and cannot reliably carry a GLib filename. */
    const char *path = user ? elf_path : sm.factory;
    g_autofree char *file = NULL;
    if (!elf) {
        if (!g_file_get_contents(path, &file, &size, NULL)) {
            error_setg(errp, "Cannot read %s", path);
            return false;
        }
        elf = (const uint8_t *)file;
    }
    FlashImage next = image;
    g_autofree uint8_t *dst = g_malloc(sm.flash_size);
    if (clear) {
        memset(dst, 0xff, sm.flash_size);
    } else {
        memcpy(dst, image.saved, sm.flash_size);
    }
    if (!overlay(&next, dst, elf, size)) {
        error_setg(errp, "Invalid ARM ELF32 image or missing flash vectors");
        return false;
    }
    g_autofree uint8_t *backup = g_memdup2(sm.flash_data, sm.flash_size);
    memcpy(sm.flash_data, dst, sm.flash_size);
    if (program && !install(elf_path, elf, size, errp)) {
        goto rollback;
    }
    if (action == 0xa0 && !remove_file(elf_path, errp)) {
        goto rollback;
    }
    if (clear) {
        g_autofree char *nv = NULL;
        size_t n = 0;
        if (g_file_test(nv_path, G_FILE_TEST_EXISTS) && !g_file_get_contents(nv_path, &nv, &n, NULL)) {
            error_setg(errp, "Cannot back up SMF1 image");
            goto rollback;
        }
        if (!remove_file(nv_path, errp)) {
            goto rollback;
        }
        sm_nor_close();
        if (!remove_file(spi_path, errp)) {
            if (nv) {
                Error *restore_err = NULL;
                if (!install(nv_path, (const uint8_t *)nv, n, &restore_err)) {
                    warn_report("SimMaster: %s", error_get_pretty(restore_err));
                    error_free(restore_err);
                }
            }
            goto rollback;
        }
        memset(next.saved, 0xff, sm.flash_size);
        next.saved_mask = 0;
        sm_nor_clear();
    }
    image = next;
    sm.vector = next.vector;
    sm.user_firmware = user;
    return true;

rollback:
    memcpy(sm.flash_data, backup, sm.flash_size);
    return false;
}

static void flush_storage(bool durable);

static void commit_writes(void *opaque)
{
    flush_storage(false);
}

/* Collect all writes in a quantum in one event, just ahead of the Wire
 * fence. Idle devices have neither a timer nor a per-tick dirty check. */
void sm_storage_changed(SmWriteback device)
{
    if (!pending) {
        if (!writeback) {
            writeback = timer_new_ns(QEMU_CLOCK_VIRTUAL, commit_writes, NULL);
        }
        timer_mod(writeback, sm.tick_start + sm.tick_length - 1);
    }
    pending |= device;
}

static void flush_storage(bool durable)
{
    unsigned changed_devices = pending;
    if (!changed_devices && !durable) {
        return;
    }
    if (writeback) {
        timer_del(writeback);
    }
    pending = 0;
    if ((changed_devices & SM_SERIAL_FLASH) || durable) {
        if (!sm_nor_flush(durable)) {
            pending |= SM_SERIAL_FLASH;
        }
    }
    if (!(changed_devices & SM_INTERNAL_FLASH)) {
        return;
    }
    bool changed = false;
    for (unsigned i = 0; i < image.n; ++i) {
        unsigned begin = image.boundary[i], size = image.boundary[i + 1] - begin;
        if (!(image.code_mask & (1u << i)) &&
            memcmp(image.saved + begin, sm.flash_data + begin, size)) {
            memcpy(image.saved + begin, sm.flash_data + begin, size);
            image.saved_mask |= 1u << i;
            changed = true;
        }
    }
    if (!changed) {
        return;
    }
    g_autofree uint8_t *out = g_malloc(sm.flash_size + image.n + 6);
    stl_le_p(out, SMF1);
    out[4] = image.id;
    out[5] = ctpop32(image.saved_mask);
    size_t pos = 6;
    for (unsigned i = 0; i < image.n; ++i) {
        if (image.saved_mask & (1u << i)) {
            unsigned begin = image.boundary[i], length = image.boundary[i + 1] - begin;
            out[pos++] = i;
            memcpy(out + pos, image.saved + begin, length);
            pos += length;
        }
    }
    Error *err = NULL;
    if (!install(nv_path, out, pos, &err)) {
        warn_report("SimMaster: failed to persist %s: %s", nv_path, error_get_pretty(err));
        error_free(err);
        pending |= SM_INTERNAL_FLASH;
    }
}

void sm_storage_flush(void)
{
    flush_storage(true);
}

static void flash_irq(SmDevice *d)
{
    bool v2 = d->rev == 2;
    bool pending = REG(d, v2 ? 0x10 : 0x0c) & (v2 ? 1u << 16 : 1);
    sm_irq(d, 0, pending && (REG(d, v2 ? 0x0c : 0x10) & (v2 ? 1u << 16 : 1u << 24)));
}

static void flash_changed(SmDevice *d, unsigned start, unsigned size)
{
    /* ROMD keeps instruction fetches and data reads on QEMU's direct path.
     * Invalidate translated code only after an actual program or erase. */
    memory_region_flush_rom_device(sm.flash, start, size);
    bool v2 = d->rev == 2;
    REG(d, v2 ? 0x10 : 0x0c) |= v2 ? 1u << 16 : 1;
    sm_storage_changed(SM_INTERNAL_FLASH);
    flash_irq(d);
}

static void flash_program(void *opaque, hwaddr offset, uint64_t value, unsigned size)
{
    SmDevice *d = opaque;
    bool v2 = d->rev == 2;
    uint32_t cr = REG(d, v2 ? 0x0c : 0x10);
    if ((cr & (v2 ? 1 : 0x80000000)) || !(cr & (v2 ? 2 : 1))) {
        return;
    }
    for (unsigned i = 0; i < size; ++i) {
        sm.flash_data[offset + i] &= value >> (8 * i);
    }
    flash_changed(d, offset, size);
}

static const MemoryRegionOps flash_ops = {
    .write = flash_program,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
    .impl = { .min_access_size = 1, .max_access_size = 4 }
};

void sm_flash_map(MemoryRegion *mr, const char *name, uint32_t size)
{
    SmDevice *d = sm_device(SM_FLASH);
    if (d) {
        memory_region_init_rom_device(mr, NULL, &flash_ops, d, name, size, &error_fatal);
    } else {
        memory_region_init_rom(mr, NULL, name, size, &error_fatal);
    }
}

void sm_storage_reset(SmDevice *d)
{
    if (d->kind == SM_OCTOSPI) {
        sm_nor_reset();
    } else {
        unlocked_step = false;
        REG(d, d->rev == 1 ? 0x10 : 0x0c) = d->rev == 1 ? 0x80000000 : 1;
    }
}

uint32_t sm_storage_read(SmDevice *d, uint32_t offset)
{
    return d->kind == SM_OCTOSPI ? sm_nor_read(d, offset) : REG(d, offset);
}

void sm_storage_write(SmDevice *d, uint32_t offset, uint32_t data, uint32_t mask)
{
    if (d->kind == SM_OCTOSPI) {
        sm_nor_write(d, offset, data, mask);
        return;
    }
    bool v2 = d->rev == 2;
    uint32_t ctrl = v2 ? 0x0c : 0x10;
    uint32_t lock = v2 ? 1 : 0x80000000;
    uint32_t written = data & mask;
    if (offset == 4) {
        if (unlocked_step && written == 0xcdef89ab) {
            REG(d, ctrl) &= ~lock;
        }
        unlocked_step = written == 0x45670123;
        return;
    }
    if (offset == (v2 ? 0x14 : 0x0c)) {
        REG(d, v2 ? 0x10 : 0x0c) &= ~written;
        flash_irq(d);
        return;
    }
    uint32_t value = sm_rmw(REG(d, offset), data, mask);
    if (offset == ctrl) {
        if (REG(d, ctrl) & lock) {
            return;
        }
        uint32_t start = v2 ? 0x80 : 0x10000;
        if (value & start) {
            unsigned sector = (value >> (v2 ? 8 : 3)) & (v2 ? 0x7u : 0xfu);
            if ((value & (v2 ? 4 : 2)) && sector < image.n) {
                unsigned first = image.boundary[sector];
                unsigned bytes = image.boundary[sector + 1] - first;
                memset(sm.flash_data + first, 0xff, bytes);
                flash_changed(d, first, bytes);
            } else if (value & (v2 ? 8 : 4)) {
                memset(sm.flash_data, 0xff, sm.flash_size);
                flash_changed(d, 0, sm.flash_size);
            }
            value &= ~start;
        }
    }
    REG(d, offset) = value;
    if (offset == ctrl) {
        flash_irq(d);
    }
}
