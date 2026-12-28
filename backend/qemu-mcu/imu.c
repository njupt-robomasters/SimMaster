/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "dma.h"

static struct {
    uint8_t config[2][128], sample[6], address;
    bool selected[2], read;
    unsigned index;
} bmi;

typedef struct {
    uint8_t fifo[16];
    unsigned head, count, remaining;
    bool sensor, data_read;
    SmSpiSink sink;
} Spi;

void sm_imu_select(SmDevice *port, unsigned output)
{
    static const char *const pin[] = { "accelCs", "gyroCs" };
    for (unsigned i = 0; i < 2; ++i) {
        unsigned bit = sm_number(port, pin[i], -1);
        if (bit >= 16) {
            continue;
        }
        bool select = !(output & (1u << bit));
        if (select != bmi.selected[i]) {
            bmi.selected[i] = select;
            bmi.index = 0;
        }
    }
}

static uint8_t transfer(uint8_t byte)
{
    unsigned chip = bmi.selected[0] ? 0 : 1;
    if (!bmi.selected[chip]) {
        return 0xff;
    }
    if (!bmi.index++) {
        bmi.read = byte & 0x80;
        bmi.address = byte & 0x7f;
        /* Latch all axes at the address byte, even across a wire fence. */
        memcpy(bmi.sample, sm.imu + chip * 6, 6);
        return 0;
    }
    if (bmi.read && !chip && bmi.index == 2) {
        return 0;
    }
    unsigned addr = bmi.address++;
    uint8_t *config = bmi.config[chip];
    if (!bmi.read) {
        if (addr == (chip ? 0x14 : 0x7e) && byte == 0xb6) {
            memset(config, 0, 128);
        } else if (addr < 128) {
            config[addr] = byte;
        }
        return 0;
    }
    if (addr == 0) {
        return chip ? 0x0f : 0x1e;
    }
    unsigned n = addr - (chip ? 2 : 0x12);
    if (n < 6) {
        return bmi.sample[n];
    }
    return addr < 128 ? config[addr] : 0;
}

void sm_spi_reset(SmDevice *d)
{
    if (!d->state) {
        d->state = g_new0(Spi, 1);
    }
    Spi *s = d->state;
    *s = (Spi) { .sensor = qdict_haskey(d->spec, "sensor"), .sink = s->sink };
    if (s->sensor) {
        memset(&bmi, 0, sizeof(bmi));
    }
    if (d->rev == 1) {
        SM_REG(d, 0x10) = 7;
        SM_REG(d, 0x20) = 2;
    }
}

static void spi_irq(SmDevice *d)
{
    Spi *s = d->state;
    if (d->rev == 1) {
        uint32_t ie = SM_REG(d, 4);
        sm_irq(d, 0, (SM_REG(d, 0) & 64) && ((ie & 128) ||
               (s->count && (ie & 64)) || ((SM_REG(d, 8) & 64) && (ie & 32))));
    } else {
        uint32_t flags = SM_REG(d, 0x14) | 2 | (s->count ? 5 : 0);
        sm_irq(d, 0, flags & SM_REG(d, 0x10));
    }
}

/* The sink receives one complete TX buffer, for example an encoded LED
 * strip. It is deliberately independent of the optional SPI sensor. */
void sm_spi_set_sink(SmDevice *d, SmSpiSink sink)
{
    Spi *s = d->state;
    s->sink = sink;
}

static unsigned frame_bytes(SmDevice *d)
{
    if (d->rev == 1) {
        return (SM_REG(d, 0) & 0x800) ? 2 : 1;
    }
    return ((SM_REG(d, 8) & 31) >> 3) + 1;
}

static void transferred(SmDevice *d, unsigned frames)
{
    Spi *s = d->state;
    if (d->rev == 2 && s->remaining) {
        s->remaining -= MIN(frames, s->remaining);
        if (!s->remaining) {
            SM_REG(d, 0x14) |= 0x18; /* EOT | TXTF */
            SM_REG(d, 0) &= ~0x200u;
        }
    }
}

