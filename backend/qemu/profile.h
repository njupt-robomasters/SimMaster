/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_PROFILE_H
#define SIMMASTER_PROFILE_H

#include "qemu/timer.h"

/* The poll clock runs on the main thread (under the BQL when sampled).
 * The TCG clock runs on the vCPU. A Wire fence is a quiescent point for
 * both. These are overlapping wall-clock observations, not additive CPU. */
typedef enum {
    SM_POLL, SM_WAIT_INPUT, SM_RECV, SM_SEND, SM_FD, SM_PAUSE, SM_RESUME,
    SM_EXEC, SM_IDLE, SM_HLT, SM_RX, SM_TIM, SM_MMIO, SM_REWIND,
    SM_DWT_FAST, SM_DWT_SLOW, SM_RELOAD, SM_COUNTER, SM_ICSR, SM_WAKE,
    SM_UNWIND, SM_METRICS
} SmMetric;

typedef struct {
    uint64_t calls, ns;
} SmCost;

extern bool sm_profiling;
extern SmCost sm_cost[SM_METRICS];
extern int64_t sm_resume_stamp;

static inline int64_t sm_stamp(void)
{
    return unlikely(sm_profiling) ? get_clock() : 0;
}

static inline void sm_elapsed(SmMetric index, int64_t start)
{
    if (unlikely(start)) {
        sm_cost[index].ns += get_clock() - start;
        ++sm_cost[index].calls;
    }
}

static inline void sm_count(SmMetric index)
{
    if (unlikely(sm_profiling)) {
        ++sm_cost[index].calls;
    }
}

void sm_profile_init(void);
void sm_profile_report(void);
#endif
