import { encryptedSignals } from './fixtures/EncryptedSignals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DataChannelIndex } from '@/contracts';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import {
  DirectMqttLobbyClient,
  buildMqttPublishPacket,
  type MqttLobbyWebSocketConstructorLike,
  type MqttLobbyWebSocketLike,
} from '../transport/DirectMqttLobbyClient';
import { DirectMqttSignalingTransport } from '../transport/DirectMqttSignalingTransport';
import { DirectPathUpgrade } from '../transport/DirectPathUpgrade';
import type { RtcPeerSession } from '../transport/RtcPeerSession';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import {
  OverlayRelayPlane,
  encodeOverlayLsaFrame,
  encodeRelayUnicastFrame,
  tryDecodeOverlayFrame,
} from '../mesh/OverlayRelayPlane';
import { LinkStateRouter } from '../mesh/LinkStateRouter';
import { computeNodeTag16, type LinkStateAdvertisement } from '../mesh/OverlayTopologyModel';
import {
  DEFAULT_STUN_URLS,
  DEFAULT_TURN_CONFIG,
  DEFAULT_TURN_FETCH_TIMEOUT_MS,
  resolveIceServers,
} from '../TurnCredentialResolver';
import { onRequestPost } from '../../../../functions/api/turn-credentials';

// ============================================================================
// Shared Minimal In-Memory MQTT Broker + Trickle-ICE WebRTC Test Helpers
// ============================================================================

function encodeRemLen(len: number): number[] {
  const out: number[] = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function buildBrokerPublish(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = utf8ToBytes(topic);
  const payloadBytes = utf8ToBytes(payloadUtf8);
  const bodyLen = 2 + topicBytes.byteLength + payloadBytes.byteLength;
  const rem = encodeRemLen(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x30;
  for (const b of rem) out[off++] = b;
  out[off++] = (topicBytes.byteLength >> 8) & 0xff;
  out[off++] = topicBytes.byteLength & 0xff;
  out.set(topicBytes, off);
  off += topicBytes.byteLength;
  out.set(payloadBytes, off);
  return out;
}

interface SubRecord {
  ws: MqttLobbyWebSocketLike;
  subscriptions: Set<string>;
}

class MiniMqttBroker {
  private readonly clients = new Set<SubRecord>();
  readonly published: Array<{ topic: string; payload: string }> = [];
  dropPredicate: ((topic: string, payload: string) => boolean) | null = null;

  createWsCtor(): MqttLobbyWebSocketConstructorLike {
    const broker = this;
    return class MiniWs implements MqttLobbyWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      private readonly rec: SubRecord;

      constructor(_url: string) {
        this.rec = { ws: this, subscriptions: new Set() };
        queueMicrotask(() => {
          if (this.readyState === 3) return;
          broker.clients.add(this.rec);
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: Uint8Array | ArrayBuffer | string): void {
        if (this.readyState !== 1) return;
        const bytes =
          data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : utf8ToBytes(data);
        if (bytes.byteLength < 2) return;
        const type = (bytes[0] >> 4) & 0x0f;
        let pos = 1;
        let mult = 1;
        let remLen = 0;
        while (pos < bytes.byteLength) {
          const d = bytes[pos++];
          remLen += (d & 0x7f) * mult;
          if ((d & 0x80) === 0) break;
          mult *= 128;
        }
        const body = bytes.subarray(pos, pos + remLen);

        if (type === 1) {
          queueMicrotask(() => {
            if (this.readyState === 1) this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) });
          });
        } else if (type === 8) {
          const pidHi = body[0];
          const pidLo = body[1];
          let cursor = 2;
          const codes: number[] = [];
          while (cursor + 2 <= body.byteLength) {
            const len = (body[cursor] << 8) | body[cursor + 1];
            const topic = bytesToUtf8(body.subarray(cursor + 2, cursor + 2 + len));
            this.rec.subscriptions.add(topic);
            codes.push(0x00);
            cursor += 2 + len + 1;
          }
          const suback = new Uint8Array([0x90, 2 + codes.length, pidHi, pidLo, ...codes]);
          queueMicrotask(() => {
            if (this.readyState === 1) this.onmessage?.({ data: suback });
          });
        } else if (type === 3) {
          const tLen = (body[0] << 8) | body[1];
          const topic = bytesToUtf8(body.subarray(2, 2 + tLen));
          const payload = bytesToUtf8(body.subarray(2 + tLen));
          broker.published.push({ topic, payload });
          if (broker.dropPredicate?.(topic, payload)) return;
          const pkt = buildBrokerPublish(topic, payload);
          for (const sub of broker.clients) {
            if (sub.subscriptions.has(topic) && sub.ws.readyState === 1) {
              queueMicrotask(() => {
                if (sub.ws.readyState === 1) sub.ws.onmessage?.({ data: pkt.slice() });
              });
            }
          }
        } else if (type === 12) {
          queueMicrotask(() => {
            if (this.readyState === 1) this.onmessage?.({ data: new Uint8Array([0xd0, 0x00]) });
          });
        } else if (type === 14) {
          this.close();
        }
      }

      close(): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        broker.clients.delete(this.rec);
        this.onclose?.({});
      }
    };
  }
}

class ControlledDataChannel {
  label: string;
  id: number;
  ordered: boolean;
  binaryType = 'arraybuffer';
  readyState: RTCDataChannelState = 'connecting';
  bufferedAmount = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  remote: ControlledDataChannel | null = null;
  sentCount = 0;

  constructor(label: string, init?: RTCDataChannelInit) {
    this.label = label;
    this.id = init?.id ?? -1;
    this.ordered = init?.ordered ?? true;
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 'open' || !this.remote || this.remote.readyState !== 'open') {
      throw new Error('DataChannel not open');
    }
    this.sentCount += 1;
    const copy = data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
    const target = this.remote;
    queueMicrotask(() => {
      if (target.readyState === 'open') {
        target.onmessage?.({ data: copy.buffer } as MessageEvent);
      }
    });
  }

  openState(): void {
    if (this.readyState === 'connecting') this.readyState = 'open';
  }

  fireOpen(): void {
    if (this.readyState === 'open') this.onopen?.({ type: 'open' } as Event);
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.({ type: 'close' } as Event);
  }
}

class ControlledRtcFabric {
  private readonly pcs = new Map<string, ControlledPc>();
  private nextId = 1;
  readonly createdPcs: ControlledPc[] = [];
  keepGatheringIncomplete = false;
  offerRestartCalls = 0;
  requireTurn = false;
  dropProbes = false;

  createCtor(): typeof RTCPeerConnection {
    const fabric = this;
    return class BoundControlledPc extends ControlledPc {
      constructor(cfg?: RTCConfiguration) {
        super(fabric, cfg);
      }
    } as unknown as typeof RTCPeerConnection;
  }

  register(pc: ControlledPc): string {
    const id = `cpc_${this.nextId++}`;
    this.pcs.set(id, pc);
    this.createdPcs.push(pc);
    return id;
  }

  get(id: string): ControlledPc | undefined {
    return this.pcs.get(id);
  }
}

