import { type RouterScratchBuffers, type TransitHop, allocateScratchBuffers, findRoutes } from './RouteSearch';
import {
  DEFAULT_INITIAL_NODE_CAPACITY, DEFAULT_LSA_EXPIRE_MS, DEFAULT_MESH_NODE_ROLE, DEFAULT_NEIGHBOR_TIMEOUT_MS,
  MAX_FORWARD_TTL, canRelayCoreTraffic,
  computeNodeTag16, isNewerSeq16, unpackLsaBinary,
  type DeviceRelayClass, type DirectNeighborLink, type ForwardDecision, type ForwardDropReason,
  type ForwardPacketHeader, type LinkLossTier, type LinkStateAdvertisement, type LinkStateRouterOptions,
  type LinkTransportKind, type LsaIngestResult, type LsaNeighborEntry, type MeshNodeId, type MeshNodeRole,
  type RouterForwardStats, type RoutingTableEntry, type SweepTimeoutResult,
  type TopologyGraphSnapshot, type TopologySnapshotEdge, type TopologySnapshotNode,
} from './OverlayTopologyModel';

interface LsdbRecord { lsa: LinkStateAdvertisement; receivedAtMs: number; }
/**
 * Per-node lightweight OSPF-like Link-State Router for the Trusted Core Mesh.
 * Dynamically scales typed-array hop-bounded Bellman–Ford buffers with no fixed 16/32 node cap, and strictly
 * excludes regular `spectator` nodes from acting as intermediate multi-hop Core Mesh relays.
 */
export class LinkStateRouter {
  public readonly selfId: MeshNodeId;
  public readonly selfTag: number;
  private readonly cfg: {
    maxNodes: number | null; maxTtl: number; neighborTimeoutMs: number; lsaExpireMs: number;
    requireBidirectional: boolean; dedupCacheSize: number;
  };
  private readonly state: {
    role: MeshNodeRole; deviceClass: DeviceRelayClass; isDualStack: boolean; isBackgroundTab: boolean;
    activeRelayFlows: number; localSeq: number; revision: number; lastComputedAtMs: number;
  };
  private readonly directNeighbors = new Map<MeshNodeId, DirectNeighborLink>();
  private readonly lsdb = new Map<MeshNodeId, LsdbRecord>();
  private readonly routes = new Map<MeshNodeId, RoutingTableEntry>();
  private readonly tagToNode = new Map<number, MeshNodeId>();
  private readonly nodeToTag = new Map<MeshNodeId, number>();
  private readonly displayNames = new Map<MeshNodeId, string>();
  private readonly seenPackets = new Map<string, number>();
  private buf: RouterScratchBuffers;
  private transitHop?: TransitHop;
  private readonly stats: RouterForwardStats = {
    delivered: 0, forwarded: 0, droppedTtlExpired: 0, droppedDuplicate: 0,
    droppedNoRoute: 0, droppedSplitHorizon: 0, droppedRoleForbidden: 0,
  };

  constructor(selfId: MeshNodeId, options: LinkStateRouterOptions = {}) {
    this.selfId = selfId;
    const maxNodes = options.maxNodes !== undefined && Number.isFinite(options.maxNodes)
      ? Math.max(2, Math.floor(options.maxNodes))
      : null;
    const initialCap = Math.max(
      4,
      Math.floor(options.initialCapacity ?? (maxNodes !== null ? Math.min(maxNodes, 64) : DEFAULT_INITIAL_NODE_CAPACITY))
    );
    this.cfg = {
      maxNodes,
      maxTtl: Math.min(MAX_FORWARD_TTL, Math.max(1, options.maxTtl ?? MAX_FORWARD_TTL)),
      neighborTimeoutMs: options.neighborTimeoutMs ?? DEFAULT_NEIGHBOR_TIMEOUT_MS,
      lsaExpireMs: options.lsaExpireMs ?? DEFAULT_LSA_EXPIRE_MS,
      requireBidirectional: options.requireBidirectional ?? true,
      dedupCacheSize: Math.max(32, options.dedupCacheSize ?? 512),
    };
    this.state = {
      role: options.role ?? DEFAULT_MESH_NODE_ROLE,
      deviceClass: options.deviceClass ?? 'browser-pc',
      isDualStack: options.isDualStack ?? false,
      isBackgroundTab: options.isBackgroundTab ?? false,
      activeRelayFlows: 0, localSeq: 0, revision: 0, lastComputedAtMs: options.nowMs ?? 0,
    };
    if (options.displayNames) for (const [id, name] of Object.entries(options.displayNames)) this.displayNames.set(id, name);
    this.selfTag = this.registerNodeTag(selfId);
    this.buf = allocateScratchBuffers(initialCap);
    this.commitLocalChange(this.state.lastComputedAtMs, false);
  }

