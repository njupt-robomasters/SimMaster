/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "debug.h"

/* Hot memory reads execute in the emulator at a stable CPU boundary for both
 * standard OpenOCD Tcl clients and EmberProbe's optional Tcl wrapper.
 * Forward every other command byte-for-byte to the native OpenOCD shell.
 * Never wait there synchronously: the shell can call us back via SWD. */
struct SmTcl {
    int fd;
    uint16_t fallback;
    GList *clients;
};

typedef struct {
    SmTcl *owner;
    int fd, shell;
    GByteArray *input;
    bool waiting;
    SmPending *pending;
} TclClient;

typedef struct {
    uint32_t addr, width, count;
} Segment;

static const char ep_prefix[] = "set _ep_rc [catch {";
static const char ep_suffix[] =
    "} _ep_msg]; if {$_ep_rc} {set _ep_out \"EP_ERR:${_ep_msg}\"}"
    " else {set _ep_out \"EP_OK:${_ep_msg}\"}; return -code exit $_ep_out";
static const char hex[] = "0123456789abcdef";

static void close_tcl_client(void *opaque)
{
    TclClient *client = opaque;
    SmTcl *owner = client->owner;
    owner->clients = g_list_remove(owner->clients, client);
    sm_close(client->fd);
    sm_close(client->shell);
    g_byte_array_unref(client->input);
    g_free(client->pending);
    g_free(client);
}

static void whitespace(char **s)
{
    while (g_ascii_isspace(**s)) {
        ++*s;
    }
}

static bool number(char **s, uint32_t *value)
{
    whitespace(s);
    if (!g_ascii_isdigit(**s)) {
        return false;
    }
    int base = !g_ascii_strncasecmp(*s, "0x", 2) ? 16 : 10;
    uint64_t n = g_ascii_strtoull(*s, s, base);
    if (n > UINT32_MAX) {
        return false;
    }
    *value = n;
    return true;
}

static bool parse_segment(char **s, Segment *seg, bool scatter)
{
    if (!number(s, &seg->addr) || !number(s, &seg->width) ||
        !number(s, &seg->count)) {
        return false;
    }
    whitespace(s);
    if (seg->width != 8 && seg->width != 16 && seg->width != 32 &&
        (scatter || seg->width != 64)) {
        return false;
    }
    seg->width /= 8;
    return seg->count > 0 && seg->count <= 4096 / seg->width &&
           (uint64_t)seg->addr + seg->width * seg->count <= (1ULL << 32) &&
           (!scatter || seg->addr % seg->width == 0);
}

static bool scatter_read(char *arg, GString *payload, GString *err)
{
    uint8_t bytes[4096];
    Segment segments[64];
    int n = 0, total = 0;
    whitespace(&arg);
    if (!strcmp(arg, "version")) {
        g_string_append_c(payload, '1');
        return true;
    }
    /* Validate the entire command before touching read-sensitive MMIO. */
    while (*arg) {
        if (n == ARRAY_SIZE(segments) || *arg++ != '{' ||
            !parse_segment(&arg, &segments[n], true) || *arg++ != '}') {
            goto invalid;
        }
        total += segments[n].width * segments[n].count;
        if (total > sizeof(bytes)) {
            goto invalid;
        }
        ++n;
        whitespace(&arg);
    }
    if (!n) {
        goto invalid;
    }
    for (int i = 0; i < n; ++i) {
        Segment *seg = &segments[i];
        unsigned size = seg->count * seg->width;
        if (!sm_debug_read(seg->addr, bytes, size)) {
            g_string_printf(err, "read failed at 0x%08x", seg->addr);
            return false;
        }
        if (i) {
            g_string_append_c(payload, '\n');
        }
        for (unsigned j = 0; j < size; ++j) {
            g_string_append_c(payload, hex[bytes[j] >> 4]);
            g_string_append_c(payload, hex[bytes[j] & 15]);
        }
    }
    return true;

invalid:
    g_string_assign(err, "invalid scatter segment: expected aligned "
                         "{address 8|16|32 count}, 4096 bytes total");
    return false;
}

