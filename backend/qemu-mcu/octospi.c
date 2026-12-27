/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"

#define CAPACITY (8 * MiB)
#define REG(d, n) SM_REG(d, n)

static struct {
    uint8_t *data, cmd, status[2];
    uint32_t pos, addr;
    uint64_t left;
    bool enabled, asleep, armed, dirty;
} nor;

void sm_nor_reset(void)
{
    nor.enabled = nor.asleep = nor.armed = false;
    nor.cmd = nor.pos = nor.left = 0;
}

void sm_nor_clear(void)
{
    if (nor.data) {
        memset(nor.data, 0xff, CAPACITY);
    }
    nor.dirty = false;
    nor.status[0] = nor.status[1] = 0;
    sm_nor_reset();
}

void sm_nor_init(const char *path)
{
    if (g_file_test(path, G_FILE_TEST_EXISTS)) {
        size_t size;
        char *file;
        if (!g_file_get_contents(path, &file, &size, NULL) || size != CAPACITY) {
            sm_fail("invalid serial flash image");
        }
        nor.data = (uint8_t *)file;
    } else {
        nor.data = g_malloc(CAPACITY);
        sm_nor_clear();
    }
}

bool sm_nor_dirty(void)
{
    return nor.dirty;
}

uint8_t *sm_nor_bytes(void)
{
    nor.dirty = false;
    return nor.data;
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
        nor.data[(nor.addr & ~255u) | ((nor.addr + nor.pos) & 255)] &= data;
        nor.dirty = true;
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

void sm_nor_write(SmDevice *d, uint32_t off, uint32_t value)
{
    if (off == 0x50) {
        for (unsigned n = 0; n < d->width && nor.left; ++n) {
            write_byte(value >> (8 * n));
            if (!--nor.left) {
                complete(d);
            }
        }
        return;
    }
    if (off == 0x24) {
        REG(d, 0x20) &= ~value;
        return;
    }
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
        memset(nor.data + (nor.addr & -length), 0xff, length);
        nor.dirty = true;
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
