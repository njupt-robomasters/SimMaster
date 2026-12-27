/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_DEBUG_H
#define SIMMASTER_DEBUG_H
#include "transport.h"

typedef struct SmTcl SmTcl;
bool sm_debug_read(uint32_t addr, uint8_t *dst, size_t size);
SmTcl *sm_tcl_open(uint16_t port, uint16_t fallback, SmOutput *out, Error **errp);
void sm_tcl_close(SmTcl *tcl);
void sm_tcl_boundary(SmTcl *tcl);
#endif
