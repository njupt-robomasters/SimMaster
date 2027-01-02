/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_TIM_H
#define SIMMASTER_TIM_H

#include "sm.h"

void sm_timer_reset(SmDevice *dev);
uint32_t sm_timer_read(SmDevice *dev, uint32_t offset);
void sm_timer_write(SmDevice *dev, uint32_t offset, uint32_t data, uint32_t mask);

#endif
