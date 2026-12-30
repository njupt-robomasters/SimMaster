import {
  type ForwardPacketHeader, type LinkStateAdvertisement, type LinkTransportKind, type MeshNodeId, type RoutingTableEntry,
  MAX_FORWARD_TTL, TRANSPORT_KINDS, canRelayCoreTraffic, formatPeerPathLabel,
} from './OverlayTopologyModel';

const INF = Number.POSITIVE_INFINITY;
const TRANSPORT_INDEX: Readonly<Record<LinkTransportKind, number>> = { lan: 0, ipv6: 1, 'ipv4-direct': 2, turn: 3 };
const rttBand = (ms: number) => Math.floor(ms / 5);
// The first row holds the chosen destinations. A partial path of h hops
// can accumulate loss 0..2h (tier 3 links are excluded), so it uses 2h+1
// rows. The final hop is never extended.
const frontierStart = (h: number) => 1 + h * h;

/** Reused arrays keep routing allocations out of the per-edge relaxation loop. */
export function allocateScratchBuffers(capacity: number) {
  const cap = Math.max(4, capacity);
  const nn = cap * cap, slots = frontierStart(MAX_FORWARD_TTL) * cap;
  return {
    capacity: cap, relays: new Uint8Array(slots), rtt: new Float32Array(slots), loss: new Uint8Array(slots),
    prev: new Int32Array(slots),
    canRelay: new Uint8Array(cap), rawRtt: new Float32Array(nn), rawTr: new Int8Array(nn),
    rawLoss: new Uint8Array(nn), adjLoss: new Uint8Array(nn), adjRtt: new Float32Array(nn), adjTr: new Int8Array(nn),
  };
}
export type RouterScratchBuffers = ReturnType<typeof allocateScratchBuffers>;

function compare(
  relays: number, rtt: number, loss: number,
  otherRelays: number, otherRtt: number, otherLoss: number,
): number {
  return relays - otherRelays || rttBand(rtt) - rttBand(otherRtt) || loss - otherLoss;
}

