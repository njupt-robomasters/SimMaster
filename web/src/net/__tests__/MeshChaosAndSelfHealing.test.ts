import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Room as TrysteroRoom } from 'trystero';
import {
  DEFAULT_LOBBY_RULES,
  type ArenaId,
  type HostMigrationEvent,
  type LobbyRules,
} from '@/contracts';
import { IdentityService, type LocalIdentityRecord, type StorageLike } from '@/identity/IdentityService';
import { FieldDevice, FieldOperation } from '../ProtoCodec';
import { LocalEngineClient } from '../LocalEngineClient';
import { RelayPool } from '../RelayPool';
import {
  WebRtcLobbyDirectory,
  WebRtcRoomTransport,
  type MqttLobbyWebSocketLike,
} from '../WebRtcRoomTransport';
import {
  DirectMqttLobbyClient,
  type MqttLobbyWebSocketConstructorLike,
} from '../transport/DirectMqttLobbyClient';
import { isOverlayRelayFrame, tryDecodeOverlayFrame } from '../mesh/OverlayRelayPlane';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';

// ============================================================================
// Deterministic Seeded PRNG + In-Memory Storage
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
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

// ============================================================================
// Deterministic Multi-Peer Virtual Chaos Mesh Simulator
// Runs REAL UnifiedMultiplayerManager instances (Ed25519, HostMigration,
// OverlayRelayPlane + LinkStateRouter, AuthoritativeRoomStore, PeerAuth).
// ============================================================================

type ActionReceiver = (data: unknown, peerId: string) => void;

interface LinkProfile {
  rttMs: number;
  dropRate: number;
  jitterMs: number;
}

interface ScheduledDelivery {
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

interface ManagedChaosNode {
  peerId: string;
  displayName: string;
  identityService: IdentityService;
  identity: LocalIdentityRecord;
  manager: UnifiedMultiplayerManager;
  migrationEvents: HostMigrationEvent[];
  hostTransitions: Array<{ atMs: number; isHost: boolean; actingHostPeerId: string | null; epoch: number }>;
  unsubscribeState: () => void;
  unsubscribeMigration: () => void;
}

interface FabricTelemetry {
  totalSent: number;
  totalDelivered: number;
  totalDropped: number;
  relayFramesSent: number;
  maxObservedRelayHops: number;
}

/**
 * Refcounted tracker for in-flight WebCrypto (`crypto.subtle`) async tasks.
 * Node.js executes Ed25519 `importKey`/`sign`/`verify` and SHA-256 `digest` on the libuv worker
 * threadpool, so a single `setImmediate` tick can advance the virtual clock BEFORE Ed25519 auth or
 * owner-return verification settles under slower CI CPU load. Awaiting tracked promises guarantees
 * 100% deterministic zero-flake packet draining with zero wall-clock sleep timers.
 */
const pendingWebCryptoOps = new Set<Promise<unknown>>();
let webCryptoHookRefCount = 0;
let origSubtleImportKey: SubtleCrypto['importKey'] | null = null;
let origSubtleSign: SubtleCrypto['sign'] | null = null;
let origSubtleVerify: SubtleCrypto['verify'] | null = null;
let origSubtleDigest: SubtleCrypto['digest'] | null = null;

function trackWebCryptoPromise<T>(promise: Promise<T>): Promise<T> {
  pendingWebCryptoOps.add(promise);
  void promise.finally(() => {
    pendingWebCryptoOps.delete(promise);
  });
  return promise;
}

function attachWebCryptoTracker(): void {
  webCryptoHookRefCount++;
  if (webCryptoHookRefCount !== 1) return;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return;
  origSubtleImportKey = subtle.importKey;
  origSubtleSign = subtle.sign;
  origSubtleVerify = subtle.verify;
  origSubtleDigest = subtle.digest;
  subtle.importKey = ((...args: Parameters<SubtleCrypto['importKey']>) =>
    trackWebCryptoPromise(origSubtleImportKey!.apply(subtle, args))) as SubtleCrypto['importKey'];
  subtle.sign = ((...args: Parameters<SubtleCrypto['sign']>) =>
    trackWebCryptoPromise(origSubtleSign!.apply(subtle, args))) as SubtleCrypto['sign'];
  subtle.verify = ((...args: Parameters<SubtleCrypto['verify']>) =>
    trackWebCryptoPromise(origSubtleVerify!.apply(subtle, args))) as SubtleCrypto['verify'];
  subtle.digest = ((...args: Parameters<SubtleCrypto['digest']>) =>
    trackWebCryptoPromise(origSubtleDigest!.apply(subtle, args))) as SubtleCrypto['digest'];
}

function detachWebCryptoTracker(): void {
  if (webCryptoHookRefCount <= 0) return;
  webCryptoHookRefCount--;
  if (webCryptoHookRefCount !== 0) return;
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    if (origSubtleImportKey) subtle.importKey = origSubtleImportKey;
    if (origSubtleSign) subtle.sign = origSubtleSign;
    if (origSubtleVerify) subtle.verify = origSubtleVerify;
    if (origSubtleDigest) subtle.digest = origSubtleDigest;
  }
  origSubtleImportKey = null;
  origSubtleSign = null;
  origSubtleVerify = null;
  origSubtleDigest = null;
  pendingWebCryptoOps.clear();
}

class VirtualChaosMeshFabric {
  nowMs = 1_770_000_000_000;
  readonly nodes = new Map<string, ManagedChaosNode>();
  readonly telemetry: FabricTelemetry = {
    totalSent: 0,
    totalDelivered: 0,
    totalDropped: 0,
    relayFramesSent: 0,
    maxObservedRelayHops: 0,
  };

  private readonly rng: () => number;
  private readonly endpoints = new Map<string, ChaosEndpoint>();
  private readonly links = new Map<string, Map<string, LinkProfile>>();
  private readonly blackholed = new Set<string>();
  private readonly queue: ScheduledDelivery[] = [];
  private nextDeliverySeq = 1;
  private cryptoTrackerAttached = false;

  constructor(seed = 20270515) {
    this.rng = createSeededRng(seed);
    attachWebCryptoTracker();
    this.cryptoTrackerAttached = true;
  }

  setLink(
    a: string,
    b: string,
    profile: Partial<LinkProfile> & { rttMs: number },
    notifyJoinIfActive = true,
  ): void {
    const full: LinkProfile = {
      rttMs: Math.max(1, profile.rttMs),
      dropRate: Math.max(0, Math.min(1, profile.dropRate ?? 0)),
      jitterMs: Math.max(0, profile.jitterMs ?? 0),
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

  setFullMesh(peerIds: readonly string[], profile: Partial<LinkProfile> & { rttMs: number }): void {
    for (let i = 0; i < peerIds.length; i++) {
      for (let j = i + 1; j < peerIds.length; j++) {
        this.setLink(peerIds[i], peerIds[j], profile);
      }
    }
  }

  updateAllLinks(patch: Partial<LinkProfile>): void {
    for (const adj of this.links.values()) {
      for (const link of adj.values()) {
        if (patch.rttMs !== undefined) link.rttMs = patch.rttMs;
        if (patch.dropRate !== undefined) link.dropRate = patch.dropRate;
        if (patch.jitterMs !== undefined) link.jitterMs = patch.jitterMs;
      }
    }
  }

  removeLink(a: string, b: string, notifyLeave = true): void {
    this.links.get(a)?.delete(b);
    this.links.get(b)?.delete(a);
    if (notifyLeave) {
      const epA = this.endpoints.get(a);
      const epB = this.endpoints.get(b);
      if (epA?.connectedPeers.delete(b)) {
        for (const cb of epA.leaveListeners) cb(b);
      }
      if (epB?.connectedPeers.delete(a)) {
        for (const cb of epB.leaveListeners) cb(a);
      }
    }
  }

  partition(groupA: readonly string[], groupB: readonly string[]): void {
    for (const a of groupA) {
      for (const b of groupB) {
        this.removeLink(a, b, true);
      }
    }
  }

  healPartition(
    groupA: readonly string[],
    groupB: readonly string[],
    profile: Partial<LinkProfile> & { rttMs: number } = { rttMs: 12 },
  ): void {
    for (const a of groupA) {
      for (const b of groupB) {
        this.setLink(a, b, profile, true);
      }
    }
  }

  /**
   * Simulates a silent hard crash / Wi-Fi blackhole: all TX/RX drops with zero clean leave packet.
   */
  setBlackhole(peerId: string, enabled: boolean): void {
    if (enabled) this.blackholed.add(peerId);
    else this.blackholed.delete(peerId);
  }

  /**
   * Hard-crashes a node (immediate stop + transport disconnect notifications to direct neighbors).
   */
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
      node.unsubscribeState();
      node.unsubscribeMigration();
      await node.manager.dispose();
      this.nodes.delete(peerId);
    }
  }

