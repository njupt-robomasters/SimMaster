import { canReceiveHostTransfer, type HostMigrationSnapshot, type PeerConnectionPath, type RoomMemberView } from '@/contracts';
import { isTemporaryRoomHost } from './roomMemberHelpers';
import {
  LinkStateRouter,
  computeNodeTag16,
  type DeviceRelayClass,
  type LinkLossTier,
  type LinkStateAdvertisement,
  type LinkTransportKind,
  type LsaNeighborEntry,
  type MeshNodeId,
  type RoutingTableEntry,
  type TopologyGraphSnapshot,
} from '@/net/mesh';
import type { ArenaHudMemberInfo } from '@/ui/hud/hudTypes';
import { SM_THEME } from '../arenaTheme';

export interface SeatBadgeInfo {
  short: string;
  full: string;
  color: string;
  team: 'red' | 'blue' | 'spectator';
}

export interface MeshEdgeHint {
  fromId: MeshNodeId;
  toId: MeshNodeId;
  rttMs: number;
  transport: LinkTransportKind;
  lossTier?: LinkLossTier;
}

export type PeerLinkBadgeTone = 'self' | 'lan' | 'ipv6' | 'ipv4' | 'multihop' | 'relay' | 'offline';

export interface PeerLinkBadge {
  label: string;
  tone: PeerLinkBadgeTone;
  color: string;
  bg: string;
  border: string;
  rttMs: number | null;
  relayCount: number;
}

export interface RoomTopologySummary {
  totalNodes: number;
  onlineNodes: number;
  directCount: number;
  multiHopCount: number;
  relayCount: number;
  unreachableCount: number;
  avgRttMs: number | null;
  modeLabel: string;
}

export interface RoomTopologyNodeView {
  nodeId: MeshNodeId;
  displayName: string;
  seat: SeatBadgeInfo;
  roleLabel: string;
  isSelf: boolean;
  isOwner: boolean;
  isActingHost: boolean;
  isAdmin: boolean;
  isOnline: boolean;
  deviceClass: DeviceRelayClass;
  directNeighborCount: number;
  relayLoadFlows: number;
  linkBadge: PeerLinkBadge;
  route: RoutingTableEntry | null;
}

export interface RoomTopologyEdgeView {
  key: string;
  fromId: MeshNodeId;
  toId: MeshNodeId;
  rttMs: number;
  transport: LinkTransportKind;
  bidirectional: boolean;
  onSelfSpt: boolean;
}

export interface RoomTopologyModel {
  snapshot: TopologyGraphSnapshot;
  nodes: readonly RoomTopologyNodeView[];
  edges: readonly RoomTopologyEdgeView[];
  linkBadges: Readonly<Record<string, PeerLinkBadge>>;
  summary: RoomTopologySummary;
}

export interface RoomTopologyBuildInput {
  members: readonly RoomMemberView[];
  selfPeerId: string;
  actingHostPeerId?: string | null;
  topologyOverride?: TopologyGraphSnapshot | null;
  meshLinks?: readonly MeshEdgeHint[];
  unreachablePeerIds?: readonly string[];
  nowMs?: number;
}

export interface NodeLayoutPoint { x: number; y: number; }

const SEAT_ROLE_LABELS: Readonly<Record<number, string>> = { 1: '重装', 3: '步兵', 4: '步兵', 6: '空中', 7: '哨兵' };

const BADGE_STYLES: Readonly<Record<PeerLinkBadgeTone, { color: string; bg: string; border: string }>> = {
  self: { color: '#34D399', bg: 'rgba(16, 185, 129, 0.16)', border: 'rgba(52, 211, 153, 0.48)' },
  lan: { color: '#34D399', bg: 'rgba(16, 185, 129, 0.14)', border: 'rgba(52, 211, 153, 0.44)' },
  ipv6: { color: '#22D3EE', bg: 'rgba(6, 182, 212, 0.16)', border: 'rgba(34, 211, 238, 0.48)' },
  ipv4: { color: '#38BDF8', bg: 'rgba(56, 189, 248, 0.15)', border: 'rgba(56, 189, 248, 0.45)' },
  multihop: { color: '#A5B4FC', bg: 'rgba(99, 102, 241, 0.20)', border: 'rgba(129, 140, 248, 0.56)' },
  relay: { color: '#FBBF24', bg: 'rgba(245, 158, 11, 0.16)', border: 'rgba(251, 191, 36, 0.50)' },
  offline: { color: '#FCA5A5', bg: 'rgba(230, 57, 70, 0.16)', border: 'rgba(230, 57, 70, 0.45)' },
};

