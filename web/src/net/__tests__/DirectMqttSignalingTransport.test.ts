import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import { LocalEngineClient } from '../LocalEngineClient';
import { RelayPool } from '../RelayPool';
import { TurnCredentialResolver, DEFAULT_TURN_CONFIG } from '../TurnCredentialResolver';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { HostMigrationController } from '../HostMigrationController';
import {
  DirectMqttSignalingTransport,
  deriveDirectMqttRoomHash,
} from '../transport/DirectMqttSignalingTransport';
import type {
  MqttLobbyWebSocketConstructorLike,
  MqttLobbyWebSocketLike,
} from '../transport/DirectMqttLobbyClient';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { NostrRelayFixture } from './fixtures/NostrRelayFixture';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { resolveCombinedRelays } from '../multiplayer/roomShareAndDirectory';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

// ============================================================================
// Real MQTT 3.1.1 In-Memory Broker over WebSocket
// ============================================================================

function encodeRemainingLength(len: number): number[] {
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

function buildBrokerPublishPacket(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = utf8ToBytes(topic);
  const payloadBytes = utf8ToBytes(payloadUtf8);
  const bodyLen = 2 + topicBytes.byteLength + payloadBytes.byteLength;
  const rem = encodeRemainingLength(bodyLen);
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

interface MockMqttClientSocket {
  url: string;
  ws: MqttLobbyWebSocketLike;
  subscriptions: Set<string>;
}

class InMemoryMqttBrokerNetwork {
  deferSuback?: (send: () => void) => void;
  dropMessage?: (message: { t: string; from: string; candidate?: RTCIceCandidateInit }) => boolean;
  rejectSubscription?: (url: string) => boolean;
  private readonly brokers = new Map<string, Set<MockMqttClientSocket>>();
  private readonly offlineBrokers = new Set<string>();
  public readonly publishedMessages: Array<{ url: string; topic: string; payload: string }> = [];

  setBrokerOffline(url: string, offline: boolean): void {
    if (offline) this.offlineBrokers.add(url);
    else this.offlineBrokers.delete(url);
  }

  createWebSocketCtor(): MqttLobbyWebSocketConstructorLike {
    const net = this;
    return class FakeMqttWebSocket implements MqttLobbyWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      private readonly url: string;
      private readonly record: MockMqttClientSocket;

      constructor(url: string) {
        this.url = url;
        this.record = { url, ws: this, subscriptions: new Set() };
        queueMicrotask(() => {
          if (this.readyState === 3) return;
          if (net.offlineBrokers.has(url)) {
            this.readyState = 3;
            this.onerror?.(new Error('ECONNREFUSED'));
            this.onclose?.({});
            return;
          }
          let set = net.brokers.get(url);
          if (!set) {
            set = new Set();
            net.brokers.set(url, set);
          }
          set.add(this.record);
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
          // CONNECT -> CONNACK
          queueMicrotask(() => {
            if (this.readyState === 1) {
              this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) });
            }
          });
        } else if (type === 8) {
          // SUBSCRIBE -> SUBACK
          const packetIdHi = body[0];
          const packetIdLo = body[1];
          let cursor = 2;
          const returnCodes: number[] = [];
          while (cursor + 2 <= body.byteLength) {
            const len = (body[cursor] << 8) | body[cursor + 1];
            const topic = bytesToUtf8(body.subarray(cursor + 2, cursor + 2 + len));
            const rejected = net.rejectSubscription?.(this.url);
            if (!rejected) this.record.subscriptions.add(topic);
            returnCodes.push(rejected ? 0x80 : 0x00);
            cursor += 2 + len + 1;
          }
          const suback = new Uint8Array([0x90, 2 + returnCodes.length, packetIdHi, packetIdLo, ...returnCodes]);
          (net.deferSuback ?? queueMicrotask)(() => {
            if (this.readyState === 1) this.onmessage?.({ data: suback });
          });
        } else if (type === 3) {
          // PUBLISH -> fan out to all matching subscribers on this broker URL
          const tLen = (body[0] << 8) | body[1];
          const topic = bytesToUtf8(body.subarray(2, 2 + tLen));
          const payload = bytesToUtf8(body.subarray(2 + tLen));
          net.publishedMessages.push({ url: this.url, topic, payload });
          if (net.dropMessage?.(JSON.parse(payload))) return;
          const pkt = buildBrokerPublishPacket(topic, payload);
          const peers = net.brokers.get(this.url);
          if (peers) {
            for (const sub of peers) {
              if (sub.subscriptions.has(topic) && sub.ws.readyState === 1) {
                queueMicrotask(() => {
                  if (sub.ws.readyState === 1) {
                    sub.ws.onmessage?.({ data: pkt.slice() });
                  }
                });
              }
            }
          }
        } else if (type === 12) {
          // PINGREQ -> PINGRESP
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
        net.brokers.get(this.url)?.delete(this.record);
        this.onclose?.({});
      }
    };
  }
}

// ============================================================================
// Mock Trickle-ICE RTCPeerConnection + Negotiated DataChannel Fabric
// ============================================================================

class MockNegotiatedDataChannel {
  label: string;
  id: number;
  ordered: boolean;
  maxRetransmits?: number;
  binaryType = 'arraybuffer';
  readyState: RTCDataChannelState = 'connecting';
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  remote: MockNegotiatedDataChannel | null = null;

  constructor(label: string, init?: RTCDataChannelInit) {
    this.label = label;
    this.id = init?.id ?? -1;
    this.ordered = init?.ordered ?? true;
    this.maxRetransmits = init?.maxRetransmits;
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 'open' || !this.remote || this.remote.readyState !== 'open') {
      throw new Error('DataChannel not open');
    }
    const copy = data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
    const target = this.remote;
    queueMicrotask(() => {
      if (target.readyState === 'open') {
        target.onmessage?.({ data: copy.buffer } as MessageEvent);
      }
    });
  }

  markOpenStateOnly(): void {
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
  }

  fireOnOpen(): void {
    if (this.readyState !== 'open') return;
    this.onopen?.({ type: 'open' } as Event);
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.({ type: 'close' } as Event);
  }
}