class ControlledPc {
  readonly pcId: string;
  signalingState: RTCSignalingState = 'stable';
  iceGatheringState: RTCIceGatheringState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: ((ev: Event) => void) | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;
  readonly channels = new Map<number, ControlledDataChannel>();
  readonly addedCandidates: RTCIceCandidateInit[] = [];
  private readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  private remotePcId: string | null = null;
  private paired = false;
  private ufrag = 1;
  private gatheredOnceForUfrag = 0;

  constructor(private readonly fabric: ControlledRtcFabric, public cfg?: RTCConfiguration) {
    this.pcId = fabric.register(this);
  }

  addEventListener(type: string, fn: (ev: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string): void {
    const ev = { type } as Event;
    if (type === 'iceconnectionstatechange') this.oniceconnectionstatechange?.(ev);
    if (type === 'connectionstatechange') this.onconnectionstatechange?.(ev);
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    const ch = new ControlledDataChannel(label, init);
    if (typeof init?.id === 'number') this.channels.set(init.id, ch);
    return ch as unknown as RTCDataChannel;
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    if (opts?.iceRestart) {
      this.fabric.offerRestartCalls += 1;
      this.ufrag += 1;
    }
    return {
      type: 'offer',
      sdp: `v=0\r\no=- ${this.pcId} ${this.ufrag} IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\na=ice-ufrag:u${this.ufrag}\r\n`,
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'answer',
      sdp: `v=0\r\no=- ${this.pcId} ${this.ufrag} IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\na=ice-ufrag:u${this.ufrag}\r\n`,
    };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.type === 'rollback') {
      this.localDescription = null;
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = { ...desc };
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    const curUfrag = this.ufrag;
    this.iceGatheringState = 'gathering';
    if (this.gatheredOnceForUfrag !== curUfrag) {
      this.gatheredOnceForUfrag = curUfrag;
      queueMicrotask(() => {
        if (this.connectionState === 'closed') return;
        const candStr = `candidate:1 1 udp 2122260223 203.0.113.10 54321 typ srflx pc=${this.pcId} u=${curUfrag}`;
        this.onicecandidate?.({
          candidate: {
            candidate: candStr,
            sdpMid: '0',
            sdpMLineIndex: 0,
            toJSON: () => ({ candidate: candStr, sdpMid: '0', sdpMLineIndex: 0 }),
          },
        } as unknown as RTCPeerConnectionIceEvent);
        if (!this.fabric.keepGatheringIncomplete) {
          this.iceGatheringState = 'complete';
          this.onicecandidate?.({ candidate: null } as unknown as RTCPeerConnectionIceEvent);
        }
      });
    }
    this.tryPair();
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { ...desc };
    const m = desc.sdp?.match(/a=pcid:(cpc_\d+)/);
    if (m) this.remotePcId = m[1];
    const u = desc.sdp?.match(/a=ice-ufrag:u(\d+)/);
    if (desc.type === 'offer' && u && Number(u[1]) > this.ufrag) {
      this.ufrag = Number(u[1]);
    }
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    this.tryPair();
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(cand);
    this.tryPair();
  }

  restartIce(): void {}

  setConfiguration(config: RTCConfiguration): void { this.cfg = config; }

  async getStats(): Promise<RTCStatsReport> {
    const local = this.cfg?.iceTransportPolicy === 'relay' ? 'relay' : 'host';
    return new Map<string, unknown>([
      ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
      ['pair', { type: 'candidate-pair', id: 'pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.009 }],
      ['l', { type: 'local-candidate', id: 'l', candidateType: local, address: '192.168.0.8' }],
      ['r', { type: 'remote-candidate', id: 'r', candidateType: 'host', address: '192.168.0.9' }],
    ]) as unknown as RTCStatsReport;
  }

  close(): void {
    if (this.connectionState === 'closed') return;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    for (const ch of this.channels.values()) ch.close();
    this.emit('iceconnectionstatechange');
    this.emit('connectionstatechange');
  }

  private tryPair(): void {
    if (this.paired || !this.localDescription || !this.remoteDescription || !this.remotePcId) return;
    const remote = this.fabric.get(this.remotePcId);
    if (!remote || !remote.localDescription || !remote.remoteDescription) return;
    if (this.addedCandidates.length === 0 || remote.addedCandidates.length === 0) return;

    if (this.fabric.requireTurn && (this.cfg?.iceTransportPolicy !== 'relay' || remote.cfg?.iceTransportPolicy !== 'relay')) return;
    if (this.fabric.dropProbes) {
      // Open SCTP channels with a one-way application blackhole.
      for (const ch of this.channels.values()) ch.send = () => {};
    }
    this.paired = true;
    remote.paired = true;
    for (const [id, ch] of this.channels.entries()) {
      const rch = remote.channels.get(id);
      if (rch) {
        ch.remote = rch;
        rch.remote = ch;
      }
    }
    queueMicrotask(() => {
      if (this.connectionState === 'closed' || remote.connectionState === 'closed') return;
      this.iceConnectionState = 'connected';
      this.connectionState = 'connected';
      remote.iceConnectionState = 'connected';
      remote.connectionState = 'connected';
      this.emit('iceconnectionstatechange');
      this.emit('connectionstatechange');
      remote.emit('iceconnectionstatechange');
      remote.emit('connectionstatechange');
      for (const ch of this.channels.values()) ch.openState();
      for (const ch of remote.channels.values()) ch.openState();
      for (const ch of this.channels.values()) ch.fireOpen();
      for (const ch of remote.channels.values()) ch.fireOpen();
    });
  }
}

const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// 1. [P0-4] DirectMqttLobbyClient Keep-Alive (`lastTxMs`) & Oversized Packet Guard
// ============================================================================

describe('[P0-4] DirectMqttLobbyClient — MQTT 3.1.1 lastTxMs Keep-Alive & Oversized Packet Guard', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends PINGREQ based on lastTxMs even while continuously receiving inbound PUBLISH packets (silent lobby observer)', async () => {
    vi.useFakeTimers();
    let nowMs = 10_000;
    const sockets: FakeKeepAliveWs[] = [];

    class FakeKeepAliveWs implements MqttLobbyWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      pingReqCount = 0;
      closedCount = 0;

      constructor(_url: string) {
        sockets.push(this);
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.({});
        }, 5);
      }

      send(data: Uint8Array | ArrayBuffer | string): void {
        const bytes =
          data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(0);
        const type = (bytes[0] >> 4) & 0x0f;
        if (type === 1) {
          setTimeout(() => this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) }), 5);
        } else if (type === 8) {
          setTimeout(() => this.onmessage?.({ data: new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]) }), 5);
        } else if (type === 12) {
          this.pingReqCount += 1;
          setTimeout(() => this.onmessage?.({ data: new Uint8Array([0xd0, 0x00]) }), 5);
        }
      }

      close(): void {
        this.readyState = 3;
        this.closedCount += 1;
      }
    }

    const receivedPublishes: string[] = [];
    const client = new DirectMqttLobbyClient({
      url: 'wss://broker.test/mqtt',
      wsCtor: FakeKeepAliveWs as unknown as MqttLobbyWebSocketConstructorLike,
      clientId: 'silent_observer',
      subscribeTopics: ['simmaster/v1/lobby/test/+'],
      onPublish: (_topic, payload) => receivedPublishes.push(payload),
      onConnected: () => {},
      pingIntervalMs: 300,
      pingTimeoutMs: 250,
      nowFn: () => nowMs,
    });

    client.start();
    nowMs += 30;
    await vi.advanceTimersByTimeAsync(30);
    expect(client.isReady).toBe(true);
    const ws = sockets[0];
    expect(ws.pingReqCount).toBe(0);

    // Feed inbound PUBLISH packets every 100ms (constantly refreshing lastRxMs) for 450ms (> pingIntervalMs=300ms)
    // while client transmits NOTHING! Client MUST still transmit PINGREQ to keep MQTT 3.1.1 broker alive!
    for (let step = 0; step < 5; step++) {
      nowMs += 100;
      ws.onmessage?.({ data: buildMqttPublishPacket('simmaster/v1/lobby/test/r1', `room-${step}`) });
      await vi.advanceTimersByTimeAsync(100);
    }

    expect(receivedPublishes).toHaveLength(5);
    expect(ws.pingReqCount).toBeGreaterThanOrEqual(1);
    expect(ws.closedCount).toBe(0);

    client.close();
  });

  it('rejects oversized MQTT packets (remLen > 256 KB) and malformed varints by cleanly recycling the socket', async () => {
    vi.useFakeTimers();
    const sockets: FakeOversizedWs[] = [];
    const disconnectReasons: string[] = [];

    class FakeOversizedWs implements MqttLobbyWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      closed = false;

      constructor(_url: string) {
        sockets.push(this);
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.({});
        }, 5);
      }

      send(data: Uint8Array | ArrayBuffer | string): void {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
        const type = (bytes[0] >> 4) & 0x0f;
        if (type === 1) {
          setTimeout(() => this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) }), 5);
        } else if (type === 8) {
          setTimeout(() => this.onmessage?.({ data: new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]) }), 5);
        }
      }

      close(): void {
        this.readyState = 3;
        this.closed = true;
      }
    }

    const client = new DirectMqttLobbyClient({
      url: 'wss://oversized.test/mqtt',
      wsCtor: FakeOversizedWs as unknown as MqttLobbyWebSocketConstructorLike,
      clientId: 'guard_client',
      subscribeTopics: ['simmaster/v1/lobby/test/+'],
      onPublish: () => {},
      onConnected: () => {},
      onDisconnected: (reason) => disconnectReasons.push(reason),
    });

    client.start();
    await vi.advanceTimersByTimeAsync(30);
    expect(client.isReady).toBe(true);

    // Craft a PUBLISH packet header whose remaining length = 300_000 bytes (> 256 * 1024)
    const oversizedHeader = new Uint8Array([0x30, ...encodeRemLen(300_000), 0x00, 0x01, 0x61]);
    sockets[0].onmessage?.({ data: oversizedHeader });

    expect(sockets[0].closed).toBe(true);
    expect(disconnectReasons).toContain('oversized-packet');
    // Immediately recycled onto a fresh socket
    expect(sockets.length).toBeGreaterThanOrEqual(2);

    await vi.advanceTimersByTimeAsync(30);
    expect(client.isReady).toBe(true);

    // Craft a malformed 5-byte remaining length varint (all high bits set)
    const malformedVarint = new Uint8Array([0x30, 0x80, 0x80, 0x80, 0x80, 0x01]);
    sockets[1].onmessage?.({ data: malformedVarint });
    expect(sockets[1].closed).toBe(true);
    expect(disconnectReasons).toContain('malformed-packet');

    client.close();
  });
});

