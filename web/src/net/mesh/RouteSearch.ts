import {
  type LinkStateAdvertisement, type LinkTransportKind, type MeshNodeId, type RoutingTableEntry,
  TRANSPORT_KINDS, canRelayCoreTraffic, formatPeerPathLabel,
} from './OverlayTopologyModel';

const INF = Number.POSITIVE_INFINITY;
const TRANSPORT_INDEX: Readonly<Record<LinkTransportKind, number>> = { lan: 0, ipv6: 1, 'ipv4-direct': 2, turn: 3 };
const rttBand = (ms: number) => Math.floor(ms / 5);

/** Reused arrays keep routing allocations out of the per-edge relaxation loop. */
export function allocateScratchBuffers(capacity: number) {
  const cap = Math.max(4, capacity);
  const nn = cap * cap;
  return {
    capacity: cap, relays: new Uint8Array(cap), rtt: new Float32Array(cap), loss: new Uint8Array(cap),
    hops: new Uint8Array(cap), prev: new Int32Array(cap), vis: new Uint8Array(cap),
    canRelay: new Uint8Array(cap), rawRtt: new Float32Array(nn), rawTr: new Int8Array(nn),
    rawLoss: new Uint8Array(nn), adjLoss: new Uint8Array(nn), adjRtt: new Float32Array(nn), adjTr: new Int8Array(nn),
  };
}
export type RouterScratchBuffers = ReturnType<typeof allocateScratchBuffers>;

function compare(
  relays: number, rtt: number, loss: number,
  b: RouterScratchBuffers, other: number,
): number {
  return relays - b.relays[other] || rttBand(rtt) - rttBand(b.rtt[other]) || loss - b.loss[other];
}

interface RouteMetrics {
  estimatedRttMs: number;
  relayCount: number;
  usesTurn: boolean;
  loss: number;
}

/** Re-evaluate a previous path against current links. A missing edge or degraded link ends hysteresis. */
function measure(
  path: readonly MeshNodeId[], indices: Map<MeshNodeId, number>, n: number,
  b: RouterScratchBuffers,
): RouteMetrics | null {
  let estimatedRttMs = 0, loss = 0, turnHops = 0;
  for (let i = 1; i < path.length; i++) {
    const u = indices.get(path[i - 1]), v = indices.get(path[i]);
    if (u === undefined || v === undefined || !b.canRelay[u]) return null;
    const slot = u * n + v;
    if (b.adjRtt[slot] === INF) return null;
    estimatedRttMs += b.adjRtt[slot];
    loss += b.adjLoss[slot];
    if (b.adjTr[slot] === 3) turnHops++;
  }
  return { estimatedRttMs, loss, relayCount: path.length - 2 + turnHops, usesTurn: turnHops > 0 };
}

function retain(previous: RouteMetrics, next: RouteMetrics): boolean {
  if (previous.relayCount !== next.relayCount || previous.usesTurn !== next.usesTurn) return false;
  if (previous.loss !== next.loss && rttBand(previous.estimatedRttMs) === rttBand(next.estimatedRttMs)) return false;
  const delta = previous.estimatedRttMs - next.estimatedRttMs;
  return delta > 0 && delta < 15 && delta < previous.estimatedRttMs * 0.15;
}

