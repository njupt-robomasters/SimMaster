/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "can.h"

#define R(d, o) SM_REG(d, o)

typedef struct {
    uint32_t mailbox[3][4];
    unsigned count, next;
} RxFifo;

typedef struct {
    RxFifo fifo[2];
    SmDevice *filters;
} BxCan;

static void lines(SmDevice *d)
{
    uint32_t ie = R(d, 0x14);
    sm_irq(d, 0, (ie & 1) && (R(d, 8) & 0x10101));
    for (unsigned i = 0; i < 2; ++i) {
        uint32_t status = R(d, 0x0c + 4 * i);
        uint32_t flags = (status & 3 ? 1 : 0) | ((status & 0x18) >> 2);
        sm_irq(d, 1 + i, flags & (ie >> (1 + i * 3)));
    }
}

void sm_can_reset(SmDevice *d)
{
    if (d->kind == SM_FDCAN) {
        R(d, 0) = 0x32141218;
        R(d, 4) = 0x87654321;
        R(d, 0x18) = 1;
        R(d, 0x44) = 0x707;
        R(d, 0x90) = 0x1fffffff;
        return;
    }
    if (!d->state) {
        d->state = g_new0(BxCan, 1);
    }
    const char *name = qdict_get_try_str(d->spec, "master");
    BxCan *b = d->state;
    SmDevice *master = name ? sm_lookup(name) : NULL;
    *b = (BxCan) { .filters = master ? master : d };
    R(d, 0) = 0x10002;
    R(d, 4) = 0xc02;
    R(d, 8) = 7u << 26;
    R(d, 0x1c) = 0x01230000;
    R(d, 0x200) = 0xe01;
}

static int filter(SmDevice *d, unsigned fifo, uint32_t rir)
{
    BxCan *b = d->state;
    SmDevice *m = b->filters;
    unsigned split = (R(m, 0x200) >> 8) & 63;
    uint32_t short_id = ((rir >> 16) & 0xffe0) | ((rir & 2) << 3) |
                        ((rir & 4) << 1) | ((rir >> 18) & 7);
    unsigned index = 0;
    for (unsigned i = 0; i < 28; ++i) {
        uint32_t bit = 1u << i;
        if ((i < split) != (m == d) || !!(R(m, 0x214) & bit) != fifo) {
            continue;
        }
        bool full = R(m, 0x20c) & bit, list = R(m, 0x204) & bit;
        unsigned entries = (full ? 1 : 2) * (list ? 2 : 1);
        if (R(m, 0x21c) & bit) {
            uint32_t *fr = &R(m, 0x240 + i * 8);
            for (unsigned j = 0; j < entries; ++j) {
                unsigned k = j * (list ? 1 : 2);
                uint32_t value = full ? fr[k] : (fr[k / 2] >> ((k & 1) * 16)) & 0xffff;
                uint32_t mask = list ? (full ? ~1u : 0xffff) : (full ? fr[1] : fr[k / 2] >> 16);
                if (!(((full ? rir : short_id) ^ value) & mask)) {
                    return index + j;
                }
            }
        }
        index += entries;
    }
    return -1;
}

void sm_bx_receive(SmDevice *d, const SmFrame *f)
{
    if (R(d, 0) & 3) {
        return;
    }
    BxCan *b = d->state;
    uint32_t rir = f->extended ? (f->id << 3) | 4 : f->id << 21;
    for (unsigned i = 0; i < 2; ++i) {
        int match = filter(d, i, rir);
        if (match < 0) {
            continue;
        }
        RxFifo *rx = &b->fifo[i];
        uint32_t *status = &R(d, 0x0c + i * 4);
        if (rx->count == 3) {
            *status |= 0x10;
            ++sm.overflows;
            if (R(d, 0) & 8) {
                continue;
            }
        } else {
            ++rx->count;
        }
        uint32_t *entry = rx->mailbox[(rx->next + rx->count - 1) % 3];
        entry[0] = rir;
        entry[1] = ((unsigned)match << 8) | f->size;
        entry[2] = ldl_le_p(f->data);
        entry[3] = ldl_le_p(f->data + 4);
        *status = (*status & 0x10) | rx->count | (rx->count == 3 ? 8 : 0);
    }
    lines(d);
}

uint32_t sm_can_read(SmDevice *d, uint32_t off)
{
    if (d->kind == SM_CAN && off >= 0x1b0 && off < 0x1d0) {
        BxCan *b = d->state;
        RxFifo *rx = &b->fifo[(off - 0x1b0) / 16];
        return rx->count ? rx->mailbox[rx->next][(off & 15) / 4] : 0;
    }
    return R(d, off);
}

void sm_can_write(SmDevice *d, uint32_t off, uint32_t data, uint32_t mask)
{
    if (d->kind == SM_FDCAN) {
        sm_mcan_write(d, off, data, mask);
        return;
    }
    BxCan *b = d->state;
    uint32_t written = data & mask;
    uint32_t value = sm_rmw(R(d, off), data, mask);
    if (off == 0) {
        if (written & 0x8000) {
            memset(d->reg, 0, d->size);
            sm_can_reset(d);
        } else {
            R(d, 0) = (value & 1) ? value & ~2u : value;
            R(d, 4) = (R(d, 4) & ~3u) | (R(d, 0) & 3);
        }
    } else if (off == 4) {
        R(d, 4) &= ~(written & 0x1c);
    } else if (off == 8) {
        for (unsigned i = 0; i < 24; i += 8) {
            if (written & (1u << i)) {
                R(d, 8) &= ~(0xfu << i);
            }
        }
    } else if (off == 0xc || off == 0x10) {
        RxFifo *rx = &b->fifo[(off - 0xc) / 4];
        if ((written & 0x20) && rx->count) {
            --rx->count;
            rx->next = (rx->next + 1) % 3;
        }
        R(d, off) = (R(d, off) & ~written & 0x18) | rx->count;
    } else if (off >= 0x180 && off < 0x1b0 && !(off & 15) && (written & 1)) {
        if (R(d, 0) & 3) {
            /* Reject TXRQ while bxCAN is in Initialization or Sleep mode. */
            R(d, off) = value & ~1u;
        } else {
            SmFrame tx = { .extended = !!(value & 4), .size = MIN(R(d, off + 4) & 15, 8) };
            tx.id = value >> (tx.extended ? 3 : 21);
            stl_le_p(tx.data, R(d, off + 8));
            stl_le_p(tx.data + 4, R(d, off + 12));
            if (R(d, 0x1c) & (1u << 30)) {
                sm_bx_receive(d, &tx);
            } else {
                sm_can_send(d, &tx);
            }
            R(d, off) = value & ~1u;
            R(d, 8) |= 3u << ((off - 0x180) / 2);
        }
    } else {
        R(d, off) = value;
    }
    lines(d);
}