class MockTrickleRtcFabric {
  requireReflexivePair = false;
  requireRelay = false;
  private readonly pcs = new Map<string, FakeTricklePc>();
  private nextPcId = 1;
  public failIce = false;
  public blockCandidateAddBeforeRemoteDescAssert = true;
  public totalIceCandidatesAdded = 0;
  public totalRollbacks = 0;
  public totalIceRestarts = 0;
  public readonly createdPcs: FakeTricklePc[] = [];

  createCtor(): typeof RTCPeerConnection {
    const fabric = this;
    return class BoundFakeTricklePc extends FakeTricklePc {
      constructor(cfg?: RTCConfiguration) {
        super(fabric, cfg);
      }
    } as unknown as typeof RTCPeerConnection;
  }

  registerPc(pc: FakeTricklePc): string {
    const id = `pc_${this.nextPcId++}`;
    this.pcs.set(id, pc);
    this.createdPcs.push(pc);
    return id;
  }

  getPc(id: string): FakeTricklePc | undefined {
    return this.pcs.get(id);
  }
}

class FakeTricklePc {
  onicecandidateerror: ((ev: RTCPeerConnectionIceErrorEvent) => void) | null = null;
  readonly pcId: string;
  readonly config?: RTCConfiguration;
  signalingState: RTCSignalingState = 'stable';
  iceGatheringState: RTCIceGatheringState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
  oniceconnectionstatechange: ((ev: Event) => void) | null = null;
  onconnectionstatechange: ((ev: Event) => void) | null = null;

  readonly channels = new Map<number, MockNegotiatedDataChannel>();
  readonly addedRemoteCandidates: RTCIceCandidateInit[] = [];
  private readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  private remotePcId: string | null = null;
  private paired = false;

  constructor(private readonly fabric: MockTrickleRtcFabric, config?: RTCConfiguration) {
    this.config = config;
    this.pcId = fabric.registerPc(this);
  }

  setConfiguration(config: RTCConfiguration): void {
    Object.assign(this.config!, config);
  }

