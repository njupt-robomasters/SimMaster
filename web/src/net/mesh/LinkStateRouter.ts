import {
  DEFAULT_INITIAL_NODE_CAPACITY, DEFAULT_LSA_EXPIRE_MS, DEFAULT_MESH_NODE_ROLE, DEFAULT_NEIGHBOR_TIMEOUT_MS,
  DEFAULT_ROUTER_WEIGHTS, MAX_FORWARD_TTL, TRANSPORT_KINDS, canRelayCoreTraffic, computeLinkCostMs,
  computeNodeTag16, computeTransitPenaltyMs, formatPeerPathLabel, isNewerSeq16, unpackLsaBinary,
  type DeviceRelayClass, type DirectNeighborLink, type ForwardDecision, type ForwardDropReason,
  type ForwardPacketHeader, type LinkLossTier, type LinkStateAdvertisement, type LinkStateRouterOptions,
  type LinkTransportKind, type LsaIngestResult, type LsaNeighborEntry, type MeshNodeId, type MeshNodeRole,
  type RouterCostWeights, type RouterForwardStats, type RoutingTableEntry, type SweepTimeoutResult,
  type TopologyGraphSnapshot, type TopologySnapshotEdge, type TopologySnapshotNode,
} from './OverlayTopologyModel';

interface LsdbRecord { lsa: LinkStateAdvertisement; receivedAtMs: number; }
interface RouterScratchBuffers {
  capacity: number; dist: Float32Array; rtt: Float32Array; hops: Uint8Array; prev: Int32Array; vis: Uint8Array;
  canRelay: Uint8Array; rawRtt: Float32Array; rawTr: Int8Array; rawLoss: Uint8Array;
  adjCost: Float32Array; adjRtt: Float32Array; adjTr: Int8Array;
}

const INF = Number.POSITIVE_INFINITY;
const TRANSPORT_INDEX: Readonly<Record<LinkTransportKind, number>> = { lan: 0, ipv6: 1, 'ipv4-direct': 2, turn: 3 };
const ROUTE_HYSTERESIS_MIN_IMPROVEMENT_MS = 15;
const ROUTE_HYSTERESIS_MIN_IMPROVEMENT_RATIO = 0.15;

