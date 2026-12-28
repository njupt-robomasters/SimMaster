/* SPDX-License-Identifier: GPL-2.0-or-later */
#ifndef SIMMASTER_TRANSPORT_H
#define SIMMASTER_TRANSPORT_H
#include "sm.h"
#include "qemu/main-loop.h"
#include "qemu/sockets.h"

typedef struct {
    int fd, used, pos;
    uint8_t data[8192];
} SmInput;

typedef struct {
    GByteArray *data;
} SmOutput;

/* Keep the read watcher installed across quanta. A fragmented request,
 * backpressure, or an explicit SWD step may borrow the blocking socket. */
bool sm_wire_suspend(void);
bool sm_begin_packet(SmInput *in);

/* Debugger traffic is independent of Wire. On a short write keep only the
 * current suffix, suspend the reader and resume on the next writable event. */
typedef struct SmPending SmPending;
int sm_debug_accept(int listener);
int sm_debug_connect(uint16_t port);
int sm_debug_receive(int fd, void *data, size_t size);
bool sm_debug_send(int fd, const void *data, size_t size, SmPending **slot,
                   IOHandler *resume, IOHandler *failed, void *opaque);

extern SmInput wire_in;
extern SmOutput wire_out;
int sm_connect(uint16_t port);
int sm_listen(uint16_t port);
uint16_t sm_port(int fd);
void sm_close(int fd);
bool sm_read(SmInput *in, void *dst, size_t size);
uint8_t sm_u8(SmInput *in);
uint16_t sm_u16(SmInput *in);
uint32_t sm_u32(SmInput *in);
int64_t sm_i64(SmInput *in);
char *sm_string(SmInput *in);
void sm_put(SmOutput *out, const void *data, size_t size);
void sm_put8(SmOutput *out, uint8_t value);
void sm_put16(SmOutput *out, uint16_t value);
void sm_put32(SmOutput *out, uint32_t value);
void sm_put64(SmOutput *out, uint64_t value);
void sm_put_string(SmOutput *out, const char *text);
bool sm_send(SmOutput *out, int fd);
#endif
