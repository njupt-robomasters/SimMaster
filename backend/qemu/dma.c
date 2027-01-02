/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "dma.h"
#include "timer.h"

/* One request binding per armed stream, resolved on EN. ReceiveToIdle_DMA
 * rearms by toggling EN and must latch the new M0AR and NDTR on that edge. */
struct SmDma {
    SmDevice *controller, *target;
    uint32_t *reg, address, initial;
    unsigned channel, shift, stride, memory_width, peripheral_width;
    bool tx, basic;
};

enum { CR, NDTR, PAR, M0AR, M1AR };

static unsigned base(SmDevice *d, unsigned channel)
{
    return d->kind == SM_BDMA ? 8 + 20 * channel : 16 + 24 * channel;
}

static uint32_t *flags(SmDma *s)
{
    return &SM_REG(s->controller, s->basic || s->channel < 4 ? 0 : 4);
}

static void update_irq(SmDma *s)
{
    uint32_t active = *flags(s) >> s->shift;
    uint32_t mask = s->basic ? active & 14 : (active >> 1) & 30;
    sm_irq(s->controller, s->channel, mask & s->reg[CR]);
}

static void complete(SmDma *s, bool half)
{
    *flags(s) |= (s->basic ? (half ? 5u : 3u) : (half ? 16u : 32u)) << s->shift;
    update_irq(s);
}

unsigned sm_dma_length(SmDma *s)
{
    return s && (s->reg[CR] & 1) ? s->reg[NDTR] : 0;
}

unsigned sm_dma_width(SmDma *s)
{
    return s->peripheral_width;
}

static void advance(SmDma *s, unsigned n)
{
    uint32_t *cr = &s->reg[CR];
    unsigned half = s->initial / 2;
    if (half && s->reg[NDTR] > half && s->reg[NDTR] - n <= half) {
        complete(s, true);
    }
    s->address += s->stride * n;
    s->reg[NDTR] -= n;
    if (!s->reg[NDTR]) {
        uint32_t dbm = s->basic ? 1u << 15 : 1u << 18;
        if (*cr & dbm) {
            *cr ^= dbm << 1;
        }
        if (*cr & (dbm | (s->basic ? 0x20 : 0x100))) {
            s->address = s->reg[M0AR + !!(*cr & (dbm << 1))];
            s->reg[NDTR] = s->initial;
        } else {
            *cr &= ~1u;
        }
        complete(s, false);
    }
}

/* Normal byte streams move in one contiguous memory transaction. Preserve
 * nonincrementing and 16/32-bit memory alignment for direct-register users. */
unsigned sm_dma_copy(SmDma *s, uint8_t *buffer, unsigned items, unsigned width)
{
    unsigned copied = 0;
    while (items && sm_dma_length(s)) {
        unsigned n = MIN(items, s->reg[NDTR]);
        if (s->stride == width) {
            if (s->tx) {
                cpu_physical_memory_read(s->address, buffer, n * width);
            } else {
                cpu_physical_memory_write(s->address, buffer, n * width);
            }
        } else {
            for (unsigned k = 0; k < n; ++k) {
                uint32_t address = s->address + k * s->stride;
                uint8_t *p = buffer + k * width;
                uint8_t bytes[4] = { 0 };
                if (s->tx) {
                    cpu_physical_memory_read(address, bytes, s->memory_width);
                    memcpy(p, bytes, width);
                } else {
                    memcpy(bytes, p, width);
                    cpu_physical_memory_write(address, bytes, s->memory_width);
                }
            }
        }
        advance(s, n);
        buffer += n * width;
        items -= n;
        copied += n;
    }
    return copied;
}

static bool matches(SmDma *s, SmDevice *peripheral)
{
    unsigned bank = sm_number(s->controller, "bank", 0);
    if (peripheral->rev == 1) {
        int expected_dma = sm_number(peripheral, "dma", -1);
        if (s->basic || expected_dma != (int)(bank + 1)) {
            return false;
        }
        int primary = sm_number(peripheral, s->tx ? "tx" : "rx", -1);
        int alternate = sm_number(peripheral, s->tx ? "txAlt" : "rxAlt", -1);
        return (int)s->channel == primary || (alternate >= 0 && (int)s->channel == alternate);
    }
    unsigned revision = sm_number(peripheral, "mux", 1);
    unsigned request = sm_number(peripheral, s->tx ? "tx" : "rx", -1);
    if (s->basic != (revision == 2)) {
        return false;
    }
    unsigned channel = s->channel + (s->basic ? 0 : bank * 8);
    SM_FOR_EACH_DEVICE(mux) {
        if (mux->kind == SM_DMAMUX && mux->rev == revision) {
            return channel < mux->size / 4 &&
                   (SM_REG(mux, channel * 4) & 0x7f) == request;
        }
    }
    return false;
}

