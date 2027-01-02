/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"
#include "clock-read.h"
#include "qemu/main-loop.h"
#include "hw/arm/boot.h"
#include "hw/boards.h"
#include "hw/qdev-clock.h"
#include "hw/qdev-properties.h"
#include "qapi/qmp/qjson.h"
#include "exec/tb-flush.h"
#include "sysemu/reset.h"

SmBoard sm;
static const char *const kinds[] = {
    [SM_NVIC] = "nvic", [SM_DWT] = "dwt", [SM_RCC] = "rcc", [SM_PWR] = "pwr",
    [SM_BDMA] = "bdma", [SM_GPIO] = "gpio", [SM_SYSCFG] = "syscfg",
    [SM_EXTI] = "exti", [SM_TIMER] = "timer", [SM_SPI] = "spi", [SM_CAN] = "can",
    [SM_FDCAN] = "fdcan", [SM_DMA] = "dma", [SM_DMAMUX] = "dmamux", [SM_UART] = "uart",
    [SM_FLASH] = "flash", [SM_OCTOSPI] = "octospi", [SM_OTG] = "otg"
};

void sm_fail(const char *message)
{
    error_report("SimMaster: %s", message);
    exit(EXIT_FAILURE);
}

SmDevice *sm_lookup(const char *name)
{
    SM_FOR_EACH_DEVICE(d) {
        if (!g_ascii_strcasecmp(name, d->name)) {
            return d;
        }
    }
    return NULL;
}

SmDevice *sm_find(const char *name)
{
    SmDevice *d = sm_lookup(name);
    if (!d) {
        sm_fail("wire endpoint missing from board profile");
    }
    return d;
}

SmDevice *sm_device(SmKind kind)
{
    SM_FOR_EACH_DEVICE(d) {
        if (d->kind == kind) {
            return d;
        }
    }
    return NULL;
}

/* Some STM32 timers and EXTI inputs physically share an NVIC line. */
static struct {
    qemu_irq line;
    unsigned active;
} interrupts[240];

void sm_irq(SmDevice *dev, unsigned index, bool high)
{
    if (index >= dev->pin_count || !!(dev->active_irq & (1u << index)) == high) {
        return;
    }
    unsigned irq = dev->irq[index];
    dev->active_irq ^= 1u << index;
    if (unlikely(sm_profiling) && high) {
        ++dev->assertions;
    }
    if (high ? !interrupts[irq].active++ : !--interrupts[irq].active) {
        qemu_set_irq(interrupts[irq].line, high);
    }
}

static uint64_t reg_read(void *opaque, hwaddr address, unsigned size)
{
    SmDevice *dev = opaque;
    dev->width = size;
    dev->byte_off = address & 3;
    uint32_t offset = address & ~3u;
    int64_t start = sm_stamp();
    uint32_t value = sm_peripheral_read(dev, offset);
    if (unlikely(sm_profiling)) {
        ++dev->reads;
        sm_elapsed(SM_MMIO, start);
    }
    if (unlikely(sm.tracing)) {
        fprintf(stderr, "%08x R %s+%03x %08x\n", sm.arm->cpu->env.regs[15],
                dev->name, offset, value);
    }
    return value >> (8 * (address & 3));
}

static void reg_write(void *opaque, hwaddr address, uint64_t data, unsigned size)
{
    SmDevice *dev = opaque;
    dev->width = size;
    dev->byte_off = address & 3;
    uint32_t offset = address & ~3u;
    unsigned shift = 8 * dev->byte_off;
    uint32_t mask = MAKE_64BIT_MASK(shift, 8 * size);
    if (unlikely(sm.tracing)) {
        fprintf(stderr, "%08x W %s+%03x %08x\n", sm.arm->cpu->env.regs[15],
                dev->name, offset, (uint32_t)data);
    }
    int64_t start = sm_stamp();
    sm_peripheral_write(dev, offset, (uint32_t)data << shift, mask);
    if (unlikely(sm_profiling)) {
        ++dev->writes;
        sm_elapsed(SM_MMIO, start);
    }
}

static const MemoryRegionOps sm_ops = {
    .read = reg_read,
    .write = reg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
    .impl = { .min_access_size = 1, .max_access_size = 4 },
};

/* The ARMv7-M System Control Space has fixed, banked register addresses.
 * Never elide a user-mode fault or a side effect such as COUNTFLAG clear.
 * Both ICSR and the timer value are evaluated by QEMU's own device code. */
