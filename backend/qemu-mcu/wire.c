/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "transport.h"
#include "sysemu/cpus.h"

SmInput wire_in;
SmOutput wire_out;
static QEMUTimer *boundary;
static bool watching;
static int64_t last_reply;
static void step(void *opaque);

static void watch_input(void)
{
    if (!watching) {
        int64_t start = sm_stamp();
        qemu_set_fd_handler(wire_in.fd, step, NULL, NULL);
        watching = true;
        sm_elapsed(SM_FD, start);
    }
}

bool sm_wire_suspend(void)
{
    if (!watching) {
        return false;
    }
    int64_t start = sm_stamp();
    qemu_set_fd_handler(wire_in.fd, NULL, NULL, NULL);
    /* Also cancels Winsock event selection before enabling blocking I/O. */
    qemu_socket_set_block(wire_in.fd);
    watching = false;
    sm_elapsed(SM_FD, start);
    return true;
}

static void send_packet(bool end)
{
    stl_le_p(wire_out.data->data, wire_out.data->len - 4);
    if (end && sm.can_sync) {
        sm_can_publish();
    }
    if (!sm_send(&wire_out, wire_in.fd)) {
        sm_storage_flush();
        exit(EXIT_SUCCESS);
    }
}

static void finish_tick(void)
{
    sm.running = false;
    sm_put32(&wire_out, 0);
    sm_put64(&wire_out, ++sm.tick * 1000);
    sm_put64(&wire_out, icount_get_raw());
    sm_put64(&wire_out, sm.arm->cpu->env.regs[15]);
    sm_put8(&wire_out, sm_offline());
    sm_put32(&wire_out, sm.overflows);
    sm_put8(&wire_out, sm.user_firmware);
    sm.overflows = 0;
    sm_serial_output();
    if (sm.ncdc) {
        sm_usb_output();
    }
    send_packet(true);
    sm.tick_start = sm_now();
    if (unlikely(sm_profiling)) {
        sm_profile_report();
        last_reply = get_clock();
    }
}

/* A wire fence is not a debugger stop. Suppress idle-clock warp until
 * the next input, without sending a spurious SIGINT through the GDB stub.
 * A timer callback cannot call vm_stop: disabling its own clock deadlocks. */
static void fence(void *opaque)
{
    if (runstate_is_running()) {
        int64_t start = sm_stamp();
        runstate_set(RUN_STATE_PAUSED);
        /* In icount mode our timer runs on the sole vCPU under the BQL.
         * cpu_can_run() tests runstate, so no stop request or kick is
         * needed. Real debugger stops still belong to QEMU. */
        sm_elapsed(SM_PAUSE, start);
        sm.gated = true;
    }
    if (sm.running) {
        finish_tick();
    }
    watch_input();
    sm_debug_boundary();
}

static void vm_changed(void *opaque, bool running, RunState state)
{
    if (!running && (state == RUN_STATE_DEBUG || state == RUN_STATE_PAUSED)) {
        sm.gated = false;
        sm.held = true;
        timer_del(boundary);
        sm_storage_flush();
        fence(NULL);
    } else if (running && sm.held) {
        sm.held = false;
        timer_mod(boundary, sm_now());
    }
}

void sm_wire_resume(void)
{
    if (!sm.gated && !runstate_is_running()) {
        vm_start();
    }
    sm.held = false;
}

static void read_inputs(void)
{
    if (sm_i64(&wire_in) != sm.tick) {
        sm_fail("unexpected host tick");
    }
    sm_read(&wire_in, sm.imu, sizeof(sm.imu));
    unsigned count = sm_u16(&wire_in);
    for (unsigned i = 0; i < count; ++i) {
        unsigned index = sm_u8(&wire_in);
        unsigned size = sm_u16(&wire_in);
        if (index >= sm.nuarts) {
            sm_fail("invalid UART index");
        }
        g_autofree uint8_t *bytes = g_malloc(size);
        sm_read(&wire_in, bytes, size);
        if (!sm_offline()) {
            sm_serial_receive(sm.uart[index], bytes, size);
        }
    }
    if (sm.ncdc) {
        sm_usb_input();
    }
    count = sm_u16(&wire_in);
    for (unsigned i = 0; i < count; ++i) {
        uint8_t wire = sm_u8(&wire_in);
        int64_t ready = sm_i64(&wire_in);
        uint32_t id = sm_u32(&wire_in);
        bool extended = sm_u8(&wire_in);
        unsigned len = sm_u8(&wire_in);
        uint8_t data[8] = { 0 };
        if (len > sizeof(data)) {
            sm_fail("invalid CAN DLC");
        }
        sm_read(&wire_in, data, len);
        if (!sm_offline()) {
            sm_can_input(wire, ready, id, extended, data, len);
        }
    }
}

