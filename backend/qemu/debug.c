/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "debug.h"
#include "chardev/char-socket.h"
#include "exec/gdbstub.h"
#include "sysemu/cpus.h"

/* The host owns a private selector. Each SWD connection owns its FastTcl
 * service. A whole machine has one native GDB stub and can step one CPU. */
typedef struct {
    int fd;
    bool waiting;
    GByteArray *input;
    SmTcl *tcl;
    SmPending *pending;
} SwdClient;

static int selector = -1, listener = -1;
static GList *clients;
static SwdClient *gdb_owner, *stepping;
static bool gdb_initialized;

static void receive_command(void *opaque);
static void resume_client(void *opaque);

static bool transfer(uint32_t addr, uint8_t *dst, size_t size, bool write)
{
    if ((uint64_t)addr + size > (1ULL << 32)) {
        return false;
    }
    AddressSpace *space = cpu_get_address_space(first_cpu, 0);
    return address_space_rw(space, addr, MEMTXATTRS_UNSPECIFIED,
                            dst, size, write) == MEMTX_OK;
}

/* Match the public CoreSight discovery registers of the virtual SWD probe.
 * Keep aligned MMIO reads intact, including read-clear status words. */
bool sm_debug_read(uint32_t addr, uint8_t *dst, size_t size)
{
    static const uint8_t rom_id[] = {
        4, 0, 0, 0, 0xc4, 0xb4, 0x0b, 0, 0x0d, 0x10, 0x05, 0xb1
    };
    if (addr < 0xe0000000 || addr % 4 || size % 4) {
        return transfer(addr, dst, size, false);
    }
    if ((uint64_t)addr + size > (1ULL << 32)) {
        return false;
    }
    for (size_t offset = 0; offset < size; offset += 4) {
        uint32_t pos = addr + offset;
        if (pos == 0xe000ed00) {
            stl_le_p(dst + offset, qdict_get_int(sm.profile, "cpuId"));
        } else if (pos == 0xe00fffe0) {
            stl_le_p(dst + offset, qdict_get_int(sm.profile, "romComponent"));
        } else if (pos >= 0xe00fffd0 && pos <= 0xe00ffffc) {
            stl_le_p(dst + offset, rom_id[(pos - 0xe00fffd0) / 4]);
        } else if (!transfer(pos, dst + offset, 4, false)) {
            return false;
        }
    }
    return true;
}

static void stop_gdb(SwdClient *client)
{
    if (client != gdb_owner) {
        return;
    }
    gdbserver_start("none");
    cpu_breakpoint_remove_all(first_cpu, BP_GDB);
    cpu_watchpoint_remove_all(first_cpu, BP_GDB);
    cpu_single_step(first_cpu, 0);
    gdb_owner = NULL;
    sm_wire_resume();
}

static int start_gdb(SwdClient *client, Error **errp)
{
    if (gdb_owner && gdb_owner != client) {
        error_setg(errp, "GDB already attached");
        return 0;
    }
    if (!gdb_owner) {
        if (gdbserver_start("tcp:127.0.0.1:0") < 0) {
            error_setg(errp, "Could not bind native GDB stub");
            return 0;
        }
        gdb_initialized = true;
        gdb_owner = client;
        sm.held = true;
    }
    Chardev *chr = qemu_chr_find("gdb");
    QIONetListener *server = chr ? SOCKET_CHARDEV(chr)->listener : NULL;
    int port = server && server->nsioc ? sm_port(server->sioc[0]->fd) : 0;
    if (!port) {
        stop_gdb(client);
        error_setg(errp, "Native GDB stub has no local endpoint");
    }
    return port;
}

static void close_client(void *opaque)
{
    SwdClient *client = opaque;
    clients = g_list_remove(clients, client);
    stop_gdb(client);
    if (stepping == client) {
        stepping = NULL;
        cpu_single_step(first_cpu, 0);
    }
    sm_tcl_close(client->tcl);
    sm_close(client->fd);
    g_byte_array_unref(client->input);
    g_free(client->pending);
    g_free(client);
}

/* SWD clients may send fields across multiple TCP segments. Accumulate a
 * complete command before suspending at a 1 ms boundary. */