// ============================================================================
// 2. [P0-7] DirectMqttSignalingTransport — Polite ICE Restart, Closed Ch3,
//    Offer Retransmit, disconnectPeer, Backpressure, Candidate Replay, pagehide
// ============================================================================

describe('[P0-7] DirectMqttSignalingTransport & WebRtcRoomTransport — WAN Signaling Hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries all TURN neighbors even when every direct candidate times out', () => {
    vi.useFakeTimers();
    const ids = [...'abcdefghij'], tried: string[] = [];
    const sessions = ids.map(peerId => ({
      peerId, joinedAtMs: 0, generation: 1, healthy: true, canUpgrade: true, send: vi.fn(),
    } as unknown as RtcPeerSession));
    const trials = new DirectPathUpgrade({
      self: 'z', trusted: () => true, now: Date.now, promote: vi.fn(),
      create(peerId) {
        tried.push(peerId);
        return { start: vi.fn(), onPresence: vi.fn(), close: vi.fn() } as unknown as RtcPeerSession;
      },
    });
    try {
      for (let i = 0; i < ids.length * 2; i++) {
        trials.tick(sessions);
        vi.advanceTimersByTime(8_000);
      }
      expect(tried).toEqual([...ids, ...ids]);
    } finally {
      trials.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['cooldown', 'network-change', 'blackhole', 'forced'] as const)(
    'preserves verified TURN until a bilateral direct trial succeeds (%s)', async mode => {
      vi.useFakeTimers();
      const broker = new MiniMqttBroker(), rtc = new ControlledRtcFabric();
      rtc.requireTurn = true;
      const opts = {
        roomCode: '111222', iceServers: [{ urls: 'turn:example.test:3478' }],
        mqttRelayUrls: ['wss://broker.local/mqtt'], wsCtor: broker.createWsCtor(),
        rtcPeerConnectionCtor: rtc.createCtor(), isTrustedPeer: () => true,
        iceTransportPolicy: (mode === 'forced' ? 'relay' : 'all') as RTCIceTransportPolicy,
      };
      const joined: string[] = [], messages: number[] = [], left: string[] = [];
      const callbacks = {
        onPeerJoin: (id: string) => joined.push(id), onPeerLeave: (id: string) => left.push(id),
        onMessage: (_id: string, _ch: DataChannelIndex, bytes: Uint8Array) => messages.push(...bytes),
      };
      const a = new DirectMqttSignalingTransport({ ...opts, selfId: 'a' }, callbacks);
      const b = new DirectMqttSignalingTransport({ ...opts, selfId: 'b' }, callbacks);
      try {
        await a.connect();
        await b.connect();
        await vi.advanceTimersByTimeAsync(9_000);
        expect(a.getDiagnostics().peers[0]).toMatchObject({ relayOnly: true });
        expect(a.getPeerDiagnosis('b')?.path).toBe('turn-relay');
        expect(rtc.createdPcs).toHaveLength(2);
        rtc.requireTurn = false;
        rtc.dropProbes = mode === 'blackhole';
        if (mode === 'cooldown') await vi.advanceTimersByTimeAsync(49_000);
        else a.triggerSelfHeal();
        b.send(1, Uint8Array.of(42), 'a');
        await vi.advanceTimersByTimeAsync(500);
        if (mode === 'blackhole' || mode === 'forced') {
          expect(a.getPeerDiagnosis('b')?.path).toBe('turn-relay');
          await vi.advanceTimersByTimeAsync(10_000);
          expect(rtc.createdPcs).toHaveLength(mode === 'forced' ? 2 : 4);
          expect(rtc.createdPcs.slice(2).every(pc => pc.connectionState === 'closed')).toBe(true);
          expect(rtc.createdPcs.slice(0, 2).every(pc => pc.connectionState === 'connected')).toBe(true);
        } else {
          expect(rtc.createdPcs).toHaveLength(4);
          expect(a.getPeerDiagnosis('b')?.path).toBe('lan-direct');
          expect(b.getPeerDiagnosis('a')?.path).toBe('lan-direct');
          expect(a.getDiagnostics().peers[0]).toMatchObject({ relayOnly: false });
          await vi.advanceTimersByTimeAsync(2_500);
          expect(rtc.createdPcs.slice(0, 2).every(pc => pc.connectionState === 'closed')).toBe(true);
        }
        a.send(1, Uint8Array.of(43), 'b');
        await vi.advanceTimersByTimeAsync(1);
        expect(messages).toEqual([42, 43]);
        expect(joined.sort()).toEqual(['a', 'b']);
        expect(left).toEqual([]);
      } finally {
        await a.close();
        await b.close();
        vi.useRealTimers();
      }
    },
  );

  it('sends targeted presence when a known trusted peer is left without a session', async () => {
    vi.useFakeTimers();
    const broker = new MiniMqttBroker(), rtc = new ControlledRtcFabric();
    const signals = encryptedSignals('111222');
    let trusted = false;
    const opts = {
      roomCode: '111222', iceServers: [], mqttRelayUrls: ['wss://broker.local/mqtt'],
      wsCtor: broker.createWsCtor(), rtcPeerConnectionCtor: rtc.createCtor(), isTrustedPeer: () => trusted,
    };
    const a = new DirectMqttSignalingTransport({ ...opts, selfId: 'a' });
    const b = new DirectMqttSignalingTransport({ ...opts, selfId: 'b' });
    try {
      await a.connect();
      await b.connect();
      await vi.advanceTimersByTimeAsync(100);
      expect(a.getPeerIds()).toEqual(['b']);
      for (const pc of rtc.createdPcs) pc.channels.get(13)?.close();
      broker.published.length = 0;
      await a.refreshAllPeerStats();
      expect(broker.published).toHaveLength(0);
      trusted = true;
      await a.refreshAllPeerStats();
      await vi.advanceTimersByTimeAsync(100);
      const deliveries = broker.published.map(msg => signals.read(msg.topic, msg.payload));
      expect(deliveries.filter(msg => msg.t === 'presence')).toEqual([
        expect.objectContaining({ t: 'presence', from: 'a', to: 'b', reply: true }),
      ]);
      expect(a.getPeerIds()).toEqual(['b']);
    } finally {
      await a.close();
      await b.close();
      vi.useRealTimers();
    }
  });

  it('unblocks asymmetric polite-peer WiFi->4G ICE restart via explicit ice-restart-req even when impolite pcState is still connected', async () => {
    let nowMs = 50_000;
    const signals = encryptedSignals('111222', '', () => nowMs);
    const broker = new MiniMqttBroker();
    const rtc = new ControlledRtcFabric();
    const wsCtor = broker.createWsCtor();
    const pcCtor = rtc.createCtor();

    const polite = new DirectMqttSignalingTransport({
      roomCode: '111222',
      iceServers: [],
      mqttRelayUrls: ['wss://broker.local/mqtt'],
      selfId: 'peer_aaa', // polite
      iceRestartBaseDelayMs: 20,
      iceRestartMaxDelayMs: 60,
      wsCtor,
      rtcPeerConnectionCtor: pcCtor,
      nowFn: () => nowMs,
    });
    const impolite = new DirectMqttSignalingTransport({
      roomCode: '111222',
      iceServers: [],
      mqttRelayUrls: ['wss://broker.local/mqtt'],
      selfId: 'peer_zzz', // impolite
      wsCtor,
      rtcPeerConnectionCtor: pcCtor,
      nowFn: () => nowMs,
    });

    await polite.connect();
    await impolite.connect();
    await settle(60);

    expect(polite.getPeerIds()).toEqual(['peer_zzz']);
    expect(impolite.getPeerIds()).toEqual(['peer_aaa']);
    expect(rtc.offerRestartCalls).toBe(0);

    // Advance virtual clock beyond OFFER_RESEND_COOLDOWN_MS (2500ms)
    nowMs += 3000;

    // Polite peer loses Wi-Fi -> transitions to disconnected while Impolite STILL sees connectionState === 'connected'!
    const politePc = rtc.createdPcs.find((p) => p.signalingState === 'stable' && p.localDescription?.type === 'answer')!;
    const impolitePc = rtc.createdPcs.find((p) => p !== politePc)!;
    expect(impolitePc.connectionState).toBe('connected');

    politePc.iceConnectionState = 'disconnected';
    politePc.connectionState = 'disconnected';
    politePc.emit('iceconnectionstatechange');

    await settle(80);

    // Verify polite published explicit `ice-restart-req` and impolite immediately initiated an ICE restart offer (gen 2)!
    const restartReqMsgs = broker.published.filter((m) => {
      try {
        return signals.read(m.topic, m.payload).t === 'ice-restart-req';
      } catch {
        return false;
      }
    });
    expect(restartReqMsgs.length).toBeGreaterThanOrEqual(1);
    expect(rtc.offerRestartCalls).toBeGreaterThanOrEqual(1);

    const gen2Offers = broker.published.filter((m) => {
      try {
        const p = signals.read(m.topic, m.payload);
        return p.t === 'offer' && p.gen === 2;
      } catch {
        return false;
      }
    });
    expect(gen2Offers.length).toBeGreaterThanOrEqual(1);

    await polite.close();
    await impolite.close();
  });

  it('retransmits unacknowledged have-local-offer on joinedNotified sessions and tears down closed ch3 zombies cleanly', async () => {
    let nowMs = 80_000;
    const signals = encryptedSignals('333444', '', () => nowMs);
    const broker = new MiniMqttBroker();
    const rtc = new ControlledRtcFabric();
    const wsCtor = broker.createWsCtor();
    const pcCtor = rtc.createCtor();

    const impoliteLeaves: string[] = [];
    const polite = new DirectMqttSignalingTransport({
      roomCode: '333444',
      iceServers: [],
      mqttRelayUrls: ['wss://broker.local/mqtt'],
      selfId: 'peer_aaa',
      wsCtor,
      rtcPeerConnectionCtor: pcCtor,
      nowFn: () => nowMs,
    });
    const impolite = new DirectMqttSignalingTransport(
      {
        roomCode: '333444',
        iceServers: [],
        mqttRelayUrls: ['wss://broker.local/mqtt'],
        selfId: 'peer_zzz',
        wsCtor,
        rtcPeerConnectionCtor: pcCtor,
        nowFn: () => nowMs,
      },
      { onPeerLeave: (id) => impoliteLeaves.push(id) },
    );

    await polite.connect();
    await impolite.connect();
    await settle(60);

    // 1. Drop gen-2 offer on the broker so impolite stays in have-local-offer while joinedNotified === true
    let droppedFirstGen2Offer = false;
    broker.dropPredicate = (_topic, payload) => {
      try {
        const p = signals.read(_topic, payload);
        if (p.t === 'offer' && p.gen === 2 && !droppedFirstGen2Offer) {
          droppedFirstGen2Offer = true;
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    };

    nowMs += 3000;
    impolite.requestIceRestart(['peer_aaa']);
    await settle(40);
    expect(droppedFirstGen2Offer).toBe(true);

    const impolitePc = rtc.createdPcs.find((p) => p.signalingState === 'have-local-offer')!;
    expect(impolitePc).toBeDefined();

    // Advance past OFFER_RESEND_COOLDOWN_MS and let polite reannounce presence -> impolite MUST retransmit gen-2 offer!
    nowMs += 3000;
    polite.reannouncePresence();
    await settle(60);

    const gen2Offers = broker.published.filter((m) => {
      try {
        const p = signals.read(m.topic, m.payload);
        return p.t === 'offer' && p.gen === 2;
      } catch {
        return false;
      }
    });
    expect(gen2Offers.length).toBeGreaterThanOrEqual(2);
    expect(impolitePc.signalingState).toBe('stable');

    // 2. Simulate ch3.onclose firing while pc.connectionState is STILL 'connected' (zombie DataChannel)
    const ch3 = impolitePc.channels.get(13)!;
    expect(impolitePc.connectionState).toBe('connected');
    ch3.close();

    expect(impolitePc.connectionState).toBe('closed');
    expect(impoliteLeaves).toEqual(['peer_aaa']);
    expect(impolite.getPeerIds()).toEqual([]);

    await polite.close();
    await impolite.close();
  });

  it('enforces Ch0/Ch1 bufferedAmount > 64KB backpressure guard, replays cached candidates while still gathering, supports disconnectPeer, and sends bye on pagehide', async () => {
    const broker = new MiniMqttBroker();
    const rtc = new ControlledRtcFabric();
    const signals = encryptedSignals('555666');
    rtc.keepGatheringIncomplete = true; // Keep iceGatheringState === 'gathering' (never 'complete')!
    const wsCtor = broker.createWsCtor();
    const pcCtor = rtc.createCtor();

    // Install lightweight window mock to verify pagehide listener registration & cleanup
    const windowListeners = new Map<string, Set<() => void>>();
    const prevWindow = (globalThis as Record<string, unknown>).window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (type: string, fn: () => void) => {
          const set = windowListeners.get(type) ?? new Set();
          set.add(fn);
          windowListeners.set(type, set);
        },
        removeEventListener: (type: string, fn: () => void) => {
          windowListeners.get(type)?.delete(fn);
        },
      },
    });

    try {
      const aLeaves: string[] = [];
      const bReceived: Array<{ ch: number; text: string }> = [];

      const transportA = new WebRtcRoomTransport(
        {
          roomCode: '555666',
          iceServers: [],
          mqttRelayUrls: ['wss://broker.local/mqtt'],
          strategies: ['mqtt'],
          selfId: 'peer_aaa',
          mqttWebSocketImpl: wsCtor,
          rtcPeerConnectionCtor: pcCtor,
        },
        { onPeerLeave: (id) => aLeaves.push(id) },
      );

      const transportB = new DirectMqttSignalingTransport(
        {
          roomCode: '555666',
          iceServers: [],
          mqttRelayUrls: ['wss://broker.local/mqtt'],
          selfId: 'peer_zzz',
          wsCtor,
          rtcPeerConnectionCtor: pcCtor,
        },
        { onMessage: (_p, ch, payload) => bReceived.push({ ch, text: bytesToUtf8(payload) }) },
      );

      await transportA.connect();
      await transportB.connect();
      await settle(60);

      expect(transportA.getPeerIds()).toEqual(['peer_zzz']);
      expect(transportB.getPeerIds()).toEqual(['peer_aaa']);

      // 1. Replay cached localCandidates on offer retry even when iceGatheringState === 'gathering'
      const politePc = rtc.createdPcs.find((p) => p.localDescription?.type === 'answer')!;
      expect(politePc.iceGatheringState).toBe('gathering');
      const iceCountBeforeRetry = broker.published.filter((m) => {
        try {
          const p = signals.read(m.topic, m.payload);
          return p.t === 'ice' && p.from === 'peer_aaa';
        } catch {
          return false;
        }
      }).length;
      // Re-inject a retried gen-1 offer into polite's inbox
      const impoliteOffer = broker.published.find((m) => {
        try {
          return signals.read(m.topic, m.payload).t === 'offer';
        } catch {
          return false;
        }
      })!;
      const retryOfferObj = { ...signals.read(impoliteOffer.topic, impoliteOffer.payload), id: 999_999 };
      // Publish retry offer via a throwaway client socket
      const inj = new wsCtor('wss://broker.local/mqtt');
      await settle(15);
      inj.send(buildMqttPublishPacket(impoliteOffer.topic, signals.seal('peer/peer_aaa', retryOfferObj)));
      await settle(40);
      inj.close();

      const iceCountAfterRetry = broker.published.filter((m) => {
        try {
          const p = signals.read(m.topic, m.payload);
          return p.t === 'ice' && p.from === 'peer_aaa';
        } catch {
          return false;
        }
      }).length;
      expect(iceCountAfterRetry).toBeGreaterThan(iceCountBeforeRetry);

      // 2. Backpressure guard: Ch0 & Ch1 dropped when bufferedAmount > 64KB, Ch2 & Ch3 still delivered
      const ch0 = politePc.channels.get(10)!;
      const ch1 = politePc.channels.get(11)!;
      const ch2 = politePc.channels.get(12)!;
      const ch3 = politePc.channels.get(13)!;
      ch0.bufferedAmount = 65 * 1024;
      ch1.bufferedAmount = 65 * 1024;
      ch2.bufferedAmount = 65 * 1024;
      ch3.bufferedAmount = 65 * 1024;

      transportA.send(0, utf8ToBytes('drop-ch0'), 'peer_zzz');
      transportA.send(1, utf8ToBytes('drop-ch1'), 'peer_zzz');
      transportA.send(2, utf8ToBytes('keep-ch2'), 'peer_zzz');
      transportA.send(3, utf8ToBytes('keep-ch3'), 'peer_zzz');
      await settle(30);

      expect(bReceived).toEqual([
        { ch: 2, text: 'keep-ch2' },
        { ch: 3, text: 'keep-ch3' },
      ]);

      // 3. pagehide fires bye on presence topic
      const byeCountBefore = broker.published.filter((m) => {
        try {
          return signals.read(m.topic, m.payload).t === 'bye';
        } catch {
          return false;
        }
      }).length;
      expect(windowListeners.get('pagehide')?.size ?? 0).toBeGreaterThanOrEqual(2);
      for (const fn of Array.from(windowListeners.get('pagehide') ?? [])) fn();
      const byeCountAfter = broker.published.filter((m) => {
        try {
          return signals.read(m.topic, m.payload).t === 'bye';
        } catch {
          return false;
        }
      }).length;
      expect(byeCountAfter).toBeGreaterThan(byeCountBefore);

      // 4. WebRtcRoomTransport.disconnectPeer() forwards cleanly to DirectMqttSignalingTransport
      // Re-open fresh pair without pagehide bye interference to test explicit disconnectPeer
      await transportA.close();
      await transportB.close();
      expect(windowListeners.get('pagehide')?.size ?? 0).toBe(0);

      const transportC = new WebRtcRoomTransport(
        {
          roomCode: '777888',
          iceServers: [],
          mqttRelayUrls: ['wss://broker.local/mqtt'],
          strategies: ['mqtt'],
          selfId: 'peer_ccc',
          mqttWebSocketImpl: wsCtor,
          rtcPeerConnectionCtor: pcCtor,
        },
        { onPeerLeave: (id) => aLeaves.push(id) },
      );
      const transportD = new WebRtcRoomTransport({
        roomCode: '777888',
        iceServers: [],
        mqttRelayUrls: ['wss://broker.local/mqtt'],
        strategies: ['mqtt'],
        selfId: 'peer_ddd',
        mqttWebSocketImpl: wsCtor,
        rtcPeerConnectionCtor: pcCtor,
      });
      await transportC.connect();
      await transportD.connect();
      await settle(60);
      expect(transportC.getPeerIds()).toEqual(['peer_ddd']);

      transportC.disconnectPeer('peer_ddd');
      expect(transportC.getPeerIds()).toEqual([]);
      expect(aLeaves).toContain('peer_ddd');
      await settle(30);
      expect(transportD.getPeerIds()).toEqual([]);

      await transportC.close();
      await transportD.close();
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: prevWindow,
      });
    }
  });
});

