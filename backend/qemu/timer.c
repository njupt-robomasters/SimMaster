/* SPDX-License-Identifier: GPL-2.0-or-later */
/* STM32 TIM. TIM_CNT follows the timer kernel clock, even when the update IRQ
 * is coalesced. There are no PWM edges, polling loops or per-quantum hooks. */
#include "timer.h"

enum {
    TIM_CR1 = 0x00, TIM_DIER = 0x0c, TIM_SR = 0x10, TIM_EGR = 0x14, TIM_CNT = 0x24,
    TIM_PSC = 0x28, TIM_ARR = 0x2c, TIM_CCR1 = 0x34, TIM_CCR4 = 0x40,
    TIM_CEN = 1, TIM_UDIS = 2, TIM_URS = 4, TIM_OPM = 8, TIM_DIR = 0x10, TIM_CMS = 0x60,
    TIM_ARPE = 0x80, TIM_UIE = 1, TIM_UIF = 1, TIM_UG = 1, MAX_UPDATE_HZ = 2000
};

typedef struct {
    QEMUTimer *event;
    uint32_t frequency, mask, reload, divider;
    uint64_t stamp, next_allowed;
    bool high_freq, warned, deferred;
} SmTimer;

/* Clock in raw timer input cycles. Using absolute deadlines avoids accumulating
 * rounding error when QEMU's icount scale differs from the APB timer clock. */
static uint64_t input_clock(SmTimer *t)
{
    return muldiv64(sm_now(), t->frequency / 1000, sm.tick_length);
}

static uint64_t deadline_ns(SmTimer *t, uint64_t target)
{
    uint64_t ns = muldiv64(target, sm.tick_length, t->frequency / 1000);
    if (muldiv64(ns, t->frequency / 1000, sm.tick_length) < target) {
        ns++;
    }
    return ns;
}

static void latch(SmDevice *d)
{
    SmTimer *t = d->state;
    t->reload = SM_REG(d, TIM_ARR);
    t->divider = SM_REG(d, TIM_PSC) + 1;
}

static uint64_t period(SmDevice *d)
{
    SmTimer *t = d->state;
    bool center = SM_REG(d, TIM_CR1) & TIM_CMS;
    return ((uint64_t)t->reload + !center) * t->divider;
}

static uint64_t distance(SmDevice *d)
{
    SmTimer *t = d->state;
    uint64_t count = SM_REG(d, TIM_CNT);
    bool center = SM_REG(d, TIM_CR1) & TIM_CMS;
    if (SM_REG(d, TIM_CR1) & TIM_DIR) {
        return MAX(count + !center, 1) * t->divider;
    }
    uint64_t end = count > t->reload ? t->mask : t->reload;
    return MAX(end - count + !center, 1) * t->divider;
}

static bool throttled(SmDevice *d)
{
    SmTimer *t = d->state;
    return !t->high_freq && (SM_REG(d, TIM_DIER) & TIM_UIE) &&
           !(SM_REG(d, TIM_CR1) & TIM_OPM) && period(d) * MAX_UPDATE_HZ < t->frequency;
}

static void update_irq(SmDevice *d)
{
    sm_irq(d, 0, SM_REG(d, TIM_DIER) & SM_REG(d, TIM_SR) & TIM_UIF);
}

/* CNT/SR reads between a wrap and its capped IRQ must not consume the
 * pending wrap. For example a polled 2.5 kHz counter wraps every 400 us
 * but should still deliver one update every 500 us, not every 800 us. */
static void raise_update(SmDevice *d, uint64_t now)
{
    SmTimer *t = d->state;
    bool limited = throttled(d);
    t->deferred = limited && now < t->next_allowed;
    if (t->deferred) {
        return;
    }
    SM_REG(d, TIM_SR) |= TIM_UIF;
    if (limited) {
        t->next_allowed = now + DIV_ROUND_UP(t->frequency, MAX_UPDATE_HZ);
    }
    update_irq(d);
}

/* Resolve any number of elapsed periods in O(1). The first update may
 * transfer buffered TIM_PSC/TIM_ARR. Only the new period applies to later edges. */
static void sync_counter(SmDevice *d)
{
    SmTimer *t = d->state;
    uint32_t *cr = &SM_REG(d, TIM_CR1);
    uint32_t *cnt = &SM_REG(d, TIM_CNT);
    if (!(*cr & TIM_CEN) || !t->reload) {
        return;
    }
    uint64_t now = input_clock(t);
    uint64_t elapsed = now - t->stamp;
    uint64_t first = distance(d);
    if (elapsed < first && t->deferred && now >= t->next_allowed) {
        raise_update(d, now);
    }
    if (elapsed >= first) {
        t->stamp += first;
        elapsed -= first;
        if (!(*cr & TIM_UDIS)) {
            latch(d);
            if (!(SM_REG(d, TIM_SR) & TIM_UIF)) {
                raise_update(d, now);
            }
            if (*cr & TIM_OPM) {
                *cr &= ~TIM_CEN;
            }
        }
        if (!t->reload || !(*cr & TIM_CEN)) {
            *cnt = *cr & TIM_DIR ? t->reload : 0;
            return;
        }
        uint64_t span = period(d);
        uint64_t extra = elapsed / span;
        t->stamp += extra * span;
        elapsed %= span;
        if ((*cr & TIM_CMS) && !(extra & 1)) {
            *cr ^= TIM_DIR;
        }
        *cnt = *cr & TIM_DIR ? t->reload : 0;
    }
    uint64_t steps = elapsed / t->divider;
    t->stamp += steps * t->divider;
    *cnt = (*cr & TIM_DIR ? *cnt - steps : *cnt + steps) & t->mask;
}

