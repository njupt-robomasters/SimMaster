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

bool sm_read(SmInput *in, void *dst, size_t size)
{
    uint8_t *p = dst;
    while (size) {
        if (in->pos == in->used) {
            int n;
            do {
                n = recv(in->fd, (void *)in->data, sizeof(in->data), 0);
            } while (n < 0 && errno == EINTR);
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

/* BinaryWriter prefixes UTF-8 strings with a 7-bit unsigned length. */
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
    int n = qemu_send_full(fd, out->data->data, size);
    g_byte_array_set_size(out->data, 0);
    return n == size;
}
