/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "can.h"

/* Bosch M_CAN. Three controllers may share one profile-declared message RAM.
 * Offsets in SIDFC/XIDFC/RXF*C/TXBC are byte offsets with two reserved LSBs. */
#define R(o) SM_REG(d, o)
static const uint8_t element_size[] = { 16, 20, 24, 28, 32, 40, 56, 72 };

static void lines(SmDevice *d)
{
    uint32_t ir = R(0x50) & R(0x54);
    sm_irq(d, 0, (R(0x5c) & 1) && (ir & ~R(0x58)));
    sm_irq(d, 1, (R(0x5c) & 2) && (ir & R(0x58)));
}

static uint8_t *element(uint32_t config, unsigned index, unsigned width)
{
    unsigned addr = (config & 0xfffc) + index * width;
    if (addr + width > sm.mram_size) {
        return NULL;
    }
    return sm.mram_data + addr;
}

static void store_frame(uint8_t *slot, const SmFrame *frame, uint32_t meta)
{
    stl_le_p(slot, frame->extended ? frame->id | (1u << 30) : frame->id << 18);
    stl_le_p(slot + 4, meta);
    memcpy(slot + 8, frame->data, frame->size);
}

/* A set NDAT bit locks a dedicated buffer. Keep matching subsequent filters
 * until software has read and acknowledged the current contents. */
static bool store_buffer(SmDevice *d, const SmFrame *frame, unsigned n, uint32_t meta)
{
    uint32_t *ndat = &R(0x98 + 4 * (n / 32)), bit = 1u << (n % 32);
    if (*ndat & bit) {
        return false;
    }
    uint8_t *slot = element(R(0xac), n, element_size[(R(0xbc) >> 8) & 7]);
    if (slot) {
        store_frame(slot, frame, meta);
        *ndat |= bit;
        R(0x50) |= 1u << 19;
        lines(d);
    }
    return true;
}

static int route(SmDevice *d, const SmFrame *frame, uint32_t *meta, bool *priority)
{
    bool ext = frame->extended;
    uint32_t cfg = R(ext ? 0x88 : 0x84);
    unsigned count = (cfg >> 16) & (ext ? 0x7f : 0xff);
    count = MIN(count, ext ? 64 : 128);
    for (unsigned i = 0; i < count; ++i) {
        uint8_t *ptr = element(cfg, i, ext ? 8 : 4);
        if (!ptr) {
            return -1;
        }
        uint32_t a = ldl_le_p(ptr), b = ext ? ldl_le_p(ptr + 4) : a;
        unsigned action = (a >> (ext ? 29 : 27)) & 7;
        unsigned type = b >> 30;
        uint32_t hi = ext ? a & 0x1fffffff : (a >> 16) & 0x7ff;
        uint32_t lo = b & (ext ? 0x1fffffff : 0x7ff);
        if (!action) {
            continue;
        }
        uint32_t id = frame->id;
        if (action == 7) {
            if (id == hi && store_buffer(d, frame, lo & 63, *meta | (i << 24))) {
                return -1;
            }
            continue;
        }
        if (ext && type != 3) {
            id &= R(0x90);
        }
        bool accept = type == 1 ? (id == hi || id == lo) :
                      type == 2 ? !((id ^ hi) & lo) :
                      (type != 3 || ext) && id >= hi && id <= lo;
        if (accept) {
            *meta |= i << 24;
            if (action >= 4) {
                *priority = true;
                R(0x94) = (ext << 15) | (i << 8);
                R(0x50) |= 1u << 8;
                if (action == 4) {
                    lines(d);
                }
            }
            return (action == 1 || action == 5) ? 0 :
                   (action == 2 || action == 6) ? 1 : -1;
        }
    }
    *meta |= 1u << 31;
    unsigned dest = (R(0x80) >> (ext ? 2 : 4)) & 3;
    return dest < 2 ? (int)dest : -1;
}

void sm_mcan_receive(SmDevice *d, const SmFrame *frame)
{
    if (R(0x18) & 1) {
        return;
    }
    uint32_t meta = (uint32_t)frame->size << 16;
    bool priority = false;
    int fifo = route(d, frame, &meta, &priority);
    if (fifo < 0) {
        return;
    }
    unsigned offset = 0xa0 + fifo * 16;
    uint32_t cfg = R(offset), state = R(offset + 4);
    unsigned depth = (cfg >> 16) & 0x7f, watermark = (cfg >> 24) & 0x7f;
    unsigned fill = state & 0x7f, get = (state >> 8) & 63, put = (state >> 16) & 63;
    unsigned width = element_size[(R(0xbc) >> (fifo * 4)) & 7];
    uint8_t *slot = element(cfg, put, width);
    if (!slot || !depth || depth > 64 || put >= depth) {
        lines(d);
        return;
    }
    if (fill >= depth) {
        state |= 1u << 25;
        R(0x50) |= 8u << (fifo * 4);
        ++sm.overflows;
        if (!(cfg & (1u << 31))) {
            R(offset + 4) = state;
            if (priority) {
                R(0x94) |= 1u << 6;
            }
            lines(d);
            return;
        }
        get = (get + 1) % depth;
    } else {
        ++fill;
    }
    if (priority) {
        R(0x94) |= ((fifo + 2) << 6) | put;
    }
    store_frame(slot, frame, meta);
    put = (put + 1) % depth;
    R(offset + 4) = (state & (1u << 25)) | fill | (get << 8) | (put << 16) |
                    ((fill == depth) << 24);
    R(0x50) |= (1u | (watermark && fill >= watermark ? 2 : 0) |
                (fill == depth ? 4 : 0)) << (fifo * 4);
    lines(d);
}

