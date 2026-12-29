/* SPDX-License-Identifier: GPL-2.0-or-later */
#include "can.h"
#include "transport.h"

/* All times on the simulated bus are in microseconds at nominal 1 Mbit/s,
 * including the inter-frame space, excluding data-dependent bit stuffing. */
typedef struct {
    SmFrame frame;
    SmDevice *source;
    int64_t ready, end;
    uint32_t priority;
    uint8_t bus;
} Packet;

typedef struct {
    int64_t free;
    GArray *pending;
} Wire;

static Wire wires[256], *active[SM_MAX_PORTS];
static unsigned active_count;
static GArray *arrivals, *delivery, *submitted;
static QEMUTimer *rx_timer;

static int by_end(const void *a, const void *b)
{
    const Packet *x = a, *y = b;
    return (x->end > y->end) - (x->end < y->end);
}

static void arm_timer(void)
{
    if (!delivery->len) {
        return;
    }
    Packet *p = &g_array_index(delivery, Packet, 0);
    int64_t delta = MAX(0, p->end - sm.tick * 1000);
    timer_mod(rx_timer, sm.tick_start + delta * sm.tick_length / 1000);
}

static void receive(void *opaque)
{
    int64_t start = sm_stamp();
    int64_t now = sm_time_ns() / 1000;
    unsigned count = 0;
    while (count < delivery->len) {
        Packet *p = &g_array_index(delivery, Packet, count);
        if (p->end > now) {
            break;
        }
        for (unsigned i = 0; i < sm.ncans; ++i) {
            SmDevice *d = sm.can[i];
            if (sm.bus[i] != p->bus || d == p->source || sm_offline()) {
                continue;
            }
            if (d->kind == SM_CAN) {
                sm_bx_receive(d, &p->frame);
            } else {
                sm_mcan_receive(d, &p->frame);
            }
        }
        count++;
    }
    g_array_remove_range(delivery, 0, count);
    arm_timer();
    sm_elapsed(SM_RX, start);
}

void sm_can_start(void)
{
    submitted = g_array_new(false, false, sizeof(Packet));
    arrivals = g_array_new(false, false, sizeof(Packet));
    delivery = g_array_new(false, false, sizeof(Packet));
    rx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, receive, NULL);
    for (unsigned i = 0; i < sm.ncans; ++i) {
        Wire *w = &wires[sm.bus[i]];
        if (!w->pending) {
            w->pending = g_array_new(false, false, sizeof(Packet));
        }
    }
}

void sm_can_clear(void)
{
    active_count = 0;
    timer_del(rx_timer);
    g_array_set_size(submitted, 0);
    g_array_set_size(arrivals, 0);
    g_array_set_size(delivery, 0);
    for (unsigned i = 0; i < sm.ncans; ++i) {
        Wire *wire = &wires[sm.bus[i]];
        wire->free = 0;
        g_array_set_size(wire->pending, 0);
    }
}

static void queue_frame(Packet packet)
{
    Wire *w = &wires[packet.bus];
    if (!w->pending) {
        sm_fail("unregistered CAN wire");
    }
    if (w->pending->len >= 4096) {
        ++sm.overflows;
        return;
    }
    uint32_t id = packet.frame.id;
    packet.priority = packet.frame.extended
        ? ((id >> 18) << 19) | (1u << 18) | (id & 0x3ffff)
        : id << 19;
    if (!w->pending->len) {
        active[active_count++] = w;
    }
    g_array_append_val(w->pending, packet);
    if (packet.source && (sm.can_sync & (1u << packet.source->io_index))) {
        g_array_append_val(submitted, packet);
    }
}

void sm_can_input(uint8_t wire, int64_t ready, uint32_t id, bool ext,
                  const uint8_t *data, unsigned len)
{
    Packet packet = {
        .frame = { .id = id, .extended = ext, .size = len },
        .bus = wire,
        .ready = ready,
    };
    memcpy(packet.frame.data, data, len);
    queue_frame(packet);
}

void sm_can_send(SmDevice *d, const SmFrame *frame)
{
    if (!sm_offline()) {
        queue_frame((Packet) { .source = d, .bus = sm.bus[d->io_index],
                             .frame = *frame, .ready = sm_time_ns() / 1000 });
    }
}

/* The host may submit several fragments at exactly the same instant.
 * Equal-priority frames in one stream must retain insertion order. */