static bool system_read(hwaddr addr, MemTxAttrs attrs, CPUState *cpu,
                        uintptr_t ra, uint32_t *value)
{
    if (!sm.arm || attrs.user || attrs.secure) {
        return false;
    }
    switch (addr) {
    case 0xe000e014: { /* SysTick reload */
        BQL_LOCK_GUARD();
        *value = ptimer_get_limit(sm.arm->systick[M_REG_NS].ptimer);
        sm_count(SM_RELOAD);
        return true;
    }
    case 0xe000e018: { /* SysTick current */
        int64_t now = sm_clock_ns(cpu, ra);
        if (now < 0) {
            return false;
        }
        BQL_LOCK_GUARD();
        *value = ptimer_get_count_at(sm.arm->systick[M_REG_NS].ptimer, now);
        sm_count(SM_COUNTER);
        return true;
    }
    case 0xe000ed04: { /* SCB Interrupt Control and State */
        BQL_LOCK_GUARD();
        MemoryRegion *nvic = &sm.arm->nvic.sysregmem;
        uint64_t val;
        if (nvic->ops->read_with_attrs(nvic->opaque, 0xd04, &val, 4, attrs)
            != MEMTX_OK) {
            return false;
        }
        *value = val;
        sm_count(SM_ICSR);
        return true;
    }
    default:
        return false;
    }
}

/* The TLB has already checked access rights, watchpoints and alignment.
 * Only state with no read side effects can be sampled inside a translated
 * block. Use the resolved region and retain the same BQL and bus callback.
 * DMA, interrupts and debugger writes therefore stay ordered with the read. */
bool sm_port_read(MemoryRegion *mr, hwaddr addr, MemTxAttrs attrs, CPUState *cpu,
                  uintptr_t ra, uint32_t *value)
{
    if ((addr & 3) || unlikely(sm.tracing)) {
        return false;
    }
    if (mr->ops != &sm_ops) {
        return system_read(addr, attrs, cpu, ra, value);
    }
    SmDevice *d = mr->opaque;
    hwaddr off = addr - d->base;
    if (off > d->size - 4) {
        return false;
    }
    switch (d->kind) {
    case SM_CAN: case SM_FDCAN: case SM_SPI:
    case SM_DMA: case SM_BDMA: case SM_DMAMUX: case SM_GPIO:
        break;
    default:
        return false;
    }
    BQL_LOCK_GUARD();
    if (d->kind == SM_SPI && !sm_spi_read_is_pure(d, off)) {
        return false;
    }
    *value = reg_read(d, off, 4);
    return true;
}

void sm_reset_devices(void)
{
    SM_FOR_EACH_DEVICE(d) {
        while (d->active_irq) {
            sm_irq(d, ctz32(d->active_irq), false);
        }
        memset(d->reg, 0, d->size);
        memset(d->dma, 0, sizeof(d->dma));
        sm_peripheral_reset(d);
    }
    sm_can_clear();
    sm.overflows = 0;
}

static void board_reset(void *opaque)
{
    sm_reset_devices();
    if (sm.vector) {
        CPUARMState *env = &sm.arm->cpu->env;
        uint8_t *v = sm.flash_data + (sm.vector - sm.flash_base);
        env->v7m.vecbase[M_REG_NS] = sm.vector;
        env->regs[13] = ldl_le_p(v);
        env->regs[15] = ldl_le_p(v + 4) & ~1u;
        env->thumb = 1;
    }
}

void sm_boot(void)
{
    tb_flush(first_cpu);
    cpu_reset(first_cpu);
    device_cold_reset(DEVICE(&sm.arm->nvic));
    device_cold_reset(DEVICE(&sm.arm->systick[M_REG_NS]));
    board_reset(NULL);
}

static void parse_devices(void)
{
    QList *items = qdict_get_qlist(sm.profile, "peripherals");
    const QListEntry *e;
    sm.devices = g_new0(SmDevice, qlist_size(items));
    QLIST_FOREACH_ENTRY(items, e) {
        QDict *spec = qobject_to(QDict, qlist_entry_obj(e));
        if (!qdict_get_try_bool(spec, "enabled", true)) {
            continue;
        }
        SmDevice *d = &sm.devices[sm.device_count++];
        d->spec = spec;
        d->name = qdict_get_str(spec, "name");
        d->base = qdict_get_int(spec, "base");
        d->size = qdict_get_int(spec, "size");
        d->rev = sm_number(d, "revision", 1);
        const char *kind = qdict_get_str(spec, "kind");
        unsigned k;
        for (k = 0; k < ARRAY_SIZE(kinds); ++k) {
            if (!strcmp(kind, kinds[k])) {
                break;
            }
        }
        if (k == ARRAY_SIZE(kinds) || d->size < 4 || d->size > MiB ||
            d->size % 4 || d->base > UINT_MAX - (d->size - 1)) {
            sm_fail("unsupported peripheral descriptor");
        }
        d->kind = k;
        d->reg = g_malloc0(d->size);
        if (k == SM_OTG) {
            sm.otg = d;
        }
    }
}