  public registerNodeTag(nodeId: MeshNodeId, explicitTag?: number): number {
    const existing = this.nodeToTag.get(nodeId);
    if (existing !== undefined) return existing;
    const tag = explicitTag ?? computeNodeTag16(nodeId);
    this.nodeToTag.set(nodeId, tag);
    this.tagToNode.set(tag, nodeId);
    return tag;
  }

  public setDisplayName(nodeId: MeshNodeId, label: string): void { this.displayNames.set(nodeId, label); }
  public getLocalRole(): MeshNodeRole { return this.state.role; }
  public getBufferCapacity(): number { return this.buf.capacity; }
  public getTagDirectory(): ReadonlyMap<number, MeshNodeId> { return this.tagToNode; }
  public getDirectNeighbors(): ReadonlyMap<MeshNodeId, DirectNeighborLink> { return this.directNeighbors; }
  public hasDirectNeighbor(neighborId: MeshNodeId): boolean { return this.directNeighbors.has(neighborId); }
  public getLocalLsa(): LinkStateAdvertisement { return this.lsdb.get(this.selfId)!.lsa; }
  public getRoute(targetId: MeshNodeId): RoutingTableEntry | undefined { return this.routes.get(targetId); }
  public getRoutingTable(): ReadonlyMap<MeshNodeId, RoutingTableEntry> { return this.routes; }
  public getForwardStats(): Readonly<RouterForwardStats> { return this.stats; }
  public createPeriodicLsa(nowMs: number, sample?: {
    activeRelayFlows: number; isBackgroundTab: boolean; lossOf: (id: MeshNodeId) => LinkLossTier;
  }): LinkStateAdvertisement {
    if (!sample) return this.publishLocalLsa(nowMs, false);
    this.state.activeRelayFlows = sample.activeRelayFlows;
    this.state.isBackgroundTab = sample.isBackgroundTab;
    let changed = false;
    for (const [id, link] of this.directNeighbors) {
      const tier = sample.lossOf(id);
      changed ||= link.lossTier !== tier;
      link.lossTier = tier;
    }
    return changed ? this.commitLocalChange(nowMs, false) : this.publishLocalLsa(nowMs, false);
  }

  public getTrustedCoreNodeIds(): MeshNodeId[] {
    const out: MeshNodeId[] = [];
    for (const [id, rec] of this.lsdb) if (canRelayCoreTraffic(rec.lsa.role)) out.push(id);
    return out.sort();
  }

  public getSpectatorNodeIds(): MeshNodeId[] {
    const out: MeshNodeId[] = [];
    for (const [id, rec] of this.lsdb) if (!canRelayCoreTraffic(rec.lsa.role)) out.push(id);
    return out.sort();
  }

  public setLocalRole(role: MeshNodeRole, nowMs: number): LinkStateAdvertisement {
    const changed = this.state.role !== role;
    this.state.role = role;
    return this.commitLocalChange(nowMs, changed);
  }

  public setLocalRelayLoad(activeRelayFlows: number, nowMs: number): LinkStateAdvertisement {
    this.state.activeRelayFlows = Math.max(0, Math.round(activeRelayFlows));
    return this.commitLocalChange(nowMs, false);
  }

  public onNeighborTimeout(neighborId: MeshNodeId, nowMs: number): LinkStateAdvertisement | null {
    return this.directNeighbors.delete(neighborId) ? this.commitLocalChange(nowMs, true) : null;
  }

  public upsertDirectNeighbor(
    neighborId: MeshNodeId, rttMs: number, transport: LinkTransportKind, nowMs: number, lossTier: LinkLossTier = 0
  ): LinkStateAdvertisement {
    if (neighborId === this.selfId) return this.getLocalLsa();
    this.registerNodeTag(neighborId);
    this.directNeighbors.set(neighborId, { neighborId, rttMs: Math.max(0, rttMs), transport, lastSeenMs: nowMs, lossTier });
    return this.commitLocalChange(nowMs, false);
  }

