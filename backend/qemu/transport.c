/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "transport.h"

/* QEMU abstracts socket handles, blocking modes and closesocket on Win32. */
static struct sockaddr_in loopback(uint16_t port)
{
    return (struct sockaddr_in) {
        .sin_family = AF_INET,
        .sin_port = htons(port),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
}

int sm_connect(uint16_t port)
{
    int fd = qemu_socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = loopback(port);
    if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        sm_fail("could not connect to host");
    }
    socket_set_nodelay(fd);
    return fd;
}

int sm_listen(uint16_t port)
{
    int fd = qemu_socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr = loopback(port);
    if (fd < 0) {
        return -1;
    }
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(fd, 8) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

uint16_t sm_port(int fd)
{
    struct sockaddr_in addr;
    socklen_t size = sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &size) < 0) {
        return 0;
    }
    return ntohs(addr.sin_port);
}

void sm_close(int fd)
{
    if (fd >= 0) {
        qemu_set_fd_handler(fd, NULL, NULL, NULL);
        close(fd);
    }
}

static bool would_block(void)
{
    return errno == EAGAIN || errno == EWOULDBLOCK;
}

/* WSAEventSelect makes the socket nonblocking. A short TCP segment is not
 * EOF. Only hand the socket back to blocking I/O when an in-flight request
 * cannot be completed immediately. Ignore a stale initial notification. */
static bool refill(SmInput *in, bool initial)
{
    int64_t start = in == &wire_in ? sm_stamp() : 0;
    int n;
    for (;;) {
        n = recv(in->fd, (void *)in->data, sizeof(in->data), 0);
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n < 0 && would_block() && in == &wire_in) {
            if (initial) {
                return false;
            }
            if (sm_wire_suspend()) {
                continue;
            }
            sm_fail("wire receive still nonblocking after handoff");
        }
        break;
    }
    sm_elapsed(SM_RECV, start);
    if (n < 1) {
        if (in == &wire_in) {
            sm_storage_flush();
            exit(EXIT_SUCCESS);
        }
        in->used = in->pos = -1;
        return false;
    }
    in->pos = 0;
    in->used = n;
    return true;
}

bool sm_begin_packet(SmInput *in)
{
    return in->pos != in->used || refill(in, true);
}

bool sm_read(SmInput *in, void *dst, size_t size)
{
    uint8_t *p = dst;
    while (size) {
        if (in->pos == in->used && !refill(in, false)) {
            return false;
        }
        size_t bytes = MIN(size, in->used - in->pos);
        memcpy(p, in->data + in->pos, bytes);
        size -= bytes;
        in->pos += bytes;
        p += bytes;
    }
    return true;
}

uint8_t sm_u8(SmInput *in)
{
    uint8_t n = 0;
    sm_read(in, &n, 1);
    return n;
}

uint16_t sm_u16(SmInput *in)
{
    uint16_t n = 0;
    sm_read(in, &n, sizeof(n));
    return le16_to_cpu(n);
}

uint32_t sm_u32(SmInput *in)
{
    uint32_t n = 0;
    sm_read(in, &n, sizeof(n));
    return le32_to_cpu(n);
}

int64_t sm_i64(SmInput *in)
{
    uint64_t n = 0;
    sm_read(in, &n, sizeof(n));
    return le64_to_cpu(n);
}

/* Wire protocol prefixes UTF-8 strings with a 7-bit unsigned length. */
char *sm_string(SmInput *in)
{
    unsigned n = 0;
    for (unsigned i = 0; i < 4; ++i) {
        uint8_t b = sm_u8(in);
        n |= (b & 0x7f) << (7 * i);
        if (!(b & 0x80) && n <= 65535) {
            char *text = g_malloc(n + 1);
            sm_read(in, text, n);
            text[n] = '\0';
            return text;
        }
    }
    sm_fail("invalid wire string length");
}

void sm_put(SmOutput *out, const void *data, size_t size)
{
    if (!out->data) {
        out->data = g_byte_array_sized_new(512);
    }
    g_byte_array_append(out->data, data, size);
}

