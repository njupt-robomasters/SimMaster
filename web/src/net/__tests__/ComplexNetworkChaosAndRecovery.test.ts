import { encryptedSignals } from './fixtures/EncryptedSignals';
// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Room as TrysteroRoom } from 'trystero';
import {
  MatchStage,
  type HostMigrationEvent,
  type PeerConnectionPath,
} from '@/contracts';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { IdentityService, type LocalIdentityRecord, type StorageLike } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { OfficialRobotRosterCardItem } from '@/ui/hud/scoreboard/RobotRosterCardItem';
import { getRosterForArena } from '@/ui/hud/hudUtils';
import type { ArenaHudMemberInfo } from '@/ui/hud/hudTypes';
import {
  AmmoType,
  FieldDevice,
  FieldOperation,
  HitTargetType,
  encodeEnvelope,
  type MatchTickMsg,
} from '../ProtoCodec';
import { LocalEngineClient } from '../LocalEngineClient';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { RelayPool } from '../RelayPool';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { diagnoseMemberConnectionPath } from '../WebRtcPathDiagnosis';
import {
  DirectMqttSignalingTransport,
} from '../transport/DirectMqttSignalingTransport';
import {
  buildMqttConnectPacket,
  buildMqttPublishPacket,
  type MqttLobbyWebSocketConstructorLike,
  type MqttLobbyWebSocketLike,
} from '../transport/DirectMqttLobbyClient';
import {
  encodeRelayUnicastFrame,
  isOverlayRelayFrame,
  tryDecodeOverlayFrame,
} from '../mesh/OverlayRelayPlane';
import { encodeMigrationFrame } from '../HostMigrationController';

// ============================================================================
// Deterministic Seeded PRNG, Storage & Libuv WebCrypto Promise Tracker
// ============================================================================

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

const pendingWebCryptoOps = new Set<Promise<unknown>>();
let webCryptoHookRefCount = 0;
let origImportKey: SubtleCrypto['importKey'] | null = null;
let origSign: SubtleCrypto['sign'] | null = null;
let origVerify: SubtleCrypto['verify'] | null = null;
let origDigest: SubtleCrypto['digest'] | null = null;

function trackWebCrypto<T>(p: Promise<T>): Promise<T> {
  pendingWebCryptoOps.add(p);
  void p.finally(() => { pendingWebCryptoOps.delete(p); });
  return p;
}

function attachWebCryptoTracker(): void {
  webCryptoHookRefCount++;
  if (webCryptoHookRefCount !== 1) return;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return;
  origImportKey = subtle.importKey;
  origSign = subtle.sign;
  origVerify = subtle.verify;
  origDigest = subtle.digest;
  subtle.importKey = ((...a: Parameters<SubtleCrypto['importKey']>) =>
    trackWebCrypto(origImportKey!.apply(subtle, a))) as SubtleCrypto['importKey'];
  subtle.sign = ((...a: Parameters<SubtleCrypto['sign']>) =>
    trackWebCrypto(origSign!.apply(subtle, a))) as SubtleCrypto['sign'];
  subtle.verify = ((...a: Parameters<SubtleCrypto['verify']>) =>
    trackWebCrypto(origVerify!.apply(subtle, a))) as SubtleCrypto['verify'];
  subtle.digest = ((...a: Parameters<SubtleCrypto['digest']>) =>
    trackWebCrypto(origDigest!.apply(subtle, a))) as SubtleCrypto['digest'];
}

function detachWebCryptoTracker(): void {
  if (webCryptoHookRefCount <= 0) return;
  webCryptoHookRefCount--;
  if (webCryptoHookRefCount !== 0) return;
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    if (origImportKey) subtle.importKey = origImportKey;
    if (origSign) subtle.sign = origSign;
    if (origVerify) subtle.verify = origVerify;
    if (origDigest) subtle.digest = origDigest;
  }
  origImportKey = origSign = origVerify = origDigest = null;
  pendingWebCryptoOps.clear();
}

async function settleAsync(ms = 70): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 6 && pendingWebCryptoOps.size > 0; i++) {
    await Promise.allSettled(Array.from(pendingWebCryptoOps));
  }
}

// ============================================================================
// In-Memory MQTT 3.1.1 Broker Network (Multi-Broker Failover + Drop Control)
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

class ChaosMqttBrokerNetwork {
  private readonly brokers = new Map<string, Set<MockMqttClientSocket>>();
  private readonly offlineBrokers = new Set<string>();
  public readonly published: Array<{ url: string; topic: string; payload: string }> = [];
  public reorderGen2IceAheadOfSdp = false;
  public holdImpoliteOffer = false;
  private heldGen2SdpPackets: Array<() => void> = [];
  private heldImpoliteOfferPackets: Array<() => void> = [];

  flushHeldImpoliteOffers(): void {
    const fns = this.heldImpoliteOfferPackets.splice(0, this.heldImpoliteOfferPackets.length);
    for (const fn of fns) fn();
  }

  setBrokerOffline(url: string, offline: boolean): void {
    if (offline) {
      this.offlineBrokers.add(url);
      const live = this.brokers.get(url);
      if (live) {
        for (const rec of Array.from(live)) {
          rec.ws.close(1006, 'broker-outage');
        }
      }
    } else {
      this.offlineBrokers.delete(url);
    }
  }

  flushHeldGen2Sdp(): void {
    const fns = this.heldGen2SdpPackets.splice(0, this.heldGen2SdpPackets.length);
    for (const fn of fns) fn();
  }

  createWebSocketCtor(): MqttLobbyWebSocketConstructorLike {
    const net = this;
    return class ChaosFakeMqttWebSocket implements MqttLobbyWebSocketLike {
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
            this.record.subscriptions.add(topic);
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
          net.published.push({ url: this.url, topic, payload });
          const pkt = buildBrokerPublishPacket(topic, payload);
          const peers = net.brokers.get(this.url);
          if (!peers) return;

          const deliver = () => {
            for (const sub of peers) {
              if (sub.subscriptions.has(topic) && sub.ws.readyState === 1) {
                queueMicrotask(() => {
                  if (sub.ws.readyState === 1) sub.ws.onmessage?.({ data: pkt.slice() });
                });
              }
            }
          };

          if (net.holdImpoliteOffer) {
            try {
              const parsed = encryptedSignals('505050').read(topic, payload);
              if (parsed.t === 'offer' && parsed.from === 'peer_zzz') {
                net.heldImpoliteOfferPackets.push(deliver);
                return;
              }
            } catch {
              // ignore non-JSON
            }
          }
          if (net.reorderGen2IceAheadOfSdp) {
            try {
              const parsed = encryptedSignals('515152').read(topic, payload);
              if ((parsed.t === 'offer' || parsed.t === 'answer') && parsed.gen === 2) {
                // Delay gen-2 SDP behind gen-2 Trickle ICE candidates to simulate real WAN reordering!
                net.heldGen2SdpPackets.push(deliver);
                setTimeout(() => net.flushHeldGen2Sdp(), 15);
                return;
              }
            } catch {
              // ignore non-JSON
            }
          }
          deliver();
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
        net.brokers.get(this.url)?.delete(this.record);
        this.onclose?.({});
      }
    };
  }
}

// ============================================================================
// NAT-Aware Trickle-ICE RTCPeerConnection Fabric (LAN / IPv6 / Full-Cone / Symmetric TURN)
// ============================================================================

type NatScenarioMode = 'lan-host' | 'ipv6-direct' | 'full-cone-srflx' | 'symmetric-turn-fallback';

class MockDataChannel {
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
  remote: MockDataChannel | null = null;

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

  openState(): void { if (this.readyState === 'connecting') this.readyState = 'open'; }
  fireOpen(): void { if (this.readyState === 'open') this.onopen?.({ type: 'open' } as Event); }
  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.({ type: 'close' } as Event);
  }
}

class NatAwareTrickleRtcFabric {
  private readonly pcs = new Map<string, NatFakePc>();
  private nextPcId = 1;
  public mode: NatScenarioMode = 'full-cone-srflx';
  public totalRollbacks = 0;
  public totalIceRestarts = 0;
  public totalRelayCandidatesAdded = 0;
  public ufragMismatchErrors = 0;
  public readonly createdPcs: NatFakePc[] = [];

  createCtor(): typeof RTCPeerConnection {
    const fabric = this;
    return class BoundNatFakePc extends NatFakePc {
      constructor(cfg?: RTCConfiguration) {
        super(fabric, cfg);
      }
    } as unknown as typeof RTCPeerConnection;
  }

  registerPc(pc: NatFakePc): string {
    const id = `natpc_${this.nextPcId++}`;
    this.pcs.set(id, pc);
    this.createdPcs.push(pc);
    return id;
  }

  getPc(id: string): NatFakePc | undefined {
    return this.pcs.get(id);
  }
}

class NatFakePc {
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

  readonly channels = new Map<number, MockDataChannel>();
  readonly addedRemoteCandidates: RTCIceCandidateInit[] = [];
  private readonly listeners = new Map<string, Set<(ev: Event) => void>>();
  private remotePcId: string | null = null;
  private localUfrag = 1;
  private remoteUfrag = 0;
  private paired = false;
  private failedGen1Once = false;
  private selectedPairType: NatScenarioMode | null = null;

  constructor(private readonly fabric: NatAwareTrickleRtcFabric, config?: RTCConfiguration) {
    this.config = config;
    this.pcId = fabric.registerPc(this);
  }

