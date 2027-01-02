/* SPDX-License-Identifier: GPL-2.0-or-later */
/* DWC2 device mode, programmed I/O. The virtual host submits tokens at
 * millisecond boundaries. All data and descriptors come from firmware. */
#include "transport.h"

enum {
    AHB = 0x008, RESET_CTL = 0x010, GINT = 0x014, GIMSK = 0x018,
    GRXSTSR = 0x01c, GRXSTSP = 0x020, DCTL = 0x804, DSTS = 0x808,
    DIEPMSK = 0x810, DOEPMSK = 0x814, DAINT = 0x818, DAINTMSK = 0x81c,
    DIEPEMPMSK = 0x834, DIEP = 0x900, DOEP = 0xb00, STRIDE = 0x20,
    EPINT = 8, EPTSIZ = 0x10, FIFO = 0x1000, XFRC = 1, STUP = 8,
    TXFE = 0x80, RXFLVL = 1 << 4, USBRST = 1 << 12, ENUMDNE = 1 << 13,
    STALL = 1 << 21, EPDIS = 1 << 30, XFRSIZ = 0x7ffff, MAX_OUT = 1024,
};
#define EPENA (1u << 31)
#define IN_EP(i) (DIEP + STRIDE * (i))
#define OUT_EP(i) (DOEP + STRIDE * (i))
#define REG(off) SM_REG(dev, (off))

typedef enum {
    DETACHED, BUS_RESET, ENUMERATE, DEVICE_DESC, SET_ADDRESS_NEXT, ADDRESS,
    STRING_DESC, PROBED, CONFIGURE, ACTIVE
} UsbPhase;

typedef struct {
    uint8_t *data;
    unsigned capacity, length, sent;
    int64_t timestamp;
} InTransfer;

typedef struct {
    uint8_t data[MAX_OUT];
    unsigned length, accepted;
    bool ready;
} HostPort;

typedef struct {
    unsigned last_ep, fifo_words, next_port, frame;
    uint32_t pending_in, connected, ep_irqs;
    UsbPhase phase;
    HostPort ports[SM_MAX_PORTS];
    InTransfer in[SM_MAX_PORTS];

    /* One shared OUT FIFO, independent of the next host request buffer. */
    uint8_t rx[MAX_OUT];
    bool receiving, setup;
    unsigned rx_ep, pos, packet_end, end;
    uint32_t status;

    uint8_t ctrl[128], indices[3];
    unsigned count, field, wait_frames;
    bool status_out, status_sent, probed, report;
    uint16_t vid, pid;
    char strings[3][65];
} UsbState;

/* The contiguous IN/OUT register banks use the same bit order as DAINT.
 * Keep raw interrupt flags, including masked ones, until firmware clears them. */
static void set_epint(SmDevice *dev, unsigned offset, uint32_t flags)
{
    UsbState *s = dev->state;
    unsigned i = (offset - DIEP) / STRIDE;
    REG(offset) = flags;
    s->ep_irqs = deposit32(s->ep_irqs, i, 1, flags && (i & 15) <= s->last_ep);
}

static void interrupt_update(SmDevice *dev)
{
    UsbState *s = dev->state;
    uint32_t bits = 0;
    for (uint32_t active = s->ep_irqs; active; active &= active - 1) {
        unsigned i = ctz32(active);
        uint32_t mask = i < 16 ? REG(DIEPMSK) : REG(DOEPMSK);
        mask |= i < 16 && (REG(DIEPEMPMSK) & (1u << i)) ? TXFE : 0;
        bits |= (REG(DIEP + i * STRIDE + EPINT) & mask) ? 1u << i : 0;
    }
    REG(DAINT) = bits;
    bits &= REG(DAINTMSK);
    REG(GINT) &= ~(3u << 18);
    REG(GINT) |= (bits & 0xffff ? 1u << 18 : 0) | (bits >> 16 ? 1u << 19 : 0);
    sm_irq(dev, 0, (REG(AHB) & 1) && (REG(GINT) & REG(GIMSK)));
}