static void map_peripherals(MachineState *machine)
{
    SM_FOR_EACH_DEVICE(d) {
        if (d->kind == SM_NVIC) {
            continue;
        }
        const QListEntry *e;
        QLIST_FOREACH_ENTRY(qdict_get_qlist(d->spec, "irq"), e) {
            unsigned irq = qnum_get_uint(qobject_to(QNum, qlist_entry_obj(e)));
            if (irq >= ARRAY_SIZE(interrupts) || d->pin_count == ARRAY_SIZE(d->irq)) {
                sm_fail("IRQ out of range");
            }
            d->irq[d->pin_count++] = irq;
            interrupts[irq].line = qdev_get_gpio_in(DEVICE(sm.arm), irq);
        }
        if (d->kind == SM_DWT) {
            sm_dwt_map(d, OBJECT(machine));
        } else {
            memory_region_init_io(&d->mr, OBJECT(machine), &sm_ops, d, d->name, d->size);
            memory_region_add_subregion(get_system_memory(), d->base, &d->mr);
        }
    }
}

static void map_memory(MachineState *machine)
{
    const QListEntry *e;
    bool has_zero = false;
    uint32_t uid = qdict_get_int(sm.profile, "uidAddress");
    uint32_t capacity = qdict_get_int(sm.profile, "flashSizeAddress");
    uint8_t *uid_data = NULL, *capacity_data = NULL;
    QLIST_FOREACH_ENTRY(qdict_get_qlist(sm.profile, "memory"), e) {
        QDict *entry = qobject_to(QDict, qlist_entry_obj(e));
        const char *name = qdict_get_str(entry, "name");
        uint32_t base = qdict_get_int(entry, "base");
        uint32_t size = qdict_get_int(entry, "size");
        if (!size || size > 64 * MiB || base > UINT_MAX - (size - 1)) {
            sm_fail("invalid RAM range");
        }
        MemoryRegion *mr = g_new0(MemoryRegion, 1);
        if (!strcmp(name, "flash")) {
            sm_flash_map(mr, name, size);
        } else {
            memory_region_init_ram(mr, NULL, name, size, &error_fatal);
        }
        uint8_t *data = memory_region_get_ram_ptr(mr);
        if (size >= 12 && uid - base <= size - 12) {
            uid_data = data + (uid - base);
        }
        if (size >= 2 && capacity - base <= size - 2) {
            capacity_data = data + (capacity - base);
        }
        if (qdict_get_try_bool(entry, "readOnly", false)) {
            memory_region_set_readonly(mr, true);
        }
        has_zero |= base == 0;
        if (!strcmp(name, "dbgmcu")) {
            stl_le_p(data, qdict_get_int(sm.profile, "debugId"));
        } else if (!strcmp(name, "flash")) {
            sm.flash = mr;
            sm.flash_data = data;
            sm.flash_base = base;
            sm.flash_size = size;
        } else if (!strcmp(name, "canMessageRAM")) {
            sm.mram = mr;
            sm.mram_base = base;
            sm.mram_data = data;
            sm.mram_size = size;
        }
        if ((base >> 20) == 0xe00) {
            memory_region_add_subregion_overlap(&sm.arm->container, base, mr, 1);
        } else {
            memory_region_add_subregion(get_system_memory(), base, mr);
        }
    }
    if (!sm.flash) {
        sm_fail("board has no flash");
    }
    if (!has_zero) {
        MemoryRegion *alias = g_new0(MemoryRegion, 1);
        memory_region_init_alias(alias, OBJECT(machine), "boot", sm.flash, 0, sm.flash_size);
        memory_region_add_subregion(get_system_memory(), 0, alias);
    }
    QList *words = qdict_get_qlist(sm.profile, "uid");
    if (!uid_data || !capacity_data || qlist_size(words) != 3) {
        sm_fail("invalid UID or flash capacity location");
    }
    QLIST_FOREACH_ENTRY(words, e) {
        stl_le_p(uid_data, qnum_get_uint(qobject_to(QNum, qlist_entry_obj(e))));
        uid_data += 4;
    }
    stw_le_p(capacity_data, sm.flash_size / 1024);
}

