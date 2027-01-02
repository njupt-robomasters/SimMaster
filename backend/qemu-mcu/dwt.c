/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"
#include "clock-read.h"

/* DEMCR is in the private NVIC page. Overlay just its four bytes. No
 * periodic counter update or guest-instruction hook is needed. */
#define TRCENA (1u << 24)
#define CYCCNTENA 1u
#define DWT_LOCK 0xfb4
static struct {
    MemoryRegion demcr_mr;
    hwaddr counter;
    uint32_t demcr, base;
    int64_t epoch;
    bool running, equal_rates;
} dwt = { .counter = UINT64_MAX };

static inline uint32_t cycles_at(int64_t now)
{
    if (unlikely(!dwt.running)) {
        return dwt.base;
    }
    uint64_t elapsed = now - dwt.epoch;
    return dwt.base + (dwt.equal_rates ? elapsed >> 3 :
        muldiv64(elapsed, sm.frequency / 1000, sm.tick_length));
}

/* Only a naturally aligned, side-effect-free counter read can stay in a TB.
 * Debugger accesses, single steps and unrelated MMIO take QEMU's usual path. */
bool sm_dwt_mmio(CPUState *cpu, hwaddr addr, uintptr_t ra, uint32_t *value)
{
    if (addr != dwt.counter || !ra || cpu->neg.can_do_io ||
        cpu->singlestep_enabled || sm.tracing) {
        return false;
    }
    int64_t now = sm_clock_ns(cpu, ra);
    if (now < 0) {
        return false;
    }
    *value = cycles_at(now);
    sm_count(SM_DWT_FAST);
    return true;
}

static void restart(SmDevice *d, uint32_t value)
{
    dwt.epoch = icount_get();
    dwt.running = (dwt.demcr & TRCENA) && (SM_REG(d, 0) & CYCCNTENA);
    dwt.base = value;
}

static uint64_t demcr_read(void *opaque, hwaddr offset, unsigned size)
{
    MemoryRegion *nvic = &sm.arm->nvic.sysregmem;
    uint64_t val = 0;
    if (nvic->ops && nvic->ops->read_with_attrs &&
        nvic->ops->read_with_attrs(nvic->opaque, 0xdfc + offset, &val, size,
                                   MEMTXATTRS_UNSPECIFIED) == MEMTX_OK) {
        return (val & ~TRCENA) | (dwt.demcr & TRCENA);
    }
    return dwt.demcr;
}

static void demcr_write(void *opaque, hwaddr offset, uint64_t data, unsigned size)
{
    MemoryRegion *nvic = &sm.arm->nvic.sysregmem;
    if (nvic->ops && nvic->ops->write_with_attrs) {
        nvic->ops->write_with_attrs(nvic->opaque, 0xdfc + offset, data, size,
                                    MEMTXATTRS_UNSPECIFIED);
    }
    dwt.demcr = (uint32_t)data;
    restart(opaque, cycles_at(icount_get()));
}

static uint64_t dwt_read(void *opaque, hwaddr offset, unsigned size)
{
    SmDevice *d = opaque;
    if (offset == 4) {
        sm_count(SM_DWT_SLOW);
    }
    return likely(offset == 4) ? cycles_at(icount_get()) : SM_REG(d, offset);
}

static void dwt_write(void *opaque, hwaddr offset, uint64_t value, unsigned size)
{
    SmDevice *d = opaque;
    if (offset == 0xfb0) {
        if (SM_REG(d, DWT_LOCK) & 1) {
            SM_REG(d, DWT_LOCK) = value == 0xc5acce55 ? 1 : 3;
        }
    } else if (!(SM_REG(d, DWT_LOCK) & 2)) {
        if (offset == 0) {
            SM_REG(d, 0) = (value & 0x0fffffff) | 0x40000000;
            restart(d, cycles_at(icount_get()));
        } else if (offset == 4) {
            restart(d, value);
        } else if (offset != DWT_LOCK) {
            SM_REG(d, offset) = value;
        }
    }
}

static const MemoryRegionOps dwt_ops = {
    .read = dwt_read,
    .write = dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 }
};

static const MemoryRegionOps demcr_ops = {
    .read = demcr_read,
    .write = demcr_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 }
};

void sm_dwt_map(SmDevice *d, Object *owner)
{
    if (d->size < DWT_LOCK + 4) {
        sm_fail("invalid DWT size");
    }
    dwt.counter = d->base + 4;
    uint32_t demcr = sm_device(SM_NVIC)->base + 0xdfc;
    memory_region_init_io(&d->mr, owner, &dwt_ops, d, d->name, d->size);
    memory_region_init_io(&dwt.demcr_mr, owner, &demcr_ops, d, "DEMCR", 4);
    memory_region_add_subregion_overlap(&sm.arm->container, d->base, &d->mr, 1);
    memory_region_add_subregion_overlap(&sm.arm->container, demcr, &dwt.demcr_mr, 2);
}

void sm_dwt_reset(SmDevice *d)
{
    SM_REG(d, 0) = 0x40000000;
    SM_REG(d, DWT_LOCK) = qdict_get_try_bool(d->spec, "lockAccess", false) ? 3 : 0;
    dwt.equal_rates = sm.frequency == sm.mips * 1000000ull;
    dwt.demcr = 0;
    restart(d, 0);
}
