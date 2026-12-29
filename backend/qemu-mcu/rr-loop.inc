/* SPDX-License-Identifier: GPL-2.0-or-later */
/* Included in QEMU's single-threaded TCG loop for the pinned arm-softmmu
 * build. Instrument whole execution slices, never individual guest TBs. */
#include "sm.h"

static inline int sm_tcg_exec(CPUState *cpu)
{
    int64_t start = sm_stamp();
    int result = tcg_cpu_exec(cpu);
    sm_elapsed(SM_EXEC, start);
    if (result == EXCP_HLT) {
        sm_count(SM_HLT);
    }
    return result;
}

/* In icount sleep=off the clock jumps straight to the next hardware event.
 * Stock RR asks the I/O thread to perform that jump, then waits to be kicked
 * back to run the callbacks. On this single CPU the BQL is already held and
 * the timers run on this very thread. Keep QEMU's own warp and timer order.
 * An AIO-only deadline, debug stop, or a long run of non-waking events falls
 * back to the ordinary host loop, which must remain responsive to SWD. */
static inline bool sm_rr_warp(void)
{
    if (!sm.running || !first_cpu->halted || !runstate_is_running() ||
        first_cpu->singlestep_enabled || replay_mode != REPLAY_MODE_NONE) {
        return false;
    }
    for (unsigned i = 0; i < 32; ++i) {
        int64_t start = sm_stamp();
        icount_start_warp_timer();
        sm_elapsed(SM_IDLE, start);
        if (!qemu_clock_run_timers(QEMU_CLOCK_VIRTUAL)) {
            return false;
        }
        if (!sm.running || !all_cpu_threads_idle()) {
            return true;
        }
    }
    return false;
}

static inline void sm_rr_wait(void)
{
    int64_t start = 0;
    /* While paused at Wire there is no warp to start. The input socket or
     * a real debugger action will wake the main loop independently. */
    if (icount_enabled() && !sm.gated && all_cpu_threads_idle() && !sm_rr_warp()) {
        if (unlikely(sm_profiling) && first_cpu->halted && runstate_is_running()) {
            start = get_clock();
        }
        qemu_notify_event();
    }
    rr_wait_io_event();
    sm_elapsed(SM_IDLE, start);
    if (unlikely(sm_resume_stamp)) {
        sm_elapsed(SM_WAKE, sm_resume_stamp);
        sm_resume_stamp = 0;
    }
}