static int frame_size(GByteArray *input)
{
    const uint8_t *p = input->data;
    switch (p[0]) {
    case 1:
        return 7;
    case 2:
        return input->len < 7 ? 7 : 7 + lduw_le_p(p + 5);
    case 3: case 4: case 8: case 9: case 11: case 12: case 13: case 14:
        return 1;
    case 5:
        return 5;
    case 6: {
        if (input->len < 6) {
            return 6;
        }
        uint32_t size = ldl_le_p(p + 2);
        return size && size <= 16 * MiB ? (int)size + 6 : -1;
    }
    case 7:
        return 2;
    case 10:
        return input->len < 3 || !p[2] ? 3 : 7;
    default:
        return -1;
    }
}

static void command(SwdClient *client, uint8_t *p, SmOutput *out, Error **errp)
{
    sm_put8(out, 0);
    switch (p[0]) {
    case 1: {
        uint32_t addr = ldl_le_p(p + 1);
        uint16_t size = lduw_le_p(p + 5);
        g_byte_array_set_size(out->data, 1 + size);
        if (!sm_debug_read(addr, out->data->data + 1, size)) {
            error_setg(errp, "Read failed at 0x%08x", addr);
        }
        break;
    }
    case 2:
        if (!transfer(ldl_le_p(p + 1), p + 7, lduw_le_p(p + 5), true)) {
            error_setg(errp, "Write failed at 0x%08x", ldl_le_p(p + 1));
        }
        break;
    case 3:
        sm_put_string(out, sm.platform);
        sm_put8(out, sm.held);
        sm_put64(out, icount_get_raw());
        sm_put32(out, sm.arm->cpu->env.regs[15]);
        break;
    case 4:
        sm_put32(out, start_gdb(client, errp));
        break;
    case 5:
        sm_tcl_close(client->tcl);
        client->tcl = sm_tcl_open(lduw_le_p(p + 1), lduw_le_p(p + 3), out, errp);
        break;
    case 6: case 7:
        if (p[0] == 6 && !sm_storage_load(0x80, p + 6, ldl_le_p(p + 2), errp)) {
            return;
        }
        sm_boot();
        sm.held = true;
        if (p[1]) {
            sm_wire_resume();
        }
        break;
    case 8:
        sm.held = true;
        break;
    case 9:
        sm_wire_resume();
        break;
    case 10: {
        uint8_t index = p[1];
        if (index >= 16) {
            error_setg(errp, "Invalid ARM register r%u", index);
            return;
        }
        uint32_t *reg = &sm.arm->cpu->env.regs[index];
        if (p[2]) {
            sm.held = true;
            *reg = ldl_le_p(p + 3) & (index == 15 ? ~1u : UINT32_MAX);
        }
        sm_put32(out, *reg);
        break;
    }
    case 11:
        error_setg(errp, "Could not initialize CPU single-step support");
        break;
    case 12:
        stop_gdb(client);
        break;
    case 13:
        /* RSP 'continue' or 'step' follows on the native socket. Only the
         * stub may resume here: starting first drops the arriving packet. */
        break;
    case 14:
        sm_put_string(out, sm.profile_json ? sm.profile_json : "{}");
        break;
    }
}

static bool execute(SwdClient *client)
{
    GByteArray *in = client->input;
    while (in->len) {
        int length = frame_size(in);
        if (length < 0) {
            return false;
        }
        if (in->len < length) {
            break;
        }
        /* QEMU routes every guest debug stop through the GDB process list,
         * even when no network client has connected. Initialize it lazily
         * without binding a GDB socket for a standalone SWD step. */
        bool step = in->data[0] == 11;
        if (step && !gdb_initialized && !sm.running && !stepping) {
            gdb_initialized = gdbserver_start("none") == 0;
            step = gdb_initialized;
        }
        if (sm.running || stepping || step) {
            client->waiting = true;
            qemu_set_fd_handler(client->fd, NULL, NULL, NULL);
            if (!sm.running && !stepping) {
                /* Defer ACK until the CPU's RUN_STATE_DEBUG notification. */
                stepping = client;
                sm_wire_suspend();
                cpu_single_step(first_cpu, SSTEP_ENABLE | SSTEP_NOIRQ | SSTEP_NOTIMER);
                sm.held = false;
                vm_start();
            }
            return true;
        }
        Error *err = NULL;
        SmOutput response = { 0 };
        command(client, in->data, &response, &err);
        if (err) {
            g_byte_array_set_size(response.data, 0);
            sm_put8(&response, 1);
            sm_put_string(&response, error_get_pretty(err));
            error_free(err);
        }
        g_byte_array_remove_range(in, 0, length);
        bool sent = sm_debug_send(client->fd, response.data->data, response.data->len,
                                  &client->pending, resume_client, close_client, client);
        g_byte_array_unref(response.data);
        if (!sent || client->pending) {
            return sent;
        }
    }
    return true;
}

