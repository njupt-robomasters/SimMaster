/* A freestanding STM32 diagnostic. One shared IRQ handler can serve several
 * timers. SysTick captures the counters after 200 nominal milliseconds. */
#include <stdint.h>

__attribute__((section(".report"))) volatile uint32_t report[64];

typedef struct {
    volatile uint32_t *base;
    unsigned psc, arr, irq;
} Tim;
#define REG(t, offset) ((t)->base[(offset) / 4])
#define MMIO(address) (*(volatile uint32_t *)(address))
static void service(unsigned n);
#include "timer-vector-table.h"
#define COUNT (sizeof(timers) / sizeof(timers[0]))

static void service(unsigned n)
{
    /* Read a capped timer from another ISR before its deferred update. */
    (void)REG(&timers[POLLED_INDEX], 0x24);
    const Tim *t = &timers[n];
    if (REG(t, 0x10) & 1) {
        REG(t, 0x10) = ~1u;
        report[8 + n]++;
    }
}

void SysTick_Handler(void)
{
    if (++report[0] != 200) return;
    MMIO(0xe000e010) = 0;
    __asm volatile("cpsid i" ::: "memory");
    for (unsigned i = 0; i < COUNT; i++) REG(&timers[i], 0) = 0;
    const Tim *pwm = &timers[PWM_INDEX];
    report[1] = REG(pwm, 0x24);
    report[2] = REG(pwm, 0x28);
    report[3] = REG(pwm, 0x2c);
    report[4] = REG(pwm, 0x20);
    report[5] = REG(pwm, 0x34) + REG(pwm, 0x38) + REG(pwm, 0x3c) + REG(pwm, 0x40);

    static const uint16_t data[] = { 7, 38, 38, 7, 0 };
    volatile uint32_t *dma = (volatile uint32_t *)DMA_BASE;
    dma[4] = 0;
    dma[5] = sizeof(data) / sizeof(data[0]);
    dma[6] = (uintptr_t)&REG(pwm, 0x34);
    dma[7] = (uintptr_t)data;
    dma[4] = (1u << 13) | (1u << 11) | (1u << 10) | (1u << 6) | 1;
    REG(pwm, 0x0c) = 1u << 9; /* CC1DE */
    REG(pwm, 0) = 1;
    report[6] = dma[0] & (1u << 5); /* TCIF0 */
    report[7] = 0x54494d;
    for (;;) __asm volatile("wfi");
}

int main(void)
{
    const Tim *pwm = &timers[PWM_INDEX];
    REG(pwm, 0x20) = 0x1111;
    for (unsigned i = 0; i < 4; i++) REG(pwm, 0x34 + i * 4) = 100 + i;
    for (unsigned i = 0; i < COUNT; i++) {
        const Tim *t = &timers[i];
        REG(t, 0x28) = t->psc;
        REG(t, 0x2c) = t->arr;
        REG(t, 0x14) = 1;
        REG(t, 0x10) = 0;
        REG(t, 0x0c) = i != PWM_INDEX;
        MMIO(0xe000e100 + (t->irq / 32) * 4) = 1u << (t->irq % 32);
    }
    MMIO(0xe000e014) = CORE_HZ / 1000 - 1;
    MMIO(0xe000e018) = 0;
    for (unsigned i = 0; i < COUNT; i++) REG(&timers[i], 0) = 1;
    MMIO(0xe000e010) = 7;
    for (;;) __asm volatile("wfi");
}