void sm_put8(SmOutput *out, uint8_t value)
{
    sm_put(out, &value, 1);
}

void sm_put16(SmOutput *out, uint16_t value)
{
    value = cpu_to_le16(value);
    sm_put(out, &value, 2);
}

void sm_put32(SmOutput *out, uint32_t value)
{
    value = cpu_to_le32(value);
    sm_put(out, &value, 4);
}

void sm_put64(SmOutput *out, uint64_t value)
{
    value = cpu_to_le64(value);
    sm_put(out, &value, 8);
}

void sm_put_string(SmOutput *out, const char *text)
{
    size_t n = strlen(text);
    for (size_t bytes = n; ; bytes >>= 7) {
        sm_put8(out, (bytes & 0x7f) | (bytes > 127 ? 0x80 : 0));
        if (bytes < 128) {
            break;
        }
    }
    sm_put(out, text, n);
}

bool sm_send(SmOutput *out, int fd)
{
    int size = out->data->len;
    int64_t start = out == &wire_out ? sm_stamp() : 0;
    int n = qemu_send_full(fd, out->data->data, size);
    if (n < size && out == &wire_out && would_block() && sm_wire_suspend()) {
        n += qemu_send_full(fd, out->data->data + n, size - n);
    }
    sm_elapsed(SM_SEND, start);
    g_byte_array_set_size(out->data, 0);
    return n == size;
}

/* SWD and Tcl must never block the machine's I/O thread. The common case
 * completes in send(2). An EAGAIN installs just one writable callback and
 * holds the unread input until this reply is completely drained. */
struct SmPending {
    int fd;
    size_t size, offset;
    SmPending **slot;
    IOHandler *resume, *failed;
    void *opaque;
    uint8_t bytes[];
};

static int debug_socket(int fd)
{
    if (fd < 0) {
        return -1;
    }
    if (qemu_socket_try_set_nonblock(fd) < 0) {
        close(fd);
        return -1;
    }
    socket_set_nodelay(fd);
    return fd;
}

int sm_debug_accept(int listener)
{
    return debug_socket(qemu_accept(listener, NULL, NULL));
}

int sm_debug_connect(uint16_t port)
{
    int fd = debug_socket(qemu_socket(AF_INET, SOCK_STREAM, 0));
    struct sockaddr_in addr = loopback(port);
    if (fd >= 0 && connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 &&
        errno != EINPROGRESS && !would_block()) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Return bytes read, zero for a stale notification, -1 for disconnect. */
int sm_debug_receive(int fd, void *data, size_t size)
{
    int n;
    do {
        n = recv(fd, data, size, 0);
    } while (n < 0 && errno == EINTR);
    if (n < 0 && would_block()) {
        return 0;
    }
    return n > 0 ? n : -1;
}

static void writable(void *opaque)
{
    SmPending *p = opaque;
    p->offset += qemu_send_full(p->fd, p->bytes + p->offset, p->size - p->offset);
    if (p->offset < p->size && would_block()) {
        return;
    }
    qemu_set_fd_handler(p->fd, NULL, NULL, NULL);
    IOHandler *callback = p->offset == p->size ? p->resume : p->failed;
    void *owner = p->opaque;
    *p->slot = NULL;
    g_free(p);
    callback(owner);
}

bool sm_debug_send(int fd, const void *data, size_t size, SmPending **slot,
                   IOHandler *resume, IOHandler *failed, void *opaque)
{
    assert(!*slot);
    size_t sent = qemu_send_full(fd, data, size);
    if (sent == size) {
        return true;
    }
    if (!would_block()) {
        return false;
    }
    SmPending *p = g_malloc(sizeof(*p) + size - sent);
    *p = (SmPending) {
        .fd = fd, .size = size - sent, .slot = slot, .resume = resume,
        .failed = failed, .opaque = opaque,
    };
    memcpy(p->bytes, (const uint8_t *)data + sent, p->size);
    *slot = p;
    qemu_set_fd_handler(fd, NULL, writable, p);
    return true;
}
