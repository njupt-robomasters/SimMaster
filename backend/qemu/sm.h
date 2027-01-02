/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_STM32_H
#define SIMMASTER_STM32_H

#include "qemu/osdep.h"
#include "qemu/error-report.h"
#include "qemu/timer.h"
#include "qemu/units.h"
#include "qapi/error.h"
#include "qapi/qmp/qdict.h"
#include "qapi/qmp/qlist.h"
#include "qapi/qmp/qnum.h"
#include "hw/arm/armv7m.h"
#include "hw/irq.h"
#include "exec/address-spaces.h"
#include "sysemu/cpu-timers.h"
#include "sysemu/runstate.h"
#include "target/arm/cpu.h"
#include "profile.h"

#define SM_MAX_PORTS 16
#define SM_MAX_SECTORS 32
#define SM_REG(dev, offset) ((dev)->reg[(offset) / 4])
#define SM_FOR_EACH_DEVICE(d) \
    for (SmDevice *d = sm.devices; d < sm.devices + sm.device_count; ++d)

typedef enum {
    SM_NVIC, SM_DWT, SM_RCC, SM_PWR, SM_GPIO, SM_SYSCFG,
    SM_EXTI, SM_TIMER, SM_SPI, SM_CAN, SM_FDCAN, SM_DMA, SM_BDMA, SM_DMAMUX, SM_UART,
    SM_FLASH, SM_OCTOSPI, SM_OTG
} SmKind;

typedef struct SmDma SmDma;
typedef struct SmDevice {
    SmKind kind;
    unsigned width, byte_off, rev, base, size, io_index, pin_count;
    const char *name;
    QDict *spec;
    uint8_t irq[32];
    uint32_t active_irq;
    unsigned reads, writes, assertions;
    MemoryRegion mr;
    uint32_t *reg;
    SmDma *dma[2]; /* RX, TX */
    void *state;
} SmDevice;

typedef struct {
    QDict *profile;
    char *profile_json;
    const char *platform;
    uint32_t port, mips, frequency, can_sync;
    ARMv7MState *arm;
    SmDevice *devices;
    unsigned device_count;
    MemoryRegion *flash, *mram;
    uint32_t flash_base, vector, mram_base;
    uint8_t *flash_data, *mram_data;
    uint32_t flash_size, mram_size;
    bool user_firmware, held, running, gated, tracing;
    char *store, *factory;
    int64_t tick, tick_start, tick_length;
    uint32_t overflows;
    uint8_t imu[12];
    SmDevice *can[SM_MAX_PORTS], *uart[SM_MAX_PORTS], *otg;
    unsigned ncans, nuarts, ncdc;
    uint8_t bus[SM_MAX_PORTS], ep[SM_MAX_PORTS];
} SmBoard;

/* Each process owns exactly one CPU, one virtual clock, one SWD target. */
extern SmBoard sm;
G_NORETURN void sm_fail(const char *message);
SmDevice *sm_lookup(const char *name);
SmDevice *sm_find(const char *name);
SmDevice *sm_device(SmKind kind);
void sm_boot(void);
void sm_irq(SmDevice *dev, unsigned index, bool high);
void sm_reset_devices(void);
void sm_dwt_map(SmDevice *dev, Object *owner);
void sm_dwt_reset(SmDevice *dev);
void sm_peripheral_reset(SmDevice *dev);
uint32_t sm_peripheral_read(SmDevice *dev, uint32_t offset);
void sm_peripheral_write(SmDevice *dev, uint32_t offset, uint32_t data,
                         uint32_t mask);
void sm_imu_select(SmDevice *d, unsigned output);
void sm_spi_reset(SmDevice *d);
uint32_t sm_spi_read(SmDevice *d, uint32_t offset);
bool sm_spi_read_is_pure(SmDevice *d, uint32_t offset);
void sm_spi_write(SmDevice *d, uint32_t offset, uint32_t data, uint32_t mask);
void sm_can_reset(SmDevice *dev);
uint32_t sm_can_read(SmDevice *dev, uint32_t offset);
void sm_can_write(SmDevice *dev, uint32_t offset, uint32_t data, uint32_t mask);
void sm_can_start(void);
void sm_can_schedule(void);
void sm_can_publish(void);
void sm_can_input(uint8_t wire, int64_t ready, uint32_t id, bool ext,
                  const uint8_t *data, unsigned len);
void sm_can_clear(void);
void sm_serial_reset(SmDevice *dev);
uint32_t sm_serial_read(SmDevice *dev, uint32_t offset);
void sm_serial_write(SmDevice *dev, uint32_t offset, uint32_t data, uint32_t mask);
void sm_serial_receive(SmDevice *dev, const uint8_t *data, unsigned len);
void sm_serial_output(void);
void sm_usb_reset(SmDevice *dev);
uint32_t sm_usb_read(SmDevice *dev, uint32_t offset);
void sm_usb_write(SmDevice *dev, uint32_t offset, uint32_t data, uint32_t mask);
void sm_usb_input(void);
void sm_usb_output(void);
void sm_nor_reset(void);
void sm_nor_clear(void);
void sm_nor_close(void);
void sm_nor_init(const char *path);
bool sm_nor_flush(bool sync_disk);
typedef enum { SM_INTERNAL_FLASH = 1, SM_SERIAL_FLASH = 2 } SmWriteback;
void sm_storage_changed(SmWriteback device);
uint32_t sm_nor_read(SmDevice *d, uint32_t off);
void sm_nor_write(SmDevice *d, uint32_t off, uint32_t data, uint32_t mask);
void sm_flash_map(MemoryRegion *mr, const char *name, uint32_t size);
void sm_storage_reset(SmDevice *dev);
uint32_t sm_storage_read(SmDevice *dev, uint32_t offset);
void sm_storage_write(SmDevice *dev, uint32_t offset, uint32_t data, uint32_t mask);
bool sm_storage_load(unsigned action, const uint8_t *elf, size_t size, Error **errp);
void sm_storage_flush(void);
void sm_wire_start(void);
void sm_wire_resume(void);
uint16_t sm_debug_start(void);
void sm_debug_boundary(void);

/* QEMU icount shift=3. Only the guest clock scale changes with MIPS.
 * Every quantum therefore grants exactly mips*1000 instructions unless WFI. */
static inline int64_t sm_now(void)
{
    return qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

static inline int64_t sm_time_ns(void)
{
    return sm.tick * 1000000 + (sm_now() - sm.tick_start) * 1000000 / sm.tick_length;
}

static inline int sm_number(SmDevice *dev, const char *key, int fallback)
{
    return qdict_get_try_int(dev->spec, key, fallback);
}

static inline uint32_t sm_rmw(uint32_t prev, uint32_t data, uint32_t mask)
{
    return (prev & ~mask) | (data & mask);
}

static inline bool sm_offline(void)
{
    return sm.held;
}

#endif