static void clear_transfers(SmDevice *dev)
{
    UsbState *s = dev->state;
    s->phase = DETACHED;
    s->pending_in = s->ep_irqs = s->status = 0;
    s->receiving = s->status_out = s->status_sent = false;
    REG(GINT) = REG(DAINT) = REG(DIEPEMPMSK) = 0;
    for (unsigned i = 0; i <= s->last_ep; i++) {
        REG(IN_EP(i) + EPINT) = REG(OUT_EP(i) + EPINT) = 0;
    }
    sm_irq(dev, 0, false);
}

void sm_usb_reset(SmDevice *dev)
{
    UsbState *s = dev->state;
    if (s) {
        bool clear_desc = s->probed || s->vid || s->pid;
        for (unsigned i = 0; i <= s->last_ep; i++) {
            g_free(s->in[i].data);
        }
        memset(s, 0, sizeof(*s));
        s->report = clear_desc;
    } else {
        dev->state = s = g_new0(UsbState, 1);
    }
    s->last_ep = sm_number(dev, "numDevEp", 0);
    s->fifo_words = sm_number(dev, "totalFifoWords", 0);
    if (!s->last_ep || s->last_ep >= SM_MAX_PORTS || !s->fifo_words ||
        s->fifo_words > UINT16_MAX || dev->size < FIFO) {
        sm_fail("invalid OTG device configuration");
    }
    for (unsigned i = 0; i < sm.ncdc; i++) {
        if (!sm.ep[i] || sm.ep[i] > s->last_ep) {
            sm_fail("invalid USB bulk endpoint");
        }
    }
    REG(0x024) = s->fifo_words;
    REG(0x028) = REG(0x04c) = s->fifo_words << 16;
    for (unsigned off = 0x104; off <= 0x13c; off += 4) {
        REG(off) = s->fifo_words << 16;
    }
    REG(RESET_CTL) = 1u << 31; /* AHB idle; reset/flush bits self-clear */
    REG(0x040) = 0x4f54281a;
    REG(0x048) = s->last_ep << 10;
    REG(DCTL) = 2;
    clear_transfers(dev);
}

static void queue_packet(SmDevice *dev)
{
    UsbState *s = dev->state;
    unsigned out = OUT_EP(s->rx_ep);
    unsigned mps = s->setup ? 8 : MAX(1u, REG(out) & 0x7ff);
    unsigned len = MIN(s->end - s->pos, mps);
    s->packet_end = s->pos + len;
    s->status = s->rx_ep | (len << 4) | ((s->setup ? 6u : 2u) << 17);
    REG(GINT) |= RXFLVL;
    /* EP0 can be armed for three SETUPs at once. Cube's non-DMA PCD
     * reuses the remaining slots after a control write (SET_ADDRESS). */
    uint32_t size = REG(out + EPTSIZ);
    unsigned bytes = size & XFRSIZ, slots = (size >> 29) & 3;
    uint32_t remaining = bytes - MIN(bytes, len);
    unsigned setups = s->setup && slots ? slots - 1 : 0;
    REG(out + EPTSIZ) = remaining | (setups << 29);
}

static void receive_packet(SmDevice *dev, unsigned ep, const uint8_t *data,
                           unsigned len, bool setup)
{
    UsbState *s = dev->state;
    if (len) {
        memcpy(s->rx, data, len);
    }
    s->receiving = true;
    s->rx_ep = ep;
    s->pos = 0;
    s->end = len;
    s->setup = setup;
    queue_packet(dev);
}

static void finish_out(SmDevice *dev)
{
    UsbState *s = dev->state;
    unsigned out = OUT_EP(s->rx_ep);
    REG(out) &= ~EPENA;
    set_epint(dev, out + EPINT, REG(out + EPINT) | (s->setup ? STUP : XFRC));
    s->receiving = false;
}

