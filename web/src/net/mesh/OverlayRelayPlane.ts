import type { DataChannelIndex, PeerConnectionPath } from '@/contracts';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { LinkStateRouter } from './LinkStateRouter';
import {
  DEFAULT_MESH_NODE_ROLE,
  DEFAULT_ROUTER_WEIGHTS,
  MAX_FORWARD_TTL,
  canRelayCoreTraffic,
  computeLinkCostMs,
  computeNodeTag16,
  type DeviceRelayClass,
  type LinkLossTier,
  type LinkStateAdvertisement,
  type LinkTransportKind,
  type LsaNeighborEntry,
  type MeshNodeRole,
  type RouterForwardStats,
  type TopologyGraphSnapshot,
} from './OverlayTopologyModel';

/** 4-byte ASCII prefix (`SMR1`) for Multi-Hop Overlay Relay & Link-State Gossip frames. */
const RELAY_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x52, 0x31]);
const FRAME_TYPE_UNICAST = 0x01;
const FRAME_TYPE_LSA = 0x02;
const MAX_RELAY_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_PEER_ID_BYTES = 96;
const MAX_LSA_TTL = 6;

export interface DecodedRelayUnicastFrame {
  kind: 'unicast';
  channel: DataChannelIndex;
  ttl: number;
  hops: number;
  packetId: number;
  originId: string;
  targetId: string;
  payload: Uint8Array;
}

export interface DecodedOverlayLsaFrame {
  kind: 'lsa';
  lsa: LinkStateAdvertisement;
}

export type DecodedOverlayFrame = DecodedRelayUnicastFrame | DecodedOverlayLsaFrame;

export function isOverlayRelayFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 6) return false;
  for (let i = 0; i < RELAY_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== RELAY_FRAME_MAGIC[i]) return false;
  }
  return true;
}

export function encodeRelayUnicastFrame(params: {
  channel: DataChannelIndex;
  ttl: number;
  hops: number;
  packetId: number;
  originId: string;
  targetId: string;
  payload: Uint8Array;
}): Uint8Array {
  const originBytes = utf8ToBytes(params.originId);
  const targetBytes = utf8ToBytes(params.targetId);
  if (originBytes.byteLength === 0 || originBytes.byteLength > MAX_PEER_ID_BYTES) {
    throw new Error(`Invalid overlay originId length: ${originBytes.byteLength}`);
  }
  if (targetBytes.byteLength === 0 || targetBytes.byteLength > MAX_PEER_ID_BYTES) {
    throw new Error(`Invalid overlay targetId length: ${targetBytes.byteLength}`);
  }

  const totalLen = 13 + originBytes.byteLength + targetBytes.byteLength + params.payload.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(RELAY_FRAME_MAGIC, 0);
  out[4] = FRAME_TYPE_UNICAST;
  out[5] = ((params.ttl & 0x0f) << 4) | (params.channel & 0x03);
  out[6] = params.hops & 0xff;
  view.setUint32(7, params.packetId >>> 0, false);
  out[11] = originBytes.byteLength;
  out[12] = targetBytes.byteLength;
  let off = 13;
  out.set(originBytes, off);
  off += originBytes.byteLength;
  out.set(targetBytes, off);
  off += targetBytes.byteLength;
  out.set(params.payload, off);
  return out;
}

interface WireOverlayLsaJson {
  originId: string;
  seq: number;
  role: MeshNodeRole;
  deviceClass: DeviceRelayClass;
  activeRelayFlows: number;
  isDualStack: boolean;
  isBackgroundTab: boolean;
  urgent: boolean;
  lsaTtl: number;
  neighbors: Array<{ id: string; rttMs: number; tr: LinkTransportKind; lossTier?: LinkLossTier }>;
}