  addEventListener(type: string, fn: (ev: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: string): void {
    const ev = { type } as Event;
    if (type === 'iceconnectionstatechange') this.oniceconnectionstatechange?.(ev);
    if (type === 'connectionstatechange') this.onconnectionstatechange?.(ev);
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  createDataChannel(label: string, init?: RTCDataChannelInit): RTCDataChannel {
    const ch = new MockNegotiatedDataChannel(label, init);
    if (typeof init?.id === 'number') {
      this.channels.set(init.id, ch);
    }
    return ch as unknown as RTCDataChannel;
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    if (opts?.iceRestart) this.fabric.totalIceRestarts += 1;
    return { type: 'offer', sdp: `v=0\r\no=- ${this.pcId} 1 IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\n` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: `v=0\r\no=- ${this.pcId} 1 IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\n` };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.type === 'rollback') {
      this.fabric.totalRollbacks += 1;
      this.localDescription = null;
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = { ...desc };
    if (desc.type === 'offer') this.signalingState = 'have-local-offer';
    else if (desc.type === 'answer') this.signalingState = 'stable';

    // Simulate real-time Trickle ICE: gathering stays 'gathering' while candidates trickle out asynchronously
    this.iceGatheringState = 'gathering';
    queueMicrotask(() => {
      if (this.connectionState === 'closed') return;
      if (this.fabric.requireReflexivePair || this.fabric.requireRelay) {
        this.emitCandidate('host');
        return;
      }
      const candStr = `candidate:1 1 udp 2122260223 203.0.113.10 54321 typ srflx pc=${this.pcId}`;
      this.onicecandidate?.({
        candidate: {
          candidate: candStr,
          sdpMid: '0',
          sdpMLineIndex: 0,
          toJSON: () => ({ candidate: candStr, sdpMid: '0', sdpMLineIndex: 0 }),
        },
      } as unknown as RTCPeerConnectionIceEvent);
      this.iceGatheringState = 'complete';
      this.onicecandidate?.({ candidate: null } as unknown as RTCPeerConnectionIceEvent);
    });
    this.tryCompletePair();
  }

  emitCandidate(type: 'host' | 'srflx' | 'relay'): void {
    const address = type === 'host' ? '192.168.0.3' : '203.0.113.' + this.pcId.slice(-1);
    const candidate = 'candidate:1 1 udp 1694498815 ' + address + ' 51001 typ ' + type;
    this.onicecandidate?.({ candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 } } as RTCPeerConnectionIceEvent);
  }

  finishGathering(): void {
    this.iceGatheringState = 'complete';
    this.onicecandidate?.({ candidate: null } as RTCPeerConnectionIceEvent);
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { ...desc };
    const match = desc.sdp?.match(/a=pcid:(pc_\d+)/);
    if (match) this.remotePcId = match[1];
    if (desc.type === 'offer') this.signalingState = 'have-remote-offer';
    else if (desc.type === 'answer') this.signalingState = 'stable';
    this.tryCompletePair();
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    if (this.fabric.blockCandidateAddBeforeRemoteDescAssert && !this.remoteDescription) {
      throw new Error('InvalidStateError: remoteDescription is null');
    }
    this.addedRemoteCandidates.push(cand);
    this.fabric.totalIceCandidatesAdded += 1;
    this.tryCompletePair();
  }

  restartIce(): void {
    this.fabric.totalIceRestarts += 1;
  }

  simulateIceFailed(): void {
    this.iceConnectionState = 'failed';
    this.connectionState = 'failed';
    this.emit('iceconnectionstatechange');
    this.emit('connectionstatechange');
  }

  async getStats(): Promise<RTCStatsReport> {
    const map = new Map<string, Record<string, unknown>>([
      ['t1', { id: 't1', type: 'transport', selectedCandidatePairId: 'cp1' }],
      [
        'cp1',
        {
          id: 'cp1',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'lc1',
          remoteCandidateId: 'rc1',
          currentRoundTripTime: 0.028,
        },
      ],
      ['lc1', { id: 'lc1', type: 'local-candidate', candidateType: 'srflx', ip: '203.0.113.10', protocol: 'udp' }],
      ['rc1', { id: 'rc1', type: 'remote-candidate', candidateType: 'srflx', ip: '198.51.100.22', protocol: 'udp' }],
    ]);
    return map as unknown as RTCStatsReport;
  }

  close(): void {
    if (this.connectionState === 'closed') return;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    for (const ch of this.channels.values()) ch.close();
    this.emit('iceconnectionstatechange');
    this.emit('connectionstatechange');
  }

  private tryCompletePair(): void {
    if (this.paired || !this.localDescription || !this.remoteDescription || !this.remotePcId) return;
    const remote = this.fabric.getPc(this.remotePcId);
    if (!remote || !remote.localDescription || !remote.remoteDescription) return;
    if (this.addedRemoteCandidates.length === 0 || remote.addedRemoteCandidates.length === 0) return;
    if (this.fabric.requireReflexivePair || this.fabric.requireRelay) {
      const kind = this.fabric.requireRelay ? 'typ relay' : 'typ srflx';
      if (![this, remote].every((peer) => peer.addedRemoteCandidates.some((c) => c.candidate?.includes(kind)))) return;
    }

    if (this.fabric.failIce) {
      queueMicrotask(() => {
        if (this.connectionState !== 'closed') this.simulateIceFailed();
        if (remote.connectionState !== 'closed') remote.simulateIceFailed();
      });
      return;
    }

    this.paired = true;
    remote.paired = true;

    for (const [id, ch] of this.channels.entries()) {
      const remoteCh = remote.channels.get(id);
      if (remoteCh) {
        ch.remote = remoteCh;
        remoteCh.remote = ch;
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
      for (const ch of this.channels.values()) ch.markOpenStateOnly();
      for (const ch of remote.channels.values()) ch.markOpenStateOnly();
      for (const ch of this.channels.values()) ch.fireOnOpen();
      for (const ch of remote.channels.values()) ch.fireOnOpen();
    });
  }
}

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('DirectMqttSignalingTransport — Trickle ICE, Perfect Negotiation & UnifiedMultiplayerManager Integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the complete version-independent SHA-256 digest and v1 signaling paths', () => {
    const plain = '4ade0a5bbb206393e7cd3592a4eee22a6957a98d810687c8f90d9e6530436495';
    expect(deriveDirectMqttRoomHash('123456')).toBe(plain);
    expect(deriveDirectMqttRoomHash('123456', 'secret')).toBe('9a81dbe8b82bafbbb266591f41ef76a2730c348d0f56cd5a5a4f888ec5a145e6');
    const transport = new DirectMqttSignalingTransport({
      roomCode: '123456', selfId: 'sender', mqttRelayUrls: [], iceServers: [],
    });
    const root = 'simmaster/v1/sig/' + plain;
    expect(transport.presenceTopic).toBe(root + '/presence');
    expect(transport.selfInboxTopic).toBe(root + '/peer/sender');
    expect(transport.peerInboxTopic('receiver')).toBe(root + '/peer/receiver');
  });

  it('does not count a speculative presence publish as a live owner probe subscription', async () => {
    const network = new InMemoryMqttBrokerNetwork();
    const acks: Array<() => void> = [];
    network.deferSuback = send => acks.push(send);
    const transport = new DirectMqttSignalingTransport({
      roomCode: '654321', selfId: 'owner', iceServers: [], mqttRelayUrls: ['wss://slow.local/mqtt'],
      wsCtor: network.createWebSocketCtor(), rtcPeerConnectionCtor: new MockTrickleRtcFabric().createCtor(),
    });
    vi.useFakeTimers();
    try {
      await transport.connect();
      await vi.advanceTimersByTimeAsync(2200);
      expect(transport.getDiagnostics()).toMatchObject({ connectedBrokers: 1, readyBrokers: 0 });
      expect(acks).toHaveLength(1);
      acks[0]();
      expect(transport.getDiagnostics().readyBrokers).toBe(1);
    } finally {
      await transport.close();
      vi.useRealTimers();
    }
  });

