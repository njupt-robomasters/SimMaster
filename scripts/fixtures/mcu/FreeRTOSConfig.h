#pragma once
#define configUSE_PREEMPTION 1
#define configUSE_IDLE_HOOK 1
#define configUSE_TICK_HOOK 0
#define configCPU_CLOCK_HZ CORE_HZ
#define configTICK_RATE_HZ 1000u
#define configMAX_PRIORITIES 6
#define configMINIMAL_STACK_SIZE 256
#define configMAX_TASK_NAME_LEN 12
#define configTICK_TYPE_WIDTH_IN_BITS TICK_TYPE_WIDTH_32_BITS
#define configSUPPORT_STATIC_ALLOCATION 1
#define configSUPPORT_DYNAMIC_ALLOCATION 0
#define configKERNEL_PROVIDED_STATIC_MEMORY 1
#define configUSE_TIMERS 0
#define configUSE_CO_ROUTINES 0
#define configMAX_SYSCALL_INTERRUPT_PRIORITY 0x50
#define configKERNEL_INTERRUPT_PRIORITY 0xF0
#define INCLUDE_vTaskDelay 1
#define vPortSVCHandler SVC_Handler
#define xPortPendSVHandler PendSV_Handler
/* The fixture's trace vectors count each entry before branching to the port. */
#define configCHECK_HANDLER_INSTALLATION 0
extern void fail_at(unsigned line);
#define configASSERT(condition) do { if (!(condition)) fail_at(__LINE__); } while (0)