  addEventListener(type: string, fn: (ev: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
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
    const ch = new MockDataChannel(label, init);
    if (typeof init?.id === 'number') this.channels.set(init.id, ch);
    return ch as unknown as RTCDataChannel;
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    if (opts?.iceRestart) {
      this.fabric.totalIceRestarts += 1;
      this.localUfrag += 1;
    }
    return {
      type: 'offer',
      sdp: `v=0\r\no=- ${this.pcId} ${this.localUfrag} IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\na=ice-ufrag:u${this.localUfrag}\r\n`,
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'answer',
      sdp: `v=0\r\no=- ${this.pcId} ${this.localUfrag} IN IP4 127.0.0.1\r\na=pcid:${this.pcId}\r\na=ice-ufrag:u${this.localUfrag}\r\n`,
    };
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

    const curUfrag = this.localUfrag;
    this.iceGatheringState = 'gathering';
    queueMicrotask(() => {
      if (this.connectionState === 'closed') return;
      const mode = this.fabric.mode;
      const candidates: string[] = [];

      if (mode === 'lan-host') {
        candidates.push(`candidate:1 1 udp 2122260223 192.168.10.${10 + (curUfrag % 50)} 50000 typ host ufrag=u${curUfrag}`);
      } else if (mode === 'ipv6-direct') {
        candidates.push(`candidate:1 1 udp 2122260223 2001:db8:abcd::${curUfrag} 50001 typ host ufrag=u${curUfrag}`);
      } else if (mode === 'full-cone-srflx') {
        candidates.push(`candidate:1 1 udp 1694498815 203.0.113.${20 + (curUfrag % 40)} 54321 typ srflx ufrag=u${curUfrag}`);
      } else {
        // Symmetric NAT: gen-1 only tries direct host + srflx (which fail!); gen>=2 adds TURN relay!
        candidates.push(`candidate:1 1 udp 2122260223 10.0.0.${10 + curUfrag} 51000 typ host ufrag=u${curUfrag}`);
        candidates.push(`candidate:2 1 udp 1694498815 198.51.100.${10 + curUfrag} 51001 typ srflx ufrag=u${curUfrag}`);
        if (curUfrag >= 2) {
          candidates.push(`candidate:3 1 udp 16777215 198.51.100.250 3478 typ relay raddr 10.0.0.10 rport 51000 ufrag=u${curUfrag}`);
        }
      }

      for (const c of candidates) {
        this.onicecandidate?.({
          candidate: {
            candidate: c,
            sdpMid: '0',
            sdpMLineIndex: 0,
            toJSON: () => ({ candidate: c, sdpMid: '0', sdpMLineIndex: 0 }),
          },
        } as unknown as RTCPeerConnectionIceEvent);
      }
      this.iceGatheringState = 'complete';
      this.onicecandidate?.({ candidate: null } as unknown as RTCPeerConnectionIceEvent);
    });
    this.tryCompletePair();
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = { ...desc };
    const pcMatch = desc.sdp?.match(/a=pcid:(natpc_\d+)/);
    if (pcMatch) this.remotePcId = pcMatch[1];
    const ufragMatch = desc.sdp?.match(/a=ice-ufrag:u(\d+)/);
    const nextRemoteUfrag = ufragMatch ? Number(ufragMatch[1]) : 1;
    if (desc.type === 'offer' && nextRemoteUfrag > this.localUfrag) {
      // Polite peer bumps local ICE ufrag generation to match restart offer
      this.localUfrag = nextRemoteUfrag;
    }
    this.remoteUfrag = nextRemoteUfrag;
    if (desc.type === 'offer') this.signalingState = 'have-remote-offer';
    else if (desc.type === 'answer') this.signalingState = 'stable';
    this.tryCompletePair();
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    if (!this.remoteDescription) {
      throw new Error('InvalidStateError: remoteDescription is null');
    }
    const ufragMatch = cand.candidate?.match(/ufrag=u(\d+)/);
    const candUfrag = ufragMatch ? Number(ufragMatch[1]) : this.remoteUfrag;
    if (candUfrag !== this.remoteUfrag) {
      this.fabric.ufragMismatchErrors += 1;
      throw new Error(`OperationError: ICE candidate ufrag u${candUfrag} != remote u${this.remoteUfrag}`);
    }
    this.addedRemoteCandidates.push(cand);
    if (cand.candidate?.includes('typ relay')) {
      this.fabric.totalRelayCandidatesAdded += 1;
    }
    this.tryCompletePair();
  }

  restartIce(): void {
    this.fabric.totalIceRestarts += 1;
  }

  async getStats(): Promise<RTCStatsReport> {
    const mode = this.selectedPairType ?? this.fabric.mode;
    let lc: Record<string, unknown>;
    let rc: Record<string, unknown>;
    let rttSec: number;
    if (mode === 'lan-host') {
      lc = { id: 'lc', type: 'local-candidate', candidateType: 'host', address: '192.168.10.11', protocol: 'udp' };
      rc = { id: 'rc', type: 'remote-candidate', candidateType: 'host', address: '192.168.10.12', protocol: 'udp' };
      rttSec = 0.0024;
    } else if (mode === 'ipv6-direct') {
      lc = { id: 'lc', type: 'local-candidate', candidateType: 'host', address: '2001:db8:abcd::1', protocol: 'udp' };
      rc = { id: 'rc', type: 'remote-candidate', candidateType: 'host', address: '2001:db8:abcd::2', protocol: 'udp' };
      rttSec = 0.0185;
    } else if (mode === 'full-cone-srflx') {
      lc = { id: 'lc', type: 'local-candidate', candidateType: 'srflx', address: '203.0.113.21', protocol: 'udp' };
      rc = { id: 'rc', type: 'remote-candidate', candidateType: 'srflx', address: '203.0.113.42', protocol: 'udp' };
      rttSec = 0.032;
    } else {
      lc = { id: 'lc', type: 'local-candidate', candidateType: 'relay', address: '198.51.100.250', protocol: 'udp', relayProtocol: 'udp' };
      rc = { id: 'rc', type: 'remote-candidate', candidateType: 'relay', address: '198.51.100.251', protocol: 'udp', relayProtocol: 'udp' };
      rttSec = 0.068;
    }

    const map = new Map<string, Record<string, unknown>>([
      ['tr', { id: 'tr', type: 'transport', selectedCandidatePairId: 'cp' }],
      [
        'cp',
        {
          id: 'cp',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'lc',
          remoteCandidateId: 'rc',
          currentRoundTripTime: rttSec,
        },
      ],
      ['lc', lc],
      ['rc', rc],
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

    if (this.fabric.mode === 'symmetric-turn-fallback') {
      const hasLocalRelay = this.addedRemoteCandidates.some((c) => c.candidate?.includes('typ relay'));
      const hasRemoteRelay = remote.addedRemoteCandidates.some((c) => c.candidate?.includes('typ relay'));
      if (!hasLocalRelay || !hasRemoteRelay) {
        // Direct host/srflx candidates fail under Symmetric NAT -> emit iceConnectionState: 'failed' once on gen 1!
        if (!this.failedGen1Once && this.localUfrag === 1 && remote.localUfrag === 1) {
          this.failedGen1Once = true;
          remote.failedGen1Once = true;
          queueMicrotask(() => {
            if (this.connectionState !== 'closed' && !this.paired) {
              this.iceConnectionState = 'failed';
              this.connectionState = 'failed';
              this.emit('iceconnectionstatechange');
              this.emit('connectionstatechange');
            }
            if (remote.connectionState !== 'closed' && !remote.paired) {
              remote.iceConnectionState = 'failed';
              remote.connectionState = 'failed';
              remote.emit('iceconnectionstatechange');
              remote.emit('connectionstatechange');
            }
          });
        }
        return;
      }
    }

    this.paired = true;
    remote.paired = true;
    this.selectedPairType = this.fabric.mode;
    remote.selectedPairType = this.fabric.mode;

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

// ============================================================================
// Full-Stack Complex Chaos Mesh Fabric (UnifiedMultiplayerManager + WebLocalSession + Bridge)
// Supports per-channel loss, 150-400ms latency/jitter, reordering, duplicate injection,
// partial meshes, blackholes, hard crashes & deterministic virtual clock!
// ============================================================================

type ActionReceiver = (data: unknown, peerId: string) => void;

interface ChaosLinkProfile {
  rttMs: number;
  dropRate: number;
  jitterMs: number;
  duplicateRate: number;
  reorderWindowMs: number;
  /** Optional channel-specific drop override (e.g., drop Ch1 MatchTicks while letting Ch3 checkpoints through). */
  channelDropRate?: Partial<Record<string, number>>;
}

interface QueuedPacket {
  deliverAtMs: number;
  seq: number;
  fromId: string;
  toId: string;
  ns: string;
  data: Uint8Array;
}

interface ChaosEndpoint {
  peerId: string;
  roomId: string;
  receivers: Map<string, ActionReceiver>;
  joinListeners: Array<(peerId: string) => void>;
  leaveListeners: Array<(peerId: string) => void>;
  connectedPeers: Set<string>;
}

interface FullStackChaosNode {
  peerId: string;
  displayName: string;
  identityService: IdentityService;
  identity: LocalIdentityRecord;
  manager: UnifiedMultiplayerManager;
  session: WebLocalSession | null;
  bridge: MultiplayerSessionBridge | null;
  migrationEvents: HostMigrationEvent[];
  unsubMigration: () => void;
}

class ComplexChaosMeshFabric {
  nowMs = 1_780_000_000_000;
  readonly nodes = new Map<string, FullStackChaosNode>();
  readonly stats = {
    sent: 0,
    delivered: 0,
    dropped: 0,
    duplicated: 0,
    reordered: 0,
    relayFrames: 0,
    maxRelayHops: 0,
  };

  private readonly rng: () => number;
  private readonly endpoints = new Map<string, ChaosEndpoint>();
  private readonly links = new Map<string, Map<string, ChaosLinkProfile>>();
  private readonly blackholed = new Set<string>();
  private readonly queue: QueuedPacket[] = [];
  private nextSeq = 1;
  private cryptoAttached = false;

  constructor(seed = 20271226) {
    this.rng = createSeededRng(seed);
    attachWebCryptoTracker();
    this.cryptoAttached = true;
  }

  setLink(
    a: string,
    b: string,
    profile: Partial<ChaosLinkProfile> & { rttMs: number },
    notifyJoinIfActive = true,
  ): void {
    const full: ChaosLinkProfile = {
      rttMs: Math.max(1, profile.rttMs),
      dropRate: Math.max(0, Math.min(1, profile.dropRate ?? 0)),
      jitterMs: Math.max(0, profile.jitterMs ?? 0),
      duplicateRate: Math.max(0, Math.min(1, profile.duplicateRate ?? 0)),
      reorderWindowMs: Math.max(0, profile.reorderWindowMs ?? 0),
      ...(profile.channelDropRate ? { channelDropRate: { ...profile.channelDropRate } } : {}),
    };
    if (!this.links.has(a)) this.links.set(a, new Map());
    if (!this.links.has(b)) this.links.set(b, new Map());
    const wasLinked = this.links.get(a)!.has(b);
    this.links.get(a)!.set(b, { ...full });
    this.links.get(b)!.set(a, { ...full });
    if (notifyJoinIfActive && !wasLinked) {
      this.notifyPeerConnectedIfBothActive(a, b);
    }
  }

  setFullMesh(peerIds: readonly string[], profile: Partial<ChaosLinkProfile> & { rttMs: number }): void {
    for (let i = 0; i < peerIds.length; i++) {
      for (let j = i + 1; j < peerIds.length; j++) {
        this.setLink(peerIds[i], peerIds[j], profile);
      }
    }
  }

  updateAllLinks(patch: Partial<ChaosLinkProfile>): void {
    for (const adj of this.links.values()) {
      for (const link of adj.values()) {
        if (patch.rttMs !== undefined) link.rttMs = patch.rttMs;
        if (patch.dropRate !== undefined) link.dropRate = patch.dropRate;
        if (patch.jitterMs !== undefined) link.jitterMs = patch.jitterMs;
        if (patch.duplicateRate !== undefined) link.duplicateRate = patch.duplicateRate;
        if (patch.reorderWindowMs !== undefined) link.reorderWindowMs = patch.reorderWindowMs;
        if (patch.channelDropRate !== undefined) link.channelDropRate = { ...patch.channelDropRate };
      }
    }
  }

  setBlackhole(peerId: string, enabled: boolean): void {
    if (enabled) this.blackholed.add(peerId);
    else this.blackholed.delete(peerId);
  }

  injectDirectPacket(fromId: string, toId: string, ns: string, bytes: Uint8Array, delayMs = 1): void {
    this.queue.push({
      deliverAtMs: this.nowMs + Math.max(0, delayMs),
      seq: this.nextSeq++,
      fromId,
      toId,
      ns,
      data: new Uint8Array(bytes),
    });
  }

  async hardCrashNode(peerId: string): Promise<void> {
    const ep = this.endpoints.get(peerId);
    const neighbors = Array.from(ep?.connectedPeers ?? []);
    this.blackholed.add(peerId);
    this.endpoints.delete(peerId);
    for (const otherId of neighbors) {
      this.links.get(peerId)?.delete(otherId);
      this.links.get(otherId)?.delete(peerId);
      const otherEp = this.endpoints.get(otherId);
      if (otherEp?.connectedPeers.delete(peerId)) {
        for (const cb of otherEp.leaveListeners) cb(peerId);
      }
    }
    const node = this.nodes.get(peerId);
    if (node) {
      node.bridge?.stop();
      node.session?.dispose();
      node.unsubMigration();
      await node.manager.dispose();
      this.nodes.delete(peerId);
    }
  }

  async addNode(params: {
    peerId: string;
    displayName: string;
    withSession?: { arenaId: 'rmul2027_3v3' | 'rmuc2027_7v7'; robotId: number; profileId?: string };
    existingIdentityService?: IdentityService;
    hostTimeoutMs?: number;
  }): Promise<FullStackChaosNode> {
    const identityService =
      params.existingIdentityService ?? new IdentityService({ storage: new MemoryStorage() });
    const identity =
      identityService.getIdentity() ?? (await identityService.createIdentity(params.displayName));

    const manager = new UnifiedMultiplayerManager({
      identityService,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: this.makeLoader(params.peerId),
      hostMigrationConfig: {
        enableTimers: false,
        nowFn: () => this.nowMs,
        hostTimeoutMs: params.hostTimeoutMs ?? 6000,
        electionClaimGraceMs: 1200,
      },
    });

    let session: WebLocalSession | null = null;
    let bridge: MultiplayerSessionBridge | null = null;
    if (params.withSession) {
      session = new WebLocalSession({
        enableWasmWorker: false,
        allowKinematicFallback: true,
        reportPhysicsErrorsToStore: false,
        initialArenaId: params.withSession.arenaId,
        initialRobotId: params.withSession.robotId,
        initialCameraMode: params.withSession.robotId > 0 ? 1 : 3,
      });
      await session.startArena(
        params.withSession.arenaId,
        'default_studio',
        params.withSession.profileId ?? 'wheel_leg',
        params.withSession.robotId,
        params.withSession.robotId > 0 ? 1 : 3,
      );
      bridge = new MultiplayerSessionBridge(manager, session, {
        enableFallbackTimer: false,
        nowFn: () => this.nowMs,
      });
      bridge.start();
    }

    const migrationEvents: HostMigrationEvent[] = [];
    const unsubMigration = manager.onHostMigrationEvent((ev) => migrationEvents.push(ev));

    const node: FullStackChaosNode = {
      peerId: params.peerId,
      displayName: params.displayName,
      identityService,
      identity,
      manager,
      session,
      bridge,
      migrationEvents,
      unsubMigration,
    };
    this.nodes.set(params.peerId, node);
    return node;
  }

  private makeLoader(selfId: string) {
    return async (kind: 'mqtt' | 'nostr') => {
      if (kind !== 'mqtt') return null;
      return {
        kind,
        selfId,
        joinRoom: (_cfg: unknown, roomId: string) => {
          const ep: ChaosEndpoint = {
            peerId: selfId,
            roomId,
            receivers: new Map(),
            joinListeners: [],
            leaveListeners: [],
            connectedPeers: new Set(),
          };
          this.endpoints.set(selfId, ep);

          const makePeerMock = (otherId: string): RTCPeerConnection => {
            const link = this.links.get(selfId)?.get(otherId);
            const rttSec = (link?.rttMs ?? 15) / 1000;
            const stats = new Map<string, Record<string, unknown>>([
              ['tr', { type: 'transport', id: 'tr', selectedCandidatePairId: 'cp' }],
              [
                'cp',
                {
                  type: 'candidate-pair',
                  id: 'cp',
                  state: 'succeeded',
                  nominated: true,
                  localCandidateId: 'lc',
                  remoteCandidateId: 'rc',
                  currentRoundTripTime: rttSec,
                },
              ],
              ['lc', { type: 'local-candidate', id: 'lc', candidateType: 'srflx', address: '203.0.113.10', protocol: 'udp' }],
              ['rc', { type: 'remote-candidate', id: 'rc', candidateType: 'srflx', address: '198.51.100.11', protocol: 'udp' }],
            ]);
            const isDown = () => this.blackholed.has(selfId) || this.blackholed.has(otherId);
            return {
              get connectionState(): RTCPeerConnectionState { return isDown() ? 'disconnected' : 'connected'; },
              get iceConnectionState(): RTCIceConnectionState { return isDown() ? 'disconnected' : 'connected'; },
              getStats: async () => stats as unknown as RTCStatsReport,
              restartIce: () => {},
              addEventListener: () => {},
              removeEventListener: () => {},
            } as unknown as RTCPeerConnection;
          };

          return {
            makeAction: (ns: string) => {
              const send = async (rawData: unknown, target?: string | string[] | null) => {
                if (this.blackholed.has(selfId)) return [];
                const bytes =
                  rawData instanceof Uint8Array
                    ? new Uint8Array(rawData)
                    : rawData instanceof ArrayBuffer
                      ? new Uint8Array(rawData.slice(0))
                      : null;
                if (!bytes) return [];

                if (isOverlayRelayFrame(bytes)) {
                  const decoded = tryDecodeOverlayFrame(bytes, this.nowMs);
                  if (decoded?.kind === 'unicast') {
                    this.stats.relayFrames++;
                    if (decoded.hops > this.stats.maxRelayHops) this.stats.maxRelayHops = decoded.hops;
                  }
                }

                const targets =
                  typeof target === 'string'
                    ? ep.connectedPeers.has(target)
                      ? [target]
                      : []
                    : Array.from(ep.connectedPeers);

                for (const toId of targets) {
                  const link = this.links.get(selfId)?.get(toId);
                  if (!link) continue;
                  this.stats.sent++;
                  const effectiveDrop = link.channelDropRate?.[ns] ?? link.dropRate;
                  if (this.blackholed.has(toId) || (effectiveDrop > 0 && this.rng() < effectiveDrop)) {
                    this.stats.dropped++;
                    continue;
                  }
                  const jitter = link.jitterMs > 0 ? Math.floor(this.rng() * link.jitterMs) : 0;
                  const reorderOffset =
                    link.reorderWindowMs > 0 && this.rng() < 0.35
                      ? Math.floor(this.rng() * link.reorderWindowMs)
                      : 0;
                  if (reorderOffset > 0) this.stats.reordered++;
                  const oneWayMs = Math.max(1, Math.round(link.rttMs / 2) + jitter + reorderOffset);
                  this.queue.push({
                    deliverAtMs: this.nowMs + oneWayMs,
                    seq: this.nextSeq++,
                    fromId: selfId,
                    toId,
                    ns,
                    data: new Uint8Array(bytes),
                  });
                  if (link.duplicateRate > 0 && this.rng() < link.duplicateRate) {
                    this.stats.duplicated++;
                    const dupDelay = oneWayMs + 5 + Math.floor(this.rng() * 45);
                    this.queue.push({
                      deliverAtMs: this.nowMs + dupDelay,
                      seq: this.nextSeq++,
                      fromId: selfId,
                      toId,
                      ns,
                      data: new Uint8Array(bytes),
                    });
                  }
                }
                return [];
              };
              const receive = (cb: ActionReceiver) => { ep.receivers.set(ns, cb); };
              return [send, receive, () => {}];
            },
            onPeerJoin: (cb: (peerId: string) => void) => {
              ep.joinListeners.push(cb);
              queueMicrotask(() => {
                for (const [otherId, otherEp] of this.endpoints.entries()) {
                  if (otherId === selfId || otherEp.roomId !== roomId) continue;
                  if (this.links.get(selfId)?.has(otherId)) {
                    this.notifyPeerConnectedIfBothActive(selfId, otherId);
                  }
                }
              });
            },
            onPeerLeave: (cb: (peerId: string) => void) => { ep.leaveListeners.push(cb); },
            getPeers: () => {
              const out: Record<string, RTCPeerConnection> = {};
              for (const otherId of ep.connectedPeers) out[otherId] = makePeerMock(otherId);
              return out;
            },
            leave: async () => {
              this.endpoints.delete(selfId);
              for (const otherId of Array.from(ep.connectedPeers)) {
                const otherEp = this.endpoints.get(otherId);
                if (otherEp?.connectedPeers.delete(selfId)) {
                  for (const cb of otherEp.leaveListeners) cb(selfId);
                }
              }
              ep.connectedPeers.clear();
            },
          } as unknown as TrysteroRoom;
        },
      };
    };
  }

  async pump(durationMs = 200, stepMs = 20): Promise<void> {
    const targetMs = this.nowMs + Math.max(0, durationMs);
    await this.flushMicrotasks();
    while (this.nowMs < targetMs) {
      this.nowMs = Math.min(targetMs, this.nowMs + Math.max(1, stepMs));
      await this.drainDuePackets();
    }
    await this.drainDuePackets();
  }

  async pumpSessionsAndNetwork(rounds = 2, stepMs = 120): Promise<void> {
    for (let r = 0; r < rounds; r++) {
      this.nowMs += stepMs;
      for (const [pid, node] of this.nodes.entries()) {
        if (this.blackholed.has(pid)) continue;
        node.manager.getHostMigrationController().checkWatchdog();
        node.bridge?.pumpNow(this.nowMs, true);
      }
      await this.pump(stepMs, 20);
      for (const [pid, node] of this.nodes.entries()) {
        if (this.blackholed.has(pid)) continue;
        node.session?.stepFrame(1 / 60);
        node.manager.getHostMigrationController().checkWatchdog();
        node.bridge?.pumpNow(this.nowMs, true);
      }
      await this.pump(stepMs, 20);
    }
  }

  async runSelfHealingRounds(rounds: number, intervalMs = 400): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      for (const [pid, node] of this.nodes.entries()) {
        if (this.blackholed.has(pid)) continue;
        node.manager.tickSelfHealing(this.nowMs);
      }
      await this.pump(intervalMs, 25);
    }
  }

  async disposeAll(): Promise<void> {
    this.queue.length = 0;
    const all = Array.from(this.nodes.values());
    this.nodes.clear();
    for (const node of all) {
      node.bridge?.stop();
      node.session?.dispose();
      node.unsubMigration();
      await node.manager.dispose();
    }
    this.endpoints.clear();
    this.links.clear();
    this.blackholed.clear();
    if (this.cryptoAttached) {
      this.cryptoAttached = false;
      detachWebCryptoTracker();
    }
  }

  private notifyPeerConnectedIfBothActive(a: string, b: string): void {
    const epA = this.endpoints.get(a);
    const epB = this.endpoints.get(b);
    if (!epA || !epB || epA.roomId !== epB.roomId) return;
    if (!epA.connectedPeers.has(b)) {
      epA.connectedPeers.add(b);
      for (const cb of epA.joinListeners) cb(b);
    }
    if (!epB.connectedPeers.has(a)) {
      epB.connectedPeers.add(a);
      for (const cb of epB.joinListeners) cb(a);
    }
  }

  private async drainDuePackets(): Promise<void> {
    for (let pass = 0; pass < 32; pass++) {
      this.queue.sort((a, b) => a.deliverAtMs - b.deliverAtMs || a.seq - b.seq);
      const due: QueuedPacket[] = [];
      while (this.queue.length > 0 && this.queue[0].deliverAtMs <= this.nowMs) {
        due.push(this.queue.shift()!);
      }
      if (due.length === 0) {
        await this.flushMicrotasks();
        if (this.queue.length === 0 || this.queue[0].deliverAtMs > this.nowMs) break;
        continue;
      }
      for (const item of due) {
        if (this.blackholed.has(item.toId)) continue;
        const ep = this.endpoints.get(item.toId);
        if (!ep || !ep.connectedPeers.has(item.fromId)) continue;
        this.stats.delivered++;
        ep.receivers.get(item.ns)?.(item.data, item.fromId);
      }
      await this.flushMicrotasks();
    }
  }

  private async flushMicrotasks(): Promise<void> {
    for (let spin = 0; spin < 16; spin++) {
      for (let i = 0; i < 8; i++) await Promise.resolve();
      if (pendingWebCryptoOps.size > 0) {
        await Promise.allSettled(Array.from(pendingWebCryptoOps));
        continue;
      }
      if (typeof setImmediate === 'function') {
        await new Promise<void>((r) => setImmediate(r));
        for (let i = 0; i < 4; i++) await Promise.resolve();
      }
      if (pendingWebCryptoOps.size === 0) break;
    }
  }
}

function makeDriveInput(moveForward: number, moveRight: number) {
  return {
    moveForward,
    moveRight,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    jump: false,
    crouchOrFold: false,
    boostCap: false,
    cameraMode: 1 as const,
    freeFlyUp: 0,
    freeFlyFast: false,
  };
}

function assertFinitePose(pose: {
  position: { x: number; y: number; z: number };
  orientation: { x: number; y: number; z: number; w: number };
  linearVelocity: { x: number; y: number; z: number };
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
}): void {
  for (const v of [
    pose.position.x, pose.position.y, pose.position.z,
    pose.orientation.x, pose.orientation.y, pose.orientation.z, pose.orientation.w,
    pose.linearVelocity.x, pose.linearVelocity.y, pose.linearVelocity.z,
    pose.gimbalWorldYawRad, pose.gimbalPitchRad,
    ...Object.values(pose.joints),
  ]) {
    expect(Number.isFinite(v)).toBe(true);
  }
}

// ============================================================================
// COMPLEX NETWORK CHAOS & RECOVERY TEST SUITE
// ============================================================================

describe('Complex Network Chaos, NAT/TURN Fallback, Multi-Hop Relay, Loss/Jitter, Pre/In-Match Offline & Host Migration', () => {
  const activeFabrics: ComplexChaosMeshFabric[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeFabrics.length > 0) {
      await activeFabrics.pop()!.disposeAll();
    }
  });

  // --------------------------------------------------------------------------
  // SCENARIO 1: NAT Types (LAN / IPv6 / Full-Cone / Symmetric TURN Fallback),
  //             2-Peer Glare Rollback, ICE Restart Gen-2 Out-of-Order & Reconnect
  // --------------------------------------------------------------------------
  it('Scenario 1: NAT Types (LAN host, IPv6 direct, Full-Cone srflx, Symmetric NAT -> TURN fallback with gen-2 ICE restart reordering) + 2-Peer Glare Rollback & Same-SelfId Reconnect', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const relayUrl = 'wss://nat-test-broker.local:8084/mqtt';
      const makeRelayPool = () =>
        new RelayPool(
          [{ id: 'mqtt-nat', kind: 'mqtt', url: relayUrl, enabled: true, latencyMs: null, status: 'unknown' }],
          false,
        );

      const profiles: Array<{
        mode: NatScenarioMode;
        expectedPath: PeerConnectionPath;
        expectedBadgeZh: string;
        roomCode: string;
      }> = [
        { mode: 'lan-host', expectedPath: 'lan-direct', expectedBadgeZh: '局域网直连', roomCode: '101010' },
        { mode: 'ipv6-direct', expectedPath: 'ipv6-direct', expectedBadgeZh: 'IPv6', roomCode: '202020' },
        { mode: 'full-cone-srflx', expectedPath: 'ipv4-stun', expectedBadgeZh: 'IPv4打洞', roomCode: '303030' },
        { mode: 'symmetric-turn-fallback', expectedPath: 'turn-relay', expectedBadgeZh: 'TURN', roomCode: '404040' },
      ];

      for (const prof of profiles) {
        const brokerNet = new ChaosMqttBrokerNetwork();
        const rtcFabric = new NatAwareTrickleRtcFabric();
        rtcFabric.mode = prof.mode;
        if (prof.mode === 'symmetric-turn-fallback') {
          // Force gen-2 TURN Trickle ICE candidates to arrive BEFORE gen-2 SDP offer/answer!
          // Regression guard for Bug #1 (remoteDescGen buffering during ICE restart).
          brokerNet.reorderGen2IceAheadOfSdp = true;
        }

        const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
        await hostIdSvc.createIdentity(`Host_${prof.mode}`);
        const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
        await guestIdSvc.createIdentity(`Guest_${prof.mode}`);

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
          hostMigrationConfig: { enableTimers: false },
        });

        await hostMgr.hostRoom({
          roomName: `NAT ${prof.mode}`,
          arenaId: 'rmul2027_3v3',
          venueId: 'default_studio',
          roomCode: prof.roomCode,
          broadcastInLobby: false,
        });

        const initGuest = await guestMgr.joinRoomByCode(prof.roomCode);
        expect(initGuest.status).toBe('joining');

        if (prof.mode === 'symmetric-turn-fallback') {
          // Let gen-1 direct host/srflx fail -> trigger ICE restart -> gen-2 TURN relay succeeds!
          await settleAsync(90);
          const restarted = hostMgr.triggerTransportSelfHeal();
          const guestRestarted = guestMgr.triggerTransportSelfHeal();
          expect(restarted.length + guestRestarted.length).toBeGreaterThanOrEqual(1);
          await settleAsync(180);
          expect(rtcFabric.totalIceRestarts).toBeGreaterThanOrEqual(1);
          expect(rtcFabric.totalRelayCandidatesAdded).toBeGreaterThanOrEqual(2);
          // Zero ufrag mismatch errors because gen-2 candidates were cleanly buffered until gen-2 SDP applied!
          expect(rtcFabric.ufragMismatchErrors).toBe(0);
        } else {
          await settleAsync(120);
        }

        await vi.waitFor(() => expect(guestMgr.getSnapshot().status).toBe('connected'));
        const gSnap = guestMgr.getSnapshot();
        const hSnap = hostMgr.getSnapshot();
        expect(gSnap.status).toBe('connected');
        expect(gSnap.isHost).toBe(false);
        expect(gSnap.lastError).toBeNull();
        expect(hSnap.members.filter((m) => m.isVerifiedIdentity)).toHaveLength(2);
        expect(gSnap.members.filter((m) => m.isVerifiedIdentity)).toHaveLength(2);
        expect(gSnap.localConnectionPath).toBe(prof.expectedPath);

        const hostRemoteMember = hSnap.members.find((m) => !m.isOwner)!;
        const badge = diagnoseMemberConnectionPath(hostRemoteMember);
        expect(badge.path).toBe(prof.expectedPath);
        expect(badge.labelZh).toBe(prof.expectedBadgeZh);
        expect(badge.rttMs).toBeGreaterThan(0);

        await guestMgr.dispose();
        await hostMgr.dispose();
      }

      // 1E. 2-Peer Simultaneous Glare Rollback (polite peer_aaa < impolite peer_zzz)
      //     Regression guard for Bug #2: impolite clears ignoreOffer on handleAnswer so polite's ICE candidates are accepted!
      {
        const brokerNet = new ChaosMqttBrokerNetwork();
        brokerNet.holdImpoliteOffer = true; // Hold impolite's offer until polite enters glare!
        const rtcFabric = new NatAwareTrickleRtcFabric();
        rtcFabric.mode = 'full-cone-srflx';
        const wsCtor = brokerNet.createWebSocketCtor();
        const pcCtor = rtcFabric.createCtor();

        const aJoined: string[] = [];
        const bJoined: string[] = [];
        const aMsgs: string[] = [];
        const bMsgs: string[] = [];

        const polite = new DirectMqttSignalingTransport(
          {
            roomCode: '505050',
            iceServers: [],
            mqttRelayUrls: [relayUrl],
            selfId: 'peer_aaa',
            wsCtor,
            rtcPeerConnectionCtor: pcCtor,
          },
          {
            onPeerJoin: (p) => aJoined.push(p),
            onMessage: (_p, _ch, payload) => aMsgs.push(bytesToUtf8(payload)),
          },
        );
        const impolite = new DirectMqttSignalingTransport(
          {
            roomCode: '505050',
            iceServers: [],
            mqttRelayUrls: [relayUrl],
            selfId: 'peer_zzz',
            wsCtor,
            rtcPeerConnectionCtor: pcCtor,
          },
          {
            onPeerJoin: (p) => bJoined.push(p),
            onMessage: (_p, _ch, payload) => bMsgs.push(bytesToUtf8(payload)),
          },
        );

        await polite.connect();
        await impolite.connect();
        await settleAsync(40);

        // At this moment, impolite has sent its offer (held by broker -> impolite is in have-local-offer),
        // while polite has created its session for peer_zzz (signalingState: 'stable').
        const politePc = rtcFabric.createdPcs.find((p) => p.signalingState === 'stable')!;
        const impolitePc = rtcFabric.createdPcs.find((p) => p.signalingState === 'have-local-offer')!;
        expect(politePc).toBeDefined();
        expect(impolitePc).toBeDefined();

        // Force polite into simultaneous glare (have-local-offer) AND deliver its colliding offer to impolite
        // (impolite ignores colliding offer and sets ignoreOffer = true!).
        const inj = new wsCtor(relayUrl);
        await settleAsync(15);
        inj.send(buildMqttConnectPacket('glare_inj'));
        await settleAsync(15);

        const politeGlareOffer = await politePc.createOffer();
        await politePc.setLocalDescription(politeGlareOffer);
        expect(politePc.signalingState).toBe('have-local-offer');

        const signals = encryptedSignals('505050');
        inj.send(
          buildMqttPublishPacket(
            signals.route('peer/peer_zzz'),
            signals.seal('peer/peer_zzz', {
              t: 'offer',
              id: 999901,
              from: 'peer_aaa',
              to: 'peer_zzz',
              gen: 1,
              sdp: politeGlareOffer.sdp!,
            }),
          ),
        );
        await settleAsync(25);

        // Now release impolite's held offer to polite:
        // - polite rolls back its glare offer, accepts impolite's offer, sends answer + Trickle ICE!
        // - impolite receives answer, clears ignoreOffer=false, accepts polite's Trickle ICE, and BOTH connect!
        brokerNet.holdImpoliteOffer = false;
        brokerNet.flushHeldImpoliteOffers();
        await settleAsync(150);

        expect(rtcFabric.totalRollbacks).toBeGreaterThanOrEqual(1);
        expect(aJoined).toEqual(['peer_zzz']);
        expect(bJoined).toEqual(['peer_aaa']);

        polite.send(3, utf8ToBytes('after-glare-a'), 'peer_zzz');
        impolite.send(3, utf8ToBytes('after-glare-b'), 'peer_aaa');
        await settleAsync(40);
        expect(bMsgs).toEqual(['after-glare-a']);
        expect(aMsgs).toEqual(['after-glare-b']);

        // 1F. Same-selfId clean reconnect (Regression guard for Bug #6 randomized nextMsgId prefix!)
        await polite.close();
        await settleAsync(40);
        expect(impolite.getPeerIds()).toEqual([]);

        const bJoinedReconnect: string[] = [];
        const politeReconnected = new DirectMqttSignalingTransport(
          {
            roomCode: '505050',
            iceServers: [],
            mqttRelayUrls: [relayUrl],
            selfId: 'peer_aaa', // identical selfId!
            wsCtor,
            rtcPeerConnectionCtor: pcCtor,
          },
          { onPeerJoin: (p) => bJoinedReconnect.push(p) },
        );
        await politeReconnected.connect();
        await settleAsync(120);
        expect(bJoinedReconnect).toEqual(['peer_zzz']);
        expect(impolite.getPeerIds()).toEqual(['peer_aaa']);

        inj.close();
        await politeReconnected.close();
        await impolite.close();
      }

      // 1G. Automatic ICE restart backoff on `iceConnectionState: 'failed'` (no manual trigger)
      //     under Symmetric NAT with gen-2 TURN candidates reordered ahead of gen-2 SDP!
      {
        const brokerNet = new ChaosMqttBrokerNetwork();
        brokerNet.reorderGen2IceAheadOfSdp = true;
        const rtcFabric = new NatAwareTrickleRtcFabric();
        rtcFabric.mode = 'symmetric-turn-fallback';
        const wsCtor = brokerNet.createWebSocketCtor();
        const pcCtor = rtcFabric.createCtor();

        const scheduledA: Array<{ peerId: string; attempt: number; delayMs: number }> = [];
        const scheduledB: Array<{ peerId: string; attempt: number; delayMs: number }> = [];
        const joinedA: string[] = [];
        const joinedB: string[] = [];

        const trA = new DirectMqttSignalingTransport(
          {
            roomCode: '515152',
            iceServers: [{ urls: 'turn:turn.example.local:3478' }],
            mqttRelayUrls: [relayUrl],
            selfId: 'peer_auto_a',
            iceRestartBaseDelayMs: 40,
            iceRestartMaxDelayMs: 120,
            wsCtor,
            rtcPeerConnectionCtor: pcCtor,
          },
          {
            onPeerJoin: (p) => joinedA.push(p),
            onIceRestartScheduled: (peerId, attempt, delayMs) => scheduledA.push({ peerId, attempt, delayMs }),
          },
        );
        const trB = new DirectMqttSignalingTransport(
          {
            roomCode: '515152',
            iceServers: [{ urls: 'turn:turn.example.local:3478' }],
            mqttRelayUrls: [relayUrl],
            selfId: 'peer_auto_z',
            iceRestartBaseDelayMs: 40,
            iceRestartMaxDelayMs: 120,
            wsCtor,
            rtcPeerConnectionCtor: pcCtor,
          },
          {
            onPeerJoin: (p) => joinedB.push(p),
            onIceRestartScheduled: (peerId, attempt, delayMs) => scheduledB.push({ peerId, attempt, delayMs }),
          },
        );

        await trA.connect();
        await trB.connect();
        await settleAsync(220);

        expect(scheduledA.length + scheduledB.length).toBeGreaterThanOrEqual(1);
        expect(rtcFabric.totalIceRestarts).toBeGreaterThanOrEqual(1);
        expect(rtcFabric.ufragMismatchErrors).toBe(0);
        expect(joinedA).toEqual(['peer_auto_z']);
        expect(joinedB).toEqual(['peer_auto_a']);
        expect(trA.getPeerDiagnosis('peer_auto_z')?.path).toBe('turn-relay');
        expect(trB.getPeerDiagnosis('peer_auto_a')?.path).toBe('turn-relay');

        await trA.close();
        await trB.close();
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // --------------------------------------------------------------------------
  // SCENARIO 2: 5-Node Multi-Peer Partial Mesh & Multi-Hop Overlay Relay
  //             (Host + 3 Players + 1 Spectator; Zero Loops, Zero Dup Damage, Zero NaN)
  // --------------------------------------------------------------------------
  it('Scenario 2: 5-Node Partial Mesh (Host + 3 Players + 1 Spectator) — Player C relays strictly via Player A (NEVER Spectator), leaf Spectator still talks to Host, zero loops/duplicate damage/NaN poses', async () => {
    const fabric = new ComplexChaosMeshFabric(202702);
    activeFabrics.push(fabric);

    const host = await fabric.addNode({
      peerId: 'peer-H',
      displayName: 'HostRed1',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 1 },
    });
    const playerA = await fabric.addNode({
      peerId: 'peer-A',
      displayName: 'BridgeRed3',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 3 },
    });
    const playerB = await fabric.addNode({
      peerId: 'peer-B',
      displayName: 'PlayerBlue103',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 103 },
    });
    const playerC = await fabric.addNode({
      peerId: 'peer-C',
      displayName: 'IndirectBlue104',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 104 },
    });
    const spectator = await fabric.addNode({
      peerId: 'peer-S',
      displayName: 'SpectatorS',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 0 },
    });

    // Partial mesh:
    // - Host <-> Player A (14ms), Host <-> Player B (16ms), Player A <-> Player B (18ms)
    // - Player C ONLY reaches Player A (15ms) — CANNOT directly reach Host OR Player B!
    // - Spectator S has ultra-fast 1ms links to BOTH Host AND Player C — MUST NEVER relay Host <-> Player C!
    fabric.setLink('peer-H', 'peer-A', { rttMs: 14 });
    fabric.setLink('peer-H', 'peer-B', { rttMs: 16 });
    fabric.setLink('peer-A', 'peer-B', { rttMs: 18 });
    fabric.setLink('peer-A', 'peer-C', { rttMs: 15 });
    fabric.setLink('peer-H', 'peer-S', { rttMs: 1 });
    fabric.setLink('peer-S', 'peer-C', { rttMs: 1 });

    await host.manager.hostRoom({
      roomName: '5-Node Partial Mesh 7V7',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '515253',
      broadcastInLobby: false,
      role: 0,
      robotId: 1,
      profileId: 'wheel_leg',
    });

    await playerA.manager.joinRoomByCode('515253');
    await playerB.manager.joinRoomByCode('515253');
    await playerC.manager.joinRoomByCode('515253');
    await spectator.manager.joinRoomByCode('515253');
    await fabric.pump(450);

    // Assign seats: Player A -> Red 3, Player B -> Blue 103, Player C -> Blue 104, Spectator -> Spectator (role 1)
    expect(playerA.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    expect(playerB.manager.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    expect(playerC.manager.selectSeat(104, 0, 'wheel_leg').ok).toBe(true);
    expect(spectator.manager.selectSeat(0, 1).ok).toBe(true);
    await fabric.pump(350);
    await fabric.runSelfHealingRounds(2, 250);

    // 1. Verify Spectator S is NEVER elected as relay on Host -> Player C or Player C -> Host!
    const topoH = host.manager.getOverlayTopologySnapshot()!;
    const topoC = playerC.manager.getOverlayTopologySnapshot()!;
    expect(topoH.routes.get('peer-C')?.path).toEqual(['peer-H', 'peer-A', 'peer-C']);
    expect(topoC.routes.get('peer-H')?.path).toEqual(['peer-C', 'peer-A', 'peer-H']);
    expect(topoC.routes.get('peer-B')?.nextHopId).toBe('peer-A');

    // 2. Verify all 5 peers converged identically on verified roomMembers!
    for (const node of [host, playerA, playerB, playerC, spectator]) {
      const verified = node.manager.getSnapshot().members.filter((m) => m.isVerifiedIdentity && m.isOnline);
      expect(verified).toHaveLength(5);
      expect(verified.find((m) => m.peerId === 'peer-C')?.robotId).toBe(104);
      expect(verified.find((m) => m.peerId === 'peer-S')?.role).toBe(1);
    }

    // 3. Inject spoofed relay frame coming THROUGH Spectator S claiming origin=peer-C -> MUST be dropped by Host!
    const spoofedViaSpectator = encodeRelayUnicastFrame({
      channel: 3,
      ttl: 3,
      hops: 1,
      packetId: 888001,
      originId: 'peer-C',
      targetId: 'peer-H',
      payload: encodeEnvelope({ roomCommand: { kind: 3, flag: true } }),
    });
    fabric.injectDirectPacket('peer-S', 'peer-H', 'ch3-control', spoofedViaSpectator, 1);
    await fabric.pump(100);
    expect(host.manager.getSnapshot().members.find((m) => m.peerId === 'peer-C')?.isReady).toBe(false);

    // 4. Verify Bug #3 fix: a leaf Spectator behind Player A (`Host <-> Player A <-> LeafSpec`) CAN originate
    //    its OWN packets through Player A to Host while still being forbidden from relaying others!
    const leafSpec = await fabric.addNode({
      peerId: 'peer-SL',
      displayName: 'LeafSpectator',
    });
    fabric.setLink('peer-A', 'peer-SL', { rttMs: 12 });
    await leafSpec.manager.joinRoomByCode('515253');
    await fabric.pump(400);
    expect(leafSpec.manager.selectSeat(0, 1).ok).toBe(true);
    await fabric.pump(250);
    await fabric.runSelfHealingRounds(1, 200);
    // Leaf spectator is now role='spectator' in Player A's LSDB & Host's roster, yet can still rename itself over Player A relay!
    expect(leafSpec.manager.renameSelf('LeafSpecRenamed')).toBe(true);
    await fabric.pump(300);
    expect(host.manager.getSnapshot().members.find((m) => m.peerId === 'peer-SL')?.displayName).toBe('LeafSpecRenamed');

    // 5. Enter live match, pump Ch0 poses & Ch2 combat shots/HitReports across Player A relay!
    host.session!.applyRefereeCommand('start-running');
    await fabric.pumpSessionsAndNetwork(3, 120);

    const hpBefore = host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)!.hp;
    // Register shot 777 via legitimate FireShot from Player A (Red #3), then send the SAME HitReport TWICE ->
    // MUST apply damage ONCE (zero duplicate damage!)
    playerA.manager.sendEnvelope(
      {
        fireShot: {
          shotId: 777,
          shooterId: 3,
          muzzlePos: { x: 0, y: 0, z: 2.0 },
          muzzleVel: { x: 0, y: 0, z: 24 },
          ammoType: AmmoType.AMMO_17MM,
          measuredDischarge: true,
        },
      },
      'peer-H',
    );
    await fabric.pump(100);
    const hitPayload = {
      hitReport: {
        shotId: 777,
        attackerId: 3,
        victimId: 104,
        armorId: 0,
        targetType: HitTargetType.HIT_TARGET_ARMOR,
        impactSpeed: 24,
        hitPosXMm: 0,
        hitPosYMm: 0,
        ammoType: AmmoType.AMMO_17MM,
      },
    };
    playerA.manager.sendEnvelope(hitPayload, 'peer-H');
    playerA.manager.sendEnvelope(hitPayload, 'peer-H');
    await fabric.pumpSessionsAndNetwork(2, 120);

    const hpAfterHost = host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)!.hp;
    const hpAfterC = playerC.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)!.hp;
    expect(hpAfterHost).toBe(hpBefore - 10); // Exact single 17mm hit (-10 HP), ZERO duplicate damage!
    expect(hpAfterC).toBe(hpAfterHost);

    // 6. Verify Ch0 poses reached indirect Player C & Host with ZERO NaN poses and ZERO relay loops!
    const poseOfCOnHost = host.manager.remoteSync.sampleRobot(104, fabric.nowMs);
    const poseOfHostOnC = playerC.manager.remoteSync.sampleRobot(1, fabric.nowMs);
    expect(poseOfCOnHost).not.toBeNull();
    expect(poseOfHostOnC).not.toBeNull();
    assertFinitePose(poseOfCOnHost!);
    assertFinitePose(poseOfHostOnC!);

    expect(fabric.stats.relayFrames).toBeGreaterThan(0);
    expect(fabric.stats.maxRelayHops).toBeLessThanOrEqual(4);
    for (const node of [host, playerA, playerB, playerC, spectator, leafSpec]) {
      expect(node.manager.getOverlayForwardStats()?.droppedSplitHorizon ?? 0).toBe(0);
    }
  });

  // --------------------------------------------------------------------------
  // SCENARIO 3: 25% Packet Loss, 150-400ms High Latency, Jitter, Reordering,
  //             Duplicates, NaN Injection & Signaling Broker Failover
  // --------------------------------------------------------------------------
  it('Scenario 3: 25% Packet Loss, 150-400ms Latency/Jitter, Out-of-Order & Duplicate Delivery + Broker A->B Failover — zero HP/score/stage rewind, finite poses, bounded buffers', async () => {
    // Part 3A: Signaling broker failover (Broker A drops mid-session -> Broker B delivers cleanly!)
    {
      const brokerNet = new ChaosMqttBrokerNetwork();
      const rtcFabric = new NatAwareTrickleRtcFabric();
      rtcFabric.mode = 'full-cone-srflx';
      const brokerA = 'wss://broker-a.local:8084/mqtt';
      const brokerB = 'wss://broker-b.local:8084/mqtt';

      const aJoined: string[] = [];
      const bJoined: string[] = [];
      const transportA = new DirectMqttSignalingTransport(
        {
          roomCode: '616263',
          iceServers: [],
          mqttRelayUrls: [brokerA, brokerB],
          selfId: 'peer_failover_a',
          wsCtor: brokerNet.createWebSocketCtor(),
          rtcPeerConnectionCtor: rtcFabric.createCtor(),
        },
        { onPeerJoin: (p) => aJoined.push(p) },
      );
      await transportA.connect();
      await settleAsync(40);
      expect(transportA.getDiagnostics().connectedBrokers).toBe(2);

      // Broker A crashes BEFORE Peer B joins!
      brokerNet.setBrokerOffline(brokerA, true);
      await settleAsync(25);
      expect(transportA.getDiagnostics().connectedBrokers).toBe(1);

      const transportB = new DirectMqttSignalingTransport(
        {
          roomCode: '616263',
          iceServers: [],
          mqttRelayUrls: [brokerA, brokerB],
          selfId: 'peer_failover_b',
          wsCtor: brokerNet.createWebSocketCtor(),
          rtcPeerConnectionCtor: rtcFabric.createCtor(),
        },
        { onPeerJoin: (p) => bJoined.push(p) },
      );
      await transportB.connect();
      await settleAsync(120);

      expect(aJoined).toEqual(['peer_failover_b']);
      expect(bJoined).toEqual(['peer_failover_a']);
      expect(transportB.getDiagnostics().connectedBrokers).toBe(1);

      await transportA.close();
      await transportB.close();
    }

    // Part 3B: 25% Loss + 150-400ms Latency/Jitter + Reordering + Duplicates + Stale Rewind & NaN Immunity
    const fabric = new ComplexChaosMeshFabric(303030);
    activeFabrics.push(fabric);

    const host = await fabric.addNode({
      peerId: 'peer-H',
      displayName: 'ChaosHost',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 1 },
    });
    const guest1 = await fabric.addNode({
      peerId: 'peer-G1',
      displayName: 'ChaosGuest1',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 3 },
    });
    const guest2 = await fabric.addNode({
      peerId: 'peer-G2',
      displayName: 'ChaosGuest2',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 103 },
    });

    // Establish initial room cleanly, then unleash heavy chaos (25% loss, 160-390ms latency, reorder & duplicates!)
    fabric.setFullMesh(['peer-H', 'peer-G1', 'peer-G2'], { rttMs: 20 });
    await host.manager.hostRoom({
      roomName: 'High-Latency Chaos',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '636465',
      broadcastInLobby: false,
      role: 0,
      robotId: 1,
      profileId: 'wheel_leg',
    });
    await guest1.manager.joinRoomByCode('636465');
    await guest2.manager.joinRoomByCode('636465');
    await fabric.pump(400);
    expect(guest1.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    expect(guest2.manager.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await fabric.pumpSessionsAndNetwork(2, 100);

    // Start live match & crank chaos: 25% packet loss, 180ms base RTT + 0..160ms jitter + 60ms reorder + 25% duplicates!
    host.session!.applyRefereeCommand('start-running');
    fabric.updateAllLinks({
      rttMs: 180,
      dropRate: 0.25,
      jitterMs: 160,
      reorderWindowMs: 60,
      duplicateRate: 0.25,
    });

    let maxObservedSeqG1 = -1;
    let minObservedBlue103HpG1 = Number.POSITIVE_INFINITY;
    let maxObservedRedDamageG1 = -1;
    const unsubTickCheck = guest1.manager.onMatchTick((tick) => {
      if (typeof tick.sequence === 'number') {
        expect(tick.sequence).toBeGreaterThan(maxObservedSeqG1);
        maxObservedSeqG1 = tick.sequence;
      }
    });

    // Apply monotonically increasing damage across 15 chaotic rounds while pumping poses & ticks!
    let savedEarlyTick: MatchTickMsg | null = null;
    for (let round = 0; round < 15; round++) {
      if (round % 3 === 0) {
        host.session!.getRefereeEngine().applyRobotDamage(3, 103, 10);
      }
      // Drive local poses slightly so velocity/extrapolation is actively exercised
      guest1.session!.pushInput(makeDriveInput(0.6, 0.2));
      guest2.session!.pushInput(makeDriveInput(-0.4, 0.3));

      await fabric.pumpSessionsAndNetwork(1, 160);
      if (round === 2) {
        savedEarlyTick = host.manager.getHostMigrationController().getLatestCheckpoint()?.matchTick ?? null;
      }

      const g1Snap = guest1.session!.getLatestMatchSnapshot();
      const g1Blue103 = g1Snap.robots.find((r) => r.robotId === 103)!;
      const g1Red3 = g1Snap.robots.find((r) => r.robotId === 3)!;
      if (g1Snap.stage === MatchStage.InProgress) {
        // HP on Blue 103 must NEVER rewind upwards; Red 3 damageDealt must NEVER rewind downwards!
        expect(g1Blue103.hp).toBeLessThanOrEqual(minObservedBlue103HpG1);
        minObservedBlue103HpG1 = Math.min(minObservedBlue103HpG1, g1Blue103.hp);
        expect(g1Red3.damageDealt).toBeGreaterThanOrEqual(maxObservedRedDamageG1);
        maxObservedRedDamageG1 = Math.max(maxObservedRedDamageG1, g1Red3.damageDealt);
      }

      for (const pose of guest1.manager.remoteSync.sampleAllRobots(fabric.nowMs)) {
        assertFinitePose(pose);
        expect(pose.extrapolationMs).toBeLessThanOrEqual(150);
      }
    }

    // Explicitly inject:
    // (1) Stale out-of-order WorldFrame (older serverTimeUs)
    // (2) Stale out-of-order MatchTick (early lower sequence & higher HP)
    // (3) Stale Ch3 host_checkpoint carrying an older MatchTick (Regression guard for Bug #4a!)
    // (4) Corrupted NaN-tainted MatchTick & WorldFrame joints
    const g1StageBefore = guest1.session!.getLatestMatchSnapshot().stage;
    const g1HpBefore = guest1.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp;

    if (savedEarlyTick) {
      fabric.injectDirectPacket('peer-H', 'peer-G1', 'ch1-state', encodeEnvelope({ matchTick: savedEarlyTick }), 1);

      const cpNow = host.manager.getHostMigrationController().getLatestCheckpoint()!;
      const staleTickCheckpoint = {
        ...cpNow,
        seq: cpNow.seq + 50,
        matchTick: savedEarlyTick,
      };
      fabric.injectDirectPacket(
        'peer-H',
        'peer-G1',
        'ch3-control',
        encodeMigrationFrame({ type: 'host_checkpoint', checkpoint: staleTickCheckpoint }),
        1,
      );
    }

    // Inject NaN-tainted MatchTick and older WorldFrame
    const nanTickResult = guest1.manager.remoteSync.ingestWorldFrameChecked(
      {
        serverTimeUs: 1, // strictly stale
        mapId: 3,
        joints: [{ robotId: 103, profileId: 'wheel_leg', angles: [Number.NaN, Number.POSITIVE_INFINITY] }],
      },
      fabric.nowMs,
      'webrtc',
      'peer-H',
    );
    expect(nanTickResult.accepted).toBe(false);

    // Verify ProtoCodec strictly rejects NaN in int32 fields, and receiver-side isValidMatchTick drops IEEE-754 NaN floats!
    expect(() =>
      encodeEnvelope({ matchTick: { redBaseHp: Number.NaN } }),
    ).toThrow();

    fabric.injectDirectPacket(
      'peer-H',
      'peer-G1',
      'ch1-state',
      encodeEnvelope({
        matchTick: {
          stage: MatchStage.NotStarted,
          sequence: 999999,
          resetSequence: 0,
          phaseRemainingSeconds: Number.NaN,
          elapsed: Number.POSITIVE_INFINITY,
          robots: [{ robotId: 103, currentHeat: Number.NaN }],
        },
      }),
      1,
    );

    await fabric.pump(300, 25);
    unsubTickCheck();

    // Assert zero rewind of HP/stage/damage AND every pose strictly finite!
    expect(guest1.session!.getLatestMatchSnapshot().stage).toBe(g1StageBefore);
    expect(guest1.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp).toBeLessThanOrEqual(g1HpBefore);

    // Assert chaos actually dropped, duplicated, and reordered packets!
    expect(fabric.stats.dropped).toBeGreaterThan(20);
    expect(fabric.stats.duplicated).toBeGreaterThan(10);
    expect(fabric.stats.reordered).toBeGreaterThan(10);

    // Assert bounded remoteSync tracks (only real seated robots, zero unbounded growth)
    expect(host.manager.remoteSync.getTrackedRobotIds().length).toBeLessThanOrEqual(3);
    expect(guest1.manager.remoteSync.getTrackedRobotIds().length).toBeLessThanOrEqual(3);
    for (const node of [host, guest1, guest2]) {
      for (const pose of node.manager.remoteSync.sampleAllRobots(fabric.nowMs)) {
        assertFinitePose(pose);
      }
    }
  });

  // --------------------------------------------------------------------------
  // SCENARIO 4: Pre-Match (Stage 0 NotStarted & Stage 1 Preparation) vs
  //             In-Match (Stage 4 InProgress) Offline & Seamless Recovery
  // --------------------------------------------------------------------------
  it('Scenario 4: Pre-Match (Stage 0/1) offline -> 未参战 & clean rejoin; In-Match (InProgress) offline -> 离线 preserving HP/ammo/damage (even for late-joiners) & checkpoint-restored reconnect', async () => {
    const fabric = new ComplexChaosMeshFabric(404040);
    activeFabrics.push(fabric);

    const host = await fabric.addNode({
      peerId: 'peer-H',
      displayName: 'MatchHost',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 1 },
      hostTimeoutMs: 4000,
    });
    const guestA = await fabric.addNode({
      peerId: 'peer-A',
      displayName: 'PlayerRed3',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 3 },
      hostTimeoutMs: 4000,
    });
    const guestB = await fabric.addNode({
      peerId: 'peer-B',
      displayName: 'PlayerBlue103',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 103 },
      hostTimeoutMs: 4000,
    });

    const guestAIdSvc = guestA.identityService;
    const guestAPubId = guestA.identity.publicPlayerId;
    const red3Meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;

    fabric.setFullMesh(['peer-H', 'peer-A', 'peer-B'], { rttMs: 14 });
    await host.manager.hostRoom({
      roomName: 'Pre vs In-Match Offline',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '717273',
      broadcastInLobby: false,
      role: 0,
      robotId: 1,
      profileId: 'wheel_leg',
    });
    await guestA.manager.joinRoomByCode('717273');
    await guestB.manager.joinRoomByCode('717273');
    await fabric.pump(400);

    expect(guestA.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    expect(guestB.manager.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await fabric.pumpSessionsAndNetwork(2, 120);

    // ---- PART 4A-0: Pre-Match Stage 0 (NotStarted) disconnect -> 未参战 + clean rejoin ----
    expect(host.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.NotStarted);
    expect(host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);
    await guestA.manager.leaveRoom();
    await fabric.pumpSessionsAndNetwork(2, 120);
    for (const node of [host, guestB]) {
      const r3 = node.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(r3.isOnline).toBe(false);
      expect(r3.hasParticipated).toBe(false);
      expect(node.session!.getPhysicsBridge().getRobotState(3)).toBeNull();
      expect(node.manager.remoteSync.getLatestRobotPose(3)).toBeNull();
    }
    // Rejoin Stage 0 and reclaim Red 3 cleanly
    await guestA.manager.joinRoomByCode('717273');
    await fabric.pump(400);
    expect(guestA.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    await guestA.session!.setLocalPlayerSeat(3, 'wheel_leg', 1);
    await fabric.pumpSessionsAndNetwork(2, 120);
    expect(host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);

    // ---- PART 4A-1: Pre-Match Stage 1 (Preparation) silent packet blackout -> 未参战 + no seat lock ----
    host.session!.applyRefereeCommand('start'); // MatchStage.Preparation = 1
    await fabric.pumpSessionsAndNetwork(2, 120);
    expect(host.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.Preparation);
    expect(guestB.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.Preparation);
    expect(host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);

    // Silent packet blackout on Guest A (no leave packet!) -> Host watchdog evicts after 4s!
    fabric.setBlackhole('peer-A', true);
    for (let s = 0; s < 5; s++) {
      fabric.nowMs += 1000;
      host.manager.tickSelfHealing(fabric.nowMs);
      guestB.manager.tickSelfHealing(fabric.nowMs);
      host.bridge!.pumpNow(fabric.nowMs, true);
      guestB.bridge!.pumpNow(fabric.nowMs, true);
      await fabric.pump(120, 20);
    }

    // Both Host AND Guest B converge Red 3 cleanly to 未参战 (NO ghost robot, NO stuck seat lock!)
    for (const node of [host, guestB]) {
      const r3 = node.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(r3.isOnline).toBe(false);
      expect(r3.hasParticipated).toBe(false);
      expect(node.session!.getPhysicsBridge().getRobotState(3)).toBeNull();
      expect(node.manager.remoteSync.getLatestRobotPose(3)).toBeNull();
    }

    const prepCardHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: red3Meta,
        unit: host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!,
        member: undefined,
        mirrorRight: false,
        isSelected: false,
        isLocalPlayer: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.Preparation,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(prepCardHtml).toContain('未参战');
    expect(prepCardHtml).not.toContain('离线');

    // Guest A reconnects in Pre-Match under new peerId & SAME Ed25519 identity
    await fabric.hardCrashNode('peer-A');
    const guestARejoinPre = await fabric.addNode({
      peerId: 'peer-A-pre-rejoin',
      displayName: 'PlayerRed3',
      existingIdentityService: guestAIdSvc,
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 0 },
      hostTimeoutMs: 4000,
    });
    fabric.setLink('peer-A-pre-rejoin', 'peer-H', { rttMs: 14 });
    fabric.setLink('peer-A-pre-rejoin', 'peer-B', { rttMs: 14 });
    await guestARejoinPre.manager.joinRoomByCode('717273');
    await fabric.pump(450);

    // Zero dual-host badge, zero duplicate member entries, zero zombie seat!
    expect(guestARejoinPre.manager.getSnapshot().status).toBe('connected');
    expect(guestARejoinPre.manager.getSnapshot().isHost).toBe(false);
    expect(host.manager.getSnapshot().members.filter((m) => m.publicPlayerId === guestAPubId)).toHaveLength(1);
    expect(host.manager.getSnapshot().members.filter((m) => m.isOwner || m.isActingHost)).toHaveLength(1);

    // Reclaim Red 3 cleanly!
    expect(guestARejoinPre.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    await guestARejoinPre.session!.setLocalPlayerSeat(3, 'wheel_leg', 1);
    await fabric.pumpSessionsAndNetwork(2, 120);
    expect(host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);

    // ---- PART 4B: In-Match (MatchStage.InProgress) damage/heat/ammo accrue -> offline -> 离线 -> reconnect ----
    host.session!.applyRefereeCommand('start-running');
    await fabric.pumpSessionsAndNetwork(2, 120);
    expect(host.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);

    // Accrue real combat state on Red 3: purchase ammo, fire 4 shots (ammo & heat change), deal & take damage!
    const hostRef = host.session!.getRefereeEngine();
    expect(hostRef.buyAmmo(3, { atSupplyOrBuffPoint: true, amount: 50 })).toBe(true);
    for (let s = 1; s <= 4; s++) {
      expect(hostRef.tryFire(3, 24, { shotId: s }).allowed).toBe(true);
    }
    const dealtByRed3 = hostRef.applyRobotDamage(3, 103, 30);
    const takenByRed3 = hostRef.applyRobotDamage(103, 3, 60);
    expect(dealtByRed3).toBeGreaterThan(0);
    expect(takenByRed3).toBeGreaterThan(0);
    await fabric.pumpSessionsAndNetwork(2, 120);

    const red3PreDrop = host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    const expectedHp = red3PreDrop.hp;
    const expectedAmmo = red3PreDrop.ammoRemaining;
    const expectedDamage = red3PreDrop.damageDealt;
    expect(expectedHp).toBeLessThan(red3PreDrop.maxHp);
    expect(expectedAmmo).toBe(46);
    expect(expectedDamage).toBe(dealtByRed3);

    // Guest A abruptly drops offline mid-match!
    await fabric.hardCrashNode('peer-A-pre-rejoin');
    await fabric.pumpSessionsAndNetwork(2, 120);

    // Step 30 referee frames while Red 3 is offline -> zero crashes!
    for (let f = 0; f < 30; f++) {
      host.session!.stepFrame(1 / 60);
      guestB.session!.stepFrame(1 / 60);
    }
    await fabric.pumpSessionsAndNetwork(1, 120);

    // Host AND remaining Guest B MUST show Red 3 as 离线 (isOnline=false, hasParticipated=true) with preserved stats!
    const offlineRed3Host = host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    const offlineRed3GuestB = guestB.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(offlineRed3Host.isOnline).toBe(false);
    expect(offlineRed3Host.hasParticipated).toBe(true);
    expect(offlineRed3Host.damageDealt).toBe(expectedDamage);
    expect(offlineRed3Host.ammoRemaining).toBe(expectedAmmo);
    expect(offlineRed3Host.hp).toBeLessThanOrEqual(expectedHp);
    expect(offlineRed3Host.hp).toBeGreaterThan(0);

    expect(offlineRed3GuestB.isOnline).toBe(false);
    expect(offlineRed3GuestB.hasParticipated).toBe(true);
    expect(offlineRed3GuestB.damageDealt).toBe(expectedDamage);
    expect(offlineRed3GuestB.ammoRemaining).toBe(expectedAmmo);

    const offlineMemberHud: ArenaHudMemberInfo = {
      robotId: 3,
      peerId: 'peer-A-pre-rejoin',
      publicPlayerId: guestAPubId,
      displayName: 'PlayerRed3',
      isOnline: false,
      isOwner: false,
      isActingHost: false,
      isHost: false,
      isAdmin: false,
      isSelf: false,
      connectionPath: 'ipv4-stun',
    };
    const inMatchCardHtml = renderToStaticMarkup(
      React.createElement(OfficialRobotRosterCardItem, {
        meta: red3Meta,
        unit: offlineRed3Host,
        member: offlineMemberHud,
        mirrorRight: false,
        isSelected: false,
        isLocalPlayer: false,
        canSeeTeamInfo: true,
        matchStage: MatchStage.InProgress,
        hasRosterMembership: true,
        onHoverStart: () => {},
        onHoverEnd: () => {},
      }),
    );
    expect(inMatchCardHtml).toContain('离线');
    expect(inMatchCardHtml).not.toContain('未参战');

    // Also verify Paused (from InProgress) keeps Red 3 as 离线 without resetting HP/damage/stats!
    host.session!.applyRefereeCommand('pause');
    await fabric.pumpSessionsAndNetwork(1, 100);
    expect(host.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.Paused);
    expect(host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.hasParticipated).toBe(true);
    expect(host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(false);
    host.session!.applyRefereeCommand('resume');
    await fabric.pumpSessionsAndNetwork(1, 100);
    expect(host.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);

    // Regression guard for Bug #4b & Bug #5:
    // Drop Ch1 MatchTick packets specifically toward reconnecting Guest A so ONLY Ch3 host_checkpoint
    // delivers match state! Guest A MUST IMMEDIATELY hydrate stage=InProgress AND preserve Red 3 as 离线
    // (NOT wiping it to 未参战 / full HP / 0 damage before reclaiming seat 3)!
    const guestARejoinMatch = await fabric.addNode({
      peerId: 'peer-A-match-rejoin',
      displayName: 'PlayerRed3',
      existingIdentityService: guestAIdSvc,
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 0 },
      hostTimeoutMs: 4000,
    });
    fabric.setLink('peer-A-match-rejoin', 'peer-H', {
      rttMs: 14,
      channelDropRate: { 'ch1-state': 1.0 }, // 100% Ch1 drop -> proves Ch3 checkpoint restores everything!
    });
    fabric.setLink('peer-A-match-rejoin', 'peer-B', { rttMs: 14 });
    await guestARejoinMatch.manager.joinRoomByCode('717273');
    await fabric.pump(450);

    // Immediately after Ch3 checkpoint (before ANY Ch1 MatchTick arrives!):
    const restoredSnap = guestARejoinMatch.session!.getLatestMatchSnapshot();
    const restoredRed3BeforeSeat = restoredSnap.robots.find((r) => r.robotId === 3)!;
    expect(restoredSnap.stage).toBe(MatchStage.InProgress);
    expect(restoredRed3BeforeSeat.isOnline).toBe(false);
    expect(restoredRed3BeforeSeat.hasParticipated).toBe(true);
    expect(restoredRed3BeforeSeat.hp).toBe(offlineRed3Host.hp);
    expect(restoredRed3BeforeSeat.ammoRemaining).toBe(expectedAmmo);
    expect(restoredRed3BeforeSeat.damageDealt).toBe(expectedDamage);

    // Restore normal Ch1 delivery, reclaim Red 3, and verify seamless live control & preserved match stats!
    fabric.setLink('peer-A-match-rejoin', 'peer-H', { rttMs: 14, channelDropRate: {} }, false);
    expect(guestARejoinMatch.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    await guestARejoinMatch.session!.setLocalPlayerSeat(3, 'wheel_leg', 1);
    guestARejoinMatch.session!.pushInput(makeDriveInput(0.8, 0));
    await fabric.pumpSessionsAndNetwork(3, 120);

    const rejoinedRed3Host = host.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    const rejoinedRed3Self = guestARejoinMatch.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(rejoinedRed3Host.isOnline).toBe(true);
    expect(rejoinedRed3Host.hp).toBe(offlineRed3Host.hp);
    expect(rejoinedRed3Host.ammoRemaining).toBe(expectedAmmo);
    expect(rejoinedRed3Host.damageDealt).toBe(expectedDamage);
    expect(rejoinedRed3Self.isOnline).toBe(true);
    expect(rejoinedRed3Self.hp).toBe(offlineRed3Host.hp);
    expect(host.manager.remoteSync.getLatestRobotPose(3)).not.toBeNull();
  });

  // --------------------------------------------------------------------------
  // SCENARIO 5: Host Abrupt Offline Mid-Match -> Acting Host Migration
  //             (Player > Spectator & Unverified Newcomer) -> Old Host Reconnect
  //             (Both Fresh Rejoin AND Split-Brain Blackhole Healing)
  // --------------------------------------------------------------------------
  it('Scenario 5: Host abrupt offline mid-match with 3 guests + 1 unverified newcomer -> single verified player Acting Host, match continues, Old Host reconnects (fresh & blackhole heal) with zero corruption', async () => {
    const fabric = new ComplexChaosMeshFabric(505050);
    activeFabrics.push(fabric);

    const origHost = await fabric.addNode({
      peerId: 'peer-H',
      displayName: 'OriginalHost',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 1 },
      hostTimeoutMs: 5000,
    });
    const player1 = await fabric.addNode({
      peerId: 'peer-P1',
      displayName: 'VerifiedPlayer1',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 3 },
      hostTimeoutMs: 5000,
    });
    const player2 = await fabric.addNode({
      peerId: 'peer-P2',
      displayName: 'VerifiedPlayer2',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 103 },
      hostTimeoutMs: 5000,
    });
    const spectator = await fabric.addNode({
      peerId: 'peer-Spec',
      displayName: 'FastSpectator',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 0 },
      hostTimeoutMs: 5000,
    });
    const newbie = await fabric.addNode({
      peerId: 'peer-Newbie',
      displayName: 'UnverifiedNewcomer',
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 0 },
      hostTimeoutMs: 5000,
    });

    const origIdSvc = origHost.identityService;
    const origPubId = origHost.identity.publicPlayerId;

    // RTT layout among survivors after Host H crashes:
    // - Verified Player1: maxRtt = 10ms (P2=10, Spec=2, Newbie=1)
    // - Verified Player2: maxRtt = 28ms (P1=10, Spec=28, Newbie=28)
    // - Verified Spectator: super-low RTT to P1/Newbie (2ms/1ms), but role=1 (spectator < combat player!)
    // - Unverified Newbie: super-low RTT to P1/Spec (1ms), but isVerified=false (unverified < verified!)
    // Election MUST deterministically pick Verified Player1 100% of the time!
    fabric.setLink('peer-H', 'peer-P1', { rttMs: 10 });
    fabric.setLink('peer-H', 'peer-P2', { rttMs: 26 });
    fabric.setLink('peer-H', 'peer-Spec', { rttMs: 2 });
    fabric.setLink('peer-P1', 'peer-P2', { rttMs: 10 });
    fabric.setLink('peer-P1', 'peer-Spec', { rttMs: 2 });
    fabric.setLink('peer-P2', 'peer-Spec', { rttMs: 28 });

    await origHost.manager.hostRoom({
      roomName: 'Mid-Match Migration',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '818283',
      broadcastInLobby: false,
      role: 0,
      robotId: 1,
      profileId: 'wheel_leg',
    });
    await player1.manager.joinRoomByCode('818283');
    await player2.manager.joinRoomByCode('818283');
    await spectator.manager.joinRoomByCode('818283');
    await fabric.pump(450);

    expect(player1.manager.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    expect(player2.manager.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    expect(spectator.manager.selectSeat(0, 1).ok).toBe(true);
    await fabric.pumpSessionsAndNetwork(2, 120);

    // Enter InProgress match, accrue damage, score & prop override!
    origHost.session!.applyRefereeCommand('start-running');
    origHost.session!.getRefereeEngine().applyRobotDamage(3, 103, 50);
    origHost.manager.publishAuthoritativePropOverride({
      team: 0,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      revision: 3,
      outpostHp: 1100,
    });
    await fabric.pumpSessionsAndNetwork(2, 120);

    // Connect mid-handshake unverified Newbie ONLY to guests (1ms RTT!) with Ch3 handshake stalled
    // so Newbie has NOT completed Ed25519 verification with Host H before H abruptly drops!
    fabric.setLink('peer-Newbie', 'peer-P1', { rttMs: 1, channelDropRate: { 'ch3-control': 1.0 } });
    fabric.setLink('peer-Newbie', 'peer-P2', { rttMs: 28, channelDropRate: { 'ch3-control': 1.0 } });
    fabric.setLink('peer-Newbie', 'peer-Spec', { rttMs: 1, channelDropRate: { 'ch3-control': 1.0 } });
    await newbie.manager.joinRoomByCode('818283');
    await fabric.pump(120);
    expect(newbie.manager.getSnapshot().status).toBe('joining');
    expect(newbie.manager.getHostMigrationSnapshot().authorityEpoch).toBe(0);

    // Broadcast reachability gossip so everyone sees Newbie's 1ms links, Spec's 2ms links, P1's 10ms, P2's 26ms
    for (const n of [player1, player2, spectator, newbie]) {
      n.manager.getHostMigrationController().broadcastReachabilityGossip();
    }
    await fabric.pump(150);

    // Original Host H abruptly hard-crashes mid-match! Unblock Newbie's Ch3 right as election runs
    // so Newbie can authenticate with the winning Acting Host AFTER verified-player election completes!
    await fabric.hardCrashNode('peer-H');
    fabric.setLink('peer-Newbie', 'peer-P1', { rttMs: 1, channelDropRate: {} }, false);
    fabric.setLink('peer-Newbie', 'peer-P2', { rttMs: 28, channelDropRate: {} }, false);
    fabric.setLink('peer-Newbie', 'peer-Spec', { rttMs: 1, channelDropRate: {} }, false);
    await fabric.pump(350);
    await fabric.runSelfHealingRounds(12, 250);

    // Assert:
    // 1. Single Acting Host elected at monotonic epoch 2 -> MUST be Verified Player1 (NOT Spec, NOT Newbie!)
    const survivors = [player1, player2, spectator, newbie];
    const actingHosts = survivors.filter((n) => n.manager.getSnapshot().isHost);
    expect(actingHosts).toHaveLength(1);
    expect(actingHosts[0].peerId).toBe('peer-P1');

    for (const n of survivors) {
      expect(n.manager.getHostMigrationSnapshot().authorityEpoch).toBe(2);
      expect(n.manager.getHostMigrationSnapshot().actingHostPeerId).toBe('peer-P1');
      expect(n.manager.getHostMigrationSnapshot().originalHostPublicId).toBe(origPubId);
    }

    // 2. Newbie completed authentication cleanly with new Acting Host P1!
    expect(newbie.manager.getSnapshot().status).toBe('connected');
    expect(player1.manager.getSnapshot().members.some((m) => m.peerId === 'peer-Newbie' && m.isVerifiedIdentity)).toBe(true);

    // 3. Match continued seamlessly on Acting Host P1 (InProgress preserved, Blue 103 still -50 HP, prop preserved)!
    expect(player1.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);
    const blue103AfterMigration = player1.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
    expect(blue103AfterMigration.hp).toBe(blue103AfterMigration.maxHp - 50);
    expect(player1.manager.getSnapshot().propStates[0]?.outpostHp).toBe(1100);

    // Acting Host P1 accrues MORE mid-match damage at epoch 2!
    const dealtEpoch2 = player1.session!.getRefereeEngine().applyRobotDamage(3, 103, 30);
    expect(dealtEpoch2).toBeGreaterThan(0);
    await fabric.pumpSessionsAndNetwork(2, 120);
    const hpAfterP1Combat = player1.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp;
    expect(hpAfterP1Combat).toBe(blue103AfterMigration.hp - dealtEpoch2);

    // ---- PART 5A: Original Host H reconnects fresh (new peerId, same Ed25519 identity) -> epoch 3 ----
    const origHostReturned = await fabric.addNode({
      peerId: 'peer-H-reconnected',
      displayName: 'OriginalHost',
      existingIdentityService: origIdSvc,
      withSession: { arenaId: 'rmuc2027_7v7', robotId: 0 },
      hostTimeoutMs: 5000,
    });
    for (const peer of ['peer-P1', 'peer-P2', 'peer-Spec', 'peer-Newbie']) {
      fabric.setLink('peer-H-reconnected', peer, { rttMs: 10 });
    }
    await origHostReturned.manager.joinRoomByCode('818283');
    await fabric.pump(500);
    await fabric.runSelfHealingRounds(3, 250);

    const all5 = [origHostReturned, player1, player2, spectator, newbie];
    expect(all5.filter((n) => n.manager.getSnapshot().isHost).map((n) => n.peerId)).toEqual(['peer-H-reconnected']);
    for (const n of all5) {
      expect(n.manager.getHostMigrationSnapshot().authorityEpoch).toBe(3);
      expect(n.manager.getHostMigrationSnapshot().actingHostPeerId).toBe('peer-H-reconnected');
      expect(n.manager.getHostMigrationSnapshot().status).toBe('normal');
    }

    // Reconnected Original Host H's live WebLocalSession MUST have P1's epoch-2 match progress (total -80 HP & InProgress)!
    expect(origHostReturned.session!.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);
    expect(origHostReturned.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp).toBe(hpAfterP1Combat);
    expect(origHostReturned.manager.getSnapshot().propStates[0]?.outpostHp).toBe(1100);

    // ---- PART 5B: Original Host H suffers a silent blackhole (its lease at epoch 3 expires) while guests
    //               migrate to epoch 4 and deal -20 more dmg -> H heals -> epoch 5 with ZERO state overwrite! ----
    // The stale original owner must hydrate the acting host's newer checkpoint before returning.
    fabric.setBlackhole('peer-H-reconnected', true);
    for (let sec = 0; sec < 7; sec++) {
      fabric.nowMs += 1000;
      for (const g of [player1, player2, spectator, newbie]) {
        g.manager.tickSelfHealing(fabric.nowMs);
      }
      await fabric.pump(120, 20);
    }

    // Guests migrated to epoch 4 while Original Host remained isolated at epoch 3
    const epoch4Hosts = [player1, player2, spectator, newbie].filter((n) => n.manager.getSnapshot().isHost);
    expect(epoch4Hosts).toHaveLength(1);
    const actingEpoch4 = epoch4Hosts[0];
    expect(actingEpoch4.manager.getHostMigrationSnapshot().authorityEpoch).toBe(4);
    expect(origHostReturned.manager.getSnapshot().isHost).toBe(false);
    expect(origHostReturned.manager.getHostMigrationController().isMutationFrozen()).toBe(true);
    expect(origHostReturned.manager.getHostMigrationSnapshot().authorityEpoch).toBe(3);

    // Acting Host at epoch 4 deals MORE damage to Blue 103!
    const dealtEpoch4 = actingEpoch4.session!.getRefereeEngine().applyRobotDamage(3, 103, 20);
    expect(dealtEpoch4).toBeGreaterThan(0);
    await fabric.pumpSessionsAndNetwork(2, 120);
    const hpAfterEpoch4Combat = actingEpoch4.session!.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp;
    expect(hpAfterEpoch4Combat).toBe(hpAfterP1Combat - dealtEpoch4);

    // Blackhole heals! Original Host reconnects after losing its lease -> reconciles to epoch 5 and
    // MUST hydrate epoch-4's live RefereeEngine2027 (-100 HP), NEVER overwriting guests back to -80 HP!
    fabric.setBlackhole('peer-H-reconnected', false);
    await fabric.runSelfHealingRounds(5, 300);
    await fabric.pumpSessionsAndNetwork(2, 120);

    expect(all5.filter((n) => n.manager.getSnapshot().isHost).map((n) => n.peerId)).toEqual(['peer-H-reconnected']);
    for (const n of all5) {
      const mSnap = n.session!.getLatestMatchSnapshot();
      expect(n.manager.getHostMigrationSnapshot().authorityEpoch, `${n.peerId} epoch`).toBe(5);
      expect(n.manager.getHostMigrationSnapshot().actingHostPeerId, `${n.peerId} host`).toBe('peer-H-reconnected');
      expect(
        mSnap.stage,
        `${n.peerId} stage (actingEpoch4=${actingEpoch4.peerId}, mgrArena=${n.manager.getSnapshot().arenaId}, arenaEpoch=${n.manager.getSnapshot().arenaEpoch}, cpStage=${n.manager.getHostMigrationController().getLatestCheckpoint()?.matchTick?.stage})`,
      ).toBe(MatchStage.InProgress);
      expect(mSnap.robots.find((r) => r.robotId === 103)!.hp, `${n.peerId} blue103 hp`).toBe(hpAfterEpoch4Combat);
    }
  });
});