export const TRANSPORT_STROKE_COLORS: Readonly<Record<LinkTransportKind | 'multihop', string>> = {
  lan: '#34D399', ipv6: '#22D3EE', 'ipv4-direct': '#38BDF8', multihop: '#818CF8', turn: '#F59E0B',
};

export function formatSeatBadge(robotId: number, role: number): SeatBadgeInfo {
  if (role !== 0 || robotId <= 0) return { short: '观战', full: '观众', color: '#7A92AD', team: 'spectator' };
  const isBlue = robotId >= 100;
  const num = isBlue ? robotId - 100 : robotId;
  const roleName = SEAT_ROLE_LABELS[num] ?? '战车';
  return isBlue
    ? { short: `蓝${num}`, full: `蓝 ${num} ${roleName}`, color: SM_THEME.blue, team: 'blue' }
    : { short: `红${num}`, full: `红 ${num} ${roleName}`, color: SM_THEME.red, team: 'red' };
}

export function mapConnectionPathToTransport(path: PeerConnectionPath): LinkTransportKind {
  if (path === 'lan-direct' || path === 'local-host') return 'lan';
  if (path === 'ipv6-direct') return 'ipv6';
  return path === 'ipv4-stun' ? 'ipv4-direct' : 'turn';
}

export function undirectedEdgeKey(a: MeshNodeId, b: MeshNodeId): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function formatDeviceClassLabel(deviceClass: DeviceRelayClass): string {
  return deviceClass === 'desktop' ? '桌面引擎' : deviceClass === 'mobile' ? '移动端' : '网页端';
}

const makeBadge = (tone: PeerLinkBadgeTone, label: string, rttMs: number | null, relayCount = 0): PeerLinkBadge =>
  ({ label, tone, rttMs, relayCount, ...BADGE_STYLES[tone] });

function formatPeerBadgeFromRoute(isOnline: boolean, isSelf: boolean, route?: RoutingTableEntry): PeerLinkBadge {
  if (isSelf) return makeBadge('self', '本机', 0);
  if (!isOnline) return makeBadge('offline', '离线', null);
  if (!route) return makeBadge('offline', '重连中', null);
  const rtt = Math.max(0, Math.round(route.estimatedRttMs));
  if (route.relayCount > 0) return makeBadge('multihop', route.pathLabel, rtt, route.relayCount);
  if (route.usesTurn || route.directTransport === 'turn') return makeBadge('relay', `中继 ${rtt}ms`, rtt);
  if (route.directTransport === 'lan') return makeBadge('lan', `直连·LAN ${rtt}ms`, rtt);
  if (route.directTransport === 'ipv6') return makeBadge('ipv6', `直连·IPv6 ${rtt}ms`, rtt);
  return makeBadge('ipv4', `直连·IPv4 ${rtt}ms`, rtt);
}

function inferDefaultMeshLinks(
  members: readonly RoomMemberView[],
  selfPeerId: string,
  unreachableSet: ReadonlySet<string>
): MeshEdgeHint[] {
  const online = members.filter((m) => m.isOnline && m.connectionPath !== 'connecting');
  if (online.length <= 1) return [];
  const links: MeshEdgeHint[] = [];
  const seen = new Set<string>();
  const addLink = (a: string, b: string, rttMs: number, transport: LinkTransportKind) => {
    if (a === b) return;
    const key = undirectedEdgeKey(a, b);
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ fromId: a, toId: b, rttMs: Math.max(1, Math.round(rttMs)), transport, lossTier: 0 });
  };

  const bridge =
    online.find((m) => m.peerId !== selfPeerId && !unreachableSet.has(m.peerId) && m.hasLocalEngine) ??
    online.find((m) => m.peerId !== selfPeerId && !unreachableSet.has(m.peerId) && m.connectionPath !== 'turn-relay') ??
    null;

  for (const m of online) {
    if (m.peerId === selfPeerId) continue;
    const tr = mapConnectionPathToTransport(m.connectionPath);
    const rtt = m.rttMs > 0 ? m.rttMs : tr === 'lan' ? 2 : tr === 'ipv6' ? 14 : tr === 'ipv4-direct' ? 24 : 62;
    if (unreachableSet.has(m.peerId)) {
      if (bridge && bridge.peerId !== m.peerId) {
        addLink(bridge.peerId, m.peerId, Math.max(8, Math.round(rtt * 0.65)), tr === 'turn' ? 'ipv4-direct' : tr);
      }
      continue;
    }
    addLink(selfPeerId, m.peerId, rtt, tr);
  }

  const anchor = online.find((m) => m.isActingHost || m.isOwner) ?? bridge;
  if (anchor && online.length >= 3) {
    for (const m of online) {
      if (m.peerId === anchor.peerId || m.peerId === selfPeerId) continue;
      addLink(anchor.peerId, m.peerId, m.rttMs > 0 ? Math.max(2, Math.round(m.rttMs * 0.9)) : 16, mapConnectionPathToTransport(m.connectionPath));
    }
  }
  return links;
}

