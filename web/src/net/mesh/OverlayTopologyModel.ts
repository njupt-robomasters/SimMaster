export type MeshNodeId = string;
export type LinkTransportKind = 'lan' | 'ipv6' | 'ipv4-direct' | 'turn';
export type DeviceRelayClass = 'desktop' | 'browser-pc' | 'mobile';
export type LinkLossTier = 0 | 1 | 2 | 3;
export type MeshNodeRole = 'host' | 'admin' | 'player' | 'spectator';

export const MESH_NODE_ROLES: readonly MeshNodeRole[] = ['host', 'admin', 'player', 'spectator'];
export const DEFAULT_MESH_NODE_ROLE: MeshNodeRole = 'player';
export const DEFAULT_INITIAL_NODE_CAPACITY = 16;

/**
 * @deprecated Core Mesh scales dynamically with no fixed 16/32 node cap.
 * Retained as Infinity for backward compatibility with legacy imports.
 */
export const MAX_MESH_NODES = Number.POSITIVE_INFINITY;
/** Wire limit of the uint8 neighbor-count field in compact SMO1 binary LSAs. */
export const MAX_LSA_NEIGHBORS = 255;
export const MAX_FORWARD_TTL = 4;
export const DEFAULT_NEIGHBOR_TIMEOUT_MS = 1500;
export const DEFAULT_LSA_EXPIRE_MS = 6500;

export const LSA_MAGIC = [0x53, 0x4d, 0x4f, 0x31] as const; // "SMO1"
export const LSA_FRAME_TYPE = 0x2;
export const LSA_HEADER_BYTES = 12;
export const LSA_NEIGHBOR_ENTRY_BYTES = 4;
const UNKNOWN_RTT_RAW = 4095;

export interface DirectNeighborLink {
  neighborId: MeshNodeId;
  rttMs: number;
  transport: LinkTransportKind;
  lastSeenMs: number;
  lossTier: LinkLossTier;
}

export interface LsaNeighborEntry {
  neighborId: MeshNodeId;
  neighborTag: number;
  rttMs: number;
  transport: LinkTransportKind;
  lossTier: LinkLossTier;
}

export interface LinkStateAdvertisement {
  originId: MeshNodeId;
  originTag: number;
  seq: number;
  /** Optional for legacy callers; defaults to `'player'` when omitted. */
  role?: MeshNodeRole;
  deviceClass: DeviceRelayClass;
  activeRelayFlows: number;
  isDualStack: boolean;
  isBackgroundTab: boolean;
  urgent: boolean;
  lsaTtl: number;
  timestampMs: number;
  neighbors: readonly LsaNeighborEntry[];
}

export interface RoutingTableEntry {
  targetId: MeshNodeId;
  nextHopId: MeshNodeId;
  path: readonly MeshNodeId[];
  hops: number;
  relayCount: number;
  estimatedRttMs: number;
  totalCostMs: number;
  directTransport: LinkTransportKind | null;
  usesTurn: boolean;
  pathLabel: string;
}

export interface ForwardPacketHeader {
  ttl: number;
  originId: MeshNodeId;
  targetId: MeshNodeId;
  packetId: number;
  channel?: 0 | 1 | 2 | 3;
  hops?: number;
}

export type ForwardDropReason =
  | 'ttl-expired'
  | 'invalid-ttl'
  | 'duplicate'
  | 'no-route'
  | 'split-horizon-loop'
  | 'spectator-relay-forbidden';

export type ForwardDecision =
  | { action: 'deliver'; header: ForwardPacketHeader }
  | { action: 'forward'; nextHopId: MeshNodeId; outHeader: ForwardPacketHeader; rawPassthrough: true; retransmit: false }
  | { action: 'drop'; reason: ForwardDropReason };

export interface TopologySnapshotNode {
  nodeId: MeshNodeId;
  nodeTag: number;
  displayName: string;
  role: MeshNodeRole;
  canRelayCoreTraffic: boolean;
  deviceClass: DeviceRelayClass;
  activeRelayFlows: number;
  isDualStack: boolean;
  isBackgroundTab: boolean;
  lsaSeq: number;
  lastSeenMs: number;
  isSelf: boolean;
}

export interface TopologySnapshotEdge {
  fromId: MeshNodeId;
  toId: MeshNodeId;
  rttMs: number;
  transport: LinkTransportKind;
  lossTier: LinkLossTier;
  bidirectional: boolean;
  onSelfSpt: boolean;
}