  /** Update candidate-pair stats without claiming a packet has arrived. */
  public updateDirectMetrics(
    id: MeshNodeId, rttMs: number, transport: LinkTransportKind, nowMs: number,
  ): LinkStateAdvertisement | null {
    const link = this.directNeighbors.get(id);
    if (!link) return null;
    const changed = link.transport !== transport || Math.floor(link.rttMs / 5) !== Math.floor(rttMs / 5);
    link.rttMs = rttMs;
    link.transport = transport;
    return changed ? this.commitLocalChange(nowMs, false) : null;
  }

  public recordNeighborHeartbeat(neighborId: MeshNodeId, nowMs: number, rttMs?: number): boolean {
    const link = this.directNeighbors.get(neighborId);
    if (!link) return false;
    link.lastSeenMs = nowMs;
    if (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0) {
      const prev = link.rttMs;
      link.rttMs = rttMs;
      if (Math.abs(rttMs - prev) >= Math.max(15, prev * 0.3)) this.commitLocalChange(nowMs, false);
    }
    return true;
  }

  public setLocalDeviceState(
    patch: { role?: MeshNodeRole; deviceClass?: DeviceRelayClass; isDualStack?: boolean; isBackgroundTab?: boolean },
    nowMs: number
  ): LinkStateAdvertisement {
    let urgent = false;
    if (patch.role !== undefined && patch.role !== this.state.role) { this.state.role = patch.role; urgent = true; }
    if (patch.deviceClass !== undefined) this.state.deviceClass = patch.deviceClass;
    if (patch.isDualStack !== undefined) this.state.isDualStack = patch.isDualStack;
    if (patch.isBackgroundTab !== undefined) this.state.isBackgroundTab = patch.isBackgroundTab;
    return this.commitLocalChange(nowMs, urgent);
  }

  /** Sweeps timed-out direct neighbors (< neighborTimeoutMs) and expired remote LSAs. */
  public sweepTimeouts(nowMs: number): SweepTimeoutResult {
    const timedOutNeighbors: MeshNodeId[] = [], expiredLsaOrigins: MeshNodeId[] = [];
    for (const [id, link] of this.directNeighbors) if (nowMs - link.lastSeenMs >= this.cfg.neighborTimeoutMs) timedOutNeighbors.push(id);
    for (const id of timedOutNeighbors) this.directNeighbors.delete(id);
    for (const [originId, rec] of this.lsdb) if (originId !== this.selfId && nowMs - rec.receivedAtMs >= this.cfg.lsaExpireMs) expiredLsaOrigins.push(originId);
    for (const id of expiredLsaOrigins) this.lsdb.delete(id);
    const updatedLocalLsa = timedOutNeighbors.length > 0 ? this.publishLocalLsa(nowMs, true) : null;
    if (timedOutNeighbors.length > 0 || expiredLsaOrigins.length > 0) this.recomputeRoutes(nowMs);
    return { timedOutNeighbors, expiredLsaOrigins, updatedLocalLsa };
  }

  public ingestLsa(lsa: LinkStateAdvertisement, nowMs: number): LsaIngestResult {
    if (lsa.originId === this.selfId) return this.rejectLsa('self');
    const existing = this.lsdb.get(lsa.originId);
    if (!existing && this.cfg.maxNodes !== null && this.lsdb.size >= this.cfg.maxNodes) return this.rejectLsa('capacity-full');
    if (existing && !isNewerSeq16(lsa.seq, existing.lsa.seq)) return this.rejectLsa('stale-or-duplicate');

    this.registerNodeTag(lsa.originId, lsa.originTag);
    for (const n of lsa.neighbors) this.registerNodeTag(n.neighborId, n.neighborTag);
    const normalized: LinkStateAdvertisement = lsa.role ? lsa : { ...lsa, role: DEFAULT_MESH_NODE_ROLE };
    this.lsdb.set(lsa.originId, { lsa: normalized, receivedAtMs: nowMs });
    const beforeSig = this.routeSignature();
    this.recomputeRoutes(nowMs);
    return { accepted: true, reason: 'accepted', shouldFlood: true, routeTableChanged: beforeSig !== this.routeSignature() };
  }

  public ingestLsaBinary(bytes: Uint8Array, nowMs: number): LsaIngestResult {
    const lsa = unpackLsaBinary(bytes, this.tagToNode, nowMs);
    return lsa ? this.ingestLsa(lsa, nowMs) : this.rejectLsa('invalid-binary');
  }

