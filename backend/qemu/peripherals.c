/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "sm.h"
#include "timer.h"
#include "dma.h"

/* Oscillators and PLLs settle immediately. Mirror only the enabled sources
 * into the corresponding ready bits, including transitions back to HSI. */
static uint32_t rcc_read(SmDevice *d, uint32_t offset, uint32_t value)
{
    bool v2 = d->rev == 2;
    if (offset == 0) {
        uint32_t enables = v2 ? 0x15011080 : 0x15010001;
        value = (value & ~(enables << 1)) | ((value & enables) << 1);
        if (v2) {
            value = (value & ~4u) | ((value & 1) << 2) | 0x20;
        }
    } else if (offset == (v2 ? 0x10 : 8)) {
        unsigned bits = v2 ? 3 : 2;
        value = deposit32(value, bits, bits, value);
    } else if (offset == 0x70 || offset == 0x74) {
        value = (value & ~2u) | ((value & 1) << 1);
    }
    return value;
}

static uint32_t pwr_read(SmDevice *d, uint32_t offset, uint32_t value)
{
    if (d->rev == 2) {
        if (offset == 4) {
            return value | 0x6000;
        }
        if (offset == 0x0c) {
            return value | 0x04000000;
        }
        if (offset == 0x18) {
            return value | 0x2000;
        }
    }
    return value;
}

static void exti_update(SmDevice *d)
{
    uint32_t mask = SM_REG(d, d->rev == 2 ? 0x80 : 0);
    uint32_t pending = SM_REG(d, d->rev == 2 ? 0x88 : 0x14) & mask;
    for (unsigned n = 0; n < 5; ++n) {
        sm_irq(d, n, pending & (1u << n));
    }
    sm_irq(d, 5, pending & 0x3e0);
    sm_irq(d, 6, pending & 0xfc00);
}

static void exti_write(SmDevice *d, uint32_t offset, uint32_t data, uint32_t mask)
{
    bool v2 = d->rev == 2;
    uint32_t *pending = &SM_REG(d, v2 ? 0x88 : 0x14);
    uint32_t written = data & mask;
    if (offset == (v2 ? 0x88 : 0x14)) {
        *pending &= ~written;
    } else if (offset == (v2 ? 8 : 0x10)) {
        *pending |= written;
    } else {
        SM_REG(d, offset) = sm_rmw(SM_REG(d, offset), data, mask);
    }
    exti_update(d);
}

static void gpio_write(SmDevice *d, uint32_t offset, uint32_t data, uint32_t mask)
{
    uint32_t prev = SM_REG(d, 0x14);
    uint32_t value;
    if (offset == 0x18) {
        uint32_t written = data & mask;
        value = ((prev & ~(written >> 16)) | (written & 0xffff)) & 0xffff;
    } else if (offset != 0x14) {
        SM_REG(d, offset) = sm_rmw(SM_REG(d, offset), data, mask);
        return;
    } else {
        value = sm_rmw(prev, data, mask) & 0xffff;
    }
    SM_REG(d, 0x10) = SM_REG(d, 0x14) = value & 0xffff;
    sm_imu_select(d, value);
    SmDevice *exti = sm_device(SM_EXTI);
    if (exti && prev != value) {
        bool v2 = exti->rev == 2;
        uint32_t rising = SM_REG(exti, v2 ? 0 : 8);
        uint32_t falling = SM_REG(exti, v2 ? 4 : 12);
        uint32_t edges = (prev ^ value) & ((value & rising) | (prev & falling));
        if (edges) {
            SmDevice *mux = sm_device(SM_SYSCFG);
            unsigned pin_group = sm_number(d, "syscfg", 0);
            for (int pin = 0; mux && pin < 16; ++pin) {
                if (extract32(SM_REG(mux, 8 + (pin / 4) * 4), (pin % 4) * 4, 4) != pin_group) {
                    edges &= ~(1u << pin);
                }
            }
            SM_REG(exti, v2 ? 0x88 : 0x14) |= edges;
            exti_update(exti);
        }
    }
}

void sm_peripheral_reset(SmDevice *d)
{
    switch (d->kind) {
    case SM_DWT: sm_dwt_reset(d); break;
    case SM_RCC:
        SM_REG(d, 0) = d->rev == 2 ? 0x25 : 0x83;
        if (d->rev == 1) {
            SM_REG(d, 4) = 0x24003010;
        }
        break;
    case SM_PWR:
        if (d->rev == 2) {
            SM_REG(d, 0) = 0xf000c100;
            SM_REG(d, 0xc) = 0x04000006;
        }
        break;
    case SM_TIMER: sm_timer_reset(d); break;
    case SM_GPIO:
        SM_REG(d, 0) = sm_number(d, "modeResetValue", 0);
        SM_REG(d, 8) = sm_number(d, "outputSpeedResetValue", 0);
        SM_REG(d, 12) = sm_number(d, "pullUpPullDownResetValue", 0);
        break;
    case SM_SPI: sm_spi_reset(d); break;
    case SM_FDCAN: case SM_CAN: sm_can_reset(d); break;
    case SM_DMA: case SM_BDMA: sm_dma_reset(d); break;
    case SM_UART: sm_serial_reset(d); break;
    case SM_OTG: sm_usb_reset(d); break;
    case SM_FLASH: case SM_OCTOSPI: sm_storage_reset(d); break;
    default: break;
    }
}

uint32_t sm_peripheral_read(SmDevice *d, uint32_t offset)
{
    uint32_t value = SM_REG(d, offset);
    switch (d->kind) {
    case SM_TIMER: return sm_timer_read(d, offset);
    case SM_RCC: return rcc_read(d, offset, value);
    case SM_PWR: return pwr_read(d, offset, value);
    case SM_SPI: return sm_spi_read(d, offset);
    case SM_FDCAN: case SM_CAN: return sm_can_read(d, offset);
    case SM_UART: return sm_serial_read(d, offset);
    case SM_OTG: return sm_usb_read(d, offset);
    case SM_FLASH: case SM_OCTOSPI: return sm_storage_read(d, offset);
    default: return value;
    }
}

void sm_peripheral_write(SmDevice *d, uint32_t offset, uint32_t data, uint32_t mask)
{
    uint32_t *reg = &SM_REG(d, offset);
    switch (d->kind) {
    case SM_EXTI: exti_write(d, offset, data, mask); break;
    case SM_GPIO: gpio_write(d, offset, data, mask); break;
    case SM_SPI: sm_spi_write(d, offset, data, mask); break;
    case SM_FDCAN: case SM_CAN: sm_can_write(d, offset, data, mask); break;
    case SM_DMA: case SM_BDMA: sm_dma_write(d, offset, data, mask); break;
    case SM_UART: sm_serial_write(d, offset, data, mask); break;
    case SM_OTG: sm_usb_write(d, offset, data, mask); break;
    case SM_FLASH: case SM_OCTOSPI: sm_storage_write(d, offset, data, mask); break;
    case SM_TIMER: sm_timer_write(d, offset, data, mask); break;
    default: *reg = sm_rmw(*reg, data, mask); break;
    }
}