void sm_spi_dma(SmDevice *d)
{
    Spi *s = d->state;
    bool v2 = d->rev == 2;
    uint32_t start = v2 ? 0x201 : 0x40;
    if ((SM_REG(d, 0) & start) != start) {
        return;
    }
    unsigned requests = v2 ? SM_REG(d, 8) >> 14 : SM_REG(d, 4);
    SmDma *tx = (requests & 2) ? d->dma[1] : NULL;
    SmDma *rx = (requests & 1) ? d->dma[0] : NULL;
    unsigned ntx = sm_dma_length(tx), nrx = sm_dma_length(rx);
    bool rx_only = v2 ? ((SM_REG(d, 0xc) >> 17) & 3) == 2 :
                        (SM_REG(d, 0) & 0x400) != 0;
    if ((!ntx && !(nrx && rx_only)) || ((requests & 1) && !nrx)) {
        return;
    }
    unsigned frame = frame_bytes(d);
    unsigned tw = ntx ? sm_dma_width(tx) : 1;
    unsigned rw = nrx ? sm_dma_width(rx) : 1;
    unsigned size = ntx ? ntx * tw : nrx * rw;
    if (s->remaining) {
        size = MIN(size, s->remaining * frame);
    }
    g_autofree uint8_t *buf = g_malloc0(size + 4);
    if (ntx) {
        sm_dma_copy(tx, buf, DIV_ROUND_UP(size, tw), tw);
        if (s->sink) {
            s->sink(d, buf, size);
        }
    } else {
        memset(buf, 0xff, size);
    }
    if (s->sensor) {
        for (unsigned i = 0; i < size; ++i) {
            buf[i] = transfer(buf[i]);
        }
    } else if (nrx) {
        memset(buf, 0xff, size);
    }
    if (nrx) {
        sm_dma_copy(rx, buf, MIN(nrx, DIV_ROUND_UP(size, rw)), rw);
    }
    transferred(d, DIV_ROUND_UP(size, frame));
    spi_irq(d);
}

bool sm_spi_read_is_pure(SmDevice *d, uint32_t offset)
{
    Spi *s = d->state;
    /* RX data consumes the FIFO. Reading SR after DR also clears OVR. */
    return d->rev == 2 ? offset != 0x30 :
           offset != 0x0c && !(offset == 8 && s->data_read);
}

uint32_t sm_spi_read(SmDevice *d, uint32_t offset)
{
    Spi *s = d->state;
    bool v2 = d->rev == 2;
    uint32_t value = SM_REG(d, offset);
    if (offset == (v2 ? 0x30 : 0x0c)) {
        value = 0;
        for (unsigned i = 0; i < d->width && s->count; ++i) {
            value |= (uint32_t)s->fifo[s->head++ & 15] << (8 * i);
            s->count--;
        }
        s->data_read = true;
        spi_irq(d);
    } else if (offset == (v2 ? 0x14 : 8)) {
        if (v2) {
            return value | 0x1002 | (s->count ? 5 : 0) | ((s->count & 3) << 13)
                | (s->count >= 4 ? 0x8000 : 0) | (s->remaining << 16);
        }
        if (s->data_read) {
            SM_REG(d, 8) &= ~0x40u;
            s->data_read = false;
            spi_irq(d);
        }
        return value | 2 | !!s->count;
    }
    return value;
}

void sm_spi_write(SmDevice *d, uint32_t offset, uint32_t value)
{
    Spi *s = d->state;
    bool v2 = d->rev == 2;
    if (offset == (v2 ? 0x20 : 0x0c)) {
        bool receive = !v2 || !(SM_REG(d, 0x0c) & (3u << 17));
        unsigned bytes = v2 ? d->width : frame_bytes(d);
        for (unsigned i = 0; i < bytes; ++i) {
            uint8_t b = s->sensor ? transfer(value >> (8 * i)) : 0xff;
            if (receive && s->count < (v2 ? 16 : 2)) {
                s->fifo[(s->head + s->count++) & 15] = b;
            } else if (receive) {
                SM_REG(d, v2 ? 0x14 : 8) |= 64;
            }
        }
        transferred(d, DIV_ROUND_UP(bytes, frame_bytes(d)));
        s->data_read = false;
    } else if (v2 && offset == 0x18) {
        SM_REG(d, 0x14) &= ~value;
    } else {
        SM_REG(d, offset) = value;
        if (v2 && offset == 0 && (value & 0x200)) {
            s->remaining = SM_REG(d, 4) & 0xffff;
        }
        if (offset == 0 || offset == (v2 ? 8 : 4)) {
            sm_spi_dma(d);
        }
    }
    spi_irq(d);
}
