/* Real Cortex-M firmware used by verify-mcu-rtos. All progress is reported
 * through the same SRAM block read by the OpenOCD proxy on both backends. */
#include <stdint.h>
#define REG(address) (*(volatile uint32_t *)(address))
enum {
    MAGIC, TICKS, SVC_COUNT, PEND_COUNT, IDLE_COUNT, TASK_A, TASK_B, FPU_ERRORS,
    FIRST_CYCLES, LAST_CYCLES, MIN_DELTA, MAX_DELTA, A_CHECKS, B_CHECKS, FAULT, MPU_REGIONS,
    RESET_LOCK, OPEN_LOCK, CLOSED_LOCK, LOCKED_WRITE, GATED_DELTA, WRAPPED,
    PAUSED_DELTA, MPU_VALID, DEBUG_ID, FLASH_SIZE, UID, POLL_TICKS = UID + 3, POLL_JUMPS,
    RELOAD_CYCLES, REPORT_WORDS
};
__attribute__((section(".report"))) volatile uint32_t report[REPORT_WORDS];

void fail_at(unsigned line)
{
    report[FAULT] = line;
    for (;;) __asm volatile("wfi");
}

/* Handler entry saves r0-r3 in the architectural exception frame. Branch
 * directly to each port's own handler, preserving LR and the original stack. */