export function encodeOverlayLsaFrame(lsa: LinkStateAdvertisement): Uint8Array {
  const wire: WireOverlayLsaJson = {
    originId: lsa.originId,
    seq: lsa.seq & 0xffff,
    role: lsa.role ?? DEFAULT_MESH_NODE_ROLE,
    deviceClass: lsa.deviceClass,
    activeRelayFlows: Math.max(0, Math.min(255, Math.round(lsa.activeRelayFlows))),
    isDualStack: Boolean(lsa.isDualStack),
    isBackgroundTab: Boolean(lsa.isBackgroundTab),
    urgent: Boolean(lsa.urgent),
    lsaTtl: Math.max(0, Math.min(MAX_LSA_TTL, Math.floor(lsa.lsaTtl))),
    neighbors: lsa.neighbors.map((n) => ({
      id: n.neighborId,
      rttMs: Number.isFinite(n.rttMs) && n.rttMs >= 0 ? Math.round(n.rttMs) : 20,
      tr: n.transport,
      lossTier: n.lossTier,
    })),
  };
  const body = utf8ToBytes(JSON.stringify(wire));
  const out = new Uint8Array(5 + body.byteLength);
  out.set(RELAY_FRAME_MAGIC, 0);
  out[4] = FRAME_TYPE_LSA;
  out.set(body, 5);
  return out;
}

export function tryDecodeOverlayFrame(bytes: Uint8Array, nowMs = Date.now()): DecodedOverlayFrame | null {
  if (!isOverlayRelayFrame(bytes) || bytes.byteLength > MAX_RELAY_FRAME_BYTES) return null;
  const frameType = bytes[4];

  if (frameType === FRAME_TYPE_UNICAST) {
    if (bytes.byteLength < 14) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const meta = bytes[5];
    const ttl = (meta >>> 4) & 0x0f;
    const ch = (meta & 0x03) as DataChannelIndex;
    const hops = bytes[6];
    const packetId = view.getUint32(7, false);
    const originLen = bytes[11];
    const targetLen = bytes[12];
    if (
      originLen === 0 ||
      originLen > MAX_PEER_ID_BYTES ||
      targetLen === 0 ||
      targetLen > MAX_PEER_ID_BYTES ||
      13 + originLen + targetLen > bytes.byteLength
    ) {
      return null;
    }
    const originId = bytesToUtf8(bytes.subarray(13, 13 + originLen));
    const targetId = bytesToUtf8(bytes.subarray(13 + originLen, 13 + originLen + targetLen));
    if (!originId || !targetId) return null;
    const payload = bytes.slice(13 + originLen + targetLen);
    return { kind: 'unicast', channel: ch, ttl, hops, packetId, originId, targetId, payload };
  }

  if (frameType === FRAME_TYPE_LSA) {
    try {
      const parsed = JSON.parse(bytesToUtf8(bytes.subarray(5))) as Partial<WireOverlayLsaJson>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.originId !== 'string' ||
        parsed.originId.length === 0 ||
        parsed.originId.length > MAX_PEER_ID_BYTES ||
        typeof parsed.seq !== 'number' ||
        !Number.isSafeInteger(parsed.seq) ||
        !Array.isArray(parsed.neighbors)
      ) {
        return null;
      }
      const role: MeshNodeRole =
        parsed.role === 'host' || parsed.role === 'admin' || parsed.role === 'player' || parsed.role === 'spectator'
          ? parsed.role
          : DEFAULT_MESH_NODE_ROLE;
      const deviceClass: DeviceRelayClass =
        parsed.deviceClass === 'desktop' || parsed.deviceClass === 'mobile' ? parsed.deviceClass : 'browser-pc';
      const neighbors: LsaNeighborEntry[] = [];
      for (const n of parsed.neighbors.slice(0, 64)) {
        if (!n || typeof n.id !== 'string' || n.id.length === 0 || n.id.length > MAX_PEER_ID_BYTES) continue;
        const tr: LinkTransportKind =
          n.tr === 'lan' || n.tr === 'ipv6' || n.tr === 'ipv4-direct' || n.tr === 'turn' ? n.tr : 'ipv4-direct';
        const rttMs = typeof n.rttMs === 'number' && Number.isFinite(n.rttMs) && n.rttMs >= 0 ? n.rttMs : 20;
        const rawLossTier =
          typeof n.lossTier === 'number' && Number.isFinite(n.lossTier) ? Math.floor(n.lossTier) : 0;
        const lossTier: LinkLossTier =
          rawLossTier === 1 || rawLossTier === 2 || rawLossTier === 3 ? rawLossTier : 0;
        neighbors.push({
          neighborId: n.id,
          neighborTag: computeNodeTag16(n.id),
          rttMs,
          transport: tr,
          lossTier,
        });
      }
      return {
        kind: 'lsa',
        lsa: {
          originId: parsed.originId,
          originTag: computeNodeTag16(parsed.originId),
          seq: parsed.seq & 0xffff,
          role,
          deviceClass,
          activeRelayFlows:
            typeof parsed.activeRelayFlows === 'number' && Number.isFinite(parsed.activeRelayFlows)
              ? Math.max(0, Math.min(255, Math.round(parsed.activeRelayFlows)))
              : 0,
          isDualStack: Boolean(parsed.isDualStack),
          isBackgroundTab: Boolean(parsed.isBackgroundTab),
          urgent: Boolean(parsed.urgent),
          lsaTtl:
            typeof parsed.lsaTtl === 'number' && Number.isFinite(parsed.lsaTtl)
              ? Math.max(0, Math.min(MAX_LSA_TTL, Math.floor(parsed.lsaTtl)))
              : MAX_LSA_TTL,
          timestampMs: nowMs,
          neighbors,
        },
      };
    } catch {
      return null;
    }
  }

  return null;
}