  async addNode(params: {
    peerId: string;
    displayName: string;
    existingIdentityService?: IdentityService;
    hostTimeoutMs?: number;
  }): Promise<ManagedChaosNode> {
    const identityService =
      params.existingIdentityService ?? new IdentityService({ storage: new MemoryStorage() });
    const identity =
      identityService.getIdentity() ?? (await identityService.createIdentity(params.displayName));

    const mgr = new UnifiedMultiplayerManager({
      identityService,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: this.makeLoader(params.peerId),
      hostMigrationConfig: {
        enableTimers: false,
        nowFn: () => this.nowMs,
        hostTimeoutMs: params.hostTimeoutMs ?? 8000,
        electionClaimGraceMs: 1500,
      },
    });

    const migrationEvents: HostMigrationEvent[] = [];
    const hostTransitions: ManagedChaosNode['hostTransitions'] = [];
    let lastIsHost = mgr.getSnapshot().isHost;
    let lastActing = mgr.getSnapshot().hostMigration.actingHostPeerId;

    const unsubscribeState = mgr.subscribe((snap) => {
      if (snap.isHost !== lastIsHost || snap.hostMigration.actingHostPeerId !== lastActing) {
        lastIsHost = snap.isHost;
        lastActing = snap.hostMigration.actingHostPeerId;
        hostTransitions.push({
          atMs: this.nowMs,
          isHost: snap.isHost,
          actingHostPeerId: snap.hostMigration.actingHostPeerId,
          epoch: snap.hostMigration.authorityEpoch,
        });
      }
    });
    const unsubscribeMigration = mgr.onHostMigrationEvent((ev) => {
      migrationEvents.push(ev);
    });

    const node: ManagedChaosNode = {
      peerId: params.peerId,
      displayName: params.displayName,
      identityService,
      identity,
      manager: mgr,
      migrationEvents,
      hostTransitions,
      unsubscribeState,
      unsubscribeMigration,
    };
    this.nodes.set(params.peerId, node);
    return node;
  }

  makeLoader(selfId: string) {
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
              ['lc', { type: 'local-candidate', id: 'lc', candidateType: 'host', address: '192.168.1.10', protocol: 'udp' }],
              ['rc', { type: 'remote-candidate', id: 'rc', candidateType: 'host', address: '192.168.1.11', protocol: 'udp' }],
            ]);
            const isLinkDown = () => this.blackholed.has(selfId) || this.blackholed.has(otherId);
            return {
              get connectionState(): RTCPeerConnectionState {
                return isLinkDown() ? 'disconnected' : 'connected';
              },
              get iceConnectionState(): RTCIceConnectionState {
                return isLinkDown() ? 'disconnected' : 'connected';
              },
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
                    this.telemetry.relayFramesSent++;
                    if (decoded.hops > this.telemetry.maxObservedRelayHops) {
                      this.telemetry.maxObservedRelayHops = decoded.hops;
                    }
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
                  this.telemetry.totalSent++;
                  if (this.blackholed.has(toId) || (link.dropRate > 0 && this.rng() < link.dropRate)) {
                    this.telemetry.totalDropped++;
                    continue;
                  }
                  const jitter = link.jitterMs > 0 ? Math.floor(this.rng() * link.jitterMs) : 0;
                  const oneWayMs = Math.max(1, Math.round(link.rttMs / 2) + jitter);
                  this.queue.push({
                    deliverAtMs: this.nowMs + oneWayMs,
                    seq: this.nextDeliverySeq++,
                    fromId: selfId,
                    toId,
                    ns,
                    data: new Uint8Array(bytes),
                  });
                }
                return [];
              };
              const receive = (cb: ActionReceiver) => {
                ep.receivers.set(ns, cb);
              };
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
            onPeerLeave: (cb: (peerId: string) => void) => {
              ep.leaveListeners.push(cb);
            },
            getPeers: () => {
              const out: Record<string, RTCPeerConnection> = {};
              for (const otherId of ep.connectedPeers) {
                out[otherId] = makePeerMock(otherId);
              }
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

  /**
   * Advances virtual clock by `durationMs` in fine increments, draining all due packets in
   * `deliverAtMs` order and yielding to real async WebCrypto (Ed25519) promises cleanly.
   */
  async pump(durationMs = 200, stepMs = 20): Promise<void> {
    const targetMs = this.nowMs + Math.max(0, durationMs);
    await this.flushMicrotasks();
    while (this.nowMs < targetMs) {
      this.nowMs = Math.min(targetMs, this.nowMs + Math.max(1, stepMs));
      await this.drainDuePackets();
    }
    await this.drainDuePackets();
  }

  /**
   * Runs `rounds` of self-healing maintenance ticks across all non-blackholed live nodes
   * while pumping packets between every round.
   */
  async runSelfHealingRounds(rounds: number, roundIntervalMs = 500): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      for (const [peerId, node] of this.nodes.entries()) {
        if (this.blackholed.has(peerId)) continue;
        node.manager.tickSelfHealing(this.nowMs);
      }
      await this.pump(roundIntervalMs, 25);
    }
  }

  async disposeAll(): Promise<void> {
    this.queue.length = 0;
    const all = Array.from(this.nodes.values());
    this.nodes.clear();
    for (const node of all) {
      node.unsubscribeState();
      node.unsubscribeMigration();
      await node.manager.dispose();
    }
    this.endpoints.clear();
    this.links.clear();
    this.blackholed.clear();
    if (this.cryptoTrackerAttached) {
      this.cryptoTrackerAttached = false;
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
      const due: ScheduledDelivery[] = [];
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
        this.telemetry.totalDelivered++;
        ep.receivers.get(item.ns)?.(item.data, item.fromId);
      }
      await this.flushMicrotasks();
    }
  }

  private async flushMicrotasks(): Promise<void> {
    // Deterministically await any in-flight Node.js libuv WebCrypto Ed25519/SHA-256 operations
    // before advancing the virtual clock so slower CI runners never race ahead of peer auth.
    for (let spin = 0; spin < 16; spin++) {
      for (let i = 0; i < 8; i++) {
        await Promise.resolve();
      }
      if (pendingWebCryptoOps.size > 0) {
        await Promise.allSettled(Array.from(pendingWebCryptoOps));
        continue;
      }
      if (typeof setImmediate === 'function') {
        await new Promise<void>((r) => setImmediate(r));
        for (let i = 0; i < 4; i++) {
          await Promise.resolve();
        }
      }
      if (pendingWebCryptoOps.size === 0) {
        break;
      }
    }
  }
}

// ============================================================================
// Convergence Snapshot Projection Helper
// ============================================================================