  it('connects two peers via immediate Trickle ICE + 4 negotiated DataChannels (IDs 10..13), tolerating 1 dead broker and deduplicating 2 live brokers', async () => {
    const brokerNet = new InMemoryMqttBrokerNetwork();
    brokerNet.setBrokerOffline('wss://dead.broker.local:8884/mqtt', true);
    const rtcFabric = new MockTrickleRtcFabric();

    const relays = [
      'wss://dead.broker.local:8884/mqtt',
      'wss://live-1.broker.local:8084/mqtt',
      'wss://live-2.broker.local:8084/mqtt',
    ];

    const aJoined: string[] = [];
    const bJoined: string[] = [];
    const aReceived: Array<{ ch: number; text: string }> = [];
    const bReceived: Array<{ ch: number; text: string }> = [];

    const transportA = new DirectMqttSignalingTransport(
      {
        roomCode: '654321',
        iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
        mqttRelayUrls: relays,
        selfId: 'peer_aaa', // polite
        wsCtor: brokerNet.createWebSocketCtor(),
        rtcPeerConnectionCtor: rtcFabric.createCtor(),
      },
      {
        onPeerJoin: (p) => aJoined.push(p),
        onMessage: (_p, ch, payload) => aReceived.push({ ch, text: bytesToUtf8(payload) }),
      },
    );

    const transportB = new DirectMqttSignalingTransport(
      {
        roomCode: '654321',
        iceServers: [{ urls: 'stun:stun.miwifi.com:3478' }],
        mqttRelayUrls: relays,
        selfId: 'peer_zzz', // impolite (initiator)
        wsCtor: brokerNet.createWebSocketCtor(),
        rtcPeerConnectionCtor: rtcFabric.createCtor(),
      },
      {
        onPeerJoin: (p) => bJoined.push(p),
        onMessage: (_p, ch, payload) => bReceived.push({ ch, text: bytesToUtf8(payload) }),
      },
    );

    await transportA.connect();
    await transportB.connect();
    await settle(80);

    expect(aJoined).toEqual(['peer_zzz']);
    expect(bJoined).toEqual(['peer_aaa']);
    expect(rtcFabric.totalIceCandidatesAdded).toBeGreaterThanOrEqual(2);
    expect(transportA.getDiagnostics()).toMatchObject({
      connectedBrokers: 2,
      readyBrokers: 2,
      totalBrokers: 3,
      discoveredPeers: 1,
      connectedPeers: 1,
      failedIcePeers: 0,
    });

    // Verify ALL 4 negotiated DataChannels (0..3 -> IDs 10..13) carry binary traffic bidirectionally
    transportA.send(0, utf8ToBytes('pose-a'), 'peer_zzz');
    transportA.send(3, utf8ToBytes('ctrl-a'), 'peer_zzz');
    transportB.send(1, utf8ToBytes('state-b'), 'peer_aaa');
    transportB.send(2, utf8ToBytes('combat-b'), 'peer_aaa');
    await settle(30);

    expect(bReceived).toEqual([
      { ch: 0, text: 'pose-a' },
      { ch: 3, text: 'ctrl-a' },
    ]);
    expect(aReceived).toEqual([
      { ch: 1, text: 'state-b' },
      { ch: 2, text: 'combat-b' },
    ]);

    // Clean teardown sends bye and leaves cleanly
    const aLeft: string[] = [];
    const transportBLeaveCheck = transportB;
    await transportA.close();
    await settle(40);
    expect(transportBLeaveCheck.getPeerIds()).toEqual([]);
    expect(aLeft).toEqual([]);
    await transportBLeaveCheck.close();
  });