export function mapPeerPathToOverlayTransport(path: PeerConnectionPath): LinkTransportKind {
  if (path === 'lan-direct' || path === 'local-host') return 'lan';
  if (path === 'ipv6-direct') return 'ipv6';
  if (path === 'turn-relay') return 'turn';
  return 'ipv4-direct';
}

export interface OverlayRelayPlaneCallbacks {
  sendDirectBytes: (channel: DataChannelIndex, bytes: Uint8Array, directPeerId: string) => void;
  deliverInnerBytes: (originPeerId: string, channel: DataChannelIndex, payload: Uint8Array) => void;
  onIndirectPeerJoin?: (peerId: string, estimatedRttMs: number, hops: number) => void;
  onIndirectPeerLeave?: (peerId: string) => void;
  isIngressRelayAllowed?: (ingressPeerId: string, originPeerId: string) => boolean;
}

export interface OverlayRelayPlaneOptions {
  selfPeerId: string;
  role?: MeshNodeRole;
  deviceClass?: DeviceRelayClass;
  neighborTimeoutMs?: number;
  lsaExpireMs?: number;
  lsaBroadcastIntervalMs?: number;
  enableTimers?: boolean;
  nowFn?: () => number;
  callbacks: OverlayRelayPlaneCallbacks;
}

/**
 * Production Multi-Hop Overlay Relay Plane wired directly onto `LinkStateRouter`:
 * - Direct links carry raw frames unless a cheaper teammate path avoids TURN.
 * - Indirect peers in partial meshes (`A <-> B <-> C <-> D`) are reached via loop-free SPT
 *   multi-hop `SMR1` forwarding (`TTL <= 4`, LRU dedup, split-horizon, `spectator` relay ban).
 * - Bridge failures immediately trigger urgent LSA flooding & deterministic Dijkstra rerouting
 *   through backup bridges without dropping sessions or causing broadcast storms.
 */
export class OverlayRelayPlane {
  private readonly callbacks: OverlayRelayPlaneCallbacks;
  private readonly nowFn: () => number;
  private readonly enableTimers: boolean;
  private readonly lsaBroadcastIntervalMs: number;
  private readonly neighborTimeoutMs: number;
  private readonly lsaExpireMs: number;
  private readonly directPeers = new Set<string>();
  private readonly degradedDirectPeers = new Map<
    string,
    { rttMs: number; transport: LinkTransportKind; lossTier: LinkLossTier }
  >();
  private readonly indirectPeers = new Set<string>();
  private readonly lsaByOrigin = new Map<string, LinkStateAdvertisement>();

