/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"
#include <glib/gstdio.h>
#ifdef _WIN32
#include <io.h>
#endif
#ifndef O_BINARY
#define O_BINARY 0
#endif

#define CAPACITY (8 * MiB)
#define PAGE_SIZE 4096u
#define PAGE_COUNT (CAPACITY / PAGE_SIZE)
#define DIRTY_WORDS (PAGE_COUNT / 64u)
#define REG(d, n) SM_REG(d, n)

static struct {
    uint8_t *data, cmd, status[2];
    uint32_t pos, addr;
    uint64_t left;
    uint64_t dirty[DIRTY_WORDS];
    char *path;
    int fd;
    bool enabled, asleep, armed, any_dirty, created;
} nor = { .fd = -1 };

static void mark_dirty(uint32_t start, uint32_t length)
{
    if (!length) {
        return;
    }
    uint32_t first = (start & (CAPACITY - 1)) / PAGE_SIZE;
    uint32_t last = ((start + length - 1) & (CAPACITY - 1)) / PAGE_SIZE;
    for (uint32_t p = first; p <= last; ++p) {
        nor.dirty[p >> 6] |= 1ULL << (p & 63);
    }
    nor.any_dirty = true;
    sm_storage_changed(SM_SERIAL_FLASH);
}

static bool write_at(int fd, uint32_t offset, const uint8_t *buf, size_t size)
{
#ifdef _WIN32
    if (_lseeki64(fd, (int64_t)offset, SEEK_SET) < 0) {
        return false;
    }
#else
    if (lseek(fd, (off_t)offset, SEEK_SET) < 0) {
        return false;
    }
#endif
    while (size) {
#ifdef _WIN32
        int n = _write(fd, buf, (unsigned)MIN(size, (size_t)INT_MAX));
#else
        ssize_t n = write(fd, buf, size);
        if (n < 0 && errno == EINTR) {
            continue;
        }
#endif
        if (n <= 0) {
            return false;
        }
        buf += n;
        size -= (size_t)n;
    }
    return true;
}

void sm_nor_reset(void)
{
    nor.enabled = nor.asleep = nor.armed = false;
    nor.cmd = nor.pos = nor.left = 0;
}

void sm_nor_close(void)
{
    if (nor.fd >= 0) {
        g_close(nor.fd, NULL);
        nor.fd = -1;
    }
}

void sm_nor_clear(void)
{
    sm_nor_close();
    if (nor.data) {
        memset(nor.data, 0xff, CAPACITY);
    }
    memset(nor.dirty, 0, sizeof(nor.dirty));
    nor.any_dirty = false;
    nor.created = false;
    nor.status[0] = nor.status[1] = 0;
    sm_nor_reset();
}

void sm_nor_init(const char *path)
{
    sm_nor_close();
    g_free(nor.path);
    nor.path = g_strdup(path);
    memset(nor.dirty, 0, sizeof(nor.dirty));
    nor.any_dirty = false;
    if (g_file_test(path, G_FILE_TEST_EXISTS)) {
        size_t size;
        char *file;
        if (!g_file_get_contents(path, &file, &size, NULL) || size != CAPACITY) {
            sm_fail("invalid serial flash image");
        }
        g_free(nor.data);
        nor.data = (uint8_t *)file;
        nor.created = true;
    } else {
        if (!nor.data) {
            nor.data = g_malloc(CAPACITY);
        }
        sm_nor_clear();
    }
}