/** Count both peer relays and TURN servers. Device class never overrides delay or packet loss. */
export function findRoutes(
  b: RouterScratchBuffers, nodes: readonly MeshNodeId[], indices: Map<MeshNodeId, number>,
  advertisements: readonly LinkStateAdvertisement[], src: number,
  cfg: { maxTtl: number; requireBidirectional: boolean }, previous: ReadonlyMap<MeshNodeId, RoutingTableEntry>,
  routes: Map<MeshNodeId, RoutingTableEntry>, nameOf: (id: MeshNodeId) => string,
): void {
  const n = advertisements.length;
  b.rawRtt.fill(-1, 0, n * n);
  b.adjRtt.fill(INF, 0, n * n);
  for (let u = 0; u < n; u++) {
    const lsa = advertisements[u];
    b.canRelay[u] = u === src || canRelayCoreTraffic(lsa.role) ? 1 : 0;
    for (const edge of lsa.neighbors) {
      const v = indices.get(edge.neighborId);
      if (v === undefined || v === u || !Number.isFinite(edge.rttMs) || edge.rttMs < 0) continue;
      const slot = u * n + v;
      if (b.rawRtt[slot] >= 0 && edge.rttMs >= b.rawRtt[slot]) continue;
      b.rawRtt[slot] = edge.rttMs;
      b.rawTr[slot] = TRANSPORT_INDEX[edge.transport];
      b.rawLoss[slot] = edge.lossTier;
    }
  }
  for (let u = 0; u < n; u++) {
    for (const edge of advertisements[u].neighbors) {
      const v = indices.get(edge.neighborId);
      if (v === undefined || v === u) continue;
      const uv = u * n + v, vu = cfg.requireBidirectional ? v * n + u : uv;
      if (b.rawRtt[uv] < 0 || b.rawRtt[vu] < 0) continue;
      const loss = Math.max(b.rawLoss[uv], b.rawLoss[vu]);
      if (loss >= 3) continue;
      b.adjLoss[uv] = loss;
      b.adjRtt[uv] = Math.max(b.rawRtt[uv], b.rawRtt[vu]);
      b.adjTr[uv] = Math.max(b.rawTr[uv], b.rawTr[vu]);
    }
  }
  b.relays.fill(255, 0, n);
  b.rtt.fill(INF, 0, n);
  b.loss.fill(255, 0, n);
  b.hops.fill(255, 0, n);
  b.prev.fill(-1, 0, n);
  b.vis.fill(0, 0, n);
  b.relays[src] = b.rtt[src] = b.loss[src] = b.hops[src] = 0;
  for (let iter = 0; iter < n; iter++) {
    let u = -1;
    for (let i = 0; i < n; i++) {
      if (!b.vis[i] && b.rtt[i] !== INF && (u < 0 || compare(b.relays[i], b.rtt[i], b.loss[i], b, u) < 0)) u = i;
    }
    if (u < 0) break;
    b.vis[u] = 1;
    if (b.hops[u] >= cfg.maxTtl || !b.canRelay[u]) continue;
    for (let v = 0; v < n; v++) {
      const slot = u * n + v;
      if (b.vis[v] || b.adjRtt[slot] === INF) continue;
      const relays = b.relays[u] + Number(u !== src) + Number(b.adjTr[slot] === 3);
      const rtt = b.rtt[u] + b.adjRtt[slot], loss = b.loss[u] + b.adjLoss[slot];
      const cmp = compare(relays, rtt, loss, b, v);
      if (cmp > 0 || (cmp === 0 && u >= b.prev[v])) continue;
      b.relays[v] = relays;
      b.rtt[v] = rtt;
      b.loss[v] = loss;
      b.hops[v] = b.hops[u] + 1;
      b.prev[v] = u;
    }
  }
  for (let v = 0; v < n; v++) {
    if (v === src || b.rtt[v] === INF) continue;
    const targetId = nodes[v];
    let path: MeshNodeId[] = [];
    for (let cur = v; cur !== -1; cur = b.prev[cur]) path.push(nodes[cur]);
    path.reverse();
    let metrics: RouteMetrics = {
      estimatedRttMs: b.rtt[v], relayCount: b.relays[v],
      usesTurn: b.relays[v] > b.hops[v] - 1, loss: b.loss[v],
    };
    const prior = previous.get(targetId);
    if (prior && prior.path.length === path.length && prior.path.some((id, i) => path[i] !== id)) {
      const current = measure(prior.path, indices, n, b);
      if (current && retain(current, metrics)) {
        metrics = current;
        path = [...prior.path];
      }
    }
    const base = {
      targetId, nextHopId: path[1], path, hops: path.length - 1,
      relayCount: metrics.relayCount, estimatedRttMs: metrics.estimatedRttMs,
      directTransport: path.length === 2 ? TRANSPORT_KINDS[b.adjTr[src * n + v]] : null,
      usesTurn: metrics.usesTurn,
    };
    routes.set(targetId, { ...base, pathLabel: formatPeerPathLabel(base, nameOf) });
  }
}