export interface TopologyGraphSnapshot {
  selfId: MeshNodeId;
  revision: number;
  computedAtMs: number;
  nodes: readonly TopologySnapshotNode[];
  edges: readonly TopologySnapshotEdge[];
  routes: ReadonlyMap<MeshNodeId, RoutingTableEntry>;
  peerLabels: Readonly<Record<MeshNodeId, string>>;
  unreachableIds: readonly MeshNodeId[];
}

export interface RouterCostWeights {
  hopPenaltyMs: number;
  turnPenaltyMs: number;
  ipv4DirectPenaltyMs: number;
  devicePenaltyMs: Readonly<Record<DeviceRelayClass, number>>;
  backgroundTabPenaltyMs: number;
  dualStackBonusMs: number;
  relayLoadPerFlowMs: number;
  relayLoadKneeFlows: number;
  relayLoadQuadScaleMs: number;
  lossTierPenaltyMs: readonly [number, number, number, number];
}

export interface LinkStateRouterOptions {
  /** Trust/role tier of this node; defaults to `'player'` for backward compatibility. */
  role?: MeshNodeRole;
  deviceClass?: DeviceRelayClass;
  isDualStack?: boolean;
  isBackgroundTab?: boolean;
  nowMs?: number;
  /** Optional upper bound on LSDB nodes; omitted or non-finite means unbounded dynamic scaling. */
  maxNodes?: number;
  /** Optional initial typed-array buffer capacity (grows dynamically as needed). */
  initialCapacity?: number;
  maxTtl?: number;
  neighborTimeoutMs?: number;
  lsaExpireMs?: number;
  requireBidirectional?: boolean;
  dedupCacheSize?: number;
  weights?: Partial<RouterCostWeights>;
  displayNames?: Readonly<Record<MeshNodeId, string>>;
}

export interface LsaIngestResult {
  accepted: boolean;
  reason: 'accepted' | 'self' | 'stale-or-duplicate' | 'capacity-full' | 'invalid-binary';
  shouldFlood: boolean;
  routeTableChanged: boolean;
}

export interface SweepTimeoutResult {
  timedOutNeighbors: MeshNodeId[];
  expiredLsaOrigins: MeshNodeId[];
  updatedLocalLsa: LinkStateAdvertisement | null;
}

export interface RouterForwardStats {
  delivered: number;
  forwarded: number;
  droppedTtlExpired: number;
  droppedDuplicate: number;
  droppedNoRoute: number;
  droppedSplitHorizon: number;
  droppedRoleForbidden: number;
}

export const DEFAULT_ROUTER_WEIGHTS: Readonly<RouterCostWeights> = Object.freeze({
  hopPenaltyMs: 5,
  turnPenaltyMs: 200,
  ipv4DirectPenaltyMs: 2,
  devicePenaltyMs: Object.freeze({ desktop: 0, 'browser-pc': 10, mobile: 150 }),
  backgroundTabPenaltyMs: 150,
  dualStackBonusMs: 2,
  relayLoadPerFlowMs: 12,
  relayLoadKneeFlows: 4,
  relayLoadQuadScaleMs: 15,
  lossTierPenaltyMs: [0, 15, 60, 250] as const,
});

export const TRANSPORT_KINDS: readonly LinkTransportKind[] = ['lan', 'ipv6', 'ipv4-direct', 'turn'];
const TRANSPORT_TO_CODE: Readonly<Record<LinkTransportKind, number>> = { lan: 0, ipv6: 1, 'ipv4-direct': 2, turn: 3 };
const DEVICE_CLASSES: readonly DeviceRelayClass[] = ['desktop', 'browser-pc', 'mobile'];
const DEVICE_TO_CODE: Readonly<Record<DeviceRelayClass, number>> = { desktop: 0, 'browser-pc': 1, mobile: 2 };

// Code 0 = 'player' so legacy SMO1 binary frames (with bits 5..6 = 0) default safely to 'player'.
const CODE_TO_ROLE: readonly MeshNodeRole[] = ['player', 'host', 'admin', 'spectator'];
const ROLE_TO_CODE: Readonly<Record<MeshNodeRole, number>> = { player: 0, host: 1, admin: 2, spectator: 3 };

/** Returns true iff the role belongs to the Trusted Core Mesh (`host | admin | player`). */
export function isTrustedCoreRole(role?: MeshNodeRole): boolean {
  return (role ?? DEFAULT_MESH_NODE_ROLE) !== 'spectator';
}