#define COUNT_INTERRUPT(name, offset, target) \
    __attribute__((naked)) void name(void) { \
        __asm volatile("ldr r0, =report\nldr r1,[r0,#" #offset "]\nadds r1,#1\n" \
                       "str r1,[r0,#" #offset "]\nb " #target); \
    }
COUNT_INTERRUPT(trace_svc, 8, SVC_Handler)
COUNT_INTERRUPT(trace_pendsv, 12, PendSV_Handler)

static void idle(void)
{
    report[IDLE_COUNT]++;
    __asm volatile("dsb\nwfi\nisb" ::: "memory");
}

static void systick_init(void)
{
    REG(0xE000E014) = CORE_HZ / 1000 - 1;
    REG(0xE000E018) = 0;
    REG(0xE000E010) = 7;
}

static void tick(void)
{
    uint32_t cycles = REG(DWT_BASE + 4);
    if (report[TICKS]) {
        uint32_t delta = cycles - report[LAST_CYCLES];
        if (delta < report[MIN_DELTA]) report[MIN_DELTA] = delta;
        if (delta > report[MAX_DELTA]) report[MAX_DELTA] = delta;
    } else {
        report[FIRST_CYCLES] = cycles;
    }
    report[LAST_CYCLES] = cycles;
    report[TICKS]++;
}

#if defined(TEST_FREERTOS)
#include "FreeRTOS.h"
#include "task.h"
extern void xPortSysTickHandler(void);
void SysTick_Handler(void) { tick(); xPortSysTickHandler(); }
void vApplicationIdleHook(void) { idle(); }
static void suspend(unsigned ticks) { vTaskDelay(ticks); }
#elif defined(TEST_RTTHREAD)
#include <rtthread.h>
#include <rthw.h>
void SVC_Handler(void) {}
void SysTick_Handler(void)
{
    rt_interrupt_enter();
    tick();
    rt_tick_increase();
    rt_interrupt_leave();
}
static void suspend(unsigned ticks) { rt_thread_delay(ticks); }
#else
static void check_active(unsigned vector)
{
    if ((REG(0xE000ED04) & 0x1ff) != vector) fail_at(__LINE__);
}
void SVC_Handler(void) { check_active(11); }
void PendSV_Handler(void) { check_active(14); }
void SysTick_Handler(void)
{
    check_active(15);
    tick();
    REG(0xE000ED04) = 1u << 28; /* PENDSVSET */
}

/* Read the counter and interrupt epoch as a pair, retrying across an ISR.
 * A second, independently anchored counter can wrap on the wrong side of
 * the tick and make an unsigned elapsed-time check finish immediately. */
static uint32_t timestamp(void)
{
    uint32_t ticks, pending, value, period;
    do {
        ticks = report[TICKS];
        period = REG(0xE000E014) + 1;
        value = REG(0xE000E018);
        pending = (REG(0xE000ED04) >> 26) & 1;
        if (pending) value = REG(0xE000E018);
    } while (ticks != report[TICKS]);
    return (ticks + pending + 1) * period - value;
}

static void probe_delay(void)
{
    /* Reprogram an already running SysTick, as when switching from the
     * boot oscillator to the application clock. */
    for (volatile unsigned i = 0; i < 256; i++) __asm volatile("nop");
    REG(0xE000E014) = CORE_HZ / 1000 - 1;
    REG(0xE000E018) = 0;
    uint32_t reload = REG(DWT_BASE + 4);
    while (!report[TICKS]) idle();
    report[RELOAD_CYCLES] = report[FIRST_CYCLES] - reload;
    uint32_t before = report[TICKS], start = timestamp(), previous = start;
    do {
        uint32_t now = timestamp();
        if (now - previous > CORE_HZ / 2000) report[POLL_JUMPS]++;
        previous = now;
    } while (previous - start < 8u * (CORE_HZ / 1000));
    report[POLL_TICKS] = report[TICKS] - before;
}

static void probe_idle_icsr(void)
{
    /* Pend and clear without taking the exception. The pending read must
     * never reuse the thread-mode value, even with interrupts masked. */
    __asm volatile("cpsid i" ::: "memory");
    if (REG(0xE000ED04) != (1u << 11)) fail_at(__LINE__);
    REG(0xE000ED04) = 1u << 28;
    if (!(REG(0xE000ED04) & (1u << 28))) fail_at(__LINE__);
    REG(0xE000ED04) = 1u << 27;
    if (REG(0xE000ED04) != (1u << 11)) fail_at(__LINE__);
    __asm volatile("cpsie i" ::: "memory");
}
#endif

#if defined(TEST_FREERTOS) || defined(TEST_RTTHREAD)
static void worker(void *arg)
{
    const unsigned id = (uintptr_t)arg;
    static const volatile float expected[2] = { 8.75f, -13.25f };
    for (;;) {
        register float value __asm("s16") = expected[id];
        __asm volatile("" : "+w"(value));
        report[TASK_A + id]++;
        suspend(id ? 5 : 2);
        /* s16 must survive task switches involving the other FP context. */
        __asm volatile("" : "+w"(value));
        if (value != expected[id]) report[FPU_ERRORS]++;
        report[A_CHECKS + id]++;
    }
}
#endif

static void busy(void)
{
    for (volatile unsigned n = 0; n < 65536; n++) __asm volatile("nop");
}

static void probe_registers(void)
{
    report[MPU_REGIONS] = (REG(0xE000ED90) >> 8) & 255;
    if (report[MPU_REGIONS]) {
        /* Exercise the highest MPU region and switch back without enabling enforcement. */
        REG(0xE000ED98) = report[MPU_REGIONS] - 1;
        REG(0xE000ED9C) = (uintptr_t)report;
        REG(0xE000EDA0) = (3u << 24) | (7u << 1) | 1;
        REG(0xE000ED98) = 0;
        REG(0xE000ED98) = report[MPU_REGIONS] - 1;
        report[MPU_VALID] = (REG(0xE000ED9C) & ~31u) == (uintptr_t)report &&
                            REG(0xE000EDA0) == ((3u << 24) | (7u << 1) | 1);
        REG(0xE000EDA0) = 0;
        REG(0xE000ED98) = 0;
    }
    report[DEBUG_ID] = REG(TEST_DBGMCU);
    report[FLASH_SIZE] = *(volatile uint16_t *)TEST_FLASH_SIZE;
    for (unsigned i = 0; i < 3; i++) report[UID + i] = REG(TEST_UID + i * 4);

    report[RESET_LOCK] = REG(DWT_BASE + 0xFB4);
    REG(DWT_BASE + 0xFB0) = 0xC5ACCE55; /* LAR unlock */
    report[OPEN_LOCK] = REG(DWT_BASE + 0xFB4);
    REG(DWT_BASE + 4) = 0x55AA;
    REG(DWT_BASE + 0xFB0) = 0;
    report[CLOSED_LOCK] = REG(DWT_BASE + 0xFB4);
    REG(DWT_BASE + 4) = 0xFFFF;
    report[LOCKED_WRITE] = REG(DWT_BASE + 4);
    REG(DWT_BASE + 0xFB0) = 0xC5ACCE55;
    REG(0xE000EDFC) &= ~(1u << 24); /* DEMCR.TRCENA */
    REG(DWT_BASE) |= 1;
    uint32_t start = REG(DWT_BASE + 4);
    busy();
    report[GATED_DELTA] = REG(DWT_BASE + 4) - start;

    REG(0xE000EDFC) |= 1u << 24;
    REG(DWT_BASE + 4) = UINT32_MAX - 16;
    busy();
    report[WRAPPED] = REG(DWT_BASE + 4);
    REG(DWT_BASE) &= ~1u;
    start = REG(DWT_BASE + 4);
    busy();
    report[PAUSED_DELTA] = REG(DWT_BASE + 4) - start;
    REG(DWT_BASE + 4) = 0;
    REG(DWT_BASE) |= 1;
}

int main(void)
{
    report[MAGIC] = 0x534D5254;
    report[MIN_DELTA] = UINT32_MAX;
    probe_registers();
#if defined(TEST_FREERTOS)
    static StaticTask_t tcb[2];
    static StackType_t stacks[2][512];
    for (unsigned id = 0; id < 2; id++) {
        if (!xTaskCreateStatic(worker, id ? "slow" : "fast", 512, (void *)id,
                               2 + id, stacks[id], &tcb[id])) fail_at(__LINE__);
    }
    vTaskStartScheduler();
    fail_at(__LINE__);
#elif defined(TEST_RTTHREAD)
    static struct rt_thread tcb[2];
    static uint64_t stacks[2][256];
    __asm volatile("svc #1");
    rt_hw_interrupt_disable();
    rt_system_timer_init();
    rt_system_scheduler_init();
    for (unsigned id = 0; id < 2; id++) {
        if (rt_thread_init(&tcb[id], id ? "slow" : "fast", worker, (void *)id,
                           stacks[id], sizeof(stacks[id]), 2 + id, 5) != RT_EOK ||
            rt_thread_startup(&tcb[id]) != RT_EOK) fail_at(__LINE__);
    }
    rt_system_timer_thread_init();
    rt_thread_idle_init();
    rt_thread_defunct_init();
    if (rt_thread_idle_sethook(idle) != RT_EOK) fail_at(__LINE__);
    systick_init();
    rt_system_scheduler_start();
    fail_at(__LINE__);
#else
    __asm volatile("svc #1");
    probe_idle_icsr();
    systick_init();
    probe_delay();
    for (;;) {
        volatile float operand = 2.5f;
        if (operand * 3.0f != 7.5f) report[FPU_ERRORS]++;
        report[A_CHECKS]++;
        idle();
    }
#endif
    return 0;
}
