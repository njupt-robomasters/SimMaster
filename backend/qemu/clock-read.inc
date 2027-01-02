/* SPDX-License-Identifier: GPL-2.0-or-later */
/* Included after QEMU's TB unwind helper for the pinned arm-softmmu build.
 * MMIO only. No change to the instruction translator or TB chaining.
 * A normal I/O load rewinds the TB and re-executes the single load.
 * For a side-effect-free clock, observe the same instant without a rewind. */
#include "qemu/seqlock.h"
#include "sysemu/cpu-timers-internal.h"
#include "clock-read.h"
#include "profile.h"

/* TCG's generated code is append-only until tcg_region_reset_all() in
 * do_tb_flush(). A load at the same host return PC therefore has the same
 * instruction index within that generation. Cache the index alone, never
 * the TB, guest state, or clock. Only our single vCPU calls this accessor. */
static int sm_clock_remaining(uintptr_t ra)
{
    static struct {
        uintptr_t pc;
        unsigned generation;
        int remaining;
    } cache[64];
    unsigned slot = (ra >> 2) % ARRAY_SIZE(cache);
    unsigned generation = qatomic_read(&tb_ctx.tb_flush_count);
    if (cache[slot].pc == ra && cache[slot].generation == generation) {
        return cache[slot].remaining;
    }
    TranslationBlock *tb = tcg_tb_lookup(ra);
    uint64_t data[TARGET_INSN_START_WORDS];
    if (!tb || !(tb_cflags(tb) & CF_USE_ICOUNT)) {
        return -1;
    }
    int remaining = cpu_unwind_data_from_tb(tb, ra, data);
    sm_count(SM_UNWIND);
    cache[slot].pc = ra;
    cache[slot].generation = generation;
    cache[slot].remaining = remaining;
    return remaining;
}

int64_t sm_clock_ns(CPUState *cpu, uintptr_t ra)
{
    assert(cpu->cpu_index == 0);
    int remaining = sm_clock_remaining(ra);
    if (remaining < 1) {
        return -1;
    }
    /* Icount charges a complete TB at entry. 'remaining' includes the
     * current load, which is charged before its usual MMIO callback. */
    int64_t ran = cpu->icount_budget - cpu->icount_extra -
                  cpu->neg.icount_decr.u16.low - (remaining - 1);
    unsigned seq;
    int64_t now;
    do {
        seq = seqlock_read_begin(&timers_state.vm_clock_seqlock);
        int64_t n = qatomic_read_i64(&timers_state.qemu_icount) + ran;
        now = qatomic_read_i64(&timers_state.qemu_icount_bias) + icount_to_ns(n);
    } while (seqlock_read_retry(&timers_state.vm_clock_seqlock, seq));
    return now;
}
