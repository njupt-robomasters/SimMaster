/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_DMA_H
#define SIMMASTER_DMA_H

#include "sm.h"

void sm_dma_reset(SmDevice *d);
void sm_dma_write(SmDevice *d, unsigned off, uint32_t data, uint32_t mask);
unsigned sm_dma_length(SmDma *stream);
unsigned sm_dma_width(SmDma *stream);
unsigned sm_dma_copy(SmDma *stream, uint8_t *buffer, unsigned items, unsigned width);
void sm_uart_drain(SmDevice *uart);
void sm_spi_dma(SmDevice *spi);

#endif