static void resume_client(void *opaque)
{
    SwdClient *client = opaque;
    qemu_set_fd_handler(client->fd, receive_command, NULL, client);
    if (!execute(client)) {
        close_client(client);
    }
}

static void receive_command(void *opaque)
{
    SwdClient *client = opaque;
    uint8_t buffer[65536];
    int size = sm_debug_receive(client->fd, buffer, sizeof(buffer));
    if (!size) {
        return;
    }
    if (size < 0 || client->input->len + (size_t)size > 16 * MiB + 64) {
        close_client(client);
        return;
    }
    g_byte_array_append(client->input, buffer, size);
    if (!execute(client)) {
        close_client(client);
    }
}

void sm_debug_boundary(void)
{
    if (stepping) {
        SwdClient *client = stepping;
        stepping = NULL;
        cpu_single_step(first_cpu, 0);
        g_byte_array_remove_range(client->input, 0, 1);
        if (!sm_debug_send(client->fd, "\0", 1, &client->pending,
                           resume_client, close_client, client)) {
            close_client(client);
        } else if (client->pending) {
            client->waiting = false;
        }
    }
    for (GList *node = clients, *next; node; node = next) {
        SwdClient *client = node->data;
        next = node->next;
        if (client->tcl) {
            sm_tcl_boundary(client->tcl);
        }
        if (client->waiting) {
            client->waiting = false;
            resume_client(client);
        }
    }
}

static void accept_swd(void *opaque)
{
    int fd = sm_debug_accept(listener);
    if (fd < 0) {
        return;
    }
    SwdClient *client = g_new0(SwdClient, 1);
    client->fd = fd;
    client->input = g_byte_array_new();
    clients = g_list_prepend(clients, client);
    qemu_set_fd_handler(fd, receive_command, NULL, client);
}

static void select_target(void *opaque)
{
    int fd = GPOINTER_TO_INT(opaque);
    uint8_t cmd = 0;
    int n = sm_debug_receive(fd, &cmd, 1);
    if (n == 0) {
        return;
    }
    if (n < 0) {
        sm_close(fd);
        return;
    }
    qemu_set_fd_handler(fd, NULL, NULL, NULL);
    qemu_socket_set_block(fd);
    Error *err = NULL;
    SmOutput response = { 0 };
    unsigned result = 0;
    if (cmd == 0x80 || cmd == 0xa0 || cmd == 0xc0) {
        if (cmd == 0x80 || sm_storage_load(cmd, NULL, 0, &err)) {
            sm_boot();
            sm_wire_resume();
            result = 1;
        }
    } else if (cmd == 0 || cmd == 0xff) {
        sm_close(listener);
        listener = -1;
        while (clients) {
            close_client(clients->data);
        }
        sm_wire_resume();
        if (cmd == 0) {
            listener = sm_listen(0);
            if (listener < 0) {
                error_setg(&err, "Could not bind SWD");
            } else {
                result = sm_port(listener);
                qemu_set_fd_handler(listener, accept_swd, NULL, NULL);
            }
        }
    } else {
        error_setg(&err, "Unknown board selector command");
    }
    if (err) {
        sm_put32(&response, UINT32_MAX);
        sm_put_string(&response, error_get_pretty(err));
        error_free(err);
    } else {
        sm_put32(&response, result);
    }
    sm_send(&response, fd);
    g_byte_array_unref(response.data);
    sm_close(fd);
}

static void accept_selector(void *opaque)
{
    int fd = qemu_accept(selector, NULL, NULL);
    if (fd >= 0) {
        qemu_set_fd_handler(fd, select_target, NULL, GINT_TO_POINTER(fd));
    }
}

uint16_t sm_debug_start(void)
{
    selector = sm_listen(0);
    if (selector < 0) {
        sm_fail("could not bind SWD selector");
    }
    qemu_set_fd_handler(selector, accept_selector, NULL, NULL);
    return sm_port(selector);
}
