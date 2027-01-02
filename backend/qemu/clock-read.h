/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SM_CLOCK_READ_H
#define SM_CLOCK_READ_H

int64_t sm_clock_ns(CPUState *cpu, uintptr_t ra);
bool sm_dwt_mmio(CPUState *cpu, hwaddr addr, uintptr_t ra, uint32_t *value);
bool sm_port_read(MemoryRegion *mr, hwaddr addr, MemTxAttrs attrs, CPUState *cpu,
                  uintptr_t ra, uint32_t *value);

#endif