// ============================================================================
// 3. [P0-5 & P1-4] OverlayRelayPlane & LinkStateRouter — Asymmetric Failover,
//    Direct Recovery, lossTier, Urgent Ch3 LSA & Route-Switch Hysteresis
// ============================================================================

describe('[P0-5 & P1-4] OverlayRelayPlane & LinkStateRouter — Asymmetric Failover, Urgent Ch3 LSA & Hysteresis', () => {
  it('fails over immediately to relay on asymmetric direct-link timeout, delivers relayed frames, sends urgent LSA on Ch3, and heals on direct activity', () => {
    let nowMs = 10_000;
    const sentLog: Array<{ from: string; to: string; ch: DataChannelIndex; bytes: Uint8Array }> = [];
    const deliveredToA: Array<{ origin: string; ch: DataChannelIndex; text: string }> = [];
    const deliveredToC: Array<{ origin: string; ch: DataChannelIndex; text: string }> = [];
    let directAcBlocked = false;

    const planes = new Map<string, OverlayRelayPlane>();

    const makePlane = (
      id: string,
      onDeliver?: (origin: string, ch: DataChannelIndex, payload: Uint8Array) => void,
    ) => {
      const plane = new OverlayRelayPlane({
        selfPeerId: id,
        role: 'player',
        deviceClass: 'desktop',
        neighborTimeoutMs: 2000,
        lsaExpireMs: 10_000,
        enableTimers: false,
        nowFn: () => nowMs,
        callbacks: {
          sendDirectBytes: (ch, bytes, directPeerId) => {
            sentLog.push({ from: id, to: directPeerId, ch, bytes });
            if (directAcBlocked && ((id === 'A' && directPeerId === 'C') || (id === 'C' && directPeerId === 'A'))) {
              return;
            }
            planes.get(directPeerId)?.handleInboundBytes(id, ch, bytes);
          },
          deliverInnerBytes: (origin, ch, payload) => {
            onDeliver?.(origin, ch, payload);
          },
        },
      });
      planes.set(id, plane);
      return plane;
    };

    const planeA = makePlane('A', (origin, ch, p) => deliveredToA.push({ origin, ch, text: bytesToUtf8(p) }));
    const planeB = makePlane('B');
    const planeC = makePlane('C', (origin, ch, p) => deliveredToC.push({ origin, ch, text: bytesToUtf8(p) }));

    // Full triangle A <-> B <-> C + direct A <-> C
    planeA.onDirectPeerJoin('B', 10, 'ipv6');
    planeB.onDirectPeerJoin('A', 10, 'ipv6');
    planeB.onDirectPeerJoin('C', 10, 'ipv6');
    planeC.onDirectPeerJoin('B', 10, 'ipv6');
    planeA.onDirectPeerJoin('C', 15, 'ipv4-direct');
    planeC.onDirectPeerJoin('A', 15, 'ipv4-direct');

    // Anti-spoof sanity check while A <-> C is healthy: B spoofing origin='C' MUST be dropped by A!
    const spoofedWhileHealthy = encodeRelayUnicastFrame({
      channel: 3,
      ttl: 3,
      hops: 1,
      packetId: 1001,
      originId: 'C',
      targetId: 'A',
      payload: utf8ToBytes('spoofed'),
    });
    planeA.handleInboundBytes('B', 3, spoofedWhileHealthy);
    expect(deliveredToA).toHaveLength(0);

    // Direct link A <-> C silently blackholes (ICE stays open for 20s, so NO onDirectPeerLeave!)
    directAcBlocked = true;
    sentLog.length = 0;

    // Keep A<->B and B<->C alive across 2.2s while A<->C has zero activity
    nowMs += 1100;
    planeA.recordDirectActivity('B');
    planeB.recordDirectActivity('A');
    planeB.recordDirectActivity('C');
    planeC.recordDirectActivity('B');

    nowMs += 1100;
    planeA.recordDirectActivity('B');
    planeB.recordDirectActivity('A');
    planeB.recordDirectActivity('C');
    planeC.recordDirectActivity('B');

    // Tick maintenance on A & C -> both sweep timed-out direct link A<->C into degradedDirectPeers!
    planeA.tickMaintenance(nowMs, true);
    planeC.tickMaintenance(nowMs, true);

    // 1. Urgent LSAs from neighbor timeout MUST have been dispatched on reliable Ch3 (NOT unreliable Ch1!)
    const urgentLsaSends = sentLog.filter((s) => {
      const dec = tryDecodeOverlayFrame(s.bytes, nowMs);
      return dec?.kind === 'lsa' && dec.lsa.urgent;
    });
    expect(urgentLsaSends.length).toBeGreaterThanOrEqual(2);
    expect(urgentLsaSends.every((s) => s.ch === 3)).toBe(true);

    // 2. Both A and C moved each other to degradedDirectPeers and failed over to indirect relay via B!
    expect(planeA.hasDirectPeer('C')).toBe(false);
    expect(planeA.isDegradedDirectPeer('C')).toBe(true);
    expect(planeA.hasIndirectPeer('C')).toBe(true);
    expect(planeC.hasDirectPeer('A')).toBe(false);
    expect(planeC.isDegradedDirectPeer('A')).toBe(true);
    expect(planeC.hasIndirectPeer('A')).toBe(true);

    // 3. Relayed traffic A -> B -> C and C -> B -> A succeeds immediately (ZERO blackhole!)
    expect(planeA.sendIndirectUnicast(3, utf8ToBytes('hello-over-B'), 'C')).toBe(true);
    expect(planeC.sendIndirectUnicast(3, utf8ToBytes('reply-over-B'), 'A')).toBe(true);
    expect(deliveredToC).toEqual([{ origin: 'A', ch: 3, text: 'hello-over-B' }]);
    expect(deliveredToA).toEqual([{ origin: 'C', ch: 3, text: 'reply-over-B' }]);

    // 4. Direct link A <-> C recovers! A single direct packet heals degradedDirectPeers back into directPeers!
    directAcBlocked = false;
    nowMs += 500;
    // Simulate a normal non-overlay direct payload arriving from C on A, and recordDirectActivity('A') on C
    expect(planeA.handleInboundBytes('C', 0, utf8ToBytes('normal-pose'))).toBe(false);
    planeC.recordDirectActivity('A');

    expect(planeA.hasDirectPeer('C')).toBe(true);
    expect(planeA.isDegradedDirectPeer('C')).toBe(false);
    expect(planeA.hasIndirectPeer('C')).toBe(false);
    expect(planeC.hasDirectPeer('A')).toBe(true);
    expect(planeC.isDegradedDirectPeer('A')).toBe(false);

    planeA.stop();
    planeB.stop();
    planeC.stop();
  });

  it('serializes lossTier in WireOverlayLsaJson and dispatches non-urgent LSAs on Ch1 vs urgent LSAs on Ch3', () => {
    const lsa: LinkStateAdvertisement = {
      originId: 'node-A',
      originTag: computeNodeTag16('node-A'),
      seq: 7,
      role: 'player',
      deviceClass: 'browser-pc',
      activeRelayFlows: 2,
      isDualStack: true,
      isBackgroundTab: false,
      urgent: true,
      lsaTtl: 5,
      timestampMs: 1234,
      neighbors: [
        { neighborId: 'node-B', neighborTag: computeNodeTag16('node-B'), rttMs: 22, transport: 'ipv6', lossTier: 2 },
        { neighborId: 'node-C', neighborTag: computeNodeTag16('node-C'), rttMs: 48, transport: 'turn', lossTier: 3 },
      ],
    };

    const encoded = encodeOverlayLsaFrame(lsa);
    const decoded = tryDecodeOverlayFrame(encoded, 5678);
    expect(decoded?.kind).toBe('lsa');
    if (decoded?.kind !== 'lsa') throw new Error('expected lsa');
    expect(decoded.lsa.neighbors[0].lossTier).toBe(2);
    expect(decoded.lsa.neighbors[1].lossTier).toBe(3);

    // Verify channel selection on OverlayRelayPlane: periodic LSA -> Ch1, role-change urgent LSA -> Ch3
    const sentChannels: Array<{ ch: DataChannelIndex; urgent: boolean }> = [];
    const plane = new OverlayRelayPlane({
      selfPeerId: 'node-A',
      role: 'player',
      enableTimers: false,
      callbacks: {
        sendDirectBytes: (ch, bytes) => {
          const d = tryDecodeOverlayFrame(bytes);
          if (d?.kind === 'lsa') sentChannels.push({ ch, urgent: d.lsa.urgent });
        },
        deliverInnerBytes: () => {},
      },
    });
    plane.onDirectPeerJoin('node-B', 12, 'ipv6');
    sentChannels.length = 0;

    plane.tickMaintenance(Date.now(), true); // non-urgent periodic LSA -> Ch1
    plane.setLocalRole('admin'); // urgent role-change LSA -> Ch3

    expect(sentChannels).toEqual([
      { ch: 1, urgent: false },
      { ch: 3, urgent: true },
    ]);
    plane.stop();
  });

  it('prevents RTT jitter flapping via LinkStateRouter route-switch hysteresis (>= 15ms or >= 15% improvement required)', () => {
    let nowMs = 1000;
    const makeLsa = (
      router: LinkStateRouter,
      originId: string,
      seq: number,
      neighbors: Array<{ id: string; rttMs: number }>,
    ): LinkStateAdvertisement => ({
      originId,
      originTag: router.registerNodeTag(originId),
      seq,
      role: 'player',
      deviceClass: 'desktop',
      activeRelayFlows: 0,
      isDualStack: true,
      isBackgroundTab: false,
      urgent: false,
      lsaTtl: 6,
      timestampMs: nowMs,
      neighbors: neighbors.map((n) => ({
        neighborId: n.id,
        neighborTag: router.registerNodeTag(n.id),
        rttMs: n.rttMs,
        transport: 'ipv6',
        lossTier: 0,
      })),
    });

    const routerA = new LinkStateRouter('A', { deviceClass: 'desktop', nowMs });
    // Two parallel 2-hop relay paths to C:
    // Via R1: 50 + 50 = 100ms
    // Via R2: 52 + 52 = 104ms
    routerA.upsertDirectNeighbor('R1', 50, 'ipv6', nowMs);
    routerA.upsertDirectNeighbor('R2', 52, 'ipv6', nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'R1', 1, [{ id: 'A', rttMs: 50 }, { id: 'C', rttMs: 50 }]), nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'R2', 1, [{ id: 'A', rttMs: 52 }, { id: 'C', rttMs: 52 }]), nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'C', 1, [{ id: 'R1', rttMs: 50 }, { id: 'R2', rttMs: 52 }]), nowMs);

    expect(routerA.getRoute('C')?.nextHopId).toBe('R1');
    expect(routerA.getRoute('C')?.estimatedRttMs).toBe(100);

    // Small RTT jitter: R2 improves to 46 + 46 = 92ms (8ms / 8% improvement < 15ms and < 15%)
    // Hysteresis MUST retain R1!
    nowMs += 200;
    routerA.upsertDirectNeighbor('R2', 46, 'ipv6', nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'R2', 2, [{ id: 'A', rttMs: 46 }, { id: 'C', rttMs: 46 }]), nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'C', 2, [{ id: 'R1', rttMs: 50 }, { id: 'R2', rttMs: 46 }]), nowMs);
    expect(routerA.getRoute('C')?.nextHopId).toBe('R1');

    // Genuine significant improvement: R2 drops to 42 + 42 = 84ms (16ms / 16% improvement >= 15ms!)
    // Router MUST now switch cleanly to R2!
    nowMs += 200;
    routerA.upsertDirectNeighbor('R2', 42, 'ipv6', nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'R2', 3, [{ id: 'A', rttMs: 42 }, { id: 'C', rttMs: 42 }]), nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'C', 3, [{ id: 'R1', rttMs: 50 }, { id: 'R2', rttMs: 42 }]), nowMs);
    expect(routerA.getRoute('C')?.nextHopId).toBe('R2');
    expect(routerA.getRoute('C')?.estimatedRttMs).toBe(84);

    // Verify percentage threshold (>= 15%) on low-RTT paths:
    // Bring R2 to 20 + 20 = 40ms and R1 to 16 + 16 = 32ms (8ms < 15ms, but 8/40 = 20% >= 15%!)
    nowMs += 200;
    routerA.upsertDirectNeighbor('R2', 20, 'ipv6', nowMs);
    routerA.upsertDirectNeighbor('R1', 16, 'ipv6', nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'R2', 4, [{ id: 'A', rttMs: 20 }, { id: 'C', rttMs: 20 }]), nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'R1', 4, [{ id: 'A', rttMs: 16 }, { id: 'C', rttMs: 16 }]), nowMs);
    routerA.ingestLsa(makeLsa(routerA, 'C', 4, [{ id: 'R1', rttMs: 16 }, { id: 'R2', rttMs: 20 }]), nowMs);
    expect(routerA.getRoute('C')?.nextHopId).toBe('R1');
  });
});