/* Isolated EmberProbe Tcl envelope adapter. Standard OpenOCD Tcl clients
 * bypass the envelope and receive plain responses / "Error: ..." on failure. */
static char *unwrap_emberprobe(const char *cmd, size_t len, bool *wrapped)
{
    size_t plen = strlen(ep_prefix), slen = strlen(ep_suffix);
    if (len >= plen + slen && !memcmp(cmd, ep_prefix, plen) &&
        !memcmp(cmd + len - slen, ep_suffix, slen)) {
        *wrapped = true;
        return g_strstrip(g_strndup(cmd + plen, len - plen - slen));
    }
    *wrapped = false;
    return g_strstrip(g_strndup(cmd, len));
}

static void format_reply(GString *out, bool wrapped, bool ok,
                         const GString *payload, const GString *err)
{
    if (wrapped) {
        g_string_printf(out, "%s%s", ok ? "EP_OK:" : "EP_ERR:",
                        ok ? payload->str : err->str);
    } else if (ok) {
        g_string_assign(out, payload->str);
    } else {
        g_string_printf(out, "Error: %s", err->str);
    }
}

static bool fast_read(const char *cmd, size_t len, GString *out)
{
    bool wrapped = false;
    g_autofree char *inner = unwrap_emberprobe(cmd, len, &wrapped);
    char *arg = inner;
    g_autoptr(GString) payload = g_string_new(NULL);
    g_autoptr(GString) err = g_string_new(NULL);

    if (g_str_has_prefix(arg, "emberprobe_read_scatter ")) {
        bool ok = scatter_read(arg + strlen("emberprobe_read_scatter "), payload, err);
        format_reply(out, wrapped, ok, payload, err);
        return true;
    }
    if (g_str_has_prefix(arg, "read_scatter ")) {
        bool ok = scatter_read(arg + strlen("read_scatter "), payload, err);
        format_reply(out, wrapped, ok, payload, err);
        return true;
    }
    if (g_str_has_prefix(arg, "ocd_")) {
        arg += 4;
    }
    if (!g_str_has_prefix(arg, "read_memory ")) {
        return false;
    }
    arg += strlen("read_memory ");
    Segment seg;
    uint8_t bytes[4096];
    if (!parse_segment(&arg, &seg, false) || *arg || seg.count > 1024) {
        return false;
    }
    if (!sm_debug_read(seg.addr, bytes, seg.width * seg.count)) {
        g_string_printf(err, "read failed at 0x%08x", seg.addr);
        format_reply(out, wrapped, false, payload, err);
        return true;
    }
    for (unsigned i = 0; i < seg.count; ++i) {
        uint64_t value = 0;
        for (unsigned b = 0; b < seg.width; ++b) {
            value |= (uint64_t)bytes[i * seg.width + b] << (8 * b);
        }
        g_string_append_printf(payload, "%s0x%0*" PRIx64, i ? " " : "",
                               (int)(seg.width * 2), value);
    }
    format_reply(out, wrapped, true, payload, err);
    return true;
}

static void receive_tcl(void *opaque);
static void receive_shell(void *opaque);

static void process_input(void *opaque);

static void receive_reply(void *opaque)
{
    TclClient *client = opaque;
    qemu_set_fd_handler(client->shell, receive_shell, NULL, client);
}

static void connected(void *opaque)
{
    TclClient *client = opaque;
    int error = 0;
    socklen_t len = sizeof(error);
    qemu_set_fd_handler(client->shell, NULL, NULL, NULL);
    if (getsockopt(client->shell, SOL_SOCKET, SO_ERROR, (void *)&error, &len) < 0 || error) {
        close_tcl_client(client);
        return;
    }
    process_input(client);
}

static void forward_command(TclClient *client, size_t length)
{
    qemu_set_fd_handler(client->fd, NULL, NULL, NULL);
    if (client->shell < 0) {
        client->shell = sm_debug_connect(client->owner->fallback);
        if (client->shell < 0) {
            close_tcl_client(client);
            return;
        }
        qemu_set_fd_handler(client->shell, NULL, connected, client);
        return;
    }
    if (!sm_debug_send(client->shell, client->input->data, length, &client->pending,
                       receive_reply, close_tcl_client, client)) {
        close_tcl_client(client);
        return;
    }
    g_byte_array_remove_range(client->input, 0, length);
    if (!client->pending) {
        receive_reply(client);
    }
}

