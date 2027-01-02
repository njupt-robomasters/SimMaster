/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_CAN_H
#define SIMMASTER_CAN_H
#include "sm.h"

typedef struct {
    uint32_t id;
    bool extended;
    uint8_t size, data[8];
} SmFrame;

void sm_can_send(SmDevice *d, const SmFrame *frame);
void sm_bx_receive(SmDevice *dev, const SmFrame *frame);
void sm_mcan_receive(SmDevice *dev, const SmFrame *frame);
void sm_mcan_write(SmDevice *dev, unsigned off, uint32_t data, uint32_t mask);
#endif