// ============================================================================
// 4. [P1-2 & Security P1-4] TurnCredentialResolver Timeout & /api/turn-credentials Hardening
// ============================================================================

describe('[P1-2 & Security P1-4] TurnCredentialResolver Timeout & /api/turn-credentials Hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('aborts stalled /api/turn-credentials fetch via AbortController timeout and degrades cleanly to STUN defaults', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'true');
    expect(DEFAULT_TURN_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(3000);
    expect(DEFAULT_TURN_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(4000);

    let capturedSignal: AbortSignal | undefined;
    const stalledFetch = ((_url: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }) as typeof fetch;

    const t0 = Date.now();
    const res = await resolveIceServers(
      { ...DEFAULT_TURN_CONFIG, mode: 'cf-functions', cfEndpointUrl: '/api/turn-credentials' },
      { peerId: 'sm1_timeout', fetchImpl: stalledFetch, timeoutMs: 40 },
    );
    const elapsed = Date.now() - t0;

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    expect(res.turnActive).toBe(false);
    expect(res.error).toBe('TURN_FETCH_TIMEOUT');
    expect(res.iceServers).toHaveLength(DEFAULT_STUN_URLS.length);
  });

  it('hardens /api/turn-credentials against malformed JSON bodies, non-string playerId/turnstileToken, and passes remoteip + AbortSignal.timeout(4000) to Turnstile', async () => {
    const baseEnv = {
      TURN_SHARED_SECRET: 'test-coturn-secret-123',
      TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
    };

    // 1. Malformed / non-object JSON payloads (`null`, `[]`, `{ playerId: 12345 }`, `{ playerId: '!!!' }`)
    //    must NEVER throw 500 and must safely fall back to `:guest`!
    for (const rawBody of ['null', '[]', '"str"', JSON.stringify({ playerId: 12345 }), JSON.stringify({ playerId: '!!!' })]) {
      const req = new Request('https://simmaster.example/api/turn-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      const res = await onRequestPost({ request: req, env: baseEnv });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { iceServers: Array<{ username: string; credential: string }> };
      expect(data.iceServers[0].username).toMatch(/^\d+:guest$/);
      expect(data.iceServers[0].credential).toMatch(/^[A-Za-z0-9+/]{27}=$/);
    }

    // 2. Non-string or blank turnstileToken rejected with 403 TURNSTILE_REQUIRED
    const turnstileEnv = { ...baseEnv, TURNSTILE_SECRET_KEY: 'ts-secret' };
    for (const badTokenBody of [{ turnstileToken: 999 }, { turnstileToken: '   ' }, { turnstileToken: ['a'] }]) {
      const req = new Request('https://simmaster.example/api/turn-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badTokenBody),
      });
      const res = await onRequestPost({ request: req, env: turnstileEnv });
      expect(res.status).toBe(403);
      const data = (await res.json()) as { error: string };
      expect(data.error).toBe('TURNSTILE_REQUIRED');
    }

    // 3. Valid turnstileToken passes CF-Connecting-IP as remoteip AND passes AbortSignal to siteverify
    const captured: { form: URLSearchParams | null; signal?: AbortSignal } = { form: null };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
      captured.form = init?.body instanceof URLSearchParams ? init.body : null;
      captured.signal = init?.signal ?? undefined;
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const okReq = new Request('https://simmaster.example/api/turn-credentials', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.77',
      },
      body: JSON.stringify({ playerId: 'alice_01', turnstileToken: 'valid-token-xyz' }),
    });
    const okRes = await onRequestPost({ request: okReq, env: turnstileEnv });
    expect(okRes.status).toBe(200);
    expect(captured.form?.get('secret')).toBe('ts-secret');
    expect(captured.form?.get('response')).toBe('valid-token-xyz');
    expect(captured.form?.get('remoteip')).toBe('203.0.113.77');
    expect(captured.signal).toBeDefined();
    const okData = (await okRes.json()) as { iceServers: Array<{ username: string }> };
    expect(okData.iceServers[0].username).toMatch(/^\d+:alice_01$/);
  });

  it('calls Cloudflare Realtime TURN generate-ice-servers with Bearer token, ttl, sanitized customIdentifier, normalizes legacy object payloads, and falls back to coturn when configured', async () => {
    const calls: Array<{ url: string; auth: string | null; body: unknown; hasSignal: boolean }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        auth: headers.get('Authorization'),
        body: init?.body ? JSON.parse(String(init.body)) : null,
        hasSignal: Boolean(init?.signal),
      });
      // Simulate legacy single-object iceServers payload containing both STUN and TURN URLs
      return new Response(
        JSON.stringify({
          iceServers: {
            urls: [
              'stun:stun.cloudflare.com:3478',
              'turn:turn.cloudflare.com:3478?transport=udp',
              'turns:turn.cloudflare.com:443?transport=tcp',
            ],
            username: 'cf-user-legacy',
            credential: 'cf-cred-legacy',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const req = new Request('https://simmaster.example/api/turn-credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerId: 'alice/01!@#' }),
    });
    const res = await onRequestPost({
      request: req,
      env: {
        CF_TURN_KEY_ID: 'turn-key-abc',
        CF_TURN_API_TOKEN: 'cf-secret-token',
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(calls).toEqual([
      {
        url: 'https://rtc.live.cloudflare.com/v1/turn/keys/turn-key-abc/credentials/generate-ice-servers',
        auth: 'Bearer cf-secret-token',
        body: { ttl: 3600, customIdentifier: 'alice01' },
        hasSignal: true,
      },
    ]);
    const data = (await res.json()) as { iceServers: Array<{ urls: string[]; username: string; credential: string }> };
    expect(data.iceServers).toEqual([
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'cf-user-legacy',
        credential: 'cf-cred-legacy',
      },
    ]);

    // When CF upstream fails and coturn fallback is also configured, degrade cleanly to coturn
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('cf upstream timeout'));
    const fallbackRes = await onRequestPost({
      request: new Request('https://simmaster.example/api/turn-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerId: 'bob_02' }),
      }),
      env: {
        CF_TURN_KEY_ID: 'turn-key-abc',
        CF_TURN_API_TOKEN: 'cf-secret-token',
        TURN_SHARED_SECRET: 'fallback-secret',
        TURN_URLS: 'turn:backup.example.com:3478?transport=udp',
      },
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackData = (await fallbackRes.json()) as { iceServers: Array<{ urls: string[]; username: string }> };
    expect(fallbackData.iceServers[0].urls).toEqual(['turn:backup.example.com:3478?transport=udp']);
    expect(fallbackData.iceServers[0].username).toMatch(/^\d+:bob_02$/);
  });
});