/* Tx Event FIFO entries are two words, independent of TXESC. With zero
 * event slots, successful transmission sets TEFL. */
static void tx_event(SmDevice *d, uint32_t id, uint32_t meta)
{
    uint32_t cfg = R(0xf0), state = R(0xf4);
    unsigned depth = (cfg >> 16) & 63, watermark = (cfg >> 24) & 63;
    if (depth && !(meta & (1u << 23))) {
        return;
    }
    unsigned fill = state & 63, put = (state >> 16) & 31;
    uint8_t *slot = element(cfg, put, 8);
    if (!slot || fill >= depth || put >= depth || depth > 32) {
        R(0xf4) |= 1u << 25;
        R(0x50) |= 1u << 15;
        return;
    }
    stl_le_p(slot, id);
    stl_le_p(slot + 4, (meta & 0xff3f0000) | (1u << 22));
    ++fill;
    put = (put + 1) % depth;
    R(0xf4) = (state & 0x02001f00) | fill | (put << 16) | ((fill == depth) << 24);
    R(0x50) |= (1u | (watermark && fill >= watermark ? 2 : 0) |
                (fill == depth ? 4 : 0)) << 12;
}

static void transmit(SmDevice *d, uint32_t request)
{
    uint32_t cfg = R(0xc0);
    unsigned first = (cfg >> 16) & 63, depth = (cfg >> 24) & 63;
    if ((R(0x18) & 1) || first + depth > 32) {
        return;
    }
    while (request) {
        unsigned index = ctz32(request);
        request &= request - 1;
        unsigned width = element_size[R(0xc8) & 7];
        uint8_t *slot = element(cfg, index, width);
        if (!slot || index >= first + depth) {
            continue;
        }
        uint32_t id = ldl_le_p(slot), meta = ldl_le_p(slot + 4);
        SmFrame f = { .extended = !!(id & (1u << 30)), .size = MIN((meta >> 16) & 15, 8) };
        f.id = f.extended ? id & 0x1fffffff : (id >> 18) & 0x7ff;
        memcpy(f.data, slot + 8, 8);
        if (R(0x10) & 0x10) {
            sm_mcan_receive(d, &f);
        } else {
            sm_can_send(d, &f);
        }
        if (index >= first) {
            unsigned next = first + (index + 1 - first) % depth;
            R(0xc4) = depth | (next << 16) | (next << 8);
        }
        R(0xd8) |= 1u << index;
        R(0xdc) &= ~(1u << index);
        R(0x44) &= ~7u;
        R(0x50) |= 1u << 9;
        tx_event(d, id, meta);
    }
}

void sm_mcan_write(SmDevice *d, unsigned off, uint32_t data, uint32_t mask)
{
    uint32_t written = data & mask;
    uint32_t value = sm_rmw(R(off), data, mask);
    switch (off) {
    case 0x18:
        R(off) = (value & ~8u) | ((value & 0x10) >> 1);
        if (!(value & 1)) {
            R(off) &= ~2u;
        }
        break;
    case 0x50:
        R(off) &= ~written;
        if (written & (1u << 15)) {
            R(0xf4) &= ~(1u << 25);
        }
        for (unsigned i = 0; i < 2; ++i) {
            if (written & (8u << (4 * i))) {
                R(0xa4 + i * 16) &= ~(1u << 25);
            }
        }
        break;
    case 0x98: case 0x9c:
        R(off) &= ~written;
        break;
    case 0xa8: case 0xb8: case 0xf8: {
        unsigned max = off == 0xf8 ? 32 : 64;
        unsigned depth = (R(off - 8) >> 16) & (max * 2 - 1);
        unsigned ack = value & (max - 1);
        if (ack < depth && depth <= max) {
            uint32_t state = R(off - 4);
            unsigned get = (state >> 8) & 63, fill = state & 127;
            unsigned used = (ack + depth - get) % depth + 1;
            if (used <= fill) {
                get = (ack + 1) % depth;
                R(off - 4) = (state & 0x023f0000) | (get << 8) | (fill - used);
            }
        }
        break;
    }
    case 0xc0: {
        unsigned first = (value >> 16) & 63;
        R(off) = value;
        R(0xc4) = ((value >> 24) & 63) | (first << 8) | (first << 16);
        break;
    }
    case 0xd0:
        transmit(d, written);
        break;
    default:
        R(off) = value;
    }
    lines(d);
}