export type TransitHop = (header: ForwardPacketHeader, ingress: MeshNodeId, ttl: number) => MeshNodeId | undefined;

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
  const target = indices.get(path[path.length - 1]);
  for (let i = 1; i < path.length; i++) {
    const u = indices.get(path[i - 1]), v = indices.get(path[i]);
    if (u === undefined || v === undefined || !b.canRelay[u]) return null;
    const slot = u * n + v;
    if (b.adjRtt[slot] === INF) return null;
    // The sender controls only its first hop. A relay can independently
    // switch a branching suffix, except for a healthy non-TURN final link.
    if (i > 1 && (v !== target || b.adjTr[slot] === 3)) {
      const incoming = indices.get(path[i - 2]);
      for (let w = 0; w < n; w++) {
        if (w === v || w === incoming || b.adjRtt[u * n + w] === INF) continue;
        if (w === target || b.canRelay[w]) return null;
      }
    }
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

/** Build the whole frontier or re-rank just one destination for a transit
 * packet. The latter only rewrites its result row, never the saved prefixes. */
function relax(
  b: RouterScratchBuffers, n: number, src: number, layers: number, target?: number, prefixRtt = 0,
): void {
  const first = target ?? 0, stop = target === undefined ? n : target + 1;
  if (target !== undefined) {
    b.relays[target] = 255;
    b.prev[target] = -1;
  }
  for (let hop = 1; hop <= layers; hop++) {
    const start = frontierStart(hop - 1) * n, end = frontierStart(hop) * n;
    let advanced = false;
    for (let u = 0; u < n; u++) {
      if (!b.canRelay[u]) continue;
      for (let from = start + u; from < end; from += n) {
        if (b.rtt[from] === INF) continue;
        for (let v = first; v < stop; v++) {
          const slot = u * n + v;
          if (v === src || b.adjRtt[slot] === INF) continue;
          const relays = b.relays[from] + Number(u !== src) + Number(b.adjTr[slot] === 3);
          if (relays > b.relays[v]) continue;
          const rtt = prefixRtt + b.rtt[from] + b.adjRtt[slot], loss = b.loss[from] + b.adjLoss[slot];
          if (compare(relays, rtt, loss, b.relays[v], b.rtt[v], b.loss[v]) < 0) {
            b.relays[v] = relays;
            b.rtt[v] = rtt;
            b.loss[v] = loss;
            b.prev[v] = from;
          }
          if (target !== undefined || hop === layers) continue;
          const dest = end + loss * n + v;
          if (relays > b.relays[dest] || (relays === b.relays[dest] && rtt >= b.rtt[dest])) continue;
          b.relays[dest] = relays;
          b.rtt[dest] = rtt;
          b.loss[dest] = loss;
          b.prev[dest] = from;
          advanced = true;
        }
      }
    }
    if (!advanced && target === undefined) break;
  }
}

/** Count both peer relays and TURN servers. Device class never overrides delay or packet loss. */
export function findRoutes(
  b: RouterScratchBuffers, nodes: readonly MeshNodeId[], indices: Map<MeshNodeId, number>,
  advertisements: readonly LinkStateAdvertisement[], src: number,
  cfg: { maxTtl: number; requireBidirectional: boolean }, previous: ReadonlyMap<MeshNodeId, RoutingTableEntry>,
  routes: Map<MeshNodeId, RoutingTableEntry>, nameOf: (id: MeshNodeId) => string,
): TransitHop {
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
  // RTT bands apply to the whole route. Two prefixes in the same band can
  // diverge on the next edge, and two different bands can merge. For each
  // hop count and loss, extend the fastest prefix with the fewest relays.
  const layers = Math.min(n - 1, cfg.maxTtl);
  const slots = frontierStart(layers) * n;
  b.relays.fill(255, 0, slots);
  b.rtt.fill(INF, 0, slots);
  b.loss.fill(255, 0, slots);
  b.prev.fill(-1, 0, slots);
  b.relays[n + src] = b.rtt[n + src] = b.loss[n + src] = 0;
  relax(b, n, src, layers);
  for (let v = 0; v < n; v++) {
    if (v === src || b.prev[v] < 0) continue;
    const targetId = nodes[v];
    let path: MeshNodeId[] = [];
    for (let cur = v; cur !== -1; cur = b.prev[cur]) path.push(nodes[cur % n]);
    path.reverse();
    let metrics: RouteMetrics = {
      estimatedRttMs: b.rtt[v], relayCount: b.relays[v],
      usesTurn: b.relays[v] > path.length - 2, loss: b.loss[v],
    };
    const prior = previous.get(targetId);
    if (prior && prior.path.length === path.length && prior.nextHopId !== path[1]) {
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

  // Relays must compare the same end-to-end bands as the sender. With TTL 4,
  // the only branching suffixes follow one or two known edges. Reuse the
  // bounded frontier and the current LSAs instead of changing packet headers.
  return (header, ingress, ttl) => {
    const hops = header.hops ?? 0;
    const remaining = Math.min(ttl, layers - hops);
    if (hops < 1 || remaining < 1) return;
    const target = indices.get(header.targetId), last = indices.get(ingress), origin = indices.get(header.originId);
    if (target === undefined || last === undefined || origin === undefined) return;
    if (remaining === 1) return b.adjRtt[src * n + target] !== INF ? header.targetId : undefined;
    const prefix = b.adjRtt[last * n + src] + (hops === 2 ? b.adjRtt[origin * n + last] : 0);
    if (prefix === INF) return;
    relax(b, n, src, remaining, target, prefix);
    let best = b.prev[target];
    if (best < 0) return;
    if (best === n + src) return header.targetId;
    while (b.prev[best] !== n + src) best = b.prev[best];
    return nodes[best % n];
  };
}