/* TIM PWM-DMA has an observable final CCR, but no modeled waveform. */
static void pwm(SmDma *s, SmDevice *timer, unsigned reg)
{
    unsigned n = sm_dma_length(s);
    if (s->tx && n && ((reg >= 0x34 && reg <= 0x40 && !(reg & 3)) || reg == 0x4c)) {
        uint8_t bytes[4] = { 0 };
        cpu_physical_memory_read(s->address + (n - 1) * s->stride,
                                 bytes, MIN(s->memory_width, s->peripheral_width));
        sm_timer_write(timer, reg, ldl_le_p(bytes), UINT32_MAX);
        advance(s, n);
    }
}

static void arm_stream(SmDma *s)
{
    uint32_t cr = s->reg[CR];
    unsigned shift = s->basic ? 8 : 11;
    unsigned mode = s->basic ? (cr >> 4) & 1 : (cr >> 6) & 3;
    if (mode > 1) {
        return;
    }
    s->tx = mode == 1;
    s->peripheral_width = 1u << MIN((cr >> shift) & 3, 2);
    s->memory_width = 1u << MIN((cr >> (shift + 2)) & 3, 2);
    s->stride = cr & (1u << (shift - 1)) ? s->memory_width : 0;
    s->address = s->reg[M0AR + ((cr >> (s->basic ? 16 : 19)) & 1)];
    s->initial = s->reg[NDTR];

    SM_FOR_EACH_DEVICE(d) {
        unsigned off = s->reg[PAR] - d->base;
        if (off >= d->size) {
            continue;
        }
        unsigned data_reg;
        if (d->kind == SM_TIMER) {
            pwm(s, d, off);
            return;
        } else if (d->kind == SM_UART) {
            data_reg = d->rev == 1 ? 4 : (s->tx ? 0x28 : 0x24);
        } else if (d->kind == SM_SPI) {
            data_reg = d->rev == 1 ? 0x0c : (s->tx ? 0x20 : 0x30);
        } else {
            return;
        }
        if (off != data_reg || !matches(s, d)) {
            return;
        }
        s->target = d;
        d->dma[s->tx] = s;
        if (d->kind == SM_UART && s->tx) {
            sm_uart_drain(d);
        } else if (d->kind == SM_SPI) {
            sm_spi_dma(d);
        }
        return;
    }
}

void sm_dma_reset(SmDevice *d)
{
    static const unsigned shifts[] = { 0, 6, 16, 22 };
    if (!d->state) {
        d->state = g_new0(SmDma, 8);
    }
    for (unsigned i = 0; i < 8; ++i) {
        SmDma *s = (SmDma *)d->state + i;
        *s = (SmDma) {
            .controller = d, .channel = i, .reg = &SM_REG(d, base(d, i)),
            .basic = d->kind == SM_BDMA,
            .shift = d->kind == SM_BDMA ? i * 4 : shifts[i & 3],
        };
        if (!s->basic) {
            s->reg[5] = 0x21;
        }
    }
}

static void clear_flags(SmDevice *d, unsigned off, uint32_t value)
{
    SmDma *streams = d->state;
    if (d->kind == SM_BDMA) {
        for (unsigned i = 0; i < 8; ++i) {
            unsigned shift = i * 4;
            uint32_t mask = 15u << shift;
            if (value & (1u << shift) || !(SM_REG(d, 0) & ~value & (14u << shift))) {
                value |= mask;
            }
        }
        SM_REG(d, 0) &= ~value;
    } else {
        SM_REG(d, off - 8) &= ~value;
    }
    for (unsigned i = 0; i < 8; ++i) {
        update_irq(&streams[i]);
    }
}

void sm_dma_write(SmDevice *d, unsigned off, uint32_t data, uint32_t mask)
{
    if (off < base(d, 0)) {
        if (off >= base(d, 0) / 2) {
            clear_flags(d, off, data & mask);
        }
        return;
    }
    if (off >= base(d, 8)) {
        return;
    }
    unsigned index = (off - base(d, 0)) / (d->kind == SM_BDMA ? 20 : 24);
    SmDma *s = (SmDma *)d->state + index;
    unsigned field = (off - base(d, index)) / 4;
    uint32_t prev = s->reg[field];
    uint32_t value = sm_rmw(prev, data, mask);
    s->reg[field] = field == NDTR ? value & 0xffff : value;
    if (field == CR && !(prev & 1) && (value & 1)) {
        if (s->target && s->target->dma[s->tx] == s) {
            s->target->dma[s->tx] = NULL;
        }
        s->target = NULL;
        arm_stream(s);
    }
    update_irq(s);
}