function runLinkStateRouter(
  members: readonly RoomMemberView[],
  selfPeerId: string,
  links: readonly MeshEdgeHint[],
  nowMs: number
): TopologyGraphSnapshot {
  const selfMember = members.find((m) => m.peerId === selfPeerId);
  const router = new LinkStateRouter(selfPeerId, {
    deviceClass: selfMember?.hasLocalEngine ? 'desktop' : 'browser-pc',
    isDualStack: Boolean(selfMember?.hasLocalEngine || selfMember?.connectionPath === 'ipv6-direct'),
    nowMs,
    requireBidirectional: true,
  });

  for (const m of members) {
    const seat = formatSeatBadge(m.robotId, m.role);
    router.setDisplayName(m.peerId, m.role === 0 && m.robotId > 0 ? seat.short : m.displayName);
  }

  const adjByNode = new Map<string, LsaNeighborEntry[]>();
  const pushAdj = (from: string, to: string, rttMs: number, transport: LinkTransportKind, lossTier: LinkLossTier) => {
    const list = adjByNode.get(from) ?? [];
    list.push({ neighborId: to, neighborTag: computeNodeTag16(to), rttMs, transport, lossTier });
    adjByNode.set(from, list);
  };

  for (const edge of links) {
    if (edge.fromId === edge.toId) continue;
    const loss = edge.lossTier ?? 0;
    if (edge.fromId === selfPeerId) router.upsertDirectNeighbor(edge.toId, edge.rttMs, edge.transport, nowMs, loss);
    else if (edge.toId === selfPeerId) router.upsertDirectNeighbor(edge.fromId, edge.rttMs, edge.transport, nowMs, loss);
    pushAdj(edge.fromId, edge.toId, edge.rttMs, edge.transport, loss);
    pushAdj(edge.toId, edge.fromId, edge.rttMs, edge.transport, loss);
  }

  for (const m of members) {
    if (m.peerId === selfPeerId || !m.isOnline) continue;
    const lsa: LinkStateAdvertisement = {
      originId: m.peerId,
      originTag: computeNodeTag16(m.peerId),
      seq: 1,
      deviceClass: m.hasLocalEngine ? 'desktop' : 'browser-pc',
      activeRelayFlows: 0,
      isDualStack: Boolean(m.hasLocalEngine || m.connectionPath === 'ipv6-direct' || m.connectionPath === 'lan-direct'),
      isBackgroundTab: false,
      urgent: false,
      lsaTtl: 6,
      timestampMs: nowMs,
      neighbors: adjByNode.get(m.peerId) ?? [],
    };
    router.ingestLsa(lsa, nowMs);
  }
  return router.getTopologySnapshot();
}