/**
 * Only Trusted Core Mesh roles (`host`, `admin`, `player`) may act as intermediate multi-hop
 * relays for Core Mesh traffic. Regular `spectator` nodes are strictly excluded.
 */
export function canRelayCoreTraffic(role?: MeshNodeRole): boolean {
  return isTrustedCoreRole(role);
}

/** Returns true iff the role is permitted to anchor the outer read-only spectator tree (`host | admin`). */
export function isSpectatorAnchorRole(role?: MeshNodeRole): boolean {
  return role === 'host' || role === 'admin';
}

/** Deterministic 16-bit FNV-1a node tag excluding 0x0000 and 0xFFFF. */
export function computeNodeTag16(nodeId: MeshNodeId, salt = 0): number {
  let hash = (0x811c9dc5 ^ salt) >>> 0;
  for (let i = 0; i < nodeId.length; i++) {
    hash = Math.imul(hash ^ nodeId.charCodeAt(i), 0x01000193) >>> 0;
  }
  const tag = ((hash >>> 16) ^ (hash & 0xffff)) & 0xffff;
  return tag === 0 || tag === 0xffff ? tag ^ 0x5a5a : tag;
}

/** RFC 1982 16-bit serial comparison: true iff `incoming` is strictly newer than `current`. */
export function isNewerSeq16(incoming: number, current: number): boolean {
  const diff = ((incoming & 0xffff) - (current & 0xffff) + 0x10000) & 0xffff;
  return diff > 0 && diff < 0x8000;
}

export function worseTransport(a: LinkTransportKind, b: LinkTransportKind): LinkTransportKind {
  return TRANSPORT_TO_CODE[a] >= TRANSPORT_TO_CODE[b] ? a : b;
}

export function computeLinkCostMs(
  rttMs: number,
  transport: LinkTransportKind,
  lossTier: LinkLossTier,
  w: RouterCostWeights
): number {
  const baseRtt = Number.isFinite(rttMs) && rttMs >= 0 ? rttMs : 80;
  const transportPen =
    transport === 'turn' ? w.turnPenaltyMs : transport === 'ipv4-direct' ? w.ipv4DirectPenaltyMs : 0;
  return baseRtt + transportPen + w.lossTierPenaltyMs[lossTier];
}

export function computeTransitPenaltyMs(
  lsa: Pick<LinkStateAdvertisement, 'deviceClass' | 'activeRelayFlows' | 'isDualStack' | 'isBackgroundTab'>,
  w: RouterCostWeights
): number {
  let pen = w.hopPenaltyMs + w.devicePenaltyMs[lsa.deviceClass];
  if (lsa.isBackgroundTab) pen += w.backgroundTabPenaltyMs;
  if (lsa.isDualStack && lsa.deviceClass !== 'mobile' && !lsa.isBackgroundTab) {
    pen = Math.max(1, pen - w.dualStackBonusMs);
  }
  const flows = Math.max(0, lsa.activeRelayFlows);
  if (flows <= w.relayLoadKneeFlows) return pen + flows * w.relayLoadPerFlowMs;
  const extra = flows - w.relayLoadKneeFlows;
  return pen + w.relayLoadKneeFlows * w.relayLoadPerFlowMs + extra * extra * w.relayLoadQuadScaleMs;
}

/** Packs an LSA into compact binary (`12 + 4 * N` bytes; up to 255 neighbors, role packed in flag bits 5..6). */
export function packLsaBinary(lsa: LinkStateAdvertisement): Uint8Array {
  const count = Math.min(lsa.neighbors.length, MAX_LSA_NEIGHBORS);
  const out = new Uint8Array(LSA_HEADER_BYTES + count * LSA_NEIGHBOR_ENTRY_BYTES);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const roleCode = ROLE_TO_CODE[lsa.role ?? DEFAULT_MESH_NODE_ROLE] ?? 0;

  out.set(LSA_MAGIC, 0);
  out[4] = (LSA_FRAME_TYPE << 4) | (Math.min(15, Math.max(0, lsa.lsaTtl)) & 0x0f);
  out[5] =
    (DEVICE_TO_CODE[lsa.deviceClass] & 0x03) |
    (lsa.isDualStack ? 0x04 : 0) |
    (lsa.isBackgroundTab ? 0x08 : 0) |
    (lsa.urgent ? 0x10 : 0) |
    ((roleCode & 0x03) << 5);
  view.setUint16(6, lsa.originTag & 0xffff, true);
  view.setUint16(8, lsa.seq & 0xffff, true);
  out[10] = Math.min(255, Math.max(0, Math.round(lsa.activeRelayFlows)));
  out[11] = count;

  for (let i = 0; i < count; i++) {
    const n = lsa.neighbors[i];
    const off = LSA_HEADER_BYTES + i * LSA_NEIGHBOR_ENTRY_BYTES;
    view.setUint16(off, n.neighborTag & 0xffff, true);
    const rttRaw =
      Number.isFinite(n.rttMs) && n.rttMs >= 0 ? Math.min(UNKNOWN_RTT_RAW - 1, Math.round(n.rttMs)) : UNKNOWN_RTT_RAW;
    const packed = (rttRaw & 0x0fff) | ((TRANSPORT_TO_CODE[n.transport] & 0x03) << 12) | ((n.lossTier & 0x03) << 14);
    view.setUint16(off + 2, packed, true);
  }
  return out;
}

