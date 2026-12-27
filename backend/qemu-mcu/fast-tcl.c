/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "debug.h"

/* EmberProbe's hot reads execute in the emulator at a stable CPU boundary.
 * Forward every other command byte-for-byte to the managed OpenOCD shell.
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
} TclClient;

typedef struct {
    uint32_t addr, width, count;
} Segment;

static const char prefix[] = "set _ep_rc [catch {";
static const char suffix[] =
    "} _ep_msg]; if {$_ep_rc} {set _ep_out \"EP_ERR:${_ep_msg}\"}"
    " else {set _ep_out \"EP_OK:${_ep_msg}\"}; return -code exit $_ep_out";
static const char hex[] = "0123456789abcdef";

static void close_tcl_client(TclClient *client)
{
    SmTcl *owner = client->owner;
    owner->clients = g_list_remove(owner->clients, client);
    sm_close(client->fd);
    sm_close(client->shell);
    g_byte_array_unref(client->input);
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

static void scatter_read(char *arg, GString *out)
{
    uint8_t bytes[4096];
    Segment segments[64];
    int n = 0, total = 0;
    whitespace(&arg);
    if (!strcmp(arg, "version")) {
        g_string_append_c(out, '1');
        return;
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
            g_string_printf(out, "EP_ERR:read failed at 0x%08x", seg->addr);
            return;
        }
        if (i) {
            g_string_append_c(out, '\n');
        }
        for (unsigned j = 0; j < size; ++j) {
            g_string_append_c(out, hex[bytes[j] >> 4]);
            g_string_append_c(out, hex[bytes[j] & 15]);
        }
    }
    return;

invalid:
    g_string_assign(out, "EP_ERR:invalid scatter segment: expected aligned "
                         "{address 8|16|32 count}, 4096 bytes total");
}

static bool fast_read(const char *cmd, size_t len, GString *out)
{
    if (len < strlen(prefix) + strlen(suffix) ||
        memcmp(cmd, prefix, strlen(prefix)) ||
        memcmp(cmd + len - strlen(suffix), suffix, strlen(suffix))) {
        return false;
    }
    g_autofree char *inner = g_strndup(cmd + strlen(prefix),
                                       len - strlen(prefix) - strlen(suffix));
    char *arg = g_strstrip(inner);
    g_string_assign(out, "EP_OK:");
    if (g_str_has_prefix(arg, "emberprobe_read_scatter ")) {
        scatter_read(arg + strlen("emberprobe_read_scatter "), out);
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
        g_string_printf(out, "EP_ERR:read failed at 0x%08x", seg.addr);
        return true;
    }
    for (unsigned i = 0; i < seg.count; ++i) {
        uint64_t value = 0;
        for (unsigned b = 0; b < seg.width; ++b) {
            value |= (uint64_t)bytes[i * seg.width + b] << (8 * b);
        }
        g_string_append_printf(out, "%s0x%" PRIx64, i ? " " : "", value);
    }
    return true;
}

static void receive_tcl(void *opaque);
static void receive_shell(void *opaque);

static bool forward_command(TclClient *client, size_t length)
{
    if (client->shell < 0) {
        struct sockaddr_in addr = {
            .sin_family = AF_INET,
            .sin_port = htons(client->owner->fallback),
            .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
        };
        client->shell = qemu_socket(AF_INET, SOCK_STREAM, 0);
        if (client->shell < 0 ||
            connect(client->shell, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
            return false;
        }
        socket_set_nodelay(client->shell);
    }
    if (qemu_send_full(client->shell, client->input->data, length) != length) {
        return false;
    }
    qemu_set_fd_handler(client->fd, NULL, NULL, NULL);
    qemu_set_fd_handler(client->shell, receive_shell, NULL, client);
    return true;
}

/* One outstanding managed request per socket keeps responses in order when
 * a local read and a shell command arrive in a single TCP frame. */
static void process_input(TclClient *client)
{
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
            if (!forward_command(client, len + 1)) {
                close_tcl_client(client);
                return;
            }
            g_byte_array_remove_range(in, 0, len + 1);
            return;
        }
        g_string_append_c(out, 0x1a);
        if (qemu_send_full(client->fd, out->str, out->len) != out->len) {
            close_tcl_client(client);
            return;
        }
        g_byte_array_remove_range(in, 0, len + 1);
    }
    qemu_set_fd_handler(client->fd, receive_tcl, NULL, client);
}

static void receive_shell(void *opaque)
{
    TclClient *client = opaque;
    char data[16384];
    int n = recv(client->shell, data, sizeof(data), 0);
    if (n <= 0 || qemu_send_full(client->fd, data, n) != n) {
        close_tcl_client(client);
        return;
    }
    if (memchr(data, 0x1a, n)) {
        qemu_set_fd_handler(client->shell, NULL, NULL, NULL);
        process_input(client);
    }
}

static void receive_tcl(void *opaque)
{
    TclClient *client = opaque;
    uint8_t buf[8192];
    int n = recv(client->fd, (void *)buf, sizeof(buf), 0);
    if (n <= 0 || client->input->len + n > MiB) {
        close_tcl_client(client);
        return;
    }
    g_byte_array_append(client->input, buf, n);
    process_input(client);
}

static void accept_tcl(void *opaque)
{
    SmTcl *tcl = opaque;
    int fd = qemu_accept(tcl->fd, NULL, NULL);
    if (fd < 0) {
        return;
    }
    socket_set_nodelay(fd);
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