export function buildRoomTopologyModel(input: RoomTopologyBuildInput): RoomTopologyModel {
  const { members, selfPeerId, actingHostPeerId, topologyOverride, meshLinks, unreachablePeerIds, nowMs = 1000 } = input;
  const snapshot = topologyOverride ?? runLinkStateRouter(
    members, selfPeerId, meshLinks ?? inferDefaultMeshLinks(members, selfPeerId, new Set(unreachablePeerIds)), nowMs,
  );

  const memberById = new Map(members.map((m) => [m.peerId, m]));
  const snapNodeById = new Map(snapshot.nodes.map((n) => [n.nodeId, n]));
  // LSAs can outlive a reconnect. Show the roster plus hops on its active routes.
  const visibleIds = new Set(memberById.keys());
  visibleIds.add(snapshot.selfId);
  const relayLoadByNode = new Map<string, number>();
  for (const route of snapshot.routes.values()) {
    if (!memberById.get(route.targetId)?.isOnline) continue;
    for (let i = 1; i < route.path.length - 1; i++) {
      visibleIds.add(route.path[i]);
      relayLoadByNode.set(route.path[i], (relayLoadByNode.get(route.path[i]) ?? 0) + 1);
    }
  }

  const neighborCountByNode = new Map<string, Set<string>>();
  const dedupEdges = new Map<string, RoomTopologyEdgeView>();
  for (const e of snapshot.edges) {
    if (!visibleIds.has(e.fromId) || !visibleIds.has(e.toId)) continue;
    const nbrs = neighborCountByNode.get(e.fromId) ?? new Set<string>();
    nbrs.add(e.toId);
    neighborCountByNode.set(e.fromId, nbrs);
    const key = undirectedEdgeKey(e.fromId, e.toId);
    const prev = dedupEdges.get(key);
    dedupEdges.set(key, prev
      ? { ...prev, rttMs: Math.max(prev.rttMs, Math.round(e.rttMs)), bidirectional: prev.bidirectional || e.bidirectional, onSelfSpt: prev.onSelfSpt || e.onSelfSpt }
      : { key, fromId: e.fromId, toId: e.toId, rttMs: Math.max(0, Math.round(e.rttMs)), transport: e.transport, bidirectional: e.bidirectional, onSelfSpt: e.onSelfSpt });
  }

  const linkBadges: Record<string, PeerLinkBadge> = {};
  const nodes: RoomTopologyNodeView[] = [];
  let directCount = 0, multiHopCount = 0, relayCount = 0, unreachableCount = 0;
  const rtts: number[] = [];

  for (const peerId of visibleIds) {
    const snapNode = snapNodeById.get(peerId);
    const member = memberById.get(peerId);
    const isSelf = peerId === snapshot.selfId;
    const isOnline = member?.isOnline ?? true;
    const isActingHost = !!member && isTemporaryRoomHost(member, actingHostPeerId);
    const route = snapshot.routes.get(peerId);
    const badge = formatPeerBadgeFromRoute(isOnline, isSelf, route);
    linkBadges[peerId] = badge;

    if (!isSelf && member?.isOnline) {
      if (!route) unreachableCount++;
      else {
        rtts.push(route.estimatedRttMs);
        if (route.relayCount > 0) multiHopCount++;
        else if (route.usesTurn || route.directTransport === 'turn') relayCount++;
        else directCount++;
      }
    }

    const roleLabel = member
      ? isActingHost ? '代理房主' : member.isOwner ? '房主' : member.isAdmin ? '管理员' : '成员'
      : isSelf ? '本机' : '中继';
    nodes.push({
      nodeId: peerId,
      displayName: member?.displayName ?? snapNode?.displayName ?? peerId,
      seat: member ? formatSeatBadge(member.robotId, member.role) : { ...formatSeatBadge(0, 1), short: roleLabel, full: roleLabel },
      roleLabel,
      isSelf, isOwner: !!member?.isOwner && !isActingHost, isActingHost, isAdmin: !!member?.isAdmin, isOnline,
      deviceClass: snapNode?.deviceClass ?? (member?.hasLocalEngine ? 'desktop' : 'browser-pc'),
      directNeighborCount: neighborCountByNode.get(peerId)?.size ?? 0,
      relayLoadFlows: Math.max(snapNode?.activeRelayFlows ?? 0, relayLoadByNode.get(peerId) ?? 0),
      linkBadge: badge,
      route: route ?? null,
    });
  }

  const onlineNodes = nodes.filter((n) => n.isOnline).length;
  const avgRttMs = rtts.length > 0 ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null;
  let modeLabel = '全直连组网';
  if (onlineNodes <= 1) modeLabel = '本机';
  else if (unreachableCount > 0) modeLabel = '部分受限';
  else if (multiHopCount > 0) modeLabel = '多跳混合组网';
  else if (relayCount > 0) modeLabel = directCount > 0 ? '混合组网' : '中继回退';

  return {
    snapshot,
    nodes,
    edges: Array.from(dedupEdges.values()),
    linkBadges,
    summary: { totalNodes: nodes.length, onlineNodes, directCount, multiHopCount, relayCount, unreachableCount, avgRttMs, modeLabel },
  };
}

export interface EdgeLabelPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  path: string;
}