  private router: LinkStateRouter;
  private nextPacketId = 1;
  private lsaTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(options: OverlayRelayPlaneOptions) {
    this.callbacks = options.callbacks;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.enableTimers = options.enableTimers ?? true;
    this.lsaBroadcastIntervalMs = Math.max(500, options.lsaBroadcastIntervalMs ?? 2000);
    this.neighborTimeoutMs = Math.max(1500, options.neighborTimeoutMs ?? 6000);
    this.lsaExpireMs = Math.max(4000, options.lsaExpireMs ?? 15_000);
    this.router = new LinkStateRouter(options.selfPeerId, {
      role: options.role ?? DEFAULT_MESH_NODE_ROLE,
      deviceClass: options.deviceClass ?? 'browser-pc',
      nowMs: this.nowFn(),
      maxTtl: MAX_FORWARD_TTL,
      neighborTimeoutMs: this.neighborTimeoutMs,
      lsaExpireMs: this.lsaExpireMs,
      requireBidirectional: true,
    });
    this.lsaByOrigin.set(options.selfPeerId, this.router.getLocalLsa());
    this.startTimer();
  }

  get selfPeerId(): string {
    return this.router.selfId;
  }

  getDirectPeerIds(): string[] {
    return Array.from(this.directPeers);
  }

  getIndirectPeerIds(): string[] {
    return Array.from(this.indirectPeers);
  }