function pathsEqual(a: readonly MeshNodeId[], b: readonly MeshNodeId[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function allocateScratchBuffers(capacity: number): RouterScratchBuffers {
  const cap = Math.max(4, capacity);
  const nn = cap * cap;
  return {
    capacity: cap, dist: new Float32Array(cap), rtt: new Float32Array(cap), hops: new Uint8Array(cap),
    prev: new Int32Array(cap), vis: new Uint8Array(cap), canRelay: new Uint8Array(cap),
    rawRtt: new Float32Array(nn), rawTr: new Int8Array(nn), rawLoss: new Uint8Array(nn),
    adjCost: new Float32Array(nn), adjRtt: new Float32Array(nn), adjTr: new Int8Array(nn),
  };
}

/**
 * Per-node lightweight OSPF-like Link-State Router for the Trusted Core Mesh.
 * Dynamically scales typed-array Dijkstra buffers with no fixed 16/32 node cap, and strictly
 * excludes regular `spectator` nodes from acting as intermediate multi-hop Core Mesh relays.
 */
export class LinkStateRouter {
  public readonly selfId: MeshNodeId;
  public readonly selfTag: number;
  private readonly cfg: {
    maxNodes: number | null; maxTtl: number; neighborTimeoutMs: number; lsaExpireMs: number;
    requireBidirectional: boolean; dedupCacheSize: number; weights: RouterCostWeights;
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
      weights: {
        ...DEFAULT_ROUTER_WEIGHTS, ...options.weights,
        devicePenaltyMs: { ...DEFAULT_ROUTER_WEIGHTS.devicePenaltyMs, ...options.weights?.devicePenaltyMs },
      },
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
  public createPeriodicLsa(nowMs: number): LinkStateAdvertisement { return this.publishLocalLsa(nowMs, false); }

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
    if (route.nextHopId !== header.targetId) {
      const nextHopLsa = this.lsdb.get(route.nextHopId)?.lsa;
      if (nextHopLsa && !canRelayCoreTraffic(nextHopLsa.role)) return this.dropPacket('spectator-relay-forbidden');
    }
    if (ingressNeighborId && route.nextHopId === ingressNeighborId) return this.dropPacket('split-horizon-loop');

    this.rememberPacket(pktKey, nowMs);
    this.stats.forwarded++;
    return {
      action: 'forward', nextHopId: route.nextHopId,
      outHeader: { ...header, ttl: nextTtl, hops: hopsSoFar + 1 }, rawPassthrough: true, retransmit: false,
    };
  }

  /** Deterministic O(V^2) Dijkstra over dynamically grown typed arrays, strictly excluding `spectator` transit hops. */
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

    const b = this.buf, nn = n * n;
    b.rawRtt.fill(-1, 0, nn); b.rawTr.fill(-1, 0, nn); b.rawLoss.fill(0, 0, nn);
    b.adjCost.fill(INF, 0, nn); b.adjRtt.fill(INF, 0, nn); b.adjTr.fill(-1, 0, nn);

    for (let u = 0; u < n; u++) {
      b.canRelay[u] = u === srcIdx || canRelayCoreTraffic(lsaList[u].role) ? 1 : 0;
      const rowOff = u * n;
      for (const e of lsaList[u].neighbors) {
        const v = idToIdx.get(e.neighborId);
        if (v === undefined || v === u) continue;
        const slot = rowOff + v;
        if (b.rawRtt[slot] < 0 || e.rttMs < b.rawRtt[slot]) {
          b.rawRtt[slot] = e.rttMs; b.rawTr[slot] = TRANSPORT_INDEX[e.transport]; b.rawLoss[slot] = e.lossTier;
        }
      }
    }
    for (let u = 0; u < n; u++) {
      const rowOff = u * n;
      for (const e of lsaList[u].neighbors) {
        const v = idToIdx.get(e.neighborId);
        if (v === undefined || v === u) continue;
        const uv = rowOff + v;
        if (b.adjCost[uv] !== INF) continue;
        let rtt = b.rawRtt[uv];
        if (rtt < 0) continue;
        let tr = b.rawTr[uv], loss = b.rawLoss[uv];
        if (this.cfg.requireBidirectional) {
          const vu = v * n + u;
          if (b.rawRtt[vu] < 0) continue;
          if (b.rawRtt[vu] > rtt) rtt = b.rawRtt[vu];
          if (b.rawTr[vu] > tr) tr = b.rawTr[vu];
          if (b.rawLoss[vu] > loss) loss = b.rawLoss[vu];
        }
        b.adjRtt[uv] = rtt; b.adjTr[uv] = tr;
        b.adjCost[uv] = computeLinkCostMs(rtt, TRANSPORT_KINDS[tr], loss as LinkLossTier, this.cfg.weights);
      }
    }

    b.dist.fill(INF, 0, n); b.rtt.fill(INF, 0, n); b.hops.fill(255, 0, n); b.prev.fill(-1, 0, n); b.vis.fill(0, 0, n);
    b.dist[srcIdx] = 0; b.rtt[srcIdx] = 0; b.hops[srcIdx] = 0;
    for (let iter = 0; iter < n; iter++) {
      let u = -1, best = INF;
      for (let i = 0; i < n; i++) if (!b.vis[i] && b.dist[i] < best) { best = b.dist[i]; u = i; }
      if (u < 0) break;
      b.vis[u] = 1;
      if (b.hops[u] >= this.cfg.maxTtl || !b.canRelay[u]) continue;
      const tax = u === srcIdx ? 0 : computeTransitPenaltyMs(lsaList[u], this.cfg.weights);
      const rowOff = u * n;
      for (let v = 0; v < n; v++) {
        if (b.vis[v]) continue;
        const edgeCost = b.adjCost[rowOff + v];
        if (edgeCost === INF) continue;
        const candDist = b.dist[u] + tax + edgeCost, candHops = b.hops[u] + 1;
        const better =
          candDist < b.dist[v] - 1e-6 ||
          (Math.abs(candDist - b.dist[v]) <= 1e-6 &&
            (candHops < b.hops[v] || (candHops === b.hops[v] && b.prev[v] >= 0 && nodeIds[u] < nodeIds[b.prev[v]])));
        if (better) { b.dist[v] = candDist; b.rtt[v] = b.rtt[u] + b.adjRtt[rowOff + v]; b.hops[v] = candHops; b.prev[v] = u; }
      }
    }

    const nameOf = (id: MeshNodeId): string => this.displayNames.get(id) ?? id;
    for (let v = 0; v < n; v++) {
      if (v === srcIdx || b.dist[v] === INF) continue;
      const revPath: number[] = [];
      let cur = v, usesTurn = false;
      while (cur !== -1) {
        revPath.push(cur);
        const p = b.prev[cur];
        if (p !== -1 && b.adjTr[p * n + cur] === 3) usesTurn = true;
        cur = p;
      }
      revPath.reverse();
      if (revPath[0] !== srcIdx || revPath.length < 2) continue;
      const targetId = nodeIds[v];
      let chosenPath = revPath.map((idx) => nodeIds[idx]);
      let chosenCost = b.dist[v];
      let chosenRtt = b.rtt[v];
      let chosenUsesTurn = usesTurn;
      let chosenDirectTransport: LinkTransportKind | null =
        chosenPath.length === 2 && b.adjTr[srcIdx * n + v] >= 0 ? TRANSPORT_KINDS[b.adjTr[srcIdx * n + v]] : null;

      // Route-switch hysteresis: retain a still-valid prior path unless the new candidate path
      // improves total cost by at least 15 ms or 15%, preventing RTT jitter flapping.
      const prevRoute = prevRoutes.get(targetId);
      if (prevRoute && !pathsEqual(prevRoute.path, chosenPath)) {
        const prevEval = this.evaluateExistingPath(prevRoute.path, targetId, srcIdx, n, idToIdx, lsaList);
        if (prevEval !== null) {
          const improvementMs = prevEval.totalCostMs - chosenCost;
          const improvementRatio = prevEval.totalCostMs > 0 ? improvementMs / prevEval.totalCostMs : 0;
          const shouldSwitch =
            improvementMs >= ROUTE_HYSTERESIS_MIN_IMPROVEMENT_MS - 1e-4 ||
            improvementRatio >= ROUTE_HYSTERESIS_MIN_IMPROVEMENT_RATIO - 1e-4;
          if (!shouldSwitch) {
            chosenPath = [...prevRoute.path];
            chosenCost = prevEval.totalCostMs;
            chosenRtt = prevEval.estimatedRttMs;
            chosenUsesTurn = prevEval.usesTurn;
            chosenDirectTransport = prevEval.directTransport;
          }
        }
      }

      const hops = chosenPath.length - 1, relayCount = hops - 1;
      const base = {
        targetId,
        nextHopId: chosenPath[1],
        path: chosenPath,
        hops,
        relayCount,
        estimatedRttMs: chosenRtt,
        totalCostMs: chosenCost,
        directTransport: chosenDirectTransport,
        usesTurn: chosenUsesTurn,
      };
      this.routes.set(targetId, { ...base, pathLabel: formatPeerPathLabel(base, nameOf) });
    }
  }

  private evaluateExistingPath(
    prevPath: readonly MeshNodeId[],
    targetId: MeshNodeId,
    srcIdx: number,
    n: number,
    idToIdx: Map<MeshNodeId, number>,
    lsaList: readonly LinkStateAdvertisement[],
  ): { totalCostMs: number; estimatedRttMs: number; usesTurn: boolean; directTransport: LinkTransportKind | null } | null {
    if (prevPath.length < 2 || prevPath.length - 1 > this.cfg.maxTtl) return null;
    if (prevPath[0] !== this.selfId || prevPath[prevPath.length - 1] !== targetId) return null;
    const b = this.buf;
    let totalCostMs = 0;
    let estimatedRttMs = 0;
    let usesTurn = false;
    let prevIdx = srcIdx;
    for (let k = 1; k < prevPath.length; k++) {
      const nextIdx = idToIdx.get(prevPath[k]);
      if (nextIdx === undefined) return null;
      if (k > 1 && !b.canRelay[prevIdx]) return null;
      const slot = prevIdx * n + nextIdx;
      const edgeCost = b.adjCost[slot];
      if (edgeCost === INF) return null;
      const tax = prevIdx === srcIdx ? 0 : computeTransitPenaltyMs(lsaList[prevIdx], this.cfg.weights);
      totalCostMs += tax + edgeCost;
      estimatedRttMs += b.adjRtt[slot];
      if (b.adjTr[slot] === 3) usesTurn = true;
      prevIdx = nextIdx;
    }
    const hops = prevPath.length - 1;
    const firstIdx = idToIdx.get(prevPath[1])!;
    const directTransport =
      hops === 1 && b.adjTr[srcIdx * n + firstIdx] >= 0 ? TRANSPORT_KINDS[b.adjTr[srcIdx * n + firstIdx]] : null;
    return { totalCostMs, estimatedRttMs, usesTurn, directTransport };
  }

  /** Exports full directed topology graph & per-peer path labels for zero-overhead UI diagnostics. */
  public getTopologySnapshot(): TopologyGraphSnapshot {
    const sptEdges = new Set<string>();
    for (const r of this.routes.values()) for (let i = 0; i < r.path.length - 1; i++) sptEdges.add(`${r.path[i]}->${r.path[i + 1]}`);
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
        const route = this.routes.get(nodeId);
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
    return { selfId: this.selfId, revision: this.state.revision, computedAtMs: this.state.lastComputedAtMs, nodes, edges, routes: new Map(this.routes), peerLabels, unreachableIds };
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
