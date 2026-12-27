/* Cortex-M fixture startup. The linker reserves the first 256 RAM bytes for SWD
 * observations. These addresses never appear in the firmware source. */
#include <stdint.h>
#define MMIO(address) (*(volatile uint32_t *)(address))
extern uint32_t _stack, _sdata, _edata, _sidata, _sbss, _ebss;
extern int main(void);
typedef void (*handler)(void);

void Default_Handler(void)
{
    for (;;) __asm volatile("wfi");
}

void Reset_Handler(void);
#define WEAK(name) void name(void) __attribute__((weak, alias("Default_Handler")));
WEAK(HardFault_Handler)
WEAK(SVC_Handler)
WEAK(PendSV_Handler)
WEAK(SysTick_Handler)
#ifndef VECTOR_SVC
#define VECTOR_SVC SVC_Handler
#endif
#ifndef VECTOR_PENDSV
#define VECTOR_PENDSV PendSV_Handler
#endif
extern void VECTOR_SVC(void);
extern void VECTOR_PENDSV(void);
#define IRQ(n) WEAK(IRQ##n##_Handler)
#include "irq-vectors.h"
#undef IRQ

__attribute__((used, section(".vectors")))
const handler vectors[256] = {
    (handler)&_stack, Reset_Handler, Default_Handler, HardFault_Handler,
    Default_Handler, Default_Handler, Default_Handler, 0, 0, 0, 0,
    VECTOR_SVC, Default_Handler, 0, VECTOR_PENDSV, SysTick_Handler,
#define IRQ(n) IRQ##n##_Handler,
#include "irq-vectors.h"
#undef IRQ
};

void Reset_Handler(void)
{
    MMIO(0xE000ED08) = (uintptr_t)vectors;  /* VTOR */
    MMIO(0xE000ED88) |= 0xFu << 20;        /* CPACR CP10 + CP11 */
    __asm volatile("dsb\nisb" ::: "memory");
    uint32_t *src = &_sidata;
    for (uint32_t *dst = &_sdata; dst < &_edata;) *dst++ = *src++;
    for (uint32_t *dst = &_sbss; dst < &_ebss;) *dst++ = 0;
#if TEST_RCC_REVISION == 2
    /* RCC v2 resets SysTick to HSI. Configure an 8 MHz PLL reference
     * from HSI64 and select PLL1P at the declared core frequency. */
    MMIO(TEST_RCC_BASE + 0x28) = 8u << 4;
    MMIO(TEST_RCC_BASE + 0x2C) = (1u << 16) | (3u << 2);
    MMIO(TEST_RCC_BASE + 0x30) = (CORE_HZ / 8000000u) - 1;
    MMIO(TEST_RCC_BASE) |= 1u << 24;
    while (!(MMIO(TEST_RCC_BASE) & (1u << 25))) {}
    MMIO(TEST_RCC_BASE + 0x10) = 3;
    while ((MMIO(TEST_RCC_BASE + 0x10) & 0x38) != 0x18) {}
#endif
    main();
    Default_Handler();
}
