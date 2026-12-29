import type { DataChannelIndex, PeerConnectionPath } from '@/contracts';
import { PassiveLinkQuality } from './PassiveLinkQuality';
import { encodeOverlayLsaFrame, encodeRelayUnicastFrame, isOverlayRelayFrame, tryDecodeOverlayFrame } from './OverlayFrames';
export * from './OverlayFrames';
import { LinkStateRouter } from './LinkStateRouter';
import {
  DEFAULT_MESH_NODE_ROLE,
  MAX_FORWARD_TTL,
  canRelayCoreTraffic,
  formatPeerPathLabel,
  type DeviceRelayClass,
  type LinkLossTier,
  type LinkStateAdvertisement,
  type LinkTransportKind,
  type RoutingTableEntry,
  type MeshNodeRole,
  type RouterForwardStats,
  type TopologyGraphSnapshot,
} from './OverlayTopologyModel';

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
 * - Healthy non-TURN direct links take priority over all relayed paths.
 * - Indirect peers in partial meshes (`A <-> B <-> C <-> D`) are reached via loop-free SPT
 *   multi-hop `SMR1` forwarding (`TTL <= 4`, LRU dedup, split-horizon, `spectator` relay ban).
 * - Bridge failures immediately trigger urgent LSA flooding & deterministic hop-bounded Bellman–Ford rerouting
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

  private readonly quality = new PassiveLinkQuality();
  private readonly relayFlows = new Set<string>();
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
    for (const [id, route] of this.effectiveRoutes()) out[id] = Math.round(route.estimatedRttMs * 100) / 100;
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
    return this.router.getTopologySnapshot(this.effectiveRoutes());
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
    this.quality.begin(peerId);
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
    if (this.stopped || !this.directPeers.has(peerId) || path === 'connecting') return;
    const now = this.nowFn();
    const transport = mapPeerPathToOverlayTransport(path);
    const prevLink = this.router.getDirectNeighbors().get(peerId);
    if (!prevLink) return;
    const sample = Number.isFinite(rttMs) && rttMs >= 0 ? rttMs : prevLink.rttMs;
    const smoothed = prevLink.transport === transport ? prevLink.rttMs * 0.65 + sample * 0.35 : sample;
    // getStats can return the same sample forever on a dead connection.
    const lsa = this.router.updateDirectMetrics(peerId, smoothed, transport, now);
    if (!lsa) return;
    this.lsaByOrigin.set(this.router.selfId, lsa);
    this.floodLsaToDirectNeighbors(lsa);
    this.reconcileIndirectPeers();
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
    this.quality.end(peerId);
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

  private relayRoute(peerId: string) {
    const route = this.router.getRoute(peerId);
    if (!route || route.hops <= 1 || !this.directPeers.has(route.nextHopId)) return;
    // A link-state advertisement alone cannot establish room membership.
    if ((this.directPeers.has(peerId) || this.degradedDirectPeers.has(peerId)) &&
        this.callbacks.isIngressRelayAllowed?.(route.nextHopId, peerId) === false) return;
    return route;
  }

  /** Apply the same verification and bootstrapping rules to data, diagnostics and the graph. */
  private effectiveRoutes(): Map<string, RoutingTableEntry> {
    const routes = new Map<string, RoutingTableEntry>();
    for (const [id, route] of this.router.getRoutingTable()) {
      if (route.hops === 1 || this.relayRoute(id)) routes.set(id, route);
    }
    for (const [id, link] of this.router.getDirectNeighbors()) {
      if (routes.has(id) || this.isDirectUnavailable(id)) continue;
      const base = {
        targetId: id, nextHopId: id, path: [this.selfPeerId, id], hops: 1,
        relayCount: Number(link.transport === 'turn'), estimatedRttMs: link.rttMs,
        directTransport: link.transport, usesTurn: link.transport === 'turn',
      };
      routes.set(id, { ...base, pathLabel: formatPeerPathLabel(base) });
    }
    return routes;
  }

  isDirectUnavailable(peerId: string): boolean {
    return this.degradedDirectPeers.has(peerId) || this.router.getDirectNeighbors().get(peerId)?.lossTier === 3 ||
      this.lsaByOrigin.get(peerId)?.neighbors.some(n => n.neighborId === this.selfPeerId && n.lossTier === 3) === true;
  }

  /** Returns false when the caller should use the direct channel. */
  sendIndirectUnicast(channel: DataChannelIndex, payload: Uint8Array, targetPeerId: string): boolean {
    if (this.stopped || !targetPeerId || targetPeerId === this.router.selfId) return false;
    const route = this.relayRoute(targetPeerId);
    if (!route) return false;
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
  broadcastToIndirectPeers(channel: DataChannelIndex, payload: Uint8Array, excluded: readonly string[] = []): number {
    if (this.stopped || this.indirectPeers.size === 0) return 0;
    let sent = 0;
    for (const targetPeerId of this.indirectPeers) {
      if (!excluded.includes(targetPeerId) && this.sendIndirectUnicast(channel, payload, targetPeerId)) {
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

    const decoded = tryDecodeOverlayFrame(bytes, now, this.selfPeerId);
    if (!decoded) return true;

    if (decoded.kind === 'lsa') {
      if (decoded.lsa.originId === ingressPeerId && decoded.pulse !== undefined) {
        this.quality.observe(ingressPeerId, decoded.pulse, decoded.echo ?? 0);
      }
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
      this.relayFlows.add(JSON.stringify([decoded.originId, decoded.targetId]));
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
    }
    if (publishPeriodicLsa && (this.directPeers.size || this.degradedDirectPeers.size)) {
      const periodic = this.router.createPeriodicLsa(nowMs, {
        activeRelayFlows: this.relayFlows.size,
        isBackgroundTab: typeof document !== 'undefined' && document.hidden,
        lossOf: id => this.quality.tier(id),
      });
      this.relayFlows.clear();
      this.lsaByOrigin.set(this.router.selfId, periodic);
      const frame = encodeOverlayLsaFrame(periodic, this.quality.next());
      // Probe even after both directions timed out, so recovery needs no session reset.
      for (const peerId of this.directPeers) this.callbacks.sendDirectBytes(1, frame, peerId);
      for (const peerId of this.degradedDirectPeers.keys()) this.callbacks.sendDirectBytes(1, frame, peerId);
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
    this.quality.clear();
    this.relayFlows.clear();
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
      if (route.hops > 1 && this.directPeers.has(route.nextHopId)) {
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