static void schedule(SmDevice *d)
{
    SmTimer *t = d->state;
    uint32_t cr = SM_REG(d, TIM_CR1);
    if (!(cr & TIM_CEN) || (cr & TIM_UDIS) || !(SM_REG(d, TIM_DIER) & TIM_UIE) || !t->reload) {
        timer_del(t->event);
        t->next_allowed = 0;
        t->deferred = false;
        return;
    }
    uint64_t target = t->stamp + distance(d);
    if (throttled(d)) {
        if (!t->warned) {
            warn_report("SimMaster %s: TIM update IRQ exceeds %u Hz, capped at %u Hz. "
                        "Add the timer to highFreqTimerWhitelist to allow its full rate.",
                        d->name, MAX_UPDATE_HZ, MAX_UPDATE_HZ);
            t->warned = true;
        }
        if (!t->next_allowed) {
            t->next_allowed = input_clock(t) + DIV_ROUND_UP(t->frequency, MAX_UPDATE_HZ);
        }
        target = t->deferred ? t->next_allowed : MAX(target, t->next_allowed);
    } else {
        t->next_allowed = 0;
        t->deferred = false;
    }
    /* A level-triggered pending update already holds the IRQ high. Re-arm
     * from the original phase after firmware acknowledges it. */
    if (SM_REG(d, TIM_SR) & TIM_UIF) {
        timer_del(t->event);
    } else {
        timer_mod(t->event, deadline_ns(t, target));
    }
}

static void expire(void *opaque)
{
    int64_t start = sm_stamp();
    SmDevice *d = opaque;
    sync_counter(d);
    schedule(d);
    sm_elapsed(SM_TIM, start);
}

void sm_timer_reset(SmDevice *d)
{
    SmTimer *t = d->state;
    if (!t) {
        d->state = t = g_new0(SmTimer, 1);
        unsigned width = sm_number(d, "width", 16);
        t->frequency = sm_number(d, "frequency", 0);
        if ((width != 16 && width != 32) || !t->frequency || t->frequency % 1000) {
            sm_fail("invalid TIM counter width or kernel frequency");
        }
        t->mask = width == 32 ? UINT32_MAX : UINT16_MAX;
        t->high_freq = qdict_get_try_bool(d->spec, "highFreq", false);
        t->event = timer_new_ns(QEMU_CLOCK_VIRTUAL, expire, d);
    }
    timer_del(t->event);
    t->stamp = t->next_allowed = 0;
    t->deferred = false;
    SM_REG(d, TIM_ARR) = t->mask;
    latch(d);
    update_irq(d);
}

uint32_t sm_timer_read(SmDevice *d, uint32_t offset)
{
    if (offset == TIM_CNT || offset == TIM_SR || offset == TIM_CR1) {
        sync_counter(d);
    }
    return SM_REG(d, offset);
}

void sm_timer_write(SmDevice *d, uint32_t offset, uint32_t data, uint32_t mask)
{
    SmTimer *t = d->state;
    uint32_t cr = SM_REG(d, TIM_CR1);
    uint32_t value = sm_rmw(SM_REG(d, offset), data, mask);
    if (offset >= TIM_CCR1 && offset <= TIM_CCR4) {
        SM_REG(d, offset) = value & t->mask;
        return;
    }
    sync_counter(d);
    switch (offset) {
    case TIM_CR1:
        if ((value ^ cr) & TIM_CEN) {
            t->stamp = input_clock(t);
        }
        SM_REG(d, TIM_CR1) = value;
        if (!(value & TIM_ARPE)) {
            t->reload = SM_REG(d, TIM_ARR);
        }
        break;
    case TIM_DIER:
        SM_REG(d, TIM_DIER) = value;
        break;
    case TIM_PSC:
        SM_REG(d, TIM_PSC) = value & UINT16_MAX;
        break;
    case TIM_ARR:
        SM_REG(d, TIM_ARR) = value & t->mask;
        if (!(cr & TIM_ARPE)) {
            if (!t->reload) {
                t->stamp = input_clock(t);
            }
            t->reload = SM_REG(d, TIM_ARR);
        }
        break;
    case TIM_SR:
        SM_REG(d, TIM_SR) &= (data | ~mask);
        break;
    case TIM_CNT:
        t->stamp = input_clock(t);
        SM_REG(d, TIM_CNT) = value & t->mask;
        break;
    case TIM_EGR:
        if ((data & mask) & TIM_UG) {
            if (!(cr & TIM_UDIS)) {
                latch(d);
                if (!(cr & TIM_URS)) {
                    SM_REG(d, TIM_SR) |= TIM_UIF;
                }
            }
            SM_REG(d, TIM_CNT) = (cr & (TIM_DIR | TIM_CMS)) == TIM_DIR ? t->reload : 0;
            t->stamp = input_clock(t);
        }
        break;
    default:
        SM_REG(d, offset) = value;
        return;
    }
    update_irq(d);
    schedule(d);
}