export function computeTopologyLayout(
  nodes: readonly RoomTopologyNodeView[],
  width: number,
  height: number
): Map<MeshNodeId, NodeLayoutPoint> {
  const pos = new Map<MeshNodeId, NodeLayoutPoint>();
  const cx = width / 2, cy = height / 2;
  if (nodes.length === 0) return pos;
  if (nodes.length === 1) { pos.set(nodes[0].nodeId, { x: cx, y: cy }); return pos; }

  const selfNode = nodes.find((n) => n.isSelf) ?? nodes[0];
  const rank = (n: RoomTopologyNodeView) => (n.isOwner || n.isActingHost ? 0 : n.isAdmin ? 1 : 2);
  const others = nodes.filter((n) => n.nodeId !== selfNode.nodeId).sort((a, b) => rank(a) - rank(b) || a.nodeId.localeCompare(b.nodeId));

  // 2-node layout: place horizontally symmetric so the connecting edge and its label have clean clearance.
  if (others.length === 1) {
    const dx = Math.max(84, Math.min(width * 0.28, 170));
    pos.set(selfNode.nodeId, { x: cx - dx, y: cy });
    pos.set(others[0].nodeId, { x: cx + dx, y: cy });
    return pos;
  }

  pos.set(selfNode.nodeId, { x: cx, y: cy });
  const rx = Math.max(96, Math.min(width * 0.36, 230));
  const ry = Math.min(height * 0.34, cy - 43, 155);
  const step = (Math.PI * 2) / others.length;
  others.forEach((node, idx) => {
    const angle = -Math.PI / 2 + idx * step;
    pos.set(node.nodeId, { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry });
  });
  return pos;
}

interface Box2D { x: number; y: number; w: number; h: number; }