  getAllReachablePeerRtts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, link] of this.router.getDirectNeighbors().entries()) {
      out[id] = link.rttMs;
    }
    for (const [id, route] of this.router.getRoutingTable().entries()) {
      if (out[id] === undefined) {
        out[id] = Math.round(route.estimatedRttMs * 100) / 100;
      }
    }
    return out;
  }

  hasDirectPeer(peerId: string): boolean {
    return this.directPeers.has(peerId);
  }

  isDegradedDirectPeer(peerId: string): boolean {
    return this.degradedDirectPeers.has(peerId);
  }

  hasIndirectPeer(peerId: string): boolean {
    return this.indirectPeers.has(peerId);
  }

  isReachable(peerId: string): boolean {
    return this.directPeers.has(peerId) || this.router.getRoute(peerId) !== undefined;
  }

  getForwardStats(): Readonly<RouterForwardStats> {
    return this.router.getForwardStats();
  }

  getTopologySnapshot(): TopologyGraphSnapshot {
    return this.router.getTopologySnapshot();
  }

  /**
   * Re-binds the router identity once the underlying transport finalizes `selfPeerId`
   * prior to peer connections.
   */
  updateSelfPeerId(nextSelfPeerId: string): void {
    if (this.stopped || !nextSelfPeerId || nextSelfPeerId === this.router.selfId) return;
    const prevRole = this.router.getLocalRole();
    const prevNeighbors = Array.from(this.router.getDirectNeighbors().values());
    const prevLsas = Array.from(this.lsaByOrigin.values()).filter((l) => l.originId !== this.router.selfId);
    const now = this.nowFn();

    this.router = new LinkStateRouter(nextSelfPeerId, {
      role: prevRole,
      nowMs: now,
      maxTtl: MAX_FORWARD_TTL,
      neighborTimeoutMs: this.neighborTimeoutMs,
      lsaExpireMs: this.lsaExpireMs,
      requireBidirectional: true,
    });
    this.degradedDirectPeers.delete(nextSelfPeerId);
    for (const n of prevNeighbors) {
      if (n.neighborId !== nextSelfPeerId) {
        this.router.upsertDirectNeighbor(n.neighborId, n.rttMs, n.transport, now, n.lossTier);
      }
    }
    this.lsaByOrigin.clear();
    this.lsaByOrigin.set(nextSelfPeerId, this.router.getLocalLsa());
    for (const lsa of prevLsas) {
      if (lsa.originId !== nextSelfPeerId) {
        this.router.ingestLsa(lsa, now);
        this.lsaByOrigin.set(lsa.originId, lsa);
      }
    }
    this.reconcileIndirectPeers();
  }

  setLocalRole(role: MeshNodeRole): void {
    if (this.stopped || this.router.getLocalRole() === role) return;
    const lsa = this.router.setLocalRole(role, this.nowFn());
    this.lsaByOrigin.set(this.router.selfId, lsa);
    this.floodLsaToDirectNeighbors(lsa);
    this.reconcileIndirectPeers();
  }

  onDirectPeerJoin(peerId: string, rttMs = 15, transport: LinkTransportKind = 'ipv4-direct'): void {
    if (this.stopped || !peerId || peerId === this.router.selfId) return;
    const now = this.nowFn();
    this.degradedDirectPeers.delete(peerId);
    this.directPeers.add(peerId);
    // If peer was previously indirect, promote to direct cleanly without firing leave/join thrash.
    this.indirectPeers.delete(peerId);

    const localLsa = this.router.upsertDirectNeighbor(peerId, rttMs >= 0 ? rttMs : 15, transport, now);
    this.lsaByOrigin.set(this.router.selfId, localLsa);

    // Flood our updated local LSA to all direct neighbors and sync known LSDB entries to the new neighbor
    // so multi-hop routes converge in 1 RTT.
    this.floodLsaToDirectNeighbors(localLsa);
    for (const [originId, cachedLsa] of this.lsaByOrigin.entries()) {
      if (originId === this.router.selfId || originId === peerId) continue;
      if (cachedLsa.lsaTtl > 0) {
        this.sendLsaToPeer(cachedLsa, peerId);
      }
    }
    this.reconcileIndirectPeers();
  }

  onDirectPeerRttUpdate(peerId: string, rttMs: number, path: PeerConnectionPath): void {
    if (this.stopped || !this.directPeers.has(peerId)) return;
    const now = this.nowFn();
    const transport = mapPeerPathToOverlayTransport(path);
    const prevLink = this.router.getDirectNeighbors().get(peerId);
    const safeRtt = Number.isFinite(rttMs) && rttMs >= 0 ? rttMs : (prevLink?.rttMs ?? 15);
    if (!prevLink || prevLink.transport !== transport || Math.abs(safeRtt - prevLink.rttMs) >= Math.max(15, prevLink.rttMs * 0.35)) {
      const lsa = this.router.upsertDirectNeighbor(peerId, safeRtt, transport, now);
      this.lsaByOrigin.set(this.router.selfId, lsa);
      this.floodLsaToDirectNeighbors(lsa);
    } else {
      this.router.recordNeighborHeartbeat(peerId, now, safeRtt);
    }
  }

  recordDirectActivity(peerId: string): void {
    if (this.stopped || !peerId) return;
    const now = this.nowFn();
    const degradedMeta = this.degradedDirectPeers.get(peerId);
    if (degradedMeta) {
      this.degradedDirectPeers.delete(peerId);
      this.directPeers.add(peerId);
      this.indirectPeers.delete(peerId);
      const localLsa = this.router.upsertDirectNeighbor(
        peerId,
        degradedMeta.rttMs,
        degradedMeta.transport,
        now,
        degradedMeta.lossTier,
      );
      this.lsaByOrigin.set(this.router.selfId, localLsa);
      this.floodLsaToDirectNeighbors(localLsa);
      for (const [originId, cachedLsa] of this.lsaByOrigin.entries()) {
        if (originId === this.router.selfId || originId === peerId) continue;
        if (cachedLsa.lsaTtl > 0) {
          this.sendLsaToPeer(cachedLsa, peerId);
        }
      }
      this.reconcileIndirectPeers();
      return;
    }
    if (!this.directPeers.has(peerId)) return;
    if (!this.router.recordNeighborHeartbeat(peerId, now)) {
      const localLsa = this.router.upsertDirectNeighbor(peerId, 15, 'ipv4-direct', now);
      this.lsaByOrigin.set(this.router.selfId, localLsa);
      this.floodLsaToDirectNeighbors(localLsa);
      this.reconcileIndirectPeers();
    }
  }

  onDirectPeerLeave(peerId: string): void {
    if (this.stopped || !peerId) return;
    const removedDirect = this.directPeers.delete(peerId);
    const removedDegraded = this.degradedDirectPeers.delete(peerId);
    if (!removedDirect && !removedDegraded) return;

    const now = this.nowFn();
    const updatedLsa = this.router.onNeighborTimeout(peerId, now);
    if (updatedLsa) {
      this.lsaByOrigin.set(this.router.selfId, updatedLsa);
      // Urgent LSA flood so every neighbor immediately routes around the failed link/bridge!
      this.floodLsaToDirectNeighbors(updatedLsa);
    }
    this.reconcileIndirectPeers();
  }

  /** Use the router's hysteresis-selected path, keeping TURN connected for immediate fallback. */
  private relayRoute(peerId: string) {
    const route = this.router.getRoute(peerId);
    if (!route || route.relayCount <= 0 || !this.directPeers.has(route.nextHopId)) return;
    if (!this.directPeers.has(peerId)) return route;
    const direct = this.router.getDirectNeighbors().get(peerId);
    if (direct?.transport !== 'turn' || route.usesTurn) return;
    const cost = computeLinkCostMs(direct.rttMs, direct.transport, direct.lossTier, DEFAULT_ROUTER_WEIGHTS);
    if (route.totalCostMs < cost) return route;
  }

  /** Returns false when the caller should use the direct channel. */
  sendIndirectUnicast(channel: DataChannelIndex, payload: Uint8Array, targetPeerId: string): boolean {
    if (this.stopped || !targetPeerId || targetPeerId === this.router.selfId) return false;
    const route = this.relayRoute(targetPeerId);
    if (!route) return false;
    // A peer's link-state advertisement alone cannot establish room membership.
    if (this.directPeers.has(targetPeerId) &&
        this.callbacks.isIngressRelayAllowed?.(route.nextHopId, targetPeerId) === false) return false;

    const packetId = this.nextPacketId++ >>> 0;
    const decision = this.router.decideForward(
      {
        ttl: MAX_FORWARD_TTL,
        originId: this.router.selfId,
        targetId: targetPeerId,
        packetId,
        channel,
        hops: 0,
      },
      undefined,
      this.nowFn(),
    );
    if (decision.action !== 'forward' || !this.directPeers.has(decision.nextHopId)) {
      return false;
    }

    const encoded = encodeRelayUnicastFrame({
      channel,
      ttl: decision.outHeader.ttl,
      hops: decision.outHeader.hops ?? 1,
      packetId,
      originId: this.router.selfId,
      targetId: targetPeerId,
      payload,
    });
    this.callbacks.sendDirectBytes(channel, encoded, decision.nextHopId);
    return true;
  }

  /**
   * Delivers a broadcast frame to every currently reachable INDIRECT peer via SPT-guided
   * multi-hop unicast (zero flooding storms, zero spectator relay hops).
   */
  broadcastToIndirectPeers(channel: DataChannelIndex, payload: Uint8Array): number {
    if (this.stopped || this.indirectPeers.size === 0) return 0;
    let sent = 0;
    for (const targetPeerId of this.indirectPeers) {
      if (this.sendIndirectUnicast(channel, payload, targetPeerId)) {
        sent++;
      }
    }
    return sent;
  }

  /**
   * Processes an inbound `SMR1` overlay frame arriving from `ingressPeerId`.
   * Returns `true` if the bytes were an overlay frame (consumed), `false` for normal payloads.
   */
  handleInboundBytes(ingressPeerId: string, channel: DataChannelIndex, bytes: Uint8Array): boolean {
    if (this.stopped) return false;
    this.recordDirectActivity(ingressPeerId);
    if (!isOverlayRelayFrame(bytes)) return false;
    const now = this.nowFn();

    const decoded = tryDecodeOverlayFrame(bytes, now);
    if (!decoded) return true;

    if (decoded.kind === 'lsa') {
      this.handleInboundLsa(ingressPeerId, decoded.lsa, now);
      return true;
    }

    // Security / Anti-Spoof checks on relayed unicast frames:
    // 1. Never accept a relayed frame claiming our own peerId as origin.
    if (decoded.originId === this.router.selfId) return true;
    // 2. Prevent third-party spoofing of a peer with a healthy active direct link, while permitting
    //    relayed failover frames whenever the direct link is absent, degraded, or timed out in the router.
    const allowRelayedFromOrigin =
      !this.directPeers.has(decoded.originId) ||
      this.degradedDirectPeers.has(decoded.originId) ||
      !this.router.hasDirectNeighbor(decoded.originId);
    if (decoded.originId !== ingressPeerId && !allowRelayedFromOrigin) {
      // A live TURN neighbor can send via the chosen teammate. Never extend this
      // exception to transit packets or a frame arriving from another neighbor.
      const reverse = this.relayRoute(decoded.originId);
      if (decoded.targetId !== this.router.selfId || decoded.channel !== channel ||
          reverse?.nextHopId !== ingressPeerId || reverse.hops !== decoded.hops) return true;
    }
    // 3. Respect caller-supplied security/rejection gate (e.g., rejected peers / spectators).
    if (this.callbacks.isIngressRelayAllowed && !this.callbacks.isIngressRelayAllowed(ingressPeerId, decoded.originId)) {
      return true;
    }
    // 4. Reject transit frames relayed by a `spectator` neighbor while still allowing a leaf
    //    spectator's own first-hop originated packets (`originId === ingressPeerId`).
    if (decoded.originId !== ingressPeerId) {
      const ingressLsa = this.lsaByOrigin.get(ingressPeerId);
      if (ingressLsa && !canRelayCoreTraffic(ingressLsa.role)) {
        return true;
      }
    }

    const decision = this.router.decideForward(
      {
        ttl: decoded.ttl,
        originId: decoded.originId,
        targetId: decoded.targetId,
        packetId: decoded.packetId,
        channel: decoded.channel,
        hops: decoded.hops,
      },
      ingressPeerId,
      now,
    );

    if (decision.action === 'deliver') {
      this.callbacks.deliverInnerBytes(decoded.originId, decoded.channel, decoded.payload);
      return true;
    }

    if (decision.action === 'forward' && this.directPeers.has(decision.nextHopId)) {
      const forwarded = encodeRelayUnicastFrame({
        channel: decoded.channel,
        ttl: decision.outHeader.ttl,
        hops: decision.outHeader.hops ?? decoded.hops + 1,
        packetId: decoded.packetId,
        originId: decoded.originId,
        targetId: decoded.targetId,
        payload: decoded.payload,
      });
      this.callbacks.sendDirectBytes(decoded.channel, forwarded, decision.nextHopId);
    }

    return true;
  }

  /**
   * Periodic maintenance tick (callable deterministically in tests with virtual clock):
   * sweeps expired LSAs / silent neighbors and refreshes our local LSA.
   */
  tickMaintenance(nowMs = this.nowFn(), publishPeriodicLsa = true): void {
    if (this.stopped) return;
    const prevDirectLinks = new Map(this.router.getDirectNeighbors());
    const sweep = this.router.sweepTimeouts(nowMs);
    for (const timedOutPeerId of sweep.timedOutNeighbors) {
      if (this.directPeers.delete(timedOutPeerId)) {
        const prev = prevDirectLinks.get(timedOutPeerId);
        this.degradedDirectPeers.set(timedOutPeerId, {
          rttMs: prev?.rttMs ?? 15,
          transport: prev?.transport ?? 'ipv4-direct',
          lossTier: prev?.lossTier ?? 0,
        });
      }
    }
    for (const expired of sweep.expiredLsaOrigins) {
      this.lsaByOrigin.delete(expired);
    }
    if (sweep.updatedLocalLsa) {
      this.lsaByOrigin.set(this.router.selfId, sweep.updatedLocalLsa);
      this.floodLsaToDirectNeighbors(sweep.updatedLocalLsa);
    } else if (publishPeriodicLsa && this.directPeers.size > 0) {
      const periodic = this.router.createPeriodicLsa(nowMs);
      this.lsaByOrigin.set(this.router.selfId, periodic);
      this.floodLsaToDirectNeighbors(periodic);
    }
    this.reconcileIndirectPeers();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.lsaTimer !== null) {
      clearInterval(this.lsaTimer);
      this.lsaTimer = null;
    }
    this.directPeers.clear();
    this.degradedDirectPeers.clear();
    this.indirectPeers.clear();
    this.lsaByOrigin.clear();
  }

  private handleInboundLsa(ingressPeerId: string, lsa: LinkStateAdvertisement, nowMs: number): void {
    if (lsa.originId === this.router.selfId) return;
    // Reject spoofed direct-peer LSA from a third party when we already have a direct link to originId.
    if (this.directPeers.has(lsa.originId) && ingressPeerId !== lsa.originId) {
      // Allow only if ingress has strictly newer seq than what we already know (bridge repair),
      // otherwise prefer direct LSA from origin itself.
      const existing = this.lsaByOrigin.get(lsa.originId);
      if (existing && existing.seq >= lsa.seq) return;
    }

    const res = this.router.ingestLsa(lsa, nowMs);
    if (!res.accepted) return;

    this.lsaByOrigin.set(lsa.originId, lsa);
    this.reconcileIndirectPeers();

    // Flood strictly with decremented lsaTtl & split-horizon (never bounce back to ingressPeerId).
    if (res.shouldFlood && lsa.lsaTtl > 1) {
      const forwarded: LinkStateAdvertisement = { ...lsa, lsaTtl: lsa.lsaTtl - 1 };
      this.floodLsaToDirectNeighbors(forwarded, ingressPeerId);
    }
  }

  private floodLsaToDirectNeighbors(lsa: LinkStateAdvertisement, excludePeerId?: string): void {
    if (this.directPeers.size === 0) return;
    const channel: DataChannelIndex = lsa.urgent ? 3 : 1;
    const frame = encodeOverlayLsaFrame(lsa);
    for (const peerId of this.directPeers) {
      if (peerId === excludePeerId || peerId === lsa.originId) continue;
      this.callbacks.sendDirectBytes(channel, frame, peerId);
    }
  }

  private sendLsaToPeer(lsa: LinkStateAdvertisement, directPeerId: string): void {
    if (!this.directPeers.has(directPeerId)) return;
    const channel: DataChannelIndex = lsa.urgent ? 3 : 1;
    this.callbacks.sendDirectBytes(channel, encodeOverlayLsaFrame(lsa), directPeerId);
  }

  private reconcileIndirectPeers(): void {
    const nextIndirect = new Map<string, { rttMs: number; hops: number }>();
    for (const [targetId, route] of this.router.getRoutingTable().entries()) {
      if (targetId === this.router.selfId || this.directPeers.has(targetId)) continue;
      if (route.relayCount > 0 && this.directPeers.has(route.nextHopId)) {
        nextIndirect.set(targetId, { rttMs: route.estimatedRttMs, hops: route.hops });
      }
    }

    // Atomically remove all departed indirect peers BEFORE invoking leave callbacks
    // so downstream listeners observe a consistent post-partition reachable set.
    const departedIndirect: string[] = [];
    for (const prevId of Array.from(this.indirectPeers)) {
      if (!nextIndirect.has(prevId)) {
        this.indirectPeers.delete(prevId);
        if (!this.directPeers.has(prevId)) {
          departedIndirect.push(prevId);
        }
      }
    }
    for (const prevId of departedIndirect) {
      this.callbacks.onIndirectPeerLeave?.(prevId);
    }

    // Newly reachable indirect peers
    for (const [peerId, info] of nextIndirect.entries()) {
      if (!this.indirectPeers.has(peerId)) {
        this.indirectPeers.add(peerId);
        // Do not emit a synthetic join event when an already-connected direct peer fails over
        // through `degradedDirectPeers`; upper-layer activity watchdogs must only refresh on real
        // delivered packets from that peer.
        if (!this.degradedDirectPeers.has(peerId)) {
          this.callbacks.onIndirectPeerJoin?.(peerId, info.rttMs, info.hops);
        }
      }
    }
  }

  private startTimer(): void {
    if (!this.enableTimers || this.lsaTimer !== null) return;
    this.lsaTimer = setInterval(() => {
      this.tickMaintenance(this.nowFn(), true);
    }, this.lsaBroadcastIntervalMs);
  }
}