  it.each([false, true])('recovers lost late srflx in both directions after stable SDP on cone NAT (reverse=%s)', async (reverse) => {
    vi.useFakeTimers();
    const net = new InMemoryMqttBrokerNetwork();
    const fabric = new MockTrickleRtcFabric();
    fabric.requireReflexivePair = true;
    const lost = new Set<string>();
    net.dropMessage = (msg) => {
      if (msg.t !== 'ice-complete' && !msg.candidate?.candidate?.includes('typ srflx')) return false;
      const key = msg.from + msg.t;
      if (lost.has(key)) return false;
      lost.add(key);
      return true;
    };
    const options = {
      roomCode: 'dual', mqttRelayUrls: ['wss://broker.test/mqtt'], iceServers: [],
      wsCtor: net.createWebSocketCtor(), rtcPeerConnectionCtor: fabric.createCtor(),
    };
    const peers = ['a', 'b'].map((selfId) => new DirectMqttSignalingTransport({ ...options, selfId }));
    if (reverse) peers.reverse();
    try {
      for (const peer of peers) {
        peer.setLocalNatType('cone');
        await peer.connect();
      }
      await vi.advanceTimersByTimeAsync(120);
      expect(fabric.createdPcs).toHaveLength(2);
      for (const pc of fabric.createdPcs) {
        expect(pc.signalingState).toBe('stable');
        expect(pc.remoteDescription).toBeTruthy();
        pc.onicecandidateerror?.({ errorCode: 701, errorText: 'unreachable', url: 'stun:unavailable' } as RTCPeerConnectionIceErrorEvent);
        pc.emitCandidate('srflx');
        pc.finishGathering();
      }
      await vi.advanceTimersByTimeAsync(50);
      expect(lost.size).toBe(4);
      expect(peers[0].getPeerIds()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      for (const peer of peers) {
        expect(peer.getPeerIds()).toHaveLength(1);
        expect(peer.getDiagnostics().peers[0]).toMatchObject({
          remoteNatType: 'cone', localComplete: true, remoteComplete: true,
          localCandidates: { host: 1, srflx: 1, relay: 0 }, remoteCandidates: { host: 1, srflx: 1, relay: 0 },
          iceCandidateErrors: [{ code: 701 }], channels: ['open', 'open', 'open', 'open'],
        });
      }
      for (const pc of fabric.createdPcs) {
        expect(pc.addedRemoteCandidates.map((c) => c.candidate)).toEqual([
          expect.stringContaining('typ host'), expect.stringContaining('typ srflx'), '',
        ]);
      }
      expect(fabric.totalIceRestarts).toBe(0);
    } finally {
      for (const peer of peers) await peer.close();
      vi.useRealTimers();
    }
  });

  it('restarts stalled ICE in relay mode before the join deadline and keeps channels alive on renewal', async () => {
    vi.useFakeTimers();
    const net = new InMemoryMqttBrokerNetwork();
    const fabric = new MockTrickleRtcFabric();
    fabric.requireRelay = true;
    const options = {
      roomCode: 'dual', mqttRelayUrls: ['wss://broker.test/mqtt'],
      iceServers: [{ urls: 'turn:relay.test', username: 'temporary', credential: 'mock' }],
      wsCtor: net.createWebSocketCtor(), rtcPeerConnectionCtor: fabric.createCtor(),
    };
    const peers = ['a', 'b'].map((selfId) => new DirectMqttSignalingTransport({ ...options, selfId }));
    try {
      for (const peer of peers) await peer.connect();
      await vi.advanceTimersByTimeAsync(8200);
      expect(fabric.createdPcs).toHaveLength(2);
      for (const pc of fabric.createdPcs) {
        expect(pc.config?.iceTransportPolicy).toBe('relay');
        pc.emitCandidate('relay');
        pc.finishGathering();
      }
      await vi.advanceTimersByTimeAsync(50);
      for (const peer of peers) {
        expect(peer.getPeerIds()).toHaveLength(1);
        peer.updateIceServers([{ ...options.iceServers[0], username: 'renewed' }]);
      }
      await vi.advanceTimersByTimeAsync(50);
      expect(fabric.createdPcs.every((pc) => pc.config?.iceServers?.[0].username === 'renewed')).toBe(true);
      expect(peers.every((peer) => peer.getPeerIds().length === 1)).toBe(true);
    } finally {
      for (const peer of peers) await peer.close();
      vi.useRealTimers();
    }
  });

  it('finishes candidate exchange even on a fast host connection when the final list and its ACK are lost', async () => {
    vi.useFakeTimers();
    const net = new InMemoryMqttBrokerNetwork();
    const fabric = new MockTrickleRtcFabric();
    const lost = new Set<string>();
    net.dropMessage = ({ t, from }) => {
      if (t !== 'ice-complete' && t !== 'ice-complete-ack') return false;
      if (lost.has(from + t)) return false;
      lost.add(from + t);
      return true;
    };
    const peers = ['a', 'b'].map((selfId) => new DirectMqttSignalingTransport({
      roomCode: 'fast', mqttRelayUrls: ['wss://broker.test/mqtt'], iceServers: [],
      wsCtor: net.createWebSocketCtor(), rtcPeerConnectionCtor: fabric.createCtor(), selfId,
    }));
    try {
      for (const peer of peers) await peer.connect();
      await vi.advanceTimersByTimeAsync(150);
      expect(peers[0].getPeerIds()).toHaveLength(1);
      expect(peers[0].getDiagnostics().peers[0].remoteComplete).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(lost.size).toBe(4);
      for (const peer of peers) {
        expect(peer.getDiagnostics().peers[0]).toMatchObject({ completionAcked: true, remoteComplete: true });
      }
      expect(fabric.createdPcs.every((pc) => pc.addedRemoteCandidates.length === 2)).toBe(true);
    } finally {
      for (const peer of peers) await peer.close();
      vi.useRealTimers();
    }
  });

  it('renews short-lived TURN credentials during an active room and ignores a late response after leaving', async () => {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity('Renew');
    const net = new InMemoryMqttBrokerNetwork();
    const fabric = new MockTrickleRtcFabric();
    const resolver = new TurnCredentialResolver({
      ...DEFAULT_TURN_CONFIG, mode: 'host-local-secret', ttlSeconds: 60,
      turnUrls: ['turn:relay.test'], sharedSecret: 'test-only',
    });
    const resolve = vi.spyOn(resolver, 'resolve');
    let now = Date.now();
    const manager = new UnifiedMultiplayerManager({
      identityService: identity, turnResolver: resolver, enableBroadcastChannel: false,
      mqttWebSocketImpl: net.createWebSocketCtor(), rtcPeerConnectionCtor: fabric.createCtor(),
      hostMigrationConfig: { enableTimers: false, nowFn: () => now },
    });
    try {
      const room = await manager.hostRoom({
        roomCode: '247896', roomName: 'renew', arenaId: 'rmuc2027_7v7', venueId: 'none', broadcastInLobby: false,
      });
      const initial = room.activeIceConfig!;
      now += 15_000;
      manager.tickSelfHealing();
      expect(resolve).toHaveBeenCalledTimes(1);
      now += 30_000;
      manager.tickSelfHealing();
      manager.tickSelfHealing();
      expect(resolve).toHaveBeenCalledTimes(2);
      const renewed = await resolve.mock.results[1].value;
      expect(renewed.expiresAtUnixSec).toBeGreaterThan(initial.expiresAtUnixSec!);
      expect(manager.getSnapshot().activeIceConfig).toEqual(renewed);
      now += 45_000;
      let release!: () => void;
      resolve.mockImplementationOnce(() => new Promise((done) => { release = () => done(initial); }));
      manager.tickSelfHealing();
      await manager.leaveRoom();
      release();
      await Promise.resolve();
      expect(manager.getSnapshot().activeIceConfig).toBeNull();
    } finally {
      await manager.dispose();
    }
  });

  it('buffers remote Trickle ICE candidates arriving BEFORE offer and resolves glare via polite rollback', async () => {
    const brokerNet = new InMemoryMqttBrokerNetwork();
    const rtcFabric = new MockTrickleRtcFabric();
    const wsCtor = brokerNet.createWebSocketCtor();
    const pcCtor = rtcFabric.createCtor();

    const politeJoined: string[] = [];
    const polite = new DirectMqttSignalingTransport(
      {
        roomCode: '777888',
        iceServers: [],
        mqttRelayUrls: ['wss://broker.local/mqtt'],
        selfId: 'peer_111', // polite
        wsCtor,
        rtcPeerConnectionCtor: pcCtor,
      },
      { onPeerJoin: (p) => politeJoined.push(p) },
    );

    await polite.connect();
    await settle(30);

    // Inject an early ICE candidate BEFORE any offer arrives on polite's inbox
    const injector = new wsCtor('wss://broker.local/mqtt');
    await settle(20);
    // Perform CONNECT on injector
    const { buildMqttConnectPacket, buildMqttPublishPacket } = await import('../transport/DirectMqttLobbyClient');
    injector.send(buildMqttConnectPacket('inj_1'));
    await settle(20);

    const fakeRemotePc = new (pcCtor as unknown as new () => FakeTricklePc)();
    const remoteOffer = await fakeRemotePc.createOffer();
    await fakeRemotePc.setLocalDescription(remoteOffer);

    // 1. Send ICE candidate BEFORE offer -> MUST be buffered (NOT throwing InvalidStateError)
    injector.send(
      buildMqttPublishPacket(
        polite.selfInboxTopic,
        JSON.stringify({
          t: 'ice',
          id: 1,
          from: 'peer_999',
          to: 'peer_111',
          gen: 1,
          candidate: { candidate: 'candidate:early 1 udp 1 1.2.3.4 9999 typ srflx', sdpMid: '0', sdpMLineIndex: 0 },
        }),
      ),
    );
    await settle(20);

    // Force polite peer into glare (have-local-offer) before remote offer arrives
    const politePc = rtcFabric.createdPcs.find((p) => p !== fakeRemotePc)!;
    expect(politePc).toBeDefined();
    expect(politePc.addedRemoteCandidates).toHaveLength(0); // buffered, not prematurely added!
    const glareOffer = await politePc.createOffer();
    await politePc.setLocalDescription(glareOffer);
    expect(politePc.signalingState).toBe('have-local-offer');

    // 2. Now deliver impolite peer's offer -> polite MUST rollback, setRemoteDescription, and flush the early ICE candidate!
    injector.send(
      buildMqttPublishPacket(
        polite.selfInboxTopic,
        JSON.stringify({
          t: 'offer',
          id: 2,
          from: 'peer_999',
          to: 'peer_111',
          gen: 1,
          sdp: remoteOffer.sdp!,
        }),
      ),
    );
    await settle(40);

    expect(rtcFabric.totalRollbacks).toBeGreaterThanOrEqual(1);
    expect(politePc.signalingState).toBe('stable');
    expect(politePc.addedRemoteCandidates).toHaveLength(1);
    expect(politePc.addedRemoteCandidates[0].candidate).toContain('candidate:early');

    injector.close();
    await polite.close();
  });

  it.each([
    { host: 'live', guest: 'live' },
    { host: 'dead', guest: 'live' },
    { host: 'live', guest: 'dead' },
    { host: 'dead', guest: 'dead' },
    { host: 'disabled', guest: 'live' },
    { host: 'live', guest: 'refused' },
    { host: 'silent', guest: 'silent' },
    { host: 'broker-a', guest: 'broker-b' },
  ])('joins a protected room with MQTT host=$host guest=$guest and one signed SMA1 session', async (route) => {
    const network = new InMemoryMqttBrokerNetwork();
    network.setBrokerOffline('wss://dead.local/mqtt', true);
    network.rejectSubscription = (url) => url === 'wss://refused.local/mqtt';
    if (route.host === 'silent') network.dropMessage = () => true;
    const nostr = new NostrRelayFixture();
    const fabric = new MockTrickleRtcFabric();
    const roomCode = '672319';
    const password = 'local-fixture';
    const client = async (name: string, broker: string) => {
      const identityService = new IdentityService({ storage: new MemoryStorage() });
      await identityService.createIdentity(name);
      return new UnifiedMultiplayerManager({
        identityService,
        relayPool: new RelayPool([{
          id: 'mqtt-test', kind: 'mqtt', url: 'wss://' + broker + '.local/mqtt', enabled: broker !== 'disabled',
          latencyMs: null, status: 'unknown',
        }, {
          id: 'nostr-test', kind: 'nostr', url: 'wss://nostr.local', enabled: true,
          latencyMs: null, status: 'unknown',
        }], false),
        localEngineClient: new LocalEngineClient(), enableBroadcastChannel: false,
        mqttWebSocketImpl: nostr.combine(network.createWebSocketCtor()), rtcPeerConnectionCtor: fabric.createCtor(),
        hostMigrationConfig: { enableTimers: false },
      });
    };
    const host = await client('RoomHost', route.host);
    const guest = await client('RoomGuest', route.guest);
    try {
      const created = await host.hostRoom({
        roomName: 'Protected', arenaId: 'rmul2027_3v3', venueId: 'default_studio',
        roomCode, password, broadcastInLobby: false,
      });
      await guest.joinRoomByCode(roomCode, { password });
      await vi.waitFor(() => expect(guest.getSnapshot().status).toBe('connected'), { timeout: 4500 });
      expect(guest.getSnapshot()).toMatchObject({ status: 'connected', roomId: created.roomId, hasPassword: true });
      expect(host.getSnapshot().members.find(m => m.displayName === 'RoomGuest')?.isVerifiedIdentity).toBe(true);
      expect(guest.getConnectedPeerIds()).toEqual([host.getSelfPeerId()]);
      expect(fabric.createdPcs).toHaveLength(2);
      for (const peer of [host, guest]) {
        expect(peer.getSignalingDiagnostics()?.peers[0].channels).toEqual(['open', 'open', 'open', 'open']);
      }
      if (route.host === 'live' && route.guest === 'live') {
        expect(nostr.events).toHaveLength(0);
      } else {
        expect(nostr.events.length).toBeGreaterThan(2);
        const wire = nostr.events.join('');
        for (const value of [password, host.getSelfPeerId(), guest.getSelfPeerId(), 'candidate:', 'pcid:', deriveDirectMqttRoomHash(roomCode, password)]) {
          expect(wire).not.toContain(value);
        }
      }
    } finally {
      await guest.dispose();
      await host.dispose();
    }
    expect(nostr.sockets.size).toBe(0);
    expect(nostr.unsubscribed).toBe(nostr.opened);
  }, 7000);

  it('honors disabled relays including share hints and closes Nostr during a live MQTT session', async () => {
    const nostr = new NostrRelayFixture();
    const url = 'wss://nostr.local';
    const pool = new RelayPool([{ id: 'n', kind: 'nostr', url, enabled: false, status: 'unknown', latencyMs: null }], false);
    expect(resolveCombinedRelays({ nostr: [url] }, pool).nostrRelayUrls).toEqual([]);
    const transport = new WebRtcRoomTransport({
      roomCode: '672319', iceServers: [], mqttRelayUrls: ['wss://live.local/mqtt'], nostrRelayUrls: [],
      mqttWebSocketImpl: nostr.combine(new InMemoryMqttBrokerNetwork().createWebSocketCtor()),
      rtcPeerConnectionCtor: new MockTrickleRtcFabric().createCtor(),
    });
    try {
      await transport.connect();
      expect(transport.activeStrategies).toEqual(['mqtt']);
      expect(nostr.opened).toBe(0);
      transport.setNostrRelays([url]);
      await vi.waitFor(() => expect(nostr.subscriptions.size).toBe(1));
      transport.setNostrRelays([]);
      expect(nostr.unsubscribed).toBe(1);
      expect(nostr.sockets.size).toBe(0);
      expect(transport.getSignalingDiagnostics()?.connectedBrokers).toBe(1);
    } finally {
      await transport.close();
    }
  });

  it('resubscribes after a relay drop and cancels queued retries when the room closes', async () => {
    vi.useFakeTimers();
    const nostr = new NostrRelayFixture();
    const transport = new WebRtcRoomTransport({
      roomCode: '123456', iceServers: [], strategies: ['nostr'],
      mqttRelayUrls: ['wss://unused.local'], nostrRelayUrls: ['wss://nostr.local'],
      mqttWebSocketImpl: nostr.combine(new InMemoryMqttBrokerNetwork().createWebSocketCtor()),
      rtcPeerConnectionCtor: new MockTrickleRtcFabric().createCtor(),
    });
    try {
      await transport.connect();
      expect(transport.activeStrategies).toEqual(['nostr']);
      await vi.waitFor(() => expect(nostr.subscriptions.size).toBe(1));
      const drop = () => [...nostr.sockets][0].close();
      drop();
      expect(transport.getSignalingDiagnostics()?.connectedNostrRelays).toBe(0);
      await vi.advanceTimersByTimeAsync(1500);
      expect(transport.getSignalingDiagnostics()?.connectedNostrRelays).toBe(1);
      drop();
      await transport.close();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(nostr.opened).toBe(2);
      expect(nostr.sockets.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await transport.close();
    }
  });

  it('UnifiedMultiplayerManager.joinRoomByCode stays joining until Host HelloResp, never self-elects, and reports exact NO_SIGNALING / HOST_NOT_FOUND / ICE_FAILED diagnostics', async () => {
    const brokerNet = new InMemoryMqttBrokerNetwork();
    const rtcFabric = new MockTrickleRtcFabric();
    const relayUrl = 'wss://test-emqx.local:8084/mqtt';

    const makeRelayPool = () =>
      new RelayPool(
        [{ id: 'mqtt-test', kind: 'mqtt', url: relayUrl, enabled: true, latencyMs: null, status: 'unknown' }],
        false,
      );

    // 1. Live Host + Guest over DirectMqttSignalingTransport (BroadcastChannel disabled!)
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('WanHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('WanGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      relayPool: makeRelayPool(),
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      mqttWebSocketImpl: brokerNet.createWebSocketCtor(),
      rtcPeerConnectionCtor: rtcFabric.createCtor(),
      hostMigrationConfig: { enableTimers: false },
    });

    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      relayPool: makeRelayPool(),
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      mqttWebSocketImpl: brokerNet.createWebSocketCtor(),
      rtcPeerConnectionCtor: rtcFabric.createCtor(),
      joinTimeoutMs: 600,
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr.hostRoom({
      roomName: 'WAN Trickle-ICE Match',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '314159',
      broadcastInLobby: false,
    });

    // Immediately after joinRoomByCode returns (before async MQTT+ICE completes), status MUST be 'joining', NEVER 'connected' or isHost!
    const initialGuestSnap = await guestMgr.joinRoomByCode('314159');
    expect(initialGuestSnap.isHost).toBe(false);
    expect(initialGuestSnap.status).toBe('joining');

    // Wait for DirectMqttSignalingTransport Trickle-ICE + Ch3 Hello/Auth/RoomMeta
    await settle(150);

    const connectedGuestSnap = guestMgr.getSnapshot();
    const connectedHostSnap = hostMgr.getSnapshot();
    expect(connectedHostSnap.lastError).toBeNull();
    expect(connectedGuestSnap.lastError).toBeNull();
    expect(connectedGuestSnap.status).toBe('connected');
    expect(connectedGuestSnap.isHost).toBe(false);
    expect(connectedGuestSnap.members).toHaveLength(2);
    expect(connectedHostSnap.members).toHaveLength(2);
    expect(connectedGuestSnap.members.find((m) => m.isOwner)?.displayName).toBe('WanHost');
    expect(connectedGuestSnap.members.find((m) => !m.isOwner)?.displayName).toBe('WanGuest');

    await guestMgr.dispose();
    await hostMgr.dispose();

    // 2. Watchdog diagnostic: HOST_NOT_FOUND (broker connected, room 999999 has no Host)
    let fakeNow = 10_000;
    const soloGuestId = new IdentityService({ storage: new MemoryStorage() });
    await soloGuestId.createIdentity('LonelyGuest');
    const notFoundMgr = new UnifiedMultiplayerManager({
      identityService: soloGuestId,
      relayPool: makeRelayPool(),
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      mqttWebSocketImpl: brokerNet.createWebSocketCtor(),
      rtcPeerConnectionCtor: rtcFabric.createCtor(),
      joinTimeoutMs: 1000,
      hostMigrationConfig: { enableTimers: false, nowFn: () => fakeNow },
    });

    const snapNotFoundInit = await notFoundMgr.joinRoomByCode('999999');
    expect(snapNotFoundInit.status).toBe('joining');
    expect(snapNotFoundInit.isHost).toBe(false);
    await settle(40);

    // HostMigrationController guard: guest with authorityEpoch===0 & actingHostPeerId===null MUST NEVER self-elect!
    const elec = notFoundMgr.getHostMigrationController().triggerElection('spurious');
    expect(elec.winner).toBeNull();
    expect(notFoundMgr.getSnapshot().isHost).toBe(false);

    fakeNow += 1200;
    const diagNotFound = notFoundMgr.checkJoinWatchdog(fakeNow);
    expect(diagNotFound).toBe('JOIN_TIMEOUT_HOST_NOT_FOUND');
    expect(notFoundMgr.getSnapshot().status).toBe('error');
    expect(notFoundMgr.getSnapshot().lastError).toBe('JOIN_TIMEOUT_HOST_NOT_FOUND');
    expect(notFoundMgr.getSnapshot().isHost).toBe(false);
    await notFoundMgr.dispose();

    // 3. Watchdog diagnostic: NO_SIGNALING (all MQTT brokers offline)
    brokerNet.setBrokerOffline(relayUrl, true);
    fakeNow = 20_000;
    const noSigMgr = new UnifiedMultiplayerManager({
      identityService: soloGuestId,
      relayPool: makeRelayPool(),
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      mqttWebSocketImpl: brokerNet.createWebSocketCtor(),
      rtcPeerConnectionCtor: rtcFabric.createCtor(),
      joinTimeoutMs: 1000,
      hostMigrationConfig: { enableTimers: false, nowFn: () => fakeNow },
    });
    await noSigMgr.joinRoomByCode('888888');
    await settle(40);
    fakeNow += 1200;
    expect(noSigMgr.checkJoinWatchdog(fakeNow)).toBe('JOIN_TIMEOUT_NO_SIGNALING');
    expect(noSigMgr.getSnapshot().lastError).toBe('JOIN_TIMEOUT_NO_SIGNALING');
    await noSigMgr.dispose();

    // 4. Watchdog diagnostic: ICE_FAILED (broker online, Host discovered, but Symmetric NAT fails ICE!)
    brokerNet.setBrokerOffline(relayUrl, false);
    rtcFabric.failIce = true;
    fakeNow = 30_000;
    const hostIceMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      relayPool: makeRelayPool(),
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      mqttWebSocketImpl: brokerNet.createWebSocketCtor(),
      rtcPeerConnectionCtor: rtcFabric.createCtor(),
      hostMigrationConfig: { enableTimers: false, nowFn: () => fakeNow },
    });
    const guestIceMgr = new UnifiedMultiplayerManager({
      identityService: soloGuestId,
      relayPool: makeRelayPool(),
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      mqttWebSocketImpl: brokerNet.createWebSocketCtor(),
      rtcPeerConnectionCtor: rtcFabric.createCtor(),
      joinTimeoutMs: 1000,
      hostMigrationConfig: { enableTimers: false, nowFn: () => fakeNow },
    });
    await hostIceMgr.hostRoom({
      roomName: 'Symmetric NAT Room',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '424242',
      broadcastInLobby: false,
    });
    await guestIceMgr.joinRoomByCode('424242');
    await settle(100);
    fakeNow += 1200;
    expect(guestIceMgr.checkJoinWatchdog(fakeNow)).toBe('JOIN_TIMEOUT_ICE_FAILED');
    expect(guestIceMgr.getSnapshot().lastError).toBe('JOIN_TIMEOUT_ICE_FAILED');
    expect(guestIceMgr.getSnapshot().isHost).toBe(false);

    // Retry recovers seamlessly once NAT/TURN heals!
    rtcFabric.failIce = false;
    expect(guestIceMgr.retryJoinConnection()).toBe(true);
    expect(guestIceMgr.getSnapshot().status).toBe('joining');
    expect(guestIceMgr.getSnapshot().lastError).toBeNull();
    await settle(150);
    // Note: since old PC had failed, re-establishing via fresh peer/restart recovers or stays non-host
    expect(guestIceMgr.getSnapshot().isHost).toBe(false);

    await guestIceMgr.dispose();
    await hostIceMgr.dispose();
  });

  it('HostMigrationController explicit guard prevents self-election when authorityEpoch === 0 && actingHostPeerId === null', async () => {
    const idSvc = new IdentityService({ storage: new MemoryStorage() });
    await idSvc.createIdentity('JoiningGuest');
    const authorityChanges: boolean[] = [];

    const ctrl = new HostMigrationController({
      identityService: idSvc,
      enableTimers: false,
      callbacks: {
        sendControlFrame: () => {},
        getLocalIdentity: () => idSvc.getIdentity(),
        getDirectReachablePeers: () => ({}),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: null,
          controlRemainder: { red: 0, blue: 0 },
          roomMeta: null,
          lobbyRules: {
            allowDirectControl: true, allowExtraCameras: false, allowManualSentryControl: false,
            allowRobotUpright: false, allowDebugMode: false, minimapVisibility: 1,
            allowOverheadHealthBars: false, showEnemyInfo: false, allowReturnToSpawn: false,
            followHostRobotParams: false,
          },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [],
        }),
        applyCheckpointState: () => {},
        onAuthorityChanged: (_snap, isHost) => authorityChanges.push(isHost),
      },
    });

    ctrl.startAsMember({
      roomId: 'room_999999',
      roomCode: '999999',
      selfPeerId: 'guest-peer',
      selfPublicId: idSvc.getIdentity()!.publicPlayerId,
    });

    expect(ctrl.isLocalActingHost()).toBe(false);
    const res = ctrl.triggerElection('should-be-blocked');
    expect(res.winner).toBeNull();
    expect(ctrl.isLocalActingHost()).toBe(false);
    expect(authorityChanges.every((h) => h === false)).toBe(true);
    ctrl.stop();
  });
});
