import {
  type LinkStateAdvertisement, type LinkTransportKind, type MeshNodeId, type RoutingTableEntry,
  MAX_FORWARD_TTL, TRANSPORT_KINDS, canRelayCoreTraffic, formatPeerPathLabel,
} from './OverlayTopologyModel';

const INF = Number.POSITIVE_INFINITY;
const TRANSPORT_INDEX: Readonly<Record<LinkTransportKind, number>> = { lan: 0, ipv6: 1, 'ipv4-direct': 2, turn: 3 };
const rttBand = (ms: number) => Math.floor(ms / 5);

/** Reused arrays keep routing allocations out of the per-edge relaxation loop. */
export function allocateScratchBuffers(capacity: number) {
  const cap = Math.max(4, capacity);
  const nn = cap * cap, slots = (MAX_FORWARD_TTL + 1) * cap;
  return {
    capacity: cap, relays: new Uint8Array(slots), rtt: new Float32Array(slots), loss: new Uint8Array(slots),
    best: new Int32Array(cap), prev: new Int32Array(slots),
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
  // Keep one frontier per hop. A fast route with no remaining TTL must never
  // prevent a shorter, slower route to the same relay from reaching another peer.
  const layers = Math.min(n - 1, cfg.maxTtl);
  const slots = (layers + 1) * n;
  b.relays.fill(255, 0, slots);
  b.rtt.fill(INF, 0, slots);
  b.loss.fill(255, 0, slots);
  b.best.fill(-1, 0, n);
  b.prev.fill(-1, 0, slots);
  b.relays[src] = b.rtt[src] = b.loss[src] = 0;
  b.best[src] = src;
  for (let hop = 1; hop <= layers; hop++) {
    const base = hop * n;
    let advanced = false;
    for (let u = 0; u < n; u++) {
      const from = base - n + u;
      if (!b.canRelay[u] || b.rtt[from] === INF) continue;
      if (b.relays[from] > b.relays[b.best[u]]) continue;
      for (let v = 0; v < n; v++) {
        const slot = u * n + v;
        if (v === src || b.adjRtt[slot] === INF) continue;
        const relays = b.relays[from] + Number(u !== src) + Number(b.adjTr[slot] === 3);
        const rtt = b.rtt[from] + b.adjRtt[slot], loss = b.loss[from] + b.adjLoss[slot];
        const dest = base + v, best = b.best[v];
        if (best >= 0 && relays > b.relays[best]) continue;
        if (compare(relays, rtt, loss, b, dest) >= 0) continue;
        b.relays[dest] = relays;
        b.rtt[dest] = rtt;
        b.loss[dest] = loss;
        b.prev[dest] = from;
        if (best < 0 || compare(relays, rtt, loss, b, best) < 0) b.best[v] = dest;
        advanced = true;
      }
    }
    if (!advanced) break;
  }
  for (let v = 0; v < n; v++) {
    const best = b.best[v];
    if (v === src || best < 0) continue;
    const targetId = nodes[v];
    let path: MeshNodeId[] = [];
    for (let cur = best; cur !== -1; cur = b.prev[cur]) path.push(nodes[cur % n]);
    path.reverse();
    let metrics: RouteMetrics = {
      estimatedRttMs: b.rtt[best], relayCount: b.relays[best],
      usesTurn: b.relays[best] > path.length - 2, loss: b.loss[best],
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