function canonicalConvergenceView(mgr: UnifiedMultiplayerManager) {
  const s = mgr.getSnapshot();
  const normalizedMembers = [...s.members]
    .filter((m) => m.isOnline && m.isVerifiedIdentity)
    .map((m) => ({
      peerId: m.peerId,
      publicPlayerId: m.publicPlayerId,
      role: m.role,
      robotId: m.robotId,
      isReady: m.isReady,
      isOwner: m.isOwner,
      isAdmin: m.isAdmin,
      profileId: m.profileId,
    }))
    .sort((a, b) => a.publicPlayerId.localeCompare(b.publicPlayerId));

  const normalizedRobotParams = s.robotParameters
    ? Object.fromEntries(
        Object.entries(s.robotParameters).map(([k, v]) => [
          k,
          typeof v === 'number' ? Math.round(v * 1000) / 1000 : v,
        ]),
      )
    : null;

  return {
    arenaId: s.arenaId,
    format: s.format,
    rules: s.rules,
    robotParameters: normalizedRobotParams,
    startingFormations: s.startingFormations,
    propStates: s.propStates,
    metaRevision: s.metaRevision,
    arenaEpoch: s.arenaEpoch,
    authorityEpoch: s.hostMigration.authorityEpoch,
    actingHostPeerId: s.hostMigration.actingHostPeerId,
    members: normalizedMembers,
  };
}

function assertAllConverged(managers: readonly UnifiedMultiplayerManager[]): void {
  expect(managers.length).toBeGreaterThanOrEqual(2);
  const hosts = managers.filter((m) => m.getSnapshot().isHost);
  expect(hosts).toHaveLength(1);

  const baseline = canonicalConvergenceView(hosts[0]);
  for (const mgr of managers) {
    expect(canonicalConvergenceView(mgr)).toEqual(baseline);
  }
}

// ============================================================================
// CHAOS & SELF-HEALING TEST SUITE
// ============================================================================