static void step(void *opaque)
{
    if (sm.running) {
        /* Unexpected pipelining or a disconnect. Finish the current
         * quantum before processing more input or flushing storage. */
        sm_wire_suspend();
        return;
    }
    int64_t arrival = sm_stamp();
    if (!sm_begin_packet(&wire_in)) {
        return;
    }
    if (unlikely(last_reply)) {
        ++sm_cost[SM_WAIT_INPUT].calls;
        sm_cost[SM_WAIT_INPUT].ns += arrival - last_reply;
        last_reply = 0;
    }
    sm.tick_start = sm_now();
    read_inputs();
    sm_put32(&wire_out, 0);
    sm_can_schedule();
    send_packet(false);
    if (sm_offline()) {
        finish_tick();
        watch_input();
        return;
    }
    sm.running = true;
    timer_mod(boundary, sm.tick_start + sm.tick_length);
    if (sm.gated) {
        sm.gated = false;
        int64_t start = sm_stamp();
        runstate_set(RUN_STATE_RUNNING);
        if (first_cpu->stop || first_cpu->stopped) {
            cpu_resume(first_cpu);
        } else {
            qemu_cond_signal(first_cpu->halt_cond);
        }
        sm_elapsed(SM_RESUME, start);
        if (unlikely(sm_profiling)) {
            sm_resume_stamp = get_clock();
        }
    }
}

static unsigned port_count(unsigned max)
{
    unsigned n = sm_u8(&wire_in);
    if (n > max || n > SM_MAX_PORTS) {
        sm_fail("invalid peripheral count");
    }
    return n;
}

void sm_wire_start(void)
{
    wire_in.fd = sm_connect(sm.port);
    if (sm_u8(&wire_in) != 1) {
        sm_fail("expected one board per process");
    }
    g_autofree char *board_id = sm_string(&wire_in);
    g_autofree char *platform = sm_string(&wire_in);
    if (g_ascii_strcasecmp(sm.platform, platform)) {
        sm_fail("wire platform differs from board profile");
    }
    sm.store = sm_string(&wire_in);
    sm.factory = sm_string(&wire_in);
    sm.nuarts = port_count(SM_MAX_PORTS);
    for (unsigned i = 0; i < sm.nuarts; ++i) {
        g_autofree char *name = sm_string(&wire_in);
        sm.uart[i] = sm_find(name);
        sm.uart[i]->io_index = i;
    }
    sm.ncdc = port_count(qdict_get_int(sm.profile, "cdcCount"));
    if (sm.ncdc && !sm.otg) {
        sm_fail("CDC endpoints require an active USB controller");
    }
    sm_read(&wire_in, sm.ep, sm.ncdc);
    sm.ncans = port_count(SM_MAX_PORTS);
    for (unsigned i = 0; i < sm.ncans; ++i) {
        g_autofree char *name = sm_string(&wire_in);
        sm.can[i] = sm_find(name);
        sm.can[i]->io_index = i;
        sm.bus[i] = sm_u8(&wire_in);
    }
    if (sm.can_sync >> sm.ncans) {
        sm_fail("linked CAN mask exceeds the board's ports");
    }
    sm_storage_load(0, NULL, 0, &error_fatal);
    sm_can_start();
    boundary = timer_new_ns(QEMU_CLOCK_VIRTUAL, fence, NULL);
    qemu_add_vm_change_state_handler(vm_changed, NULL);
    timer_mod(boundary, 0);
    sm_put32(&wire_out, sm_debug_start());
    sm_put32(&wire_out, 7);
    sm_put32(&wire_out, 1000);
    sm_put32(&wire_out, sm.mips);
    if (!sm_send(&wire_out, wire_in.fd)) {
        sm_fail("host closed during setup");
    }
}