uint32_t sm_usb_read(SmDevice *dev, uint32_t offset)
{
    UsbState *s = dev->state;
    uint32_t val = 0;
    if (offset == GRXSTSR) {
        return s->status;
    }
    if (offset == GRXSTSP) {
        val = s->status;
        s->status = 0;
        REG(GINT) &= ~RXFLVL;
        if (s->receiving && s->pos == s->end) {
            finish_out(dev); /* EP0 zero-length status stage */
        }
    } else if (offset == FIFO && s->receiving) {
        for (unsigned i = 0; i < 4 && s->pos < s->packet_end; i++) {
            val |= (uint32_t)s->rx[s->pos++] << (i * 8);
        }
        if (s->pos == s->packet_end) {
            if (s->pos == s->end) {
                finish_out(dev);
            } else {
                queue_packet(dev);
            }
        }
    } else if (offset >= DIEP && offset < DOEP && (offset & 31) == 0x18) {
        return s->fifo_words;
    } else {
        return offset < FIFO ? REG(offset) : 0;
    }
    interrupt_update(dev);
    return val;
}

static void complete_in(SmDevice *dev, unsigned ep)
{
    UsbState *s = dev->state;
    s->pending_in &= ~(1u << ep);
    REG(IN_EP(ep)) &= ~EPENA;
    REG(IN_EP(ep) + EPTSIZ) = 0;
    set_epint(dev, IN_EP(ep) + EPINT, XFRC);
}

static bool probing(UsbState *s)
{
    return s->phase == DEVICE_DESC || s->phase == STRING_DESC;
}

static void push_word(SmDevice *dev, unsigned ep, uint32_t val)
{
    UsbState *s = dev->state;
    InTransfer *tx = &s->in[ep];
    unsigned in = IN_EP(ep);
    unsigned count = MIN(4u, REG(in + EPTSIZ) & XFRSIZ);
    if (!(REG(in) & EPENA) || (s->pending_in & (1u << ep)) || !count ||
        tx->length + count > tx->capacity) {
        return;
    }
    for (unsigned i = 0; i < count; i++) {
        tx->data[tx->length++] = val >> (i * 8);
    }
    REG(in + EPTSIZ) -= count;
    if (REG(in + EPTSIZ) & XFRSIZ) {
        return;
    }
    set_epint(dev, in + EPINT, REG(in + EPINT) & ~TXFE);
    tx->sent = 0;
    if (ep) {
        s->pending_in |= 1u << ep;
        tx->timestamp = sm_time_ns();
    } else {
        if (probing(s)) {
            unsigned n = MIN(sizeof(s->ctrl) - s->count, tx->length);
            memcpy(s->ctrl + s->count, tx->data, n);
            s->count += n;
            s->status_out = tx->length < 64 || s->count >= s->ctrl[0] ||
                            s->count == sizeof(s->ctrl);
        }
        complete_in(dev, 0);
    }
}

void sm_usb_write(SmDevice *dev, uint32_t offset, uint32_t data, uint32_t mask)
{
    UsbState *s = dev->state;
    uint32_t written = data & mask;
    if (offset >= FIFO) {
        unsigned ep = offset / FIFO - 1;
        if (ep <= s->last_ep) {
            push_word(dev, ep, written >> (8 * dev->byte_off));
        }
    } else if (offset == RESET_CTL) {
        return;
    } else if (offset == GINT) {
        REG(GINT) &= ~written;
    } else if (offset >= DIEP && offset < 0xd00 && (offset & 31) == EPINT) {
        set_epint(dev, offset, REG(offset) & ~(written & ~TXFE));
    } else if (offset >= DIEP && offset < 0xd00 && !(offset & 31)) {
        unsigned ep = (offset - DIEP) / STRIDE; /* OUT occupies bits 16..31 */
        uint32_t val = sm_rmw(REG(offset), data, mask);
        REG(offset) = val;
        if (val & EPDIS) {
            REG(offset) &= ~(EPENA | EPDIS);
            s->pending_in &= ~(1u << ep);
            set_epint(dev, offset + EPINT, 2);
        } else if (ep <= s->last_ep && (val & EPENA)) {
            unsigned len = REG(offset + EPTSIZ) & XFRSIZ;
            if (!len) {
                s->status_out |= !ep && probing(s);
                complete_in(dev, ep);
            } else {
                InTransfer *tx = &s->in[ep];
                if (len > tx->capacity) {
                    tx->data = g_realloc(tx->data, len);
                    tx->capacity = len;
                }
                tx->length = 0;
                s->pending_in &= ~(1u << ep);
                set_epint(dev, offset + EPINT, TXFE);
            }
        }
    } else {
        uint32_t val = sm_rmw(REG(offset), data, mask);
        REG(offset) = val;
        if (offset == DCTL && (val & 2)) {
            clear_transfers(dev);
        }
    }
    interrupt_update(dev);
}