describe('Multi-Peer Mesh Chaos, Overlay Relay Failover, Split-Brain Healing & Transport Self-Healing', () => {
  const activeFabrics: VirtualChaosMeshFabric[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeFabrics.length > 0) {
      await activeFabrics.pop()!.disposeAll();
    }
  });

  it('Scenario 1: 4-Node Partial Mesh (NAT-blocked A↔C, A↔D, B↔D) — multi-hop relay converges all 4 nodes with 0 loops, 0 storm & strict spectator relay ban', async () => {
    const fabric = new VirtualChaosMeshFabric(1001);
    activeFabrics.push(fabric);

    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'BridgeB' });
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'NodeC' });
    const d = await fabric.addNode({ peerId: 'peer-D', displayName: 'NodeD' });
    const s = await fabric.addNode({ peerId: 'peer-S', displayName: 'SpectatorS' });

    // Chain topology A <-> B <-> C <-> D (A CANNOT directly reach C or D; B CANNOT directly reach D).
    // Plus a super-fast Spectator S connected directly to BOTH A and C (1ms RTT!) — Dijkstra & forwarding
    // MUST NEVER select Spectator S as an intermediate core relay!
    fabric.setLink('peer-A', 'peer-B', { rttMs: 14 });
    fabric.setLink('peer-B', 'peer-C', { rttMs: 16 });
    fabric.setLink('peer-C', 'peer-D', { rttMs: 18 });
    fabric.setLink('peer-A', 'peer-S', { rttMs: 2 });
    fabric.setLink('peer-S', 'peer-C', { rttMs: 2 });

    await a.manager.hostRoom({
      roomName: 'Partial Mesh 7V7',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '112233',
      broadcastInLobby: false,
      robotId: 3,
      rules: { allowDirectControl: true, followHostRobotParams: true, allowManualSentryControl: true },
    });

    await b.manager.joinRoomByCode('112233');
    await c.manager.joinRoomByCode('112233');
    await d.manager.joinRoomByCode('112233');
    await s.manager.joinRoomByCode('112233');
    await fabric.pump(400);

    // Move S to spectator role so S cannot relay core traffic even with 2ms RTT!
    s.manager.selectSeat(0, 1);
    await fabric.pump(300);
    await fabric.runSelfHealingRounds(2, 200);

    // Verify A -> C routes through combat BridgeB (NOT SpectatorS) and A -> D routes through B -> C -> D (3 hops)!
    const topoA = a.manager.getOverlayTopologySnapshot()!;
    expect(topoA.routes.get('peer-C')?.path).toEqual(['peer-A', 'peer-B', 'peer-C']);
    expect(topoA.routes.get('peer-D')?.path).toEqual(['peer-A', 'peer-B', 'peer-C', 'peer-D']);
    expect(topoA.routes.get('peer-D')?.hops).toBe(3);

    // Verify all 5 peers (including 2-hop C and 3-hop D!) authenticated cryptographically with Host A
    expect(a.manager.getSnapshot().members.filter((m) => m.isVerifiedIdentity)).toHaveLength(5);

    // Host A switches arena + rules + robotParameters; 3-hop NodeD claims seat Blue 104 and toggles ready
    a.manager.updateArena('rmuc2027_7v7', undefined, { allowDebugMode: true, allowExtraCameras: false, followHostRobotParams: true, allowManualSentryControl: true });
    a.manager.updateRobotParameters({ directControlMoveSpeedMps: 4.75, projectileMuzzleSpeedMps: 27.0 });
    await fabric.pump(300);

    expect(d.manager.selectSeat(104, 0).ok).toBe(true);
    expect(d.manager.selectVehicle('tunnel_sentry', 104)).toBe(true);
    expect(d.manager.setReady(true)).toBe(true);
    expect(c.manager.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await fabric.pump(350);

    // Verify ALL 5 nodes converged byte-identically across multi-hop relay!
    assertAllConverged([a.manager, b.manager, c.manager, d.manager, s.manager]);
    expect(d.manager.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(d.manager.getSnapshot().rules.allowDebugMode).toBe(true);
    expect(d.manager.getSnapshot().members.find((m) => m.peerId === 'peer-D')?.robotId).toBe(104);
    expect(d.manager.getSnapshot().members.find((m) => m.peerId === 'peer-D')?.profileId).toBe('tunnel_sentry');

    // Verify multi-hop forwarding actually ran with ZERO loops and ZERO broadcast storm!
    expect(fabric.telemetry.relayFramesSent).toBeGreaterThan(0);
    expect(fabric.telemetry.maxObservedRelayHops).toBeLessThanOrEqual(4);
    for (const node of [a, b, c, d, s]) {
      expect(node.manager.getOverlayForwardStats()?.droppedSplitHorizon ?? 0).toBe(0);
    }
    // Spectator S NEVER forwarded a single core relay frame once moved to spectator!
    expect(a.manager.getOverlayTopologySnapshot()?.routes.get('peer-C')?.nextHopId).toBe('peer-B');
  });

  it('Scenario 2: Relay Bridge Crash & Automatic Reroute — Bridge B dies -> mesh immediately reroutes via Backup Bridge E with zero state loss', async () => {
    const fabric = new VirtualChaosMeshFabric(2002);
    activeFabrics.push(fabric);

    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'PrimaryBridgeB' });
    const e = await fabric.addNode({ peerId: 'peer-E', displayName: 'BackupBridgeE' });
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'RemoteC' });

    // A <-> C is NAT-blocked; Primary Bridge B (6ms) is faster than Backup Bridge E (30ms).
    fabric.setLink('peer-A', 'peer-B', { rttMs: 6 });
    fabric.setLink('peer-B', 'peer-C', { rttMs: 6 });
    fabric.setLink('peer-A', 'peer-E', { rttMs: 30 });
    fabric.setLink('peer-E', 'peer-C', { rttMs: 30 });

    await a.manager.hostRoom({
      roomName: 'Bridge Failover Arena',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '223344',
      broadcastInLobby: false,
      robotId: 3,
      rules: { allowManualSentryControl: true, followHostRobotParams: true },
    });
    await b.manager.joinRoomByCode('223344');
    await e.manager.joinRoomByCode('223344');
    await c.manager.joinRoomByCode('223344');
    await fabric.pump(400);

    // Confirm initial route A -> C goes via fast PrimaryBridgeB
    expect(a.manager.getOverlayTopologySnapshot()?.routes.get('peer-C')?.path).toEqual(['peer-A', 'peer-B', 'peer-C']);
    expect(c.manager.getSnapshot().hostMigration.actingHostPeerId).toBe('peer-A');

    // Primary Bridge B hard-crashes!
    await fabric.hardCrashNode('peer-B');
    await fabric.pump(250);

    // Mesh immediately reroutes A <-> C through BackupBridgeE WITHOUT triggering false host election on C!
    expect(a.manager.getOverlayTopologySnapshot()?.routes.get('peer-C')?.path).toEqual(['peer-A', 'peer-E', 'peer-C']);
    expect(c.manager.getOverlayTopologySnapshot()?.routes.get('peer-A')?.path).toEqual(['peer-C', 'peer-E', 'peer-A']);
    expect(c.manager.getSnapshot().isHost).toBe(false);
    expect(c.manager.getSnapshot().hostMigration.actingHostPeerId).toBe('peer-A');

    // Subsequent Host mutations & RemoteC commands propagate seamlessly over BackupBridgeE!
    a.manager.updateArena('rmuc2027_7v7', undefined, { showEnemyInfo: true, allowManualSentryControl: true, followHostRobotParams: true });
    await fabric.pump(250);
    expect(c.manager.selectSeat(107, 0, 'wheel_leg').ok).toBe(true);
    await fabric.pump(250);

    assertAllConverged([a.manager, e.manager, c.manager]);
    expect(c.manager.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(c.manager.getSnapshot().rules.showEnemyInfo).toBe(true);
    expect(a.manager.getSnapshot().members.find((m) => m.peerId === 'peer-C')?.robotId).toBe(107);
  });

  it('Scenario 3: Host Hard Crash -> Deterministic Acting Host Election (Player > Spectator) -> Original Host Returns with Ed25519 proof & ZERO ping-pong', async () => {
    const fabric = new VirtualChaosMeshFabric(3003);
    activeFabrics.push(fabric);

    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'OriginalHostA' });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'CombatBravo' });
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'CombatCharlie' });
    const d = await fabric.addNode({ peerId: 'peer-D', displayName: 'FastSpectatorD' });

    const origIdentityService = a.identityService;
    const origPublicId = a.identity.publicPlayerId;

    // Full mesh where Spectator D has the LOWEST RTT (2ms), CombatBravo has 12ms max RTT,
    // and CombatCharlie has 28ms max RTT. Election MUST pick CombatBravo (player > spectator)!
    fabric.setLink('peer-A', 'peer-B', { rttMs: 10 });
    fabric.setLink('peer-A', 'peer-C', { rttMs: 10 });
    fabric.setLink('peer-A', 'peer-D', { rttMs: 2 });
    fabric.setLink('peer-B', 'peer-D', { rttMs: 2 });
    fabric.setLink('peer-C', 'peer-D', { rttMs: 2 });
    fabric.setLink('peer-B', 'peer-C', { rttMs: 12 });

    await a.manager.hostRoom({
      roomName: 'Tournament Scrim',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      roomCode: '334455',
      broadcastInLobby: false,
      robotId: 3,
      rules: { followHostRobotParams: true, allowManualSentryControl: true },
      robotParameters: { directControlMoveSpeedMps: 4.4 },
    });
    await b.manager.joinRoomByCode('334455');
    await c.manager.joinRoomByCode('334455');
    await d.manager.joinRoomByCode('334455');
    await fabric.pump(350);

    // Assign combat seats to B (Red 4) & C (Blue 103), and spectator role (role=1) to fast D
    expect(b.manager.selectSeat(4, 0).ok).toBe(true);
    expect(c.manager.selectSeat(103, 0).ok).toBe(true);
    expect(d.manager.selectSeat(0, 1).ok).toBe(true);
    await fabric.pump(250);

    // Publish live match progress & prop state before host crashes
    a.manager.publishAuthoritativeMatchTick({
      stage: 4,
      sequence: 120,
      resetSequence: 1,
      redScore: 14,
      blueScore: 11,
      red: { control: 75, controlRemainder: 0.625 },
      blue: { control: 60, controlRemainder: 0.375 },
    });
    a.manager.publishAuthoritativePropOverride({
      team: 0,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      revision: 4,
      outpostHp: 900,
    });
    await fabric.runSelfHealingRounds(2, 200);

    // Host A hard-crashes!
    await fabric.hardCrashNode('peer-A');
    await fabric.pump(300);
    await fabric.runSelfHealingRounds(12, 450);

    // All 3 survivors deterministically elect ONE combat player (NOT fast spectator D!) at epoch 2
    assertAllConverged([b.manager, c.manager, d.manager]);
    const actingNode = [b, c, d].find((n) => n.manager.getSnapshot().isHost)!;
    expect(actingNode.peerId).not.toBe('peer-D');
    expect(actingNode.manager.getHostMigrationSnapshot().authorityEpoch).toBe(2);
    expect(actingNode.manager.getHostMigrationSnapshot().originalHostPublicId).toBe(origPublicId);
    expect(actingNode.manager.getSnapshot().propStates).toHaveLength(1);
    expect(actingNode.manager.getHostMigrationController().getLatestCheckpoint()?.controlRemainder.red).toBeCloseTo(0.625, 6);

    // Acting Host mutates match score & rules while Original Host is away
    actingNode.manager.publishAuthoritativeMatchTick({
      stage: 4,
      sequence: 205,
      resetSequence: 1,
      redScore: 22,
      blueScore: 17,
      red: { control: 110, controlRemainder: 0.875 },
      blue: { control: 88, controlRemainder: 0.125 },
    });
    actingNode.manager.applyLobbyRules({ showEnemyInfo: true });
    actingNode.manager.updateRobotParameters({ directControlMoveSpeedMps: 4.95 });
    await fabric.pump(250);

    // Original Host A rejoins with a BRAND-NEW peerId & SAME Ed25519 identity
    const aReturned = await fabric.addNode({
      peerId: 'peer-A-returned',
      displayName: 'OriginalHostA',
      existingIdentityService: origIdentityService,
    });
    fabric.setLink('peer-A-returned', 'peer-B', { rttMs: 10 });
    fabric.setLink('peer-A-returned', 'peer-C', { rttMs: 10 });
    fabric.setLink('peer-A-returned', 'peer-D', { rttMs: 4 });
    await aReturned.manager.joinRoomByCode('334455');
    await fabric.pump(500);
    await fabric.runSelfHealingRounds(3, 300);

    // Authority smoothly transferred back to Original Host A at epoch 3 with ZERO ping-pong!
    assertAllConverged([aReturned.manager, b.manager, c.manager, d.manager]);
    expect(aReturned.manager.getSnapshot().isHost).toBe(true);
    expect(aReturned.manager.getHostMigrationSnapshot().authorityEpoch).toBe(3);
    expect(aReturned.manager.getHostMigrationSnapshot().status).toBe('normal');
    expect(aReturned.manager.getSnapshot().rules.showEnemyInfo).toBe(true);
    expect(aReturned.manager.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBe(4.95);
    expect(aReturned.manager.getHostMigrationController().getLatestCheckpoint()?.matchTick?.redScore).toBe(22);

    // Run 6 extra ticks to prove ZERO oscillation / ping-pong!
    const transitionsBefore = aReturned.hostTransitions.length;
    await fabric.runSelfHealingRounds(6, 400);
    expect(aReturned.hostTransitions.length).toBe(transitionsBefore);
    expect(aReturned.manager.getHostMigrationSnapshot().authorityEpoch).toBe(3);
  });

  it.each(['disconnect', 'blackhole'])('neither symmetric NAT guest promotes itself after its common relay suffers a %s', async fault => {
    const fabric = new VirtualChaosMeshFabric(3377);
    activeFabrics.push(fabric);
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'RelayHost' });
    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'SymmetricA' });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'SymmetricB' });
    for (const node of [a, b]) fabric.setLink(c.peerId, node.peerId, { rttMs: 15 });
    await c.manager.hostRoom({
      roomName: 'Relay', arenaId: 'rmuc2027_7v7', venueId: 'default_studio',
      roomCode: '337733', broadcastInLobby: false,
    });
    for (const node of [a, b]) await node.manager.joinRoomByCode('337733');
    await fabric.pump(500);
    await fabric.runSelfHealingRounds(2, 300);
    assertAllConverged([a.manager, b.manager, c.manager]);
    expect(a.manager.getOverlayTopologySnapshot()?.routes.get(b.peerId)?.path).toEqual([a.peerId, c.peerId, b.peerId]);
    expect(b.manager.getOverlayTopologySnapshot()?.routes.get(a.peerId)?.path).toEqual([b.peerId, c.peerId, a.peerId]);

    const restart = vi.spyOn(WebRtcRoomTransport.prototype, 'triggerSelfHeal');
    const presence = vi.spyOn(WebRtcRoomTransport.prototype, 'reannouncePresence');
    if (fault === 'disconnect') await fabric.hardCrashNode(c.peerId);
    else fabric.setBlackhole(c.peerId, true);
    await fabric.runSelfHealingRounds(24, 1000);
    for (const node of [a, b]) {
      expect(node.hostTransitions.some(t => t.isHost)).toBe(false);
      expect(node.manager.getSnapshot()).toMatchObject({
        isHost: false, status: 'error', lastError: 'ROOM_QUORUM_LOST', localConnectionPath: 'connecting',
      });
      const migration = node.manager.getHostMigrationController();
      expect(migration.isMutationFrozen()).toBe(true);
      expect(migration.selectNextActingHostCandidate()).toBeNull();
      expect(migration.getSnapshot().authorityEpoch).toBe(1);
      expect(node.migrationEvents.filter(e => e.message === 'ROOM_QUORUM_LOST')).toHaveLength(1);
    }
    expect(restart.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(restart.mock.calls.length).toBeLessThanOrEqual(6);
    expect(presence).toHaveBeenCalled();
  });

  it('Scenario 4: Split-Brain Partition ({A, B} vs {C, D}) & Partition Heal — ZERO oscillation, 100% deterministic convergence across all 4 nodes (both Original-Owner & Non-Owner partitions)', async () => {
    const fabric = new VirtualChaosMeshFabric(4004);
    activeFabrics.push(fabric);

    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'OwnerA' });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'PeerB' });
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'PeerC' });
    const d = await fabric.addNode({ peerId: 'peer-D', displayName: 'PeerD' });
    fabric.setFullMesh(['peer-A', 'peer-B', 'peer-C', 'peer-D'], { rttMs: 12 });

    await a.manager.hostRoom({
      roomName: 'Split-Brain Arena',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '445566',
      broadcastInLobby: false,
      robotId: 3,
      rules: { followHostRobotParams: true, allowManualSentryControl: true },
    });
    await b.manager.joinRoomByCode('445566');
    await c.manager.joinRoomByCode('445566');
    await d.manager.joinRoomByCode('445566');
    await fabric.pump(400);

    expect(b.manager.selectSeat(1, 0).ok).toBe(true);
    expect(c.manager.selectSeat(103, 0).ok).toBe(true);
    expect(d.manager.selectSeat(107, 0).ok).toBe(true);
    await fabric.pump(300);
    assertAllConverged([a.manager, b.manager, c.manager, d.manager]);

    // PARTITION: {A, B} | {C, D}
    fabric.partition(['peer-A', 'peer-B'], ['peer-C', 'peer-D']);
    await fabric.pump(350);

    // Neither side may write, including the original owner's half.
    await fabric.runSelfHealingRounds(10, 450);
    for (const node of [a, b, c, d]) {
      expect(node.manager.getSnapshot()).toMatchObject({ isHost: false, status: 'error', lastError: 'ROOM_QUORUM_LOST' });
      expect(node.manager.getHostMigrationController().isMutationFrozen()).toBe(true);
      expect(node.manager.publishAuthoritativeMatchTick({ sequence: 10, redScore: 9 })).toBe(false);
      expect(node.manager.updateArena('rmuc2027_7v7')).toBe(false);
      expect(node.manager.updateRobotParameters({ directControlMoveSpeedMps: 4.85 })).toBe(false);
      expect(node.manager.getSnapshot().arenaId).toBe('rmul2027_3v3');
    }

    // HEAL PARTITION: restore full connectivity between {A, B} and {C, D}!
    fabric.healPartition(['peer-A', 'peer-B'], ['peer-C', 'peer-D'], { rttMs: 12 });
    await fabric.pump(500);
    await fabric.runSelfHealingRounds(4, 300);

    assertAllConverged([a.manager, b.manager, c.manager, d.manager]);
    expect(a.manager.getSnapshot().isHost).toBe(true);
    expect(a.manager.getHostMigrationSnapshot().authorityEpoch).toBe(1);
    expect(a.manager.getHostMigrationSnapshot().status).toBe('normal');
    expect(a.manager.getSnapshot().members.filter(m => m.isOnline && m.isVerifiedIdentity)).toHaveLength(4);
    expect(a.manager.updateArena('rmuc2027_7v7')).toBe(true);
    await fabric.pump(300);
    for (const node of [a, b, c, d]) {
      expect(node.manager.getSnapshot().arenaId).toBe('rmuc2027_7v7');
      expect(node.manager.getHostMigrationSnapshot().unreachablePeerIds).toEqual([]);
      expect(node.manager.getHostMigrationController().isMutationFrozen()).toBe(false);
    }

    // Run 8 additional self-healing ticks -> ZERO oscillation / ZERO epoch drift!
    const stableEpoch = a.manager.getHostMigrationSnapshot().authorityEpoch;
    const stableRev = a.manager.getSnapshot().metaRevision;
    await fabric.runSelfHealingRounds(8, 350);
    for (const node of [a, b, c, d]) {
      expect(node.manager.getHostMigrationSnapshot().authorityEpoch).toBe(stableEpoch);
      expect(node.manager.getSnapshot().metaRevision).toBe(stableRev);
    }
    assertAllConverged([a.manager, b.manager, c.manager, d.manager]);

    // Sub-case 4b: the elected deputy loses quorum after OwnerA leaves.
    await fabric.hardCrashNode('peer-A');
    await fabric.runSelfHealingRounds(12, 450);
    const e = await fabric.addNode({ peerId: 'peer-E', displayName: 'PeerE' });
    fabric.setLink('peer-E', 'peer-B', { rttMs: 10 });
    fabric.setLink('peer-E', 'peer-C', { rttMs: 10 });
    fabric.setLink('peer-E', 'peer-D', { rttMs: 10 });
    await e.manager.joinRoomByCode('445566');
    await fabric.pump(400);
    assertAllConverged([b.manager, c.manager, d.manager, e.manager]);
    expect(b.manager.getSnapshot().members.filter((m) => m.isOnline && m.isVerifiedIdentity)).toHaveLength(4);

    const survivors = [b, c, d, e];
    const winningRules = b.manager.getSnapshot().rules;
    fabric.partition(['peer-B', 'peer-E'], ['peer-C', 'peer-D']);
    await fabric.runSelfHealingRounds(12, 900);
    for (const node of survivors) {
      expect(node.manager.getSnapshot()).toMatchObject({ isHost: false, status: 'error', lastError: 'ROOM_QUORUM_LOST' });
      expect(node.manager.getHostMigrationController().isMutationFrozen()).toBe(true);
    }

    fabric.healPartition(['peer-B', 'peer-E'], ['peer-C', 'peer-D'], { rttMs: 10 });
    await fabric.pump(450);
    await fabric.runSelfHealingRounds(12, 400);
    assertAllConverged([b.manager, c.manager, d.manager, e.manager]);
    const hosts = survivors.filter(n => n.manager.getSnapshot().isHost);
    expect(hosts).toHaveLength(1);
    const winner = hosts[0];
    const finalEpoch = b.manager.getHostMigrationSnapshot().authorityEpoch;
    await fabric.runSelfHealingRounds(5, 300);
    for (const node of [b, c, d, e]) {
      expect(node.manager.getHostMigrationSnapshot().authorityEpoch).toBe(finalEpoch);
      expect(node.manager.getHostMigrationSnapshot().actingHostPeerId).toBe(winner.peerId);
      expect(node.manager.getSnapshot().rules).toEqual(winningRules);
    }
  });

  it('Scenario 4c: 2-peer room over high-RTT TURN (550ms RTT + 120ms jitter) sustains quorum, zero false fluctuation notices and zero destructive ICE restarts', async () => {
    const fabric = new VirtualChaosMeshFabric(4042);
    activeFabrics.push(fabric);

    const host = await fabric.addNode({ peerId: 'peer-ConeHost', displayName: 'ConeHost' });
    const guest = await fabric.addNode({ peerId: 'peer-SymGuest', displayName: 'SymGuest' });
    fabric.setLink(host.peerId, guest.peerId, { rttMs: 550, jitterMs: 120, dropRate: 0 });

    const restartSpy = vi.spyOn(WebRtcRoomTransport.prototype, 'requestIceRestart');
    await host.manager.hostRoom({
      roomName: 'High-RTT CF TURN',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      roomCode: '449900',
      broadcastInLobby: false,
      robotId: 3,
    });
    await guest.manager.joinRoomByCode('449900');
    await fabric.pump(2_400);

    expect(guest.manager.selectSeat(103, 0).ok).toBe(true);
    await fabric.pump(1_500);
    assertAllConverged([host.manager, guest.manager]);

    // Simulate 10 seconds of steady-state high-RTT TURN gameplay with 500ms tick cadence
    for (let i = 0; i < 20; i++) {
      await fabric.runSelfHealingRounds(1, 500);
      expect(host.manager.getSnapshot().isHost).toBe(true);
      expect(host.manager.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(guest.manager.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(host.manager.getSnapshot().connectionNotice).toBeNull();
      expect(guest.manager.getSnapshot().connectionNotice).toBeNull();
    }

    expect(host.migrationEvents.filter((e) => e.message === 'ROOM_QUORUM_LOST')).toHaveLength(0);
    expect(guest.migrationEvents.filter((e) => e.message === 'ROOM_QUORUM_LOST')).toHaveLength(0);
    expect(restartSpy).not.toHaveBeenCalled();
    expect(host.manager.getHostMigrationSnapshot().authorityEpoch).toBe(1);
    expect(guest.manager.getSnapshot().status).toBe('connected');
    restartSpy.mockRestore();
  });

  it('Scenario 5: Mid-Match 8s Wi-Fi Drop, Zombie Eviction & Self-Healing Reconnect — zero rollback of live Host, seat released, zero false DUPLICATE_IDENTITY lockout', async () => {
    const fabric = new VirtualChaosMeshFabric(5005);
    activeFabrics.push(fabric);

    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'LiveHostA', hostTimeoutMs: 8000 });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'GuestB', hostTimeoutMs: 8000 });
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'GuestC', hostTimeoutMs: 8000 });
    const d = await fabric.addNode({ peerId: 'peer-D', displayName: 'FlakyWifiGuestD', hostTimeoutMs: 8000 });
    fabric.setFullMesh(['peer-A', 'peer-B', 'peer-C', 'peer-D'], { rttMs: 10 });

    await a.manager.hostRoom({
      roomName: 'Wi-Fi Self-Heal Match',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '556677',
      broadcastInLobby: false,
      robotId: 3,
      rules: { allowManualSentryControl: true, followHostRobotParams: true },
    });
    await b.manager.joinRoomByCode('556677');
    await c.manager.joinRoomByCode('556677');
    await d.manager.joinRoomByCode('556677');
    await fabric.pump(400);

    // D occupies Blue 107 (valid in 3V3 & 7V7), B takes Red 1, C starts as spectator
    expect(b.manager.selectSeat(1, 0).ok).toBe(true);
    expect(d.manager.selectSeat(107, 0).ok).toBe(true);
    expect(c.manager.selectSeat(0, 1).ok).toBe(true);
    await fabric.pump(250);
    expect(a.manager.getSnapshot().members.find((m) => m.peerId === 'peer-D')?.robotId).toBe(107);

    // D's Wi-Fi drops SILENTLY (no clean leave packet!) for 8.5 seconds!
    fabric.setBlackhole('peer-D', true);
    // Keep A, B, C active while advancing 8.5s in 1s self-healing ticks
    for (let sec = 0; sec < 9; sec++) {
      fabric.nowMs += 1000;
      a.manager.tickSelfHealing(fabric.nowMs);
      b.manager.tickSelfHealing(fabric.nowMs);
      c.manager.tickSelfHealing(fabric.nowMs);
      await fabric.pump(100, 25);
    }

    // 1. Host A's zombie watchdog MUST have evicted silent zombie D within 8s and released Blue 107!
    expect(a.manager.getSnapshot().members.some((m) => m.peerId === 'peer-D')).toBe(false);
    // Guest C can now claim Blue 107 cleanly!
    expect(c.manager.selectSeat(107, 0).ok).toBe(true);
    await fabric.pump(200);
    expect(a.manager.getSnapshot().members.find((m) => m.peerId === 'peer-C')?.robotId).toBe(107);

    // 2. While D is offline, Host A switches arena -> 7V7, mutates rules & formations!
    a.manager.updateArena('rmuc2027_7v7', undefined, { allowDebugMode: true, allowReturnToSpawn: false, allowManualSentryControl: true, followHostRobotParams: true });
    a.manager.updateStartingFormations({
      red: { frontLeft: 1, rearLeft: 3, frontRight: 4, rearRight: 7 },
      blue: { frontLeft: 107, rearLeft: 104, frontRight: 103, rearRight: 101 },
    });
    a.manager.publishAuthoritativeMatchTick({
      stage: 4,
      sequence: 300,
      resetSequence: a.manager.getArenaEpoch(),
      redScore: 15,
      blueScore: 12,
    });
    await fabric.pump(250);

    // D continues retrying without electing itself or changing the match epoch.
    for (let step = 0; step < 4; step++) {
      d.manager.getHostMigrationController().checkWatchdog();
      fabric.nowMs += 1600;
      await fabric.pump(50);
      expect(d.manager.getSnapshot().isHost).toBe(false);
    }
    expect(d.manager.getSnapshot()).toMatchObject({ status: 'error', lastError: 'ROOM_QUORUM_LOST' });
    expect(d.manager.getHostMigrationController().isMutationFrozen()).toBe(true);
    expect(d.manager.getHostMigrationSnapshot().status).toBe('degraded-partial-mesh');

    // 3. Wi-Fi returns! D comes back online (first same peerId reconnect, then fresh session rejoin with same publicPlayerId!)
    fabric.setBlackhole('peer-D', false);
    await fabric.runSelfHealingRounds(5, 350);

    // D reattached cleanly, NEVER rolled back live Host A's 7V7 arena/rules/seats,
    // reconciled FULL authoritative state with ZERO false DUPLICATE_IDENTITY lockout!
    assertAllConverged([a.manager, b.manager, c.manager, d.manager]);
    expect(a.manager.getSnapshot().isHost).toBe(true);
    expect(d.manager.getSnapshot().isHost).toBe(false);
    expect(d.manager.getSnapshot().status).toBe('connected');
    expect(d.manager.getSnapshot().lastError).toBeNull();
    expect(d.manager.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(d.manager.getSnapshot().rules.allowDebugMode).toBe(true);
    expect(d.manager.getSnapshot().rules.allowReturnToSpawn).toBe(false);
    expect(d.manager.getSnapshot().startingFormations.red.frontLeft).toBe(1);
    expect(d.manager.getSnapshot().startingFormations.blue.frontLeft).toBe(107);
    expect(d.manager.getSnapshot().members.find((m) => m.peerId === 'peer-C')?.robotId).toBe(107);

    // 4. Also verify fast rejoin with a BRAND-NEW peerId & SAME publicPlayerId after old peer goes silent & stale!
    const dIdentitySvc = d.identityService;
    fabric.setBlackhole('peer-D', true);
    for (let sec = 0; sec < 9; sec++) {
      fabric.nowMs += 1000;
      a.manager.tickSelfHealing(fabric.nowMs);
      b.manager.tickSelfHealing(fabric.nowMs);
      c.manager.tickSelfHealing(fabric.nowMs);
      await fabric.pump(80, 20);
    }
    const dFresh = await fabric.addNode({
      peerId: 'peer-D-session2',
      displayName: 'FlakyWifiGuestD',
      existingIdentityService: dIdentitySvc,
      hostTimeoutMs: 8000,
    });
    fabric.setLink('peer-D-session2', 'peer-A', { rttMs: 10 });
    fabric.setLink('peer-D-session2', 'peer-B', { rttMs: 10 });
    fabric.setLink('peer-D-session2', 'peer-C', { rttMs: 10 });
    await dFresh.manager.joinRoomByCode('556677');
    await fabric.pump(400);
    await fabric.runSelfHealingRounds(3, 250);

    // Zero false DUPLICATE_IDENTITY lockout! Old stale peer-D evicted, new peer-D-session2 verified & converged!
    expect(dFresh.manager.getSnapshot().status).toBe('connected');
    expect(dFresh.manager.getSnapshot().lastError).toBeNull();
    expect(a.manager.getSnapshot().members.some((m) => m.peerId === 'peer-D')).toBe(false);
    expect(a.manager.getSnapshot().members.some((m) => m.peerId === 'peer-D-session2' && m.isVerifiedIdentity)).toBe(true);
    assertAllConverged([a.manager, b.manager, c.manager, dFresh.manager]);
  });

  it('Scenario 6: 20% Packet Loss + Out-of-Order Delivery + Concurrent Admin/Host/Seat Mutations — all 4 nodes converge byte-identically via anti-entropy', async () => {
    const fabric = new VirtualChaosMeshFabric(6006);
    activeFabrics.push(fabric);

    const a = await fabric.addNode({ peerId: 'peer-A', displayName: 'HostA' });
    const b = await fabric.addNode({ peerId: 'peer-B', displayName: 'AdminB' });
    const c = await fabric.addNode({ peerId: 'peer-C', displayName: 'PlayerC' });
    const d = await fabric.addNode({ peerId: 'peer-D', displayName: 'PlayerD' });

    // Start with clean links briefly to establish initial membership, then crank chaos up to 20% packet loss + 60ms out-of-order jitter!
    fabric.setFullMesh(['peer-A', 'peer-B', 'peer-C', 'peer-D'], { rttMs: 16, dropRate: 0, jitterMs: 0 });
    await a.manager.hostRoom({
      roomName: 'Lossy Chaos Scrim',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '667788',
      broadcastInLobby: false,
      robotId: 3,
      rules: { followHostRobotParams: true, allowManualSentryControl: true },
    });
    await b.manager.joinRoomByCode('667788');
    await c.manager.joinRoomByCode('667788');
    await d.manager.joinRoomByCode('667788');
    await fabric.pump(400);

    expect(a.manager.setMemberAdmin('peer-B', true)).toBe(true);
    await fabric.pump(250);

    // Enable 20% packet loss + 60ms variable latency (causes frequent out-of-order delivery across Ch0..Ch3!)
    fabric.updateAllLinks({ rttMs: 24, dropRate: 0.2, jitterMs: 60 });

    // Fire rapid concurrent mutations from Host A, Admin B, Player C, and Player D!
    const arenas: ArenaId[] = ['rmuc2027_7v7', 'rmul2027_1v1', 'rmuc2027_7v7'];
    for (let step = 0; step < arenas.length; step++) {
      a.manager.updateArena(arenas[step], undefined, { followHostRobotParams: true, allowManualSentryControl: true });
      b.manager.applyLobbyRules({
        showEnemyInfo: step % 2 === 0,
        allowDebugMode: step === arenas.length - 1,
      } as Partial<LobbyRules>);
      c.manager.selectSeat(103, 0, step % 2 === 0 ? 'wheel_leg' : 'tunnel_sentry');
      d.manager.selectSeat(step === 2 ? 104 : 4, 0, 'wheel_leg');
      a.manager.updateRobotParameters({ directControlMoveSpeedMps: 4.1 + step * 0.25 });
      a.manager.publishAuthoritativePropOverride({
        team: 1,
        device: FieldDevice.BASE,
        operation: FieldOperation.EDIT,
        revision: step + 1,
        baseHp: 5000 - step * 300,
      });
      await fabric.pump(120, 15);
    }

    // Final authoritative host mutations while STILL under 20% packet loss + out-of-order jitter!
    a.manager.updateStartingFormations({
      red: { frontLeft: 7, rearLeft: 1, frontRight: 3, rearRight: 4 },
      blue: { frontLeft: 101, rearLeft: 107, frontRight: 104, rearRight: 103 },
    });
    a.manager.applyLobbyRules({ allowExtraCameras: false, allowDebugMode: true });

    // Run anti-entropy / self-healing rounds while 20% loss + out-of-order jitter stays ACTIVE!
    await fabric.runSelfHealingRounds(12, 350);

    // Verify packets WERE actually dropped under chaos, yet ALL 4 nodes converged byte-identically!
    expect(fabric.telemetry.totalDropped).toBeGreaterThan(20);
    assertAllConverged([a.manager, b.manager, c.manager, d.manager]);
    expect(d.manager.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(c.manager.getSnapshot().rules.allowExtraCameras).toBe(false);
    expect(b.manager.getSnapshot().rules.allowDebugMode).toBe(true);
    expect(d.manager.getSnapshot().startingFormations.red.frontLeft).toBe(7);
    expect(d.manager.getSnapshot().startingFormations.blue.frontLeft).toBe(101);
    expect(c.manager.getSnapshot().propStates[0]?.baseHp).toBe(4400);
  });

  it('Scenario 7: Transport Self-Healing — WebRTC ICE restart backoff + strategy failover and MQTT PINGRESP dead-socket + standby broker failover (0 leaked timers)', async () => {
    vi.useFakeTimers();
    try {
      // 7A. WebRTC ICE Restart Exponential Backoff + Multi-Strategy Failover (MQTT drop -> Nostr stays live!)
      class MockIcePc {
        connectionState: RTCPeerConnectionState = 'connected';
        iceConnectionState: RTCIceConnectionState = 'connected';
        restartCount = 0;
        private readonly listeners = new Map<string, Set<() => void>>();

        addEventListener(type: string, fn: () => void): void {
          const set = this.listeners.get(type) ?? new Set();
          set.add(fn);
          this.listeners.set(type, set);
        }
        removeEventListener(type: string, fn: () => void): void {
          this.listeners.get(type)?.delete(fn);
        }
        emit(type: string): void {
          for (const fn of this.listeners.get(type) ?? []) fn();
        }
        restartIce(): void {
          this.restartCount++;
        }
        async getStats(): Promise<RTCStatsReport> {
          return new Map() as unknown as RTCStatsReport;
        }
        close(): void {
          this.connectionState = 'closed';
          this.iceConnectionState = 'closed';
        }
      }

      const mqttPc = new MockIcePc();
      const nostrPc = new MockIcePc();
      const mqttLeaveHolder: { cb: ((id: string) => void) | null } = { cb: null };
      const peerLeftIds: string[] = [];
      const iceSchedules: Array<{ peerId: string; attempt: number; delayMs: number }> = [];

      const transport = new WebRtcRoomTransport(
        {
          roomCode: '777111',
          iceServers: [],
          strategies: ['mqtt', 'nostr'],
          iceRestartBaseDelayMs: 500,
          iceRestartMaxDelayMs: 4000,
          strategyLoader: async (kind) => ({
            kind,
            selfId: 'self-heal-peer',
            joinRoom: () => {
              const pc = kind === 'mqtt' ? mqttPc : nostrPc;
              return {
                makeAction: (() => [async () => [], () => {}, () => {}]) as TrysteroRoom['makeAction'],
                getPeers: () => ({ 'peer-remote': pc as unknown as RTCPeerConnection }),
                onPeerJoin: (cb: (id: string) => void) => {
                  if (kind === 'mqtt') cb('peer-remote');
                },
                onPeerLeave: (cb: (id: string) => void) => {
                  if (kind === 'mqtt') mqttLeaveHolder.cb = cb;
                },
                leave: async () => {},
              } as unknown as TrysteroRoom;
            },
          }),
        },
        {
          onPeerLeave: (id) => peerLeftIds.push(id),
          onIceRestartScheduled: (peerId, attempt, delayMs) => iceSchedules.push({ peerId, attempt, delayMs }),
        },
      );

      await transport.connect();
      expect(transport.getPeerIds()).toEqual(['peer-remote']);

      // Simulate Wi-Fi blip -> ICE enters 'disconnected' -> schedules bounded backoff restartIce!
      mqttPc.iceConnectionState = 'disconnected';
      mqttPc.connectionState = 'disconnected';
      mqttPc.emit('iceconnectionstatechange');
      expect(iceSchedules).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(iceSchedules[0].delayMs + 50);
      expect(mqttPc.restartCount).toBe(1);

      // Simulate MQTT signaling broker dropping peer while Nostr PC stays healthy -> seamless failover!
      mqttLeaveHolder.cb?.('peer-remote');
      expect(peerLeftIds).toEqual([]);
      expect(transport.getPeerIds()).toEqual(['peer-remote']);

      // On promoted Nostr PC, triggerSelfHeal() restarts ICE immediately if degraded
      nostrPc.iceConnectionState = 'failed';
      expect(transport.triggerSelfHeal()).toEqual(['peer-remote']);
      expect(nostrPc.restartCount).toBe(1);
      await transport.close();

      // 7B. DirectMqttLobbyClient PINGRESP dead-socket detection + concurrent WebRtcLobbyDirectory brokers
      const openedUrls: string[] = [];
      const socketsByUrl = new Map<string, MockMqttSocket[]>();

      class MockMqttSocket implements MqttLobbyWebSocketLike {
        readyState = 0;
        binaryType = 'arraybuffer';
        onopen: ((ev: unknown) => void) | null = null;
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        onclose: ((ev: unknown) => void) | null = null;
        readonly sent: Uint8Array[] = [];
        readonly url: string;
        constructor(url: string) {
          this.url = url;
          openedUrls.push(url);
          const list = socketsByUrl.get(url) ?? [];
          list.push(this);
          socketsByUrl.set(url, list);
          setTimeout(() => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.onopen?.({});
          }, 10);
        }
        send(data: Uint8Array | ArrayBuffer | string): void {
          const bytes =
            data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(0);
          this.sent.push(bytes);
          const pktType = (bytes[0] >> 4) & 0x0f;
          if (pktType === 1) {
            // Reply CONNACK OK
            setTimeout(() => this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) }), 5);
          } else if (pktType === 8) {
            // The ping probe subscribes to one topic and the room directory to two.
            let offset = 1;
            while (bytes[offset++] & 0x80) { /* MQTT remaining length */ }
            const ack = [bytes[offset++], bytes[offset++]];
            while (offset < bytes.length) {
              offset += 3 + (bytes[offset] << 8) + bytes[offset + 1];
              ack.push(0);
            }
            setTimeout(() => this.onmessage?.({ data: new Uint8Array([0x90, ack.length, ...ack]) }), 5);
          }
          // Intentionally DO NOT reply PINGRESP to simulate silent half-open TCP socket!
        }
        close(): void {
          this.readyState = 3;
        }
        simulateDrop(): void {
          this.readyState = 3;
          this.onclose?.({});
        }
      }

      let mqttConnectCount = 0;
      const mqttClient = new DirectMqttLobbyClient({
        url: 'wss://dead-ping.example/mqtt',
        wsCtor: MockMqttSocket as unknown as MqttLobbyWebSocketConstructorLike,
        clientId: 'test-ping-client',
        subscribeTopics: ['simmaster/v1/lobby/test/+'],
        onPublish: () => {},
        onConnected: () => {
          mqttConnectCount++;
        },
        pingIntervalMs: 300,
        pingTimeoutMs: 250,
        reconnectBaseDelayMs: 200,
      });
      mqttClient.start();
      await vi.advanceTimersByTimeAsync(50);
      expect(mqttConnectCount).toBe(1);
      expect(mqttClient.isReady).toBe(true);

      // Advance past pingInterval + pingTimeout with zero PINGRESP -> detects dead half-open socket and reconnects!
      await vi.advanceTimersByTimeAsync(900);
      expect(mqttConnectCount).toBeGreaterThanOrEqual(2);
      mqttClient.close();

      // All enabled MQTT brokers run in parallel. Failed brokers enter RelayPool cooldown.
      const pool = new RelayPool(
        [
          { id: 'm1', kind: 'mqtt', url: 'wss://m1.example/mqtt', enabled: true, latencyMs: 10, status: 'online' },
          { id: 'm2', kind: 'mqtt', url: 'wss://m2.example/mqtt', enabled: true, latencyMs: 15, status: 'online' },
          { id: 'm3', kind: 'mqtt', url: 'wss://m3.example/mqtt', enabled: true, latencyMs: 20, status: 'online' },
          { id: 'm4', kind: 'mqtt', url: 'wss://m4-backup.example/mqtt', enabled: true, latencyMs: 25, status: 'online' },
        ],
        false,
      );
      const dir = new WebRtcLobbyDirectory({
        mqttRelayUrls: pool.getEnabledUrls('mqtt'),
        mqttWebSocketImpl: MockMqttSocket as unknown as MqttLobbyWebSocketConstructorLike,
        onMqttRelayHealthChange: (url, healthy) => {
          if (healthy) pool.reportRelaySuccess(url);
          else pool.reportRelayFailure(url);
        },
      });
      await dir.start();
      await vi.advanceTimersByTimeAsync(50);
      expect(dir.getActiveMqttUrls()).toEqual([
        'wss://m1.example/mqtt',
        'wss://m2.example/mqtt',
        'wss://m3.example/mqtt',
        'wss://m4-backup.example/mqtt',
      ]);

      // m1 & m2 drop. The fourth broker is already active and is not opened twice.
      socketsByUrl.get('wss://m1.example/mqtt')?.[0]?.simulateDrop();
      socketsByUrl.get('wss://m2.example/mqtt')?.[0]?.simulateDrop();
      await vi.advanceTimersByTimeAsync(50);
      expect(dir.getActiveMqttUrls()).toContain('wss://m4-backup.example/mqtt');
      expect(socketsByUrl.get('wss://m4-backup.example/mqtt')).toHaveLength(1);
      expect(pool.getEnabledUrls('mqtt')[0]).toBe('wss://m3.example/mqtt');
      await dir.stop();

      // Zero leaked timers remain after closing transport, MQTT client, and directory!
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
