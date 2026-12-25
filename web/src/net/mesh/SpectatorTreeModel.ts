import type { DeviceRelayClass, LinkLossTier, LinkTransportKind, MeshNodeId, MeshNodeRole } from './OverlayTopologyModel';

export const DEFAULT_ANCHOR_FANOUT_CAPACITY = 8;
export const DEFAULT_SPECTATOR_TREE_MAX_DEPTH = 3;
export const DEFAULT_SPECTATOR_TIMEOUT_MS = 350;
export const SPECTATOR_CONVERGENCE_BUDGET_MS = 500;

export const DEFAULT_SPECTATOR_FANOUT_BY_DEVICE: Readonly<Record<DeviceRelayClass, number>> = Object.freeze({
  desktop: 6,
  'browser-pc': 4,
  mobile: 0,
});

export interface SpectatorAnchorNode {
  nodeId: MeshNodeId;
  role: MeshNodeRole;
  deviceClass?: DeviceRelayClass;
  isDualStack?: boolean;
  maxDirectSpectators?: number;
  online?: boolean;
}

export interface SpectatorEdgeNode {
  nodeId: MeshNodeId;
  deviceClass?: DeviceRelayClass;
  isDualStack?: boolean;
  isBackgroundTab?: boolean;
  uploadBandwidthKbps?: number;
  maxDownstreamFanout?: number;
  online?: boolean;
  lastHeartbeatMs?: number;
}

export interface SpectatorReachabilityLink {
  fromId: MeshNodeId;
  toId: MeshNodeId;
  rttMs: number;
  transport: LinkTransportKind;
  lossTier?: LinkLossTier;
}

export type SpectatorAttachmentMode = 'direct-anchor' | 'tree-cascade' | 'turn-fallback' | 'unreachable';

export interface SpectatorAttachment {
  spectatorId: MeshNodeId;
  parentId: MeshNodeId | null;
  rootAnchorId: MeshNodeId | null;
  mode: SpectatorAttachmentMode;
  depth: number;
  transport: LinkTransportKind | null;
  hopRttMs: number;
  cumulativeRttMs: number;
  pathFromAnchor: readonly MeshNodeId[];
  downstreamChildren: readonly MeshNodeId[];
  usesTurn: boolean;
}

export interface SpectatorReparentEvent {
  spectatorId: MeshNodeId;
  oldParentId: MeshNodeId | null;
  newParentId: MeshNodeId | null;
  oldMode: SpectatorAttachmentMode;
  newMode: SpectatorAttachmentMode;
  newDepth: number;
  elapsedMs: number;
}

export interface SpectatorFailoverReport {
  disconnectedId: MeshNodeId;
  affectedDownstreamIds: readonly MeshNodeId[];
  reparented: readonly SpectatorReparentEvent[];
  stillUnreachableIds: readonly MeshNodeId[];
  /** Guaranteed false: outer spectator tree changes never touch Trusted Core Mesh links. */
  coreMeshImpacted: false;
  convergenceMs: number;
  withinConvergenceBudget: boolean;
}

export interface SpectatorSweepResult {
  timedOutSpectatorIds: readonly MeshNodeId[];
  failoverReports: readonly SpectatorFailoverReport[];
  coreMeshImpacted: false;
}

export type SpectatorForwardDecision =
  | { allowed: true; direction: 'downstream'; fanoutChildren: readonly MeshNodeId[] }
  | {
      allowed: false;
      reason: 'upstream-blocked' | 'core-injection-blocked' | 'non-tree-edge' | 'node-not-attached' | 'unauthorized-sender';
    };

export interface SpectatorAnchorSnapshot {
  nodeId: MeshNodeId;
  role: 'host' | 'admin';
  online: boolean;
  directCapacity: number;
  directAttachedCount: number;
  turnAttachedCount: number;
  directChildren: readonly MeshNodeId[];
}

export interface SpectatorTreeSnapshot {
  revision: number;
  computedAtMs: number;
  anchors: readonly SpectatorAnchorSnapshot[];
  assignments: ReadonlyMap<MeshNodeId, SpectatorAttachment>;
  directCount: number;
  cascadedCount: number;
  turnFallbackCount: number;
  unreachableCount: number;
  maxDepthObserved: number;
  /** Guaranteed 0: regular spectators never form full-mesh connections with players. */
  coreMeshPlayerConnections: 0;
}

export interface SpectatorTreeOptions {
  defaultAnchorFanoutCapacity?: number;
  maxTreeDepth?: number;
  spectatorTimeoutMs?: number;
  fanoutByDeviceClass?: Partial<Record<DeviceRelayClass, number>>;
  nowMs?: number;
}

/** Strict one-way guard helper: regular spectators can never inject/relay into Core Mesh. */
export function canSpectatorRelayToCore(role: MeshNodeRole): boolean {
  return role !== 'spectator';
}