function boxOverlapArea(a: Box2D, b: Box2D, pad = 0): number {
  const ox = Math.min(a.x + a.w + pad, b.x + b.w) - Math.max(a.x - pad, b.x);
  const oy = Math.min(a.y + a.h + pad, b.y + b.h) - Math.max(a.y - pad, b.y);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Use the same curve for the SVG link and its label so a link between opposite
 * peers clears the local node and stays identifiable beside both radial links.
 */
export function computeEdgeLabelPositions(
  edges: ReadonlyArray<{ key: string; fromId: MeshNodeId; toId: MeshNodeId; labelWidth: number }>,
  layout: ReadonlyMap<MeshNodeId, NodeLayoutPoint>,
  canvasW: number,
  canvasH: number,
  labelHeight = 17,
): Map<string, EdgeLabelPlacement> {
  const placements = new Map<string, EdgeLabelPlacement>();
  const placedBoxes: Box2D[] = [];
  // Include the owner star and the 12-character nameplate below the ring.
  const nodeBoxes: Box2D[] = Array.from(layout.values(), (pt) => ({
    x: pt.x - 65,
    y: pt.y - 36,
    w: 130,
    h: 76,
  }));
  const cx = canvasW / 2;
  const cy = canvasH / 2;
  const tCandidates = [0.5, 0.36, 0.64, 0.27, 0.73, 0.43, 0.57, 0.21, 0.79];

  for (const edge of edges) {
    const a = layout.get(edge.fromId);
    const b = layout.get(edge.toId);
    if (!a || !b) continue;
    const w = edge.labelWidth;
    const h = labelHeight;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    let nx = -dy / len;
    let ny = dx / len;

    // Orient normal consistently: upward for near-horizontal edges, outward from center for chords.
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const distCenter = Math.hypot(mx - cx, my - cy);
    if (distCenter > 10 && Math.abs(dx) < 1 && Math.abs(mx - cx) < 1) {
      // Stack vertical spoke labels on the side opposite the bypass.
      nx = -1;
      ny = 0;
    } else if (distCenter > 10) {
      if ((mx - cx) * nx + (my - cy) * ny < 0) { nx = -nx; ny = -ny; }
    } else if (ny > 1e-3 || (Math.abs(ny) < 1e-3 && nx < 0)) {
      nx = -nx; ny = -ny;
    }

    // Only layouts with a central peer need a detour. At t=0.5 the quadratic
    // reaches half of the control point's offset from the straight chord.
    const bend = layout.size > 2 && distCenter < 1
      ? Math.min(120, Math.hypot(canvasW * nx, canvasH * ny) * 0.24)
      : 0;
    const path = bend
      ? `M ${a.x} ${a.y} Q ${mx + 2 * bend * nx} ${my + 2 * bend * ny} ${b.x} ${b.y}`
      : `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
    const clearance = (Math.abs(nx) * w + Math.abs(ny) * h) / 2 + 5;
    const besideNode = w / 2 + 70;
    const perpCandidates = [clearance, -clearance, 24, -24, 0, 35, -35, besideNode, -besideNode];
    let best: { x: number; y: number; box: Box2D; penalty: number } | null = null;
    outer: for (const t of tCandidates) {
      const offset = 4 * t * (1 - t) * bend;
      for (const perp of perpCandidates) {
        const rawX = a.x + dx * t + nx * (offset + perp);
        const rawY = a.y + dy * t + ny * (offset + perp);
        const x = Math.max(w / 2 + 4, Math.min(canvasW - w / 2 - 4, rawX));
        const y = Math.max(h / 2 + 4, Math.min(canvasH - h / 2 - 4, rawY));
        const box: Box2D = { x: x - w / 2, y: y - h / 2, w, h };

        let overlap = 0;
        for (const nb of nodeBoxes) overlap += boxOverlapArea(box, nb, 3) * 4;
        for (const pb of placedBoxes) overlap += boxOverlapArea(box, pb, 4) * 3;
        const deviation = Math.abs(t - 0.5) * 40 + Math.abs(perp - clearance) * 0.4;
        const penalty = overlap + deviation;

        if (!best || overlap === 0 || penalty < best.penalty) best = { x, y, box, penalty };
        if (overlap === 0) break outer;
      }
    }

    const chosen = best!;
    placedBoxes.push(chosen.box);
    placements.set(edge.key, { x: chosen.x, y: chosen.y, width: w, height: h, path });
  }
  return placements;
}

export function getHighlightedRouteElements(
  snapshot: TopologyGraphSnapshot,
  focusPeerId: string | null
): { edgeKeys: Set<string>; nodeIds: Set<string> } {
  const edgeKeys = new Set<string>(), nodeIds = new Set<string>();
  if (!focusPeerId) return { edgeKeys, nodeIds };
  nodeIds.add(focusPeerId);
  if (focusPeerId === snapshot.selfId) return { edgeKeys, nodeIds };
  const route = snapshot.routes.get(focusPeerId);
  if (!route) return { edgeKeys, nodeIds };
  for (let i = 0; i < route.path.length; i++) {
    nodeIds.add(route.path[i]);
    if (i < route.path.length - 1) edgeKeys.add(undirectedEdgeKey(route.path[i], route.path[i + 1]));
  }
  return { edgeKeys, nodeIds };
}

/**
 * Resolves the local user's `RoomMemberView` from a room member list without ever falsely
 * falling back to another player (e.g. Host) when multiplayer identity hasn't matched yet.
 */
export function resolveSelfRoomMember(
  members: readonly RoomMemberView[],
  options: {
    localPublicPlayerId?: string | null;
    activeMpSelfPeerId?: string | null;
    fallbackFirstWhenSingle?: boolean;
  } = {},
): RoomMemberView | undefined {
  if (members.length === 0) return undefined;
  const { localPublicPlayerId, activeMpSelfPeerId, fallbackFirstWhenSingle = false } = options;
  if (localPublicPlayerId) {
    const byPub = members.find((m) => m.publicPlayerId === localPublicPlayerId);
    if (byPub) return byPub;
  }
  if (activeMpSelfPeerId && activeMpSelfPeerId !== 'local') {
    const byPeer = members.find((m) => m.peerId === activeMpSelfPeerId);
    if (byPeer) return byPeer;
  }
  const byLocalSelf = members.find((m) => m.peerId === 'local-self');
  if (byLocalSelf) return byLocalSelf;
  return fallbackFirstWhenSingle && members.length === 1 ? members[0] : undefined;
}

export function resolveActingHostPeerId(
  members: readonly RoomMemberView[],
  hostMigration?: HostMigrationSnapshot | null,
): string | null {
  if (hostMigration?.actingHostPeerId) return hostMigration.actingHostPeerId;
  return members.find((m) => m.isActingHost)?.peerId ?? null;
}

export interface HoverPeerLinkDisplay {
  /** Human-readable Chinese link relation label (zero internal English enum keys). */
  relationLabel: string;
  tone: PeerLinkBadgeTone;
  color: string;
  bg: string;
  border: string;
  /** Formatted RTT text to self: `<1 ms`, `12 ms`, or `--`. */
  rttText: string;
  /** Numeric RTT in ms when available (0 for self, null when unavailable). */
  rttMs: number | null;
  rttColor: string;
}

const CONNECTING_STYLE = {
  color: '#F4A261',
  bg: 'rgba(244, 162, 97, 0.14)',
  border: 'rgba(244, 162, 97, 0.44)',
} as const;

function formatHoverRttValue(rttMs: number | null, isSelf: boolean): { text: string; color: string } {
  if (isSelf) return { text: '<1 ms', color: '#34D399' };
  if (rttMs === null || !Number.isFinite(rttMs) || rttMs < 0) {
    return { text: '--', color: '#8B9AAC' };
  }
  const text = rttMs < 1 ? '<1 ms' : `${Math.round(rttMs)} ms`;
  const color = rttMs >= 150 ? '#FF6B77' : rttMs >= 80 ? '#F4A261' : '#36D97C';
  return { text, color };
}

function formatMultiHopRelationLabel(badge: PeerLinkBadge): string {
  const hopDetail = badge.label.replace(/\s+\d+\s*ms$/i, '').trim();
  if (hopDetail.startsWith('经[')) {
    return `多跳中继 · ${hopDetail}`;
  }
  return badge.relayCount > 0 ? `多跳中继 (${badge.relayCount}跳)` : '多跳中继';
}

/**
 * Single source of truth converting topology `PeerLinkBadge` / `PeerConnectionPath` into
 * human-readable Chinese connection relation & RTT display for the scoreboard hover card.
 * Guarantees 1:1 parity with `HudRoomPanel` / `MeshTopologyWindow` and ZERO internal enum names.
 */
export function resolveHoverMemberLinkInfo(input: {
  isSelf?: boolean;
  isOnline?: boolean;
  connectionPath?: PeerConnectionPath;
  rttMs?: number;
  linkBadge?: PeerLinkBadge;
}): HoverPeerLinkDisplay {
  const isSelf = Boolean(input.isSelf || input.linkBadge?.tone === 'self');
  if (isSelf) {
    const rtt = formatHoverRttValue(0, true);
    return {
      relationLabel: '本机',
      tone: 'self',
      ...BADGE_STYLES.self,
      rttText: rtt.text,
      rttMs: 0,
      rttColor: rtt.color,
    };
  }

  if (input.isOnline === false) {
    const rtt = formatHoverRttValue(null, false);
    return {
      relationLabel: '离线',
      tone: 'offline',
      ...BADGE_STYLES.offline,
      rttText: rtt.text,
      rttMs: null,
      rttColor: rtt.color,
    };
  }

  const measuredRtt =
    typeof input.rttMs === 'number' && Number.isFinite(input.rttMs) && input.rttMs >= 0
      ? input.rttMs
      : null;

  const badge = input.linkBadge;
  if (badge) {
    if (badge.tone === 'offline') {
      const isConnecting = input.connectionPath === 'connecting';
      const rtt = formatHoverRttValue(null, false);
      return {
        relationLabel: isConnecting ? '连接中' : '未直连',
        tone: 'offline',
        ...(isConnecting ? CONNECTING_STYLE : BADGE_STYLES.offline),
        rttText: rtt.text,
        rttMs: null,
        rttColor: rtt.color,
      };
    }

    const effectiveRtt =
      badge.tone === 'multihop'
        ? (badge.rttMs ?? measuredRtt)
        : (measuredRtt ?? badge.rttMs);
    const rtt = formatHoverRttValue(effectiveRtt, false);
    const relationLabel =
      badge.tone === 'lan'
        ? '局域网直连'
        : badge.tone === 'ipv6'
          ? 'IPv6 直连'
          : badge.tone === 'ipv4'
            ? 'P2P 直连'
            : badge.tone === 'relay'
              ? 'TURN 中继'
              : formatMultiHopRelationLabel(badge);

    return {
      relationLabel,
      tone: badge.tone,
      color: badge.color,
      bg: badge.bg,
      border: badge.border,
      rttText: rtt.text,
      rttMs: effectiveRtt,
      rttColor: rtt.color,
    };
  }

  // Fallback when caller provides `connectionPath` directly without a precomputed `PeerLinkBadge`
  const path = input.connectionPath;
  if (!path || path === 'connecting') {
    const isConnecting = path === 'connecting';
    const rtt = formatHoverRttValue(null, false);
    return {
      relationLabel: isConnecting ? '连接中' : '未直连',
      tone: 'offline',
      ...(isConnecting ? CONNECTING_STYLE : BADGE_STYLES.offline),
      rttText: rtt.text,
      rttMs: null,
      rttColor: rtt.color,
    };
  }

  const transport = mapConnectionPathToTransport(path);
  const tone: PeerLinkBadgeTone =
    transport === 'lan'
      ? 'lan'
      : transport === 'ipv6'
        ? 'ipv6'
        : transport === 'ipv4-direct'
          ? 'ipv4'
          : 'relay';
  const relationLabel =
    tone === 'lan'
      ? '局域网直连'
      : tone === 'ipv6'
        ? 'IPv6 直连'
        : tone === 'ipv4'
          ? 'P2P 直连'
          : 'TURN 中继';
  const rtt = formatHoverRttValue(measuredRtt, false);
  return {
    relationLabel,
    tone,
    ...BADGE_STYLES[tone],
    rttText: rtt.text,
    rttMs: measuredRtt,
    rttColor: rtt.color,
  };
}

export interface BuildHudMembersByRobotIdInput {
  members: readonly RoomMemberView[];
  localPublicPlayerId?: string | null;
  activeMpSelfPeerId?: string | null;
  hostMigration?: HostMigrationSnapshot | null;
  topologyOverride?: TopologyGraphSnapshot | null;
  meshLinks?: readonly MeshEdgeHint[];
}

/**
 * Builds the `Map<robotId, ArenaHudMemberInfo>` for `TopScoreboardBar` using the EXACT same
 * `buildRoomTopologyModel` / `LinkStateRouter` source of truth as `HudRoomPanel` and `MeshTopologyWindow`.
 */
export function buildHudMembersByRobotId(
  input: BuildHudMembersByRobotIdInput,
): Map<number, ArenaHudMemberInfo> {
  const map = new Map<number, ArenaHudMemberInfo>();
  const { members, localPublicPlayerId, activeMpSelfPeerId, hostMigration, topologyOverride, meshLinks } = input;
  if (members.length === 0) return map;

  const selfMember = resolveSelfRoomMember(members, {
    localPublicPlayerId,
    activeMpSelfPeerId,
  });
  const selfPeerId = selfMember?.peerId ?? activeMpSelfPeerId ?? 'local-self';
  const actingHostPeerId = resolveActingHostPeerId(members, hostMigration);
  const localHost = Boolean(selfMember?.isOnline && selfMember.isVerifiedIdentity &&
    (actingHostPeerId ? selfPeerId === actingHostPeerId : selfMember.isOwner));
  const effectiveTopologyOverride =
    topologyOverride && topologyOverride.selfId === selfPeerId && topologyOverride.nodes.length > 1
      ? topologyOverride
      : null;

  const topologyModel = buildRoomTopologyModel({
    members,
    selfPeerId,
    actingHostPeerId,
    topologyOverride: effectiveTopologyOverride,
    meshLinks,
    unreachablePeerIds: hostMigration?.unreachablePeerIds,
  });

  for (const m of members) {
    if (m.role !== 0 || m.robotId <= 0) continue;
    const existing = map.get(m.robotId);
    if (existing && existing.isOnline && !m.isOnline) continue;

    const isSelf =
      m.peerId === selfPeerId ||
      Boolean(localPublicPlayerId && m.publicPlayerId === localPublicPlayerId);
    const isActingHost = isTemporaryRoomHost(m, actingHostPeerId);
    const linkBadge = topologyModel.linkBadges[m.peerId];
    const hasMeasuredRtt = Number.isFinite(m.rttMs) && m.rttMs >= 0;
    const resolvedRttMs = isSelf
      ? 0
      : !m.isOnline || linkBadge?.tone === 'offline'
        ? undefined
        : linkBadge?.tone === 'multihop' && linkBadge.rttMs !== null
          ? linkBadge.rttMs
          : hasMeasuredRtt
            ? m.rttMs
            : effectiveTopologyOverride && linkBadge && linkBadge.rttMs !== null
              ? linkBadge.rttMs
              : undefined;

    map.set(m.robotId, {
      robotId: m.robotId,
      peerId: m.peerId,
      publicPlayerId: m.publicPlayerId,
      displayName: m.displayName,
      isOnline: m.isOnline,
      isOwner: m.isOwner && !isActingHost,
      canTransferHost: localHost && !isSelf && canReceiveHostTransfer(m, selfPeerId),
      isActingHost,
      isHost: Boolean(m.isOwner || m.isActingHost || actingHostPeerId === m.peerId),
      isAdmin: Boolean(m.isAdmin),
      isSelf,
      connectionPath: m.connectionPath,
      rttMs: resolvedRttMs,
      linkBadge,
    });
  }

  return map;
}