static void setup_request(SmDevice *dev, UsbPhase phase, uint8_t cmd,
                          uint16_t value, uint16_t lang, uint8_t len)
{
    UsbState *s = dev->state;
    uint8_t req[] = { len ? 0x80 : 0, cmd, value, value >> 8,
                      lang, lang >> 8, len, 0 };
    s->phase = phase;
    s->wait_frames = s->count = 0;
    s->status_sent = s->status_out = false;
    receive_packet(dev, 0, req, sizeof(req), true);
}

static void descriptor_done(UsbState *s)
{
    uint8_t *d = s->ctrl;
    if (s->phase == DEVICE_DESC) {
        if (s->count >= 18 && d[0] >= 18 && d[1] == 1) {
            s->vid = lduw_le_p(d + 8);
            s->pid = lduw_le_p(d + 10);
            memcpy(s->indices, d + 14, 3);
        }
        s->field = 0;
    } else {
        if (s->count >= 4 && d[1] == 3) {
            unsigned n = MIN(d[0], s->count);
            char *out = s->strings[s->field];
            for (unsigned i = 2; i + 1 < n; i += 2) {
                uint16_t c = lduw_le_p(d + i);
                if (c >= 32 && c <= 126) {
                    *out++ = c;
                }
            }
            *out = 0;
            g_strstrip(s->strings[s->field]);
        }
        s->field++;
    }
    s->status_out = false;
}

static void control_frame(SmDevice *dev, bool attached)
{
    UsbState *s = dev->state;
    bool ready = REG(DOEP + EPTSIZ) & (3u << 29);
    if (s->phase == DETACHED || (!attached && s->phase >= CONFIGURE)) {
        clear_transfers(dev);
        REG(GINT) = USBRST;
        if (attached || !s->probed) {
            s->phase = BUS_RESET;
        }
    } else if (s->phase == BUS_RESET) {
        if (!(REG(GINT) & USBRST)) {
            REG(GINT) |= ENUMDNE;
            s->phase = ENUMERATE;
        }
    } else if (s->status_out && !s->status_sent && !s->receiving &&
               (REG(DOEP) & EPENA)) {
        receive_packet(dev, 0, NULL, 0, false);
        s->status_sent = true;
    } else if (!s->receiving) {
        if (probing(s)) {
            if (!(s->status_sent && ready) && !((REG(DIEP) | REG(DOEP)) & STALL)
                && ++s->wait_frames < 8) {
                return;
            }
            REG(DIEP) &= ~STALL;
            REG(DOEP) &= ~STALL;
            descriptor_done(s);
            s->phase = s->phase == DEVICE_DESC ? SET_ADDRESS_NEXT : ADDRESS;
        }
        if (!ready) {
            return;
        }
        if (s->phase == ENUMERATE && !s->probed) {
            setup_request(dev, DEVICE_DESC, 6, 0x100, 0, 18);
        } else if (s->phase == ENUMERATE || s->phase == SET_ADDRESS_NEXT) {
            setup_request(dev, ADDRESS, 5, 1, 0, 0);
        } else if (s->phase == ADDRESS && !s->probed) {
            while (s->field < 3 && !s->indices[s->field]) {
                s->field++;
            }
            if (s->field < 3) {
                setup_request(dev, STRING_DESC, 6, 0x300 | s->indices[s->field],
                              0x409, 128);
            } else {
                s->probed = s->report = true;
                s->phase = PROBED;
            }
        } else if (s->phase == ADDRESS || s->phase == PROBED) {
            s->phase = PROBED;
            if (attached) {
                setup_request(dev, CONFIGURE, 9, 1, 0, 0);
            }
        } else if (s->phase == CONFIGURE) {
            s->phase = ACTIVE;
        }
    }
}