static void init_arm(MachineState *machine)
{
    DeviceState *cpu = qdev_new(TYPE_ARMV7M);
    sm.arm = ARMV7M(cpu);
    object_property_add_child(OBJECT(machine), "mcu", OBJECT(cpu));
    g_autofree char *type = g_strconcat(qdict_get_str(sm.profile, "cpuType"),
                                        "-arm-cpu", NULL);
    qdev_prop_set_string(cpu, "cpu-type", type);
    if (!sm_device(SM_NVIC)) {
        sm_fail("NVIC is required by the Cortex-M CPU");
    }
    qdev_prop_set_bit(cpu, "vfp", true);
    qdev_prop_set_uint32(cpu, "num-irq", ARRAY_SIZE(interrupts));
    qdev_prop_set_uint8(cpu, "num-prio-bits", ctpop32(sm_number(sm_device(SM_NVIC), "priorityMask", 240)));
    qdev_prop_set_bit(cpu, "enable-bitband", qdict_get_bool(sm.profile, "bitband"));
    if (qdict_haskey(sm.profile, "mpuRegions")) {
        qdev_prop_set_uint32(cpu, "mpu-ns-regions", qdict_get_int(sm.profile, "mpuRegions"));
    }
    Clock *clk = clock_new(OBJECT(machine), "cpuclk");
    Clock *ref = clock_new(OBJECT(machine), "refclk");
    clock_set_hz(clk, ((uint64_t)sm.frequency * 125) / sm.mips);
    clock_set_mul_div(ref, 8, 1);
    clock_set_source(ref, clk);
    qdev_connect_clock_in(cpu, "cpuclk", clk);
    qdev_connect_clock_in(cpu, "refclk", ref);
    object_property_set_link(OBJECT(cpu), "memory", OBJECT(get_system_memory()), &error_fatal);
    sysbus_realize_and_unref(SYS_BUS_DEVICE(cpu), &error_fatal);
    sm.arm->cpu->midr = qdict_get_int(sm.profile, "cpuId");
}

static void sm_init(MachineState *machine)
{
    g_autofree char *json = NULL;
    const char *path = g_getenv("SIMMASTER_BOARD");
    if (!path || !g_file_get_contents(path, &json, NULL, NULL)) {
        sm_fail("SIMMASTER_BOARD must name a readable board profile");
    }
    sm.profile = qobject_to(QDict, qobject_from_json(json, &error_fatal));
    sm.profile_json = g_steal_pointer(&json);
    if (!sm.profile || !sm.port || sm.port > UINT16_MAX ||
        !icount_enabled() || icount_to_ns(1) != 8) {
        sm_fail("expected loopback port and -icount shift=3,sleep=off");
    }
    sm.platform = qdict_get_str(sm.profile, "platform");
    sm.frequency = qdict_get_int(sm.profile, "frequency");
    sm.tracing = g_getenv("SIMMASTER_QEMU_TRACE") != NULL;
    if (!sm.mips) {
        sm.mips = qdict_get_int(sm.profile, "defaultMips");
    }
    if (!sm.mips || sm.mips > 10000) {
        sm_fail("invalid instruction budget");
    }
    sm.tick_length = sm.mips * 8000;
    sm_profile_init();
    parse_devices();
    init_arm(machine);
    map_memory(machine);
    map_peripherals(machine);
    armv7m_load_kernel(sm.arm->cpu, NULL, 0, sm.flash_size);
    qemu_register_reset(board_reset, NULL);
    sm_wire_start();
}

static void sm_class_init(MachineClass *mc)
{
    mc->desc = "SimMaster STM32 HIL (Cortex-M)";
    mc->init = sm_init;
    mc->ignore_memory_transaction_failures = true;
    mc->default_ram_size = 0;
    object_class_property_add_uint32_ptr(OBJECT_CLASS(mc), "port", &sm.port, OBJ_PROP_FLAG_READWRITE);
    object_class_property_add_uint32_ptr(OBJECT_CLASS(mc), "mips", &sm.mips, OBJ_PROP_FLAG_READWRITE);
    object_class_property_add_uint32_ptr(OBJECT_CLASS(mc), "can-sync", &sm.can_sync, OBJ_PROP_FLAG_READWRITE);
}

DEFINE_MACHINE("simmaster-stm32", sm_class_init)