/** Unpacks compact binary LSA using an optional tag-to-nodeId directory. */
export function unpackLsaBinary(
  bytes: Uint8Array,
  tagLookup?: ReadonlyMap<number, MeshNodeId>,
  timestampMs = 0
): LinkStateAdvertisement | null {
  if (bytes.byteLength < LSA_HEADER_BYTES) return null;
  for (let i = 0; i < 4; i++) if (bytes[i] !== LSA_MAGIC[i]) return null;
  if ((bytes[4] >>> 4) !== LSA_FRAME_TYPE) return null;

  const count = bytes[11];
  if (count > MAX_LSA_NEIGHBORS || bytes.byteLength < LSA_HEADER_BYTES + count * LSA_NEIGHBOR_ENTRY_BYTES) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const originTag = view.getUint16(6, true);
  const flags = bytes[5];
  const resolveTag = (tag: number): MeshNodeId =>
    tagLookup?.get(tag) ?? `tag:${tag.toString(16).padStart(4, '0')}`;

  const neighbors: LsaNeighborEntry[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = LSA_HEADER_BYTES + i * LSA_NEIGHBOR_ENTRY_BYTES;
    const neighborTag = view.getUint16(off, true);
    const packed = view.getUint16(off + 2, true);
    const rttRaw = packed & 0x0fff;
    neighbors[i] = {
      neighborId: resolveTag(neighborTag),
      neighborTag,
      rttMs: rttRaw >= UNKNOWN_RTT_RAW ? 80 : rttRaw,
      transport: TRANSPORT_KINDS[(packed >>> 12) & 0x03] ?? 'ipv4-direct',
      lossTier: ((packed >>> 14) & 0x03) as LinkLossTier,
    };
  }

  return {
    originId: resolveTag(originTag),
    originTag,
    seq: view.getUint16(8, true),
    role: CODE_TO_ROLE[(flags >>> 5) & 0x03] ?? DEFAULT_MESH_NODE_ROLE,
    deviceClass: DEVICE_CLASSES[flags & 0x03] ?? 'browser-pc',
    activeRelayFlows: bytes[10],
    isDualStack: (flags & 0x04) !== 0,
    isBackgroundTab: (flags & 0x08) !== 0,
    urgent: (flags & 0x10) !== 0,
    lsaTtl: bytes[4] & 0x0f,
    timestampMs,
    neighbors,
  };
}

/** Formats canonical per-peer diagnostic path label (`直连·LAN 2ms`, `经[node] 1跳 35ms`, `TURN 62ms`). */
export function formatPeerPathLabel(
  entry: Pick<RoutingTableEntry, 'path' | 'relayCount' | 'estimatedRttMs' | 'directTransport' | 'usesTurn'>,
  displayNameOf: (id: MeshNodeId) => string = (id) => id
): string {
  const rtt = Math.max(0, Math.round(entry.estimatedRttMs));
  if (entry.relayCount === 0) {
    if (entry.directTransport === 'lan') return `直连·LAN ${rtt}ms`;
    if (entry.directTransport === 'ipv6') return `直连·IPv6 ${rtt}ms`;
    if (entry.directTransport === 'ipv4-direct') return `直连·IPv4 ${rtt}ms`;
    if (entry.directTransport === 'turn') return `TURN ${rtt}ms`;
    return `直连 ${rtt}ms`;
  }
  const relays = entry.path.slice(1, -1).map(displayNameOf).join('→');
  return `经[${relays}]${entry.usesTurn ? '·TURN' : ''} ${entry.relayCount}跳 ${rtt}ms`;
}