static bool precedes(const Packet *a, const Packet *b)
{
    return a->priority == b->priority ? a->ready < b->ready :
           a->priority < b->priority;
}

static int winner(const Packet *items, unsigned n, int64_t begin)
{
    int head[2] = { -1, -1 };
    for (unsigned i = 0; i < n; ++i) {
        const Packet *p = &items[i];
        int *best = &head[p->source != NULL];
        if (p->ready <= begin && (*best < 0 || precedes(p, &items[*best]))) {
            *best = i;
        }
    }
    if (head[0] < 0 || head[1] < 0) {
        return MAX(head[0], head[1]);
    }
    const Packet *rx = &items[head[0]], *tx = &items[head[1]];
    if (rx->priority != tx->priority || rx->ready != tx->ready) {
        return precedes(rx, tx) ? head[0] : head[1];
    }
    /* Two transmitters using the same ID simultaneously would collide.
     * Serialize the two heads consistently on both sides of a shared wire.
     * Never compare the payloads of subsequent fragments within a stream. */
    if (rx->frame.size != tx->frame.size) {
        return head[rx->frame.size > tx->frame.size];
    }
    return head[memcmp(rx->frame.data, tx->frame.data, rx->frame.size) > 0];
}

static void arbitrate(Wire *wire)
{
    int64_t now = sm.tick * 1000;
    GArray *queue = wire->pending;
    while (queue->len) {
        Packet *items = (Packet *)queue->data;
        int64_t ready = items[0].ready;
        for (unsigned i = 1; i < queue->len; ++i) {
            ready = MIN(ready, items[i].ready);
        }
        int64_t begin = MAX(MAX(now, wire->free), ready);
        if (begin >= now + 1000) {
            return;
        }
        int best = winner(items, queue->len, begin);
        Packet p = items[best];
        g_array_remove_index(queue, best);
        p.end = wire->free = begin + (p.frame.extended ? 67 : 47) + p.frame.size * 8;
        if (p.source) {
            g_array_append_val(arrivals, p);
        } else {
            g_array_append_val(delivery, p);
        }
    }
}

static void write_frame(Packet *p, int64_t timestamp)
{
    sm_put8(&wire_out, p->source->io_index);
    sm_put64(&wire_out, timestamp);
    sm_put32(&wire_out, p->frame.id);
    sm_put8(&wire_out, p->frame.extended);
    sm_put8(&wire_out, p->frame.size);
    sm_put(&wire_out, p->frame.data, p->frame.size);
}

/* Optional QEMU -M can-sync mask: append one independent CAN packet after
 * the unchanged v7 state packet. Peer submissions arrive before the next
 * arbitration, in the same quantum as the sender's local TX queue. */
void sm_can_publish(void)
{
    unsigned pos = wire_out.data->len;
    unsigned count = sm_offline() ? 0 : submitted->len;
    sm_put32(&wire_out, 0);
    sm_put16(&wire_out, count);
    for (unsigned i = 0; i < count; ++i) {
        Packet *p = &g_array_index(submitted, Packet, i);
        write_frame(p, p->ready);
    }
    stl_le_p(wire_out.data->data + pos, wire_out.data->len - pos - 4);
    g_array_set_size(submitted, 0);
}

void sm_can_schedule(void)
{
    if (sm_offline()) {
        sm_can_clear();
    }
    unsigned remain = 0, waiting = delivery->len;
    for (unsigned i = 0; i < active_count; ++i) {
        Wire *w = active[i];
        arbitrate(w);
        if (w->pending->len) {
            active[remain++] = w;
        }
    }
    active_count = remain;
    if (delivery->len > waiting) {
        if (delivery->len > 1) {
            g_array_sort(delivery, by_end);
        }
        arm_timer();
    }
    if (arrivals->len > 1) {
        g_array_sort(arrivals, by_end);
    }
    unsigned count = 0;
    int64_t end = (sm.tick + 1) * 1000;
    while (count < arrivals->len && g_array_index(arrivals, Packet, count).end <= end) {
        ++count;
    }
    sm_put16(&wire_out, count);
    for (unsigned i = 0; i < count; ++i) {
        Packet *p = &g_array_index(arrivals, Packet, i);
        write_frame(p, p->end);
    }
    g_array_remove_range(arrivals, 0, count);
}