  /** Raw pass-through forwarding decision (zero HOL retransmission, strict TTL <= 4, dedup, Split-Horizon & role isolation). */
  public decideForward(header: ForwardPacketHeader, ingressNeighborId?: MeshNodeId, nowMs = 0): ForwardDecision {
    if (!Number.isInteger(header.ttl) || header.ttl > this.cfg.maxTtl) return this.dropPacket('invalid-ttl');
    if (header.ttl <= 0) return this.dropPacket('ttl-expired');
    const hopsSoFar = header.hops ?? 0;
    const isOriginating = header.originId === this.selfId && !ingressNeighborId && hopsSoFar === 0;
    const pktKey = `${header.originId}#${header.packetId}`;

    if (header.targetId === this.selfId) {
      if (this.seenPackets.has(pktKey)) return this.dropPacket('duplicate');
      this.rememberPacket(pktKey, nowMs);
      this.stats.delivered++;
      return { action: 'deliver', header };
    }
    if (!isOriginating && !canRelayCoreTraffic(this.state.role)) return this.dropPacket('spectator-relay-forbidden');

    const nextTtl = isOriginating ? header.ttl : header.ttl - 1;
    if (nextTtl <= 0 || hopsSoFar >= this.cfg.maxTtl) return this.dropPacket('ttl-expired');
    if (this.seenPackets.has(pktKey)) return this.dropPacket('duplicate');
    const route = this.routes.get(header.targetId);
    if (!route) return this.dropPacket('no-route');
    const nextHopId = ingressNeighborId && route.relayCount
      ? this.transitHop?.(header, ingressNeighborId, nextTtl) ?? route.nextHopId
      : route.nextHopId;
    if (nextHopId !== header.targetId) {
      const nextHopLsa = this.lsdb.get(nextHopId)?.lsa;
      if (nextHopLsa && !canRelayCoreTraffic(nextHopLsa.role)) return this.dropPacket('spectator-relay-forbidden');
    }
    if (ingressNeighborId && nextHopId === ingressNeighborId) return this.dropPacket('split-horizon-loop');

    this.rememberPacket(pktKey, nowMs);
    this.stats.forwarded++;
    return {
      action: 'forward', nextHopId,
      outHeader: { ...header, ttl: nextTtl, hops: hopsSoFar + 1 }, rawPassthrough: true, retransmit: false,
    };
  }

  /** Deterministic O(V^2) hop-bounded Bellman–Ford over dynamically grown typed arrays, strictly excluding `spectator` transit hops. */
  public recomputeRoutes(nowMs = this.state.lastComputedAtMs): void {
    const nodeIds = Array.from(this.lsdb.keys()).sort();
    const n = this.cfg.maxNodes !== null ? Math.min(nodeIds.length, this.cfg.maxNodes) : nodeIds.length;
    this.ensureCapacity(n);

    const idToIdx = new Map<MeshNodeId, number>();
    const lsaList: LinkStateAdvertisement[] = new Array(n);
    for (let i = 0; i < n; i++) { idToIdx.set(nodeIds[i], i); lsaList[i] = this.lsdb.get(nodeIds[i])!.lsa; }

    const srcIdx = idToIdx.get(this.selfId);
    const prevRoutes = new Map(this.routes);
    this.routes.clear();
    this.state.lastComputedAtMs = nowMs;
    this.state.revision++;
    if (srcIdx === undefined || n <= 1) return;

    this.transitHop = findRoutes(this.buf, nodeIds, idToIdx, lsaList, srcIdx, this.cfg, prevRoutes, this.routes,
      id => this.displayNames.get(id) ?? id);
  }