/* One outstanding managed request per socket keeps responses in order when
 * a local read and a shell command arrive in a single TCP frame. */
static void process_input(void *opaque)
{
    TclClient *client = opaque;
    GByteArray *in = client->input;
    while (in->len) {
        uint8_t *end = memchr(in->data, 0x1a, in->len);
        if (!end) {
            break;
        }
        if (sm.running) {
            client->waiting = true;
            qemu_set_fd_handler(client->fd, NULL, NULL, NULL);
            return;
        }
        size_t len = end - in->data;
        g_autoptr(GString) out = g_string_new(NULL);
        if (!fast_read((char *)in->data, len, out)) {
            forward_command(client, len + 1);
            return;
        }
        g_string_append_c(out, 0x1a);
        if (!sm_debug_send(client->fd, out->str, out->len, &client->pending,
                           process_input, close_tcl_client, client)) {
            close_tcl_client(client);
            return;
        }
        g_byte_array_remove_range(in, 0, len + 1);
        if (client->pending) {
            return;
        }
    }
    qemu_set_fd_handler(client->fd, receive_tcl, NULL, client);
}

static void receive_shell(void *opaque)
{
    TclClient *client = opaque;
    char data[16384];
    int n = sm_debug_receive(client->shell, data, sizeof(data));
    if (!n) {
        return;
    }
    bool done = n > 0 && memchr(data, 0x1a, n);
    if (n < 0 || !sm_debug_send(client->fd, data, n, &client->pending,
                                done ? process_input : receive_reply,
                                close_tcl_client, client)) {
        close_tcl_client(client);
        return;
    }
    if (done || client->pending) {
        qemu_set_fd_handler(client->shell, NULL, NULL, NULL);
    }
    if (done && !client->pending) {
        process_input(client);
    }
}

static void receive_tcl(void *opaque)
{
    TclClient *client = opaque;
    uint8_t buf[8192];
    int n = sm_debug_receive(client->fd, buf, sizeof(buf));
    if (!n) {
        return;
    }
    if (n < 0 || client->input->len + n > MiB) {
        close_tcl_client(client);
        return;
    }
    g_byte_array_append(client->input, buf, n);
    process_input(client);
}

static void accept_tcl(void *opaque)
{
    SmTcl *tcl = opaque;
    int fd = sm_debug_accept(tcl->fd);
    if (fd < 0) {
        return;
    }
    TclClient *client = g_new0(TclClient, 1);
    client->owner = tcl;
    client->fd = fd;
    client->shell = -1;
    client->input = g_byte_array_new();
    tcl->clients = g_list_prepend(tcl->clients, client);
    qemu_set_fd_handler(fd, receive_tcl, NULL, client);
}

SmTcl *sm_tcl_open(uint16_t port, uint16_t fallback, SmOutput *out, Error **errp)
{
    int fd = sm_listen(port);
    if (fd < 0) {
        error_setg(errp, "Could not bind Tcl listener on 127.0.0.1:%u", port);
        return NULL;
    }
    SmTcl *tcl = g_new0(SmTcl, 1);
    tcl->fd = fd;
    tcl->fallback = fallback;
    qemu_set_fd_handler(fd, accept_tcl, NULL, tcl);
    sm_put32(out, sm_port(fd));
    return tcl;
}

void sm_tcl_boundary(SmTcl *tcl)
{
    for (GList *node = tcl->clients, *next; node; node = next) {
        TclClient *client = node->data;
        next = node->next;
        if (client->waiting) {
            client->waiting = false;
            process_input(client);
        }
    }
}

void sm_tcl_close(SmTcl *tcl)
{
    if (!tcl) {
        return;
    }
    while (tcl->clients) {
        close_tcl_client(tcl->clients->data);
    }
    sm_close(tcl->fd);
    g_free(tcl);
}
