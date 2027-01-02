/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "transport.h"
#include "dma.h"

#define REG(d, o) SM_REG(d, o)

typedef struct {
    QEMUTimer *idle_timer;
    uint8_t rx[256];
    uint32_t read_at, rx_count;
    bool idle, sr_read, tc, ore;
} Uart;

static SmOutput bursts;
static unsigned burst_count;

static uint32_t cr1(SmDevice *u)
{
    return REG(u, u->rev == 1 ? 0x0c : 0);
}

static uint32_t cr3(SmDevice *u)
{
    return REG(u, u->rev == 1 ? 0x14 : 8);
}

static bool enabled(SmDevice *u)
{
    return cr1(u) & (u->rev == 1 ? 0x2000 : 1);
}

static bool transmitting(SmDevice *u)
{
    return enabled(u) && (cr1(u) & 8);
}

static void uart_irq(SmDevice *u)
{
    Uart *s = u->state;
    uint32_t ie = cr1(u);
    bool active = (s->idle && (ie & 16)) ||
                  (s->rx_count && (ie & 32) && !(cr3(u) & 64)) ||
                  ((ie & 128) && !(cr3(u) & 128)) ||
                  (s->tc && (ie & 64));
    sm_irq(u, 0, enabled(u) && active);
}

static void idle(void *opaque)
{
    SmDevice *u = opaque;
    Uart *s = u->state;
    s->idle = true;
    uart_irq(u);
}

void sm_serial_reset(SmDevice *d)
{
    if (!d->state) {
        if (sm_number(d, "frequency", 0) <= 0) {
            sm_fail("missing UART clock frequency");
        }
        d->state = g_new0(Uart, 1);
    }
    Uart *s = d->state;
    if (!s->idle_timer) {
        s->idle_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, idle, d);
    }
    timer_del(s->idle_timer);
    *s = (Uart) { .idle_timer = s->idle_timer, .tc = true };
}

static void emit(SmDevice *u, const uint8_t *data, unsigned size)
{
    if (!size || sm_offline()) {
        return;
    }
    sm_put8(&bursts, u->io_index);
    sm_put64(&bursts, sm_time_ns());
    sm_put16(&bursts, size);
    sm_put(&bursts, data, size);
    ++burst_count;
    Uart *s = u->state;
    s->tc = true;
    uart_irq(u);
}

void sm_serial_output(void)
{
    sm_put32(&wire_out, sm_offline() ? 0 : burst_count);
    if (burst_count) {
        if (!sm_offline()) {
            sm_put(&wire_out, bursts.data->data, bursts.data->len);
        }
        g_byte_array_set_size(bursts.data, 0);
        burst_count = 0;
    }
}

void sm_uart_drain(SmDevice *u)
{
    SmDma *tx = u->dma[1];
    unsigned length = sm_dma_length(tx);
    if (!length || !(cr3(u) & 128) || !transmitting(u)) {
        return;
    }
    g_autofree uint8_t *data = g_malloc(length);
    sm_dma_copy(tx, data, length, 1);
    emit(u, data, length);
}

/* IDLE follows one complete frame of silence. Express the stop field in
 * half-bits to keep 0.5/1.5 stops and the fractional BRR divider exact. */
static int64_t idle_delay(SmDevice *u)
{
    static const uint16_t prescaler[] = {1, 2, 4, 6, 8, 10, 12, 16, 32, 64, 128, 256};
    static const uint8_t stop[] = {2, 1, 4, 3};
    bool v2 = u->rev == 2;
    uint32_t ctl = cr1(u);
    unsigned word = v2 && (ctl & (1u << 28)) ? 7 : (ctl & (1u << 12)) ? 9 : 8;
    unsigned half_bits = 2 * (1 + word) + stop[(REG(u, v2 ? 4 : 16) >> 12) & 3];
    uint32_t div = REG(u, v2 ? 12 : 8) & 0xffff;
    if (ctl & (1u << 15)) {
        div = ((div & ~15u) >> 1) | (div & 7);
    }
    unsigned index = v2 ? REG(u, 0x2c) & 15 : 0;
    uint64_t ticks = (uint64_t)sm.tick_length * 500 * half_bits;
    if (!div) {
        return DIV_ROUND_UP(ticks, 115200);
    }
    if (index < ARRAY_SIZE(prescaler)) {
        div *= prescaler[index];
    }
    uint32_t freq = sm_number(u, "frequency", 0);
    int64_t ns = (int64_t)muldiv64(ticks, div, freq);
    return ns > 0 ? ns : 1;
}

void sm_serial_receive(SmDevice *u, const uint8_t *data, unsigned len)
{
    if (!enabled(u) || !(cr1(u) & 4) || !len) {
        return;
    }
    Uart *s = u->state;
    SmDma *rx = u->dma[0];
    unsigned offset = 0;
    if ((cr3(u) & 64) && sm_dma_length(rx)) {
        offset = sm_dma_copy(rx, (uint8_t *)data, len, 1);
    }
    for (unsigned n = offset; n < len; ++n) {
        if (s->rx_count < ARRAY_SIZE(s->rx)) {
            s->rx[(s->read_at + s->rx_count++) & 255] = data[n];
        } else {
            s->ore = true;
        }
    }
    timer_mod(s->idle_timer, sm_now() + idle_delay(u));
    uart_irq(u);
}

uint32_t sm_serial_read(SmDevice *u, uint32_t off)
{
    Uart *s = u->state;
    bool v2 = u->rev == 2;
    if (off == (v2 ? 0x1c : 0)) {
        s->sr_read = true;
        uint32_t flags = 128 | (s->tc ? 64 : 0) | (s->rx_count ? 32 : 0) |
                         (s->idle ? 16 : 0) | (s->ore ? 8 : 0);
        if (v2 && enabled(u)) {
            flags |= (cr1(u) & 8 ? 1u << 21 : 0) | (cr1(u) & 4 ? 1u << 22 : 0);
        }
        return flags;
    }
    if (off == (v2 ? 0x24 : 4)) {
        if (!v2 && s->sr_read) {
            s->sr_read = s->idle = s->ore = false;
        }
        uint8_t byte = 0;
        if (s->rx_count) {
            byte = s->rx[s->read_at++ & 255];
            s->rx_count--;
        }
        uart_irq(u);
        return byte;
    }
    return REG(u, off);
}

void sm_serial_write(SmDevice *u, uint32_t off, uint32_t data, uint32_t mask)
{
    bool v2 = u->rev == 2;
    Uart *s = u->state;
    uint32_t written = data & mask;
    if (off == (v2 ? 0x28 : 4)) {
        uint8_t b = (uint8_t)(written >> (8 * u->byte_off));
        if (transmitting(u)) {
            emit(u, &b, 1);
        }
    } else if (v2 && off == 0x20) {
        if (written & 8) {
            s->ore = false;
        }
        if (written & 16) {
            s->idle = false;
        }
        if (written & 64) {
            s->tc = false;
        }
    } else if (v2 && off == 0x18 && (written & 8)) {
        s->rx_count = 0;
    } else if (!v2 && off == 0) {
        if (mask & 64) {
            s->tc &= !!(data & 64);
        }
    } else {
        bool before = transmitting(u) && (cr3(u) & 128);
        REG(u, off) = sm_rmw(REG(u, off), data, mask);
        if (!before && transmitting(u) && (cr3(u) & 128)) {
            sm_uart_drain(u);
        }
    }
    uart_irq(u);
}