bool sm_nor_flush(bool sync_disk)
{
    if (!nor.data || !nor.path) {
        return true;
    }
    if (!nor.any_dirty && !sync_disk) {
        return true;
    }
    if (nor.fd < 0) {
        if (!nor.any_dirty) {
            return true;
        }
        nor.fd = g_open(nor.path, O_RDWR | O_CREAT | O_BINARY, 0600);
        if (nor.fd < 0) {
            warn_report("SimMaster: failed to open %s: %s", nor.path, strerror(errno));
            return false;
        }
        if (!nor.created) {
            if (!write_at(nor.fd, 0, nor.data, CAPACITY)) {
                warn_report("SimMaster: failed to initialize %s: %s", nor.path, strerror(errno));
                sm_nor_close();
                return false;
            }
            memset(nor.dirty, 0, sizeof(nor.dirty));
            nor.any_dirty = false;
            nor.created = true;
        }
    }
    if (nor.any_dirty) {
        for (unsigned w = 0; w < DIRTY_WORDS; ++w) {
            uint64_t bits = nor.dirty[w];
            while (bits) {
                unsigned bit = ctz64(bits);
                unsigned page = (w << 6) | bit;
                if (!write_at(nor.fd, page * PAGE_SIZE, nor.data + page * PAGE_SIZE, PAGE_SIZE)) {
                    warn_report("SimMaster: failed to flush %s: %s", nor.path, strerror(errno));
                    return false;
                }
                nor.dirty[w] &= ~(1ULL << bit);
                bits &= bits - 1;
            }
        }
        nor.any_dirty = false;
    }
    if (sync_disk && nor.fd >= 0) {
#ifdef _WIN32
        if (_commit(nor.fd) < 0) {
#else
        if (fsync(nor.fd) < 0) {
#endif
            warn_report("SimMaster: failed to sync %s: %s", nor.path, strerror(errno));
            return false;
        }
    }
    return true;
}

static void complete(SmDevice *d)
{
    if (nor.pos && (nor.cmd == 2 || nor.cmd == 0x32 || nor.cmd == 1 ||
                    nor.cmd == 0x31 || nor.cmd == 0x11)) {
        nor.enabled = false;
    }
    nor.cmd = 0;
    REG(d, 0x20) = 2;
}

static uint8_t read_byte(void)
{
    static const uint8_t jedec[] = { 0xef, 0x40, 0x17 };
    uint32_t i = nor.pos++;
    switch (nor.cmd) {
    case 0x9f: return jedec[i % 3];
    case 0x90: return (nor.addr + i) % 2 ? 0x16 : 0xef;
    case 0xab: return 0x16;
    case 0x05: return nor.enabled ? 2 : 0;
    case 0x35: return nor.status[0];
    case 0x15: return nor.status[1];
    case 0x03: case 0x0b: case 0xeb: case 0x6b:
        return nor.data[(nor.addr + i) & (CAPACITY - 1)];
    default: return 0xff;
    }
}

static void write_byte(uint8_t data)
{
    if (!nor.enabled) {
        return;
    }
    if (nor.cmd == 2 || nor.cmd == 0x32) {
        uint32_t idx = (nor.addr & ~255u) | ((nor.addr + nor.pos) & 255);
        nor.data[idx] &= data;
        mark_dirty(idx, 1);
    } else if (nor.cmd == 0x31 || (nor.cmd == 1 && nor.pos == 1)) {
        nor.status[0] = data;
    } else if (nor.cmd == 0x11) {
        nor.status[1] = data;
    }
    ++nor.pos;
}

uint32_t sm_nor_read(SmDevice *d, uint32_t off)
{
    if (off != 0x50) {
        return REG(d, off);
    }
    uint32_t value = 0;
    for (unsigned n = 0; n < d->width && nor.left; ++n) {
        value |= (uint32_t)read_byte() << (8 * n);
        if (!--nor.left) {
            complete(d);
        }
    }
    return value;
}

void sm_nor_write(SmDevice *d, uint32_t off, uint32_t data, uint32_t mask)
{
    uint32_t written = data & mask;
    if (off == 0x50) {
        uint32_t raw = written >> (8 * d->byte_off);
        for (unsigned n = 0; n < d->width && nor.left; ++n) {
            write_byte(raw >> (8 * n));
            if (!--nor.left) {
                complete(d);
            }
        }
        return;
    }
    if (off == 0x24) {
        REG(d, 0x20) &= ~written;
        return;
    }
    uint32_t value = sm_rmw(REG(d, off), data, mask);
    if (off == 0 && (value & 2)) {
        nor.left = 0;
        complete(d);
        value &= ~2u;
    }
    REG(d, off) = value;
    uint32_t cfg = REG(d, 0x100);
    if (off != ((cfg & 0x700) ? 0x48 : 0x110)) {
        return;
    }
    nor.addr = REG(d, 0x48) & (CAPACITY - 1);
    nor.pos = 0;
    nor.cmd = REG(d, 0x110);
    if (nor.asleep && nor.cmd != 0xab) {
        nor.cmd = 0;
    }
    unsigned length = 0;
    switch (nor.cmd) {
    case 6: nor.enabled = true; break;
    case 4: nor.enabled = false; break;
    case 0x99: if (nor.armed) { sm_nor_reset(); } break;
    case 0xb9: nor.asleep = true; break;
    case 0xab: nor.asleep = false; break;
    case 0x20: length = 4096; break;
    case 0x52: length = 32768; break;
    case 0xd8: length = 65536; break;
    case 0x60: case 0xc7: length = CAPACITY; break;
    }
    nor.armed = nor.cmd == 0x66;
    if (length && nor.enabled) {
        uint32_t base = nor.addr & -length;
        memset(nor.data + base, 0xff, length);
        mark_dirty(base, length);
        nor.enabled = false;
    }
    nor.left = (cfg & 0x07000000) ? (uint64_t)REG(d, 0x40) + 1 : 0;
    if (!nor.left) {
        complete(d);
    } else if (((REG(d, 0) >> 28) & 3) == 2) {
        uint32_t status = sm_nor_read(d, 0x50);
        if (!((status ^ REG(d, 0x88)) & REG(d, 0x80))) {
            REG(d, 0x20) |= 8;
        }
    } else {
        REG(d, 0x20) = 4 | (MIN(nor.left, 32) << 8);
    }
}