void sm_usb_input(void)
{
    SmDevice *dev = sm.otg;
    UsbState *s = dev->state;
    uint32_t out = 0;
    bool changed = false;
    s->connected = 0;
    for (unsigned i = 0; i < sm.ncdc; i++) {
        HostPort *p = &s->ports[i];
        unsigned ep = sm.ep[i];
        bool connected = sm_u8(&wire_in);
        p->accepted = 0;
        if (sm_u8(&wire_in) && !sm_offline() && (s->pending_in & (1u << ep))) {
            complete_in(dev, ep);
            changed = true;
        }
        if (connected) {
            s->connected |= 1u << ep;
            p->ready = sm_u8(&wire_in);
            p->length = sm_u16(&wire_in);
            if (p->length > sizeof(p->data)) {
                sm_fail("oversized CDC host request");
            }
            sm_read(&wire_in, p->data, p->length);
            out |= p->length ? 1u << i : 0;
        }
    }
    if (sm_offline()) {
        return;
    }
    /* An attached host supplies SOF even without bulk tokens. An idle,
     * already probed device with no host has no frame or endpoint work. */
    bool idle = !s->connected && s->probed && (s->phase == DETACHED || s->phase == PROBED);
    if (!idle && (REG(AHB) & 1) && !(REG(DCTL) & 2)) {
        REG(DSTS) = 6 | ((s->frame++ & 0x3fff) << 8);
        if (s->phase != ACTIVE || !s->connected) {
            control_frame(dev, s->connected != 0);
            changed = true;
        }
    }
    while (out && s->phase == ACTIVE && !s->receiving) {
        uint32_t next = out & (UINT32_MAX << s->next_port);
        unsigned i = ctz32(next ? next : out), ep = sm.ep[i];
        HostPort *p = &s->ports[i];
        out &= ~(1u << i);
        if ((REG(OUT_EP(ep)) & (EPENA | STALL)) != EPENA) {
            continue;
        }
        p->accepted = MIN(p->length, REG(OUT_EP(ep) + EPTSIZ) & XFRSIZ);
        if (p->accepted) {
            receive_packet(dev, ep, p->data, p->accepted, false);
            s->next_port = (i + 1) % sm.ncdc;
            changed = true;
        }
    }
    if (changed) {
        interrupt_update(dev);
    }
}

void sm_usb_output(void)
{
    SmDevice *dev = sm.otg;
    UsbState *s = dev->state;
    uint32_t pending = s->connected && !sm_offline() ? s->pending_in : 0;
    /* An unopened function must not stall other composite functions. */
    uint32_t complete = pending & ~s->connected;
    sm_put8(&wire_out, s->report);
    if (s->report) {
        sm_put16(&wire_out, s->vid);
        sm_put16(&wire_out, s->pid);
        for (unsigned i = 0; i < 3; i++) {
            sm_put_string(&wire_out, s->strings[i]);
        }
        s->report = false;
    }
    for (unsigned i = 0; i < sm.ncdc; i++) {
        unsigned ep = sm.ep[i];
        HostPort *p = &s->ports[i];
        sm_put16(&wire_out, p->accepted);
        if (!(pending & s->connected & (1u << ep)) || !p->ready) {
            sm_put16(&wire_out, 0);
            continue;
        }
        InTransfer *tx = &s->in[ep];
        unsigned n = MIN(tx->length - tx->sent, UINT16_MAX);
        sm_put16(&wire_out, n);
        sm_put64(&wire_out, tx->timestamp);
        sm_put(&wire_out, tx->data + tx->sent, n);
        tx->sent += n;
        complete |= tx->sent == tx->length ? 1u << ep : 0;
    }
    if (complete) {
        for (; complete; complete &= complete - 1) {
            complete_in(dev, ctz32(complete));
        }
        interrupt_update(dev);
    }
}