  /** Exports full directed topology graph & per-peer path labels for zero-overhead UI diagnostics. */
  public getTopologySnapshot(routes: ReadonlyMap<MeshNodeId, RoutingTableEntry> = this.routes): TopologyGraphSnapshot {
    const sptEdges = new Set<string>();
    for (const r of routes.values()) for (let i = 0; i < r.path.length - 1; i++) sptEdges.add(`${r.path[i]}->${r.path[i + 1]}`);
    const nodes: TopologySnapshotNode[] = [], edges: TopologySnapshotEdge[] = [], unreachableIds: MeshNodeId[] = [];
    const peerLabels: Record<MeshNodeId, string> = {};
    for (const nodeId of Array.from(this.lsdb.keys()).sort()) {
      const { lsa, receivedAtMs } = this.lsdb.get(nodeId)!;
      const role = lsa.role ?? DEFAULT_MESH_NODE_ROLE;
      nodes.push({
        nodeId, nodeTag: lsa.originTag, displayName: this.displayNames.get(nodeId) ?? nodeId,
        role, canRelayCoreTraffic: canRelayCoreTraffic(role),
        deviceClass: lsa.deviceClass, activeRelayFlows: lsa.activeRelayFlows, isDualStack: lsa.isDualStack,
        isBackgroundTab: lsa.isBackgroundTab, lsaSeq: lsa.seq, lastSeenMs: receivedAtMs, isSelf: nodeId === this.selfId,
      });
      if (nodeId !== this.selfId) {
        const route = routes.get(nodeId);
        peerLabels[nodeId] = route ? route.pathLabel : '不可达';
        if (!route) unreachableIds.push(nodeId);
      }
      for (const n of lsa.neighbors) {
        const peerLsa = this.lsdb.get(n.neighborId)?.lsa;
        edges.push({
          fromId: nodeId, toId: n.neighborId, rttMs: n.rttMs, transport: n.transport, lossTier: n.lossTier,
          bidirectional: Boolean(peerLsa?.neighbors.some((e) => e.neighborId === nodeId)),
          onSelfSpt: sptEdges.has(`${nodeId}->${n.neighborId}`),
        });
      }
    }
    return { selfId: this.selfId, revision: this.state.revision, computedAtMs: this.state.lastComputedAtMs, nodes, edges, routes: new Map(routes), peerLabels, unreachableIds };
  }

  private ensureCapacity(requiredNodes: number): void {
    if (requiredNodes <= this.buf.capacity) return;
    let nextCap = Math.max(DEFAULT_INITIAL_NODE_CAPACITY, this.buf.capacity);
    while (nextCap < requiredNodes) nextCap *= 2;
    this.buf = allocateScratchBuffers(nextCap);
  }

  private commitLocalChange(nowMs: number, urgent: boolean): LinkStateAdvertisement {
    const lsa = this.publishLocalLsa(nowMs, urgent); this.recomputeRoutes(nowMs); return lsa;
  }

  private rejectLsa(reason: LsaIngestResult['reason']): LsaIngestResult {
    return { accepted: false, reason, shouldFlood: false, routeTableChanged: false };
  }

  private dropPacket(reason: ForwardDropReason): ForwardDecision {
    if (reason === 'ttl-expired' || reason === 'invalid-ttl') this.stats.droppedTtlExpired++;
    else if (reason === 'duplicate') this.stats.droppedDuplicate++;
    else if (reason === 'no-route') this.stats.droppedNoRoute++;
    else if (reason === 'spectator-relay-forbidden') this.stats.droppedRoleForbidden++;
    else this.stats.droppedSplitHorizon++;
    return { action: 'drop', reason };
  }

  private publishLocalLsa(nowMs: number, urgent: boolean): LinkStateAdvertisement {
    this.state.localSeq = ((this.state.localSeq + 1) & 0xffff) || 1;
    const neighbors: LsaNeighborEntry[] = Array.from(this.directNeighbors.values())
      .sort((a, b) => a.neighborId.localeCompare(b.neighborId))
      .map((l) => ({ neighborId: l.neighborId, neighborTag: this.registerNodeTag(l.neighborId), rttMs: l.rttMs, transport: l.transport, lossTier: l.lossTier }));
    const lsa: LinkStateAdvertisement = {
      originId: this.selfId, originTag: this.selfTag, seq: this.state.localSeq, role: this.state.role,
      deviceClass: this.state.deviceClass, activeRelayFlows: this.state.activeRelayFlows,
      isDualStack: this.state.isDualStack, isBackgroundTab: this.state.isBackgroundTab,
      urgent, lsaTtl: 6, timestampMs: nowMs, neighbors,
    };
    this.lsdb.set(this.selfId, { lsa, receivedAtMs: nowMs });
    return lsa;
  }

  private rememberPacket(key: string, nowMs: number): void {
    this.seenPackets.set(key, nowMs);
    if (this.seenPackets.size > this.cfg.dedupCacheSize) this.seenPackets.delete(this.seenPackets.keys().next().value!);
  }

  private routeSignature(): string {
    let sig = '';
    for (const [target, r] of this.routes) sig += `${target}:${r.nextHopId}:${r.hops}|`;
    return sig;
  }
}
