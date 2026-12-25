import {
  DEFAULT_LOBBY_RULES,
  type DataChannelIndex,
  type HostMigrationEvent,
  type HostMigrationSnapshot,
  type HostMigrationStatus,
  type IdentityChallenge,
  type LobbyRules,
  type RoomMemberView,
  type SignedIdentityResponse,
} from '@/contracts';
import {
  base64UrlToBytes,
  bytesToHex,
  bytesToUtf8,
  getRandomBytes,
  utf8ToBytes,
} from '@/identity/cryptoPrimitives';
import {
  IdentityService,
  derivePublicPlayerId,
  type LocalIdentityRecord,
} from '@/identity/IdentityService';
import type {
  MatchTickMsg,
  PropPoseStateMsg,
  RobotParametersStateMsg,
  RoomMetaMsg,
} from './ProtoCodec';
import type { RemoteRobotSyncSnapshotEntry } from './RemoteRobotSyncAdapter';

/** 4-byte ASCII prefix (`SMM1`) for WebRTC host migration & full-mesh gossip frames. */
const MIGRATION_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x4d, 0x31]);

export const DEFAULT_GOSSIP_INTERVAL_MS = 1500;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1000;
export const DEFAULT_HOST_TIMEOUT_MS = 3500;
export const DEFAULT_CHECKPOINT_INTERVAL_MS = 2000;
export const DEFAULT_OWNER_CHALLENGE_TTL_MS = 15_000;
export const DEFAULT_ELECTION_CLAIM_GRACE_MS = 2500;

const UNKNOWN_RTT_PENALTY_MS = 9999;
const MAX_MIGRATION_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_GOSSIP_PEERS = 128;
const MAX_REACHABLE_ENTRIES_PER_PEER = 64;
const MAX_PENDING_OWNER_CHALLENGES = 32;

function isValidEpoch(epoch: unknown): epoch is number {
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 1;
}

function sanitizeNonceSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'peer';
}

function sanitizeReachablePeers(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_REACHABLE_ENTRIES_PER_PEER) break;
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'number' && Number.isFinite(v) && v >= -1) {
      out[k] = v;
      count++;
    }
  }
  return out;
}

interface AuthorityTieBreakCandidate {
  peerId: string;
  publicPlayerId: string;
  isVerifiedOriginalOwner: boolean;
  status: HostMigrationStatus;
  unreachableCount: number;
}

/**
 * Strict deterministic total order for same-epoch split-brain conflict resolution.
 * Returns negative when `a` has higher authority priority than `b`, positive when `b` wins.
 */
function compareAuthorityPreference(
  a: AuthorityTieBreakCandidate,
  b: AuthorityTieBreakCandidate
): number {
  if (a.isVerifiedOriginalOwner !== b.isVerifiedOriginalOwner) {
    return a.isVerifiedOriginalOwner ? -1 : 1;
  }
  const aDegraded = a.status === 'degraded-partial-mesh';
  const bDegraded = b.status === 'degraded-partial-mesh';
  if (aDegraded !== bDegraded) {
    return aDegraded ? 1 : -1;
  }
  if (a.unreachableCount !== b.unreachableCount) {
    return a.unreachableCount - b.unreachableCount;
  }
  const aHasPub = a.publicPlayerId.length > 0;
  const bHasPub = b.publicPlayerId.length > 0;
  if (aHasPub !== bHasPub) {
    return aHasPub ? -1 : 1;
  }
  const pubCmp = compareStringsLex(a.publicPlayerId, b.publicPlayerId);
  if (pubCmp !== 0) return pubCmp;
  return compareStringsLex(a.peerId, b.peerId);
}

// ============================================================================
// Authoritative Room Checkpoint & Migration Control Messages
// ============================================================================

export interface ControlRemainderSnapshot {
  red: number;
  blue: number;
}

export interface AuthoritativeRoomCheckpoint {
  roomId: string;
  roomCode: string;
  originalHostPublicId: string;
  authorityEpoch: number;
  seq: number;
  capturedAtMs: number;
  matchTick: MatchTickMsg | null;
  controlRemainder: ControlRemainderSnapshot;
  roomMeta: RoomMetaMsg | null;
  lobbyRules: LobbyRules;
  robotParameters: RobotParametersStateMsg | null;
  propState: PropPoseStateMsg[];
  robotStates: RemoteRobotSyncSnapshotEntry[];
  members: RoomMemberView[];
}

export interface MeshReachabilityMessage {
  type: 'mesh_reachability';
  peerId: string;
  publicPlayerId: string;
  hasLocalEngine: boolean;
  /** Map of directly reachable peerId -> RTT in ms (or -1 if channel open before RTT stats). */
  reachablePeers: Record<string, number>;
  lastWorldSeq: number;
  authorityEpoch: number;
  sentAtMs: number;
  /** Optional acting-host peerId when relayed to NAT-partitioned peers that cannot hear `peerId` directly. */
  relayedBy?: string;
}

export interface HostHeartbeatMessage {
  type: 'host_heartbeat';
  hostPeerId: string;
  hostPublicId: string;
  originalHostPublicId: string;
  authorityEpoch: number;
  seq: number;
  status: HostMigrationStatus;
  /** Number of unreachable peers under degraded partial-mesh (0 when full-mesh) for symmetric split-brain tie-breaking. */
  unreachableCount?: number;
  sentAtMs: number;
}

export interface HostCheckpointMessage {
  type: 'host_checkpoint';
  checkpoint: AuthoritativeRoomCheckpoint;
}

export interface HostClaimMessage {
  type: 'host_claim';
  claimedByPeerId: string;
  claimedByPublicId: string;
  originalHostPublicId: string;
  authorityEpoch: number;
  status: HostMigrationStatus;
  unreachablePeerIds: string[];
  checkpoint: AuthoritativeRoomCheckpoint;
  reason: string;
  sentAtMs: number;
  /** Cryptographic owner-return proof verified by acting host and re-verifiable by all peers. */
  ownerProof?: SignedIdentityResponse;
}

export interface OwnerReturnHelloMessage {
  type: 'owner_return_hello';
  peerId: string;
  publicPlayerId: string;
  displayName: string;
  requestedAtMs: number;
}

export interface OwnerReturnChallengeMessage {
  type: 'owner_return_challenge';
  challenge: IdentityChallenge;
  authorityEpoch: number;
  fromActingHostPeerId: string;
}

export interface OwnerReturnProofMessage {
  type: 'owner_return_proof';
  response: SignedIdentityResponse;
  authorityEpoch: number;
}

export interface OwnerReturnRejectedMessage {
  type: 'owner_return_rejected';
  reason: string;
  authorityEpoch: number;
}

export interface HostHandoverSnapshotMessage {
  type: 'host_handover_snapshot';
  authorityEpoch: number;
  targetOwnerPeerId: string;
  targetOwnerPublicId: string;
  fromActingHostPeerId: string;
  checkpoint: AuthoritativeRoomCheckpoint;
  /** Verified cryptographic proof forwarded so all peers can independently authenticate owner return. */
  ownerProof?: SignedIdentityResponse;
}

export type MigrationControlMessage =
  | MeshReachabilityMessage
  | HostHeartbeatMessage
  | HostCheckpointMessage
  | HostClaimMessage
  | OwnerReturnHelloMessage
  | OwnerReturnChallengeMessage
  | OwnerReturnProofMessage
  | OwnerReturnRejectedMessage
  | HostHandoverSnapshotMessage;

export function isMigrationFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength <= MIGRATION_FRAME_MAGIC.length) return false;
  for (let i = 0; i < MIGRATION_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== MIGRATION_FRAME_MAGIC[i]) return false;
  }
  return true;
}

export function encodeMigrationFrame(msg: MigrationControlMessage): Uint8Array {
  const body = utf8ToBytes(JSON.stringify(msg));
  const out = new Uint8Array(MIGRATION_FRAME_MAGIC.length + body.length);
  out.set(MIGRATION_FRAME_MAGIC, 0);
  out.set(body, MIGRATION_FRAME_MAGIC.length);
  return out;
}

const VALID_MIGRATION_TYPES = new Set<MigrationControlMessage['type']>([
  'mesh_reachability',
  'host_heartbeat',
  'host_checkpoint',
  'host_claim',
  'owner_return_hello',
  'owner_return_challenge',
  'owner_return_proof',
  'owner_return_rejected',
  'host_handover_snapshot',
]);

export function tryDecodeMigrationFrame(bytes: Uint8Array): MigrationControlMessage | null {
  if (!isMigrationFrame(bytes)) return null;
  if (bytes.byteLength > MAX_MIGRATION_FRAME_BYTES) return null;
  try {
    const parsed = JSON.parse(bytesToUtf8(bytes.slice(MIGRATION_FRAME_MAGIC.length))) as {
      type?: unknown;
    };
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.type === 'string' &&
      VALID_MIGRATION_TYPES.has(parsed.type as MigrationControlMessage['type'])
    ) {
      return parsed as MigrationControlMessage;
    }
    return null;
  } catch {
    return null;
  }
}

// ============================================================================
// Pure Deterministic Full-Mesh / Degraded Partial-Mesh Election Algorithm
// ============================================================================

export interface ElectionCandidateInput {
  peerId: string;
  publicPlayerId: string;
  hasLocalEngine: boolean;
  /** Direct reachability map reported by this candidate (`targetPeerId -> rttMs`). */
  reachablePeers: Record<string, number>;
}

export interface HostElectionInput {
  /** All currently alive non-host candidate peers `V` (`V.length >= 1`). */
  candidates: readonly ElectionCandidateInput[];
  /** True if the room requires local MCU/engine capability (e.g. `allowDirectControl === false`). */
  requireLocalEngine?: boolean;
  /**
   * Optional set of peerIds for which the local evaluator actually has gossip/direct visibility.
   * When omitted, all candidates in `candidates` are treated as having reported their full map
   * (enforcing strict bidirectional verification for every pair).
   */
  gossipReportedPeerIds?: ReadonlySet<string>;
}

export interface CandidateScoreSummary {
  peerId: string;
  publicPlayerId: string;
  hasLocalEngine: boolean;
  coveredCount: number;
  totalCandidates: number;
  isFullMesh: boolean;
  maxRttMs: number;
  avgRttMs: number;
  unreachablePeerIds: string[];
}

export interface HostElectionResult {
  winner: CandidateScoreSummary | null;
  status: 'migrated' | 'degraded-partial-mesh';
  unreachablePeerIds: string[];
  rankings: CandidateScoreSummary[];
}

function compareStringsLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isLinkReachable(
  c: ElectionCandidateInput,
  p: ElectionCandidateInput,
  gossipReported?: ReadonlySet<string>
): { reachable: boolean; rttMs: number } {
  if (c.peerId === p.peerId) {
    return { reachable: true, rttMs: 0 };
  }

  const cMap = c.reachablePeers && typeof c.reachablePeers === 'object' ? c.reachablePeers : {};
  const pMap = p.reachablePeers && typeof p.reachablePeers === 'object' ? p.reachablePeers : {};
  const cHasP = Object.prototype.hasOwnProperty.call(cMap, p.peerId);
  const pHasC = Object.prototype.hasOwnProperty.call(pMap, c.peerId);
  const cReported = gossipReported ? gossipReported.has(c.peerId) : true;
  const pReported = gossipReported ? gossipReported.has(p.peerId) : true;

  let reachable = false;
  if (cReported && pReported) {
    // Strict bidirectional verification when both sides reported
    reachable = cHasP && pHasC;
  } else if (cReported && !pReported) {
    // Peer p is outside local direct visibility; trust c's open-channel reachability report
    reachable = cHasP;
  } else if (!cReported && pReported) {
    reachable = pHasC;
  }

  if (!reachable) {
    return { reachable: false, rttMs: Number.POSITIVE_INFINITY };
  }

  const rttC = cMap[p.peerId];
  const rttP = pMap[c.peerId];
  const cValid = typeof rttC === 'number' && Number.isFinite(rttC) && rttC >= 0;
  const pValid = typeof rttP === 'number' && Number.isFinite(rttP) && rttP >= 0;
  let rttMs = UNKNOWN_RTT_PENALTY_MS;
  if (cValid && pValid) {
    // Symmetric average prevents minor asymmetric RTT readings from causing split-brain elections.
    rttMs = (rttC + rttP) / 2;
  } else if (cValid) {
    rttMs = rttC;
  } else if (pValid) {
    rttMs = rttP;
  }

  return { reachable: true, rttMs };
}

/**
 * Pure, 100% deterministic host election over the alive non-host candidate set `V`.
 *
 * - Priority 1 (Full-Mesh): Candidates with `coveredCount === V.length` (can reach 100% of remaining members).
 *   Tie-break: (1) `hasLocalEngine` if `requireLocalEngine`, (2) lowest `maxRttMs`,
 *   (3) lowest `avgRttMs`, (4) lexicographically smallest `publicPlayerId` (then `peerId`).
 * - Priority 2 (Degraded Partial-Mesh): If NO candidate reaches 100% of `V`, picks the candidate
 *   maximizing `coveredCount` with the exact same deterministic tie-breakers, and returns the exact
 *   `unreachablePeerIds` requiring ICE restart / TURN reconnect warning.
 */
export function electNextHost(input: HostElectionInput): HostElectionResult {
  const uniqueMap = new Map<string, ElectionCandidateInput>();
  for (const cand of input.candidates) {
    if (!cand.peerId) continue;
    uniqueMap.set(cand.peerId, cand);
  }
  const V = Array.from(uniqueMap.values());
  if (V.length === 0) {
    return {
      winner: null,
      status: 'degraded-partial-mesh',
      unreachablePeerIds: [],
      rankings: [],
    };
  }

  const total = V.length;
  const summaries: CandidateScoreSummary[] = V.map((c) => {
    let coveredCount = 1; // Always reaches self
    let maxRttMs = 0;
    let rttSum = 0;
    let rttCount = 0;
    const unreachablePeerIds: string[] = [];

    for (const p of V) {
      if (p.peerId === c.peerId) continue;
      const link = isLinkReachable(c, p, input.gossipReportedPeerIds);
      if (link.reachable) {
        coveredCount++;
        if (link.rttMs > maxRttMs) maxRttMs = link.rttMs;
        rttSum += link.rttMs;
        rttCount++;
      } else {
        unreachablePeerIds.push(p.peerId);
      }
    }

    unreachablePeerIds.sort(compareStringsLex);

    return {
      peerId: c.peerId,
      publicPlayerId: c.publicPlayerId,
      hasLocalEngine: c.hasLocalEngine,
      coveredCount,
      totalCandidates: total,
      isFullMesh: coveredCount === total,
      maxRttMs,
      avgRttMs: rttCount > 0 ? rttSum / rttCount : 0,
      unreachablePeerIds,
    };
  });

  const requireEngine = Boolean(input.requireLocalEngine);
  summaries.sort((a, b) => {
    // 1. Full-mesh 100% coverage & maximum reachability coverage
    if (a.coveredCount !== b.coveredCount) {
      return b.coveredCount - a.coveredCount;
    }
    // 2. Local MCU/engine capability when room requires it
    if (requireEngine && a.hasLocalEngine !== b.hasLocalEngine) {
      return a.hasLocalEngine ? -1 : 1;
    }
    // 3. Lowest max RTT
    if (Math.abs(a.maxRttMs - b.maxRttMs) > 1e-6) {
      return a.maxRttMs - b.maxRttMs;
    }
    // 4. Lowest average RTT
    if (Math.abs(a.avgRttMs - b.avgRttMs) > 1e-6) {
      return a.avgRttMs - b.avgRttMs;
    }
    // 5. Verified non-empty cryptographic publicPlayerId always beats unverified empty ID,
    //    then lexicographically smallest publicPlayerId (100% deterministic!)
    const aHasPub = a.publicPlayerId.length > 0;
    const bHasPub = b.publicPlayerId.length > 0;
    if (aHasPub !== bHasPub) return aHasPub ? -1 : 1;
    const pubCmp = compareStringsLex(a.publicPlayerId, b.publicPlayerId);
    if (pubCmp !== 0) return pubCmp;
    return compareStringsLex(a.peerId, b.peerId);
  });

  const winner = summaries[0];
  return {
    winner,
    status: winner.isFullMesh ? 'migrated' : 'degraded-partial-mesh',
    unreachablePeerIds: [...winner.unreachablePeerIds],
    rankings: summaries,
  };
}

// ============================================================================
// Stateful WebRTC Host Migration & Original-Host Return Controller
// ============================================================================

export interface HostMigrationControllerCallbacks {
  sendControlFrame: (channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string) => void;
  getLocalIdentity: () => LocalIdentityRecord | null;
  getDirectReachablePeers: () => Record<string, number>;
  getLocalHasEngine: () => boolean;
  captureCheckpointState: () => Omit<
    AuthoritativeRoomCheckpoint,
    'roomId' | 'roomCode' | 'originalHostPublicId' | 'authorityEpoch' | 'seq' | 'capturedAtMs'
  >;
  applyCheckpointState: (checkpoint: AuthoritativeRoomCheckpoint) => void;
  onAuthorityChanged?: (snapshot: HostMigrationSnapshot, isLocalActingHost: boolean) => void;
  onMigrationEvent?: (event: HostMigrationEvent) => void;
  onRequestIceRestart?: (unreachablePeerIds: string[]) => void;
}

export interface HostMigrationControllerOptions {
  identityService: IdentityService;
  callbacks: HostMigrationControllerCallbacks;
  gossipIntervalMs?: number;
  heartbeatIntervalMs?: number;
  hostTimeoutMs?: number;
  checkpointIntervalMs?: number;
  ownerChallengeTtlMs?: number;
  electionClaimGraceMs?: number;
  /** Automatically run background setInterval timers when started (default: true). */
  enableTimers?: boolean;
  nowFn?: () => number;
}

interface PendingOwnerReturnChallenge {
  peerId: string;
  claimedPublicId: string;
  challenge: IdentityChallenge;
  authorityEpoch: number;
  expiresAtMs: number;
}

interface StoredGossipRecord {
  msg: MeshReachabilityMessage;
  receivedAtMs: number;
}

function cloneCheckpoint(cp: AuthoritativeRoomCheckpoint): AuthoritativeRoomCheckpoint {
  return JSON.parse(JSON.stringify(cp)) as AuthoritativeRoomCheckpoint;
}

export class HostMigrationController {
  private readonly identityService: IdentityService;
  private readonly callbacks: HostMigrationControllerCallbacks;
  private readonly gossipIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly hostTimeoutMs: number;
  private readonly checkpointIntervalMs: number;
  private readonly ownerChallengeTtlMs: number;
  private readonly electionClaimGraceMs: number;
  private readonly enableTimers: boolean;
  private readonly nowFn: () => number;

  private active = false;
  private roomId = '';
  private roomCode = '';
  private selfPeerId = '';
  private selfPublicId = '';

  private originalHostPublicId: string | null = null;
  private originalHostPeerId: string | null = null;
  private actingHostPeerId: string | null = null;
  private actingHostPublicId: string | null = null;
  private authorityEpoch = 0;
  private status: HostMigrationStatus = 'normal';
  private unreachablePeerIds: string[] = [];
  private lastEventMessage: string | null = null;
  private lastTransitionAtMs = 0;

  private checkpointSeq = 0;
  private lastWorldSeq = 0;
  private latestCheckpoint: AuthoritativeRoomCheckpoint | null = null;
  private lastHostHeartbeatMs = 0;
  private mutationFrozen = false;

  private pendingElectionExpectedWinner: string | null = null;
  private pendingElectionDeadlineMs = 0;
  private excludedElectionPeerIds = new Set<string>();
  private departedPeerIds = new Set<string>();

  private ownerReturnRequestedToPeerId: string | null = null;
  private readonly pendingOwnerChallenges = new Map<string, PendingOwnerReturnChallenge>();
  private readonly gossipByPeerId = new Map<string, StoredGossipRecord>();

  private gossipTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: HostMigrationControllerOptions) {
    this.identityService = options.identityService;
    this.callbacks = options.callbacks;
    this.gossipIntervalMs = Math.max(200, options.gossipIntervalMs ?? DEFAULT_GOSSIP_INTERVAL_MS);
    this.heartbeatIntervalMs = Math.max(
      200,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    );
    this.hostTimeoutMs = Math.max(500, options.hostTimeoutMs ?? DEFAULT_HOST_TIMEOUT_MS);
    this.checkpointIntervalMs = Math.max(
      300,
      options.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS
    );
    this.ownerChallengeTtlMs = Math.max(
      1000,
      options.ownerChallengeTtlMs ?? DEFAULT_OWNER_CHALLENGE_TTL_MS
    );
    this.electionClaimGraceMs = Math.max(
      300,
      options.electionClaimGraceMs ?? DEFAULT_ELECTION_CLAIM_GRACE_MS
    );
    this.enableTimers = options.enableTimers ?? true;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  startAsOriginalHost(params: {
    roomId: string;
    roomCode: string;
    selfPeerId: string;
    selfPublicId: string;
  }): void {
    this.stop();
    const now = this.nowFn();
    this.active = true;
    this.roomId = params.roomId;
    this.roomCode = params.roomCode;
    this.selfPeerId = params.selfPeerId;
    this.selfPublicId = params.selfPublicId;
    this.originalHostPublicId = params.selfPublicId;
    this.originalHostPeerId = params.selfPeerId;
    this.actingHostPeerId = params.selfPeerId;
    this.actingHostPublicId = params.selfPublicId;
    this.authorityEpoch = 1;
    this.status = 'normal';
    this.unreachablePeerIds = [];
    this.lastEventMessage = null;
    this.lastTransitionAtMs = now;
    this.lastHostHeartbeatMs = now;
    this.checkpointSeq = 1;
    this.mutationFrozen = false;

    this.latestCheckpoint = this.buildCurrentCheckpoint(1);
    this.startTimers();
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), true);
  }

  startAsMember(params: {
    roomId: string;
    roomCode: string;
    selfPeerId: string;
    selfPublicId: string;
    originalHostPublicId?: string | null;
    actingHostPeerId?: string | null;
    actingHostPublicId?: string | null;
    authorityEpoch?: number;
  }): void {
    this.stop();
    const now = this.nowFn();
    this.active = true;
    this.roomId = params.roomId;
    this.roomCode = params.roomCode;
    this.selfPeerId = params.selfPeerId;
    this.selfPublicId = params.selfPublicId;
    this.originalHostPublicId = params.originalHostPublicId ?? null;
    this.originalHostPeerId = null;
    this.actingHostPeerId = params.actingHostPeerId ?? null;
    this.actingHostPublicId = params.actingHostPublicId ?? null;
    this.authorityEpoch = params.authorityEpoch ?? 0;
    this.status = 'normal';
    this.unreachablePeerIds = [];
    this.lastEventMessage = null;
    this.lastTransitionAtMs = now;
    this.lastHostHeartbeatMs = now;
    this.checkpointSeq = 0;
    this.mutationFrozen = false;

    this.startTimers();
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
  }

  stop(): void {
    this.active = false;
    this.clearTimers();
    this.pendingOwnerChallenges.clear();
    this.gossipByPeerId.clear();
    this.excludedElectionPeerIds.clear();
    this.departedPeerIds.clear();
    this.pendingElectionExpectedWinner = null;
    this.pendingElectionDeadlineMs = 0;
    this.ownerReturnRequestedToPeerId = null;
    this.mutationFrozen = false;
    this.latestCheckpoint = null;
    this.originalHostPublicId = null;
    this.originalHostPeerId = null;
    this.actingHostPeerId = null;
    this.actingHostPublicId = null;
    this.authorityEpoch = 0;
    this.status = 'normal';
    this.unreachablePeerIds = [];
    this.lastEventMessage = null;
    this.checkpointSeq = 0;
    this.lastWorldSeq = 0;
  }

  isLocalActingHost(): boolean {
    return this.active && this.actingHostPeerId !== null && this.actingHostPeerId === this.selfPeerId;
  }

  isLocalOriginalOwner(): boolean {
    return (
      this.active &&
      this.originalHostPublicId !== null &&
      this.originalHostPublicId === this.selfPublicId
    );
  }

  isMutationFrozen(): boolean {
    return this.mutationFrozen;
  }

  getLatestCheckpoint(): AuthoritativeRoomCheckpoint | null {
    return this.latestCheckpoint ? cloneCheckpoint(this.latestCheckpoint) : null;
  }

  getSnapshot(): HostMigrationSnapshot {
    return {
      originalHostPublicId: this.originalHostPublicId,
      originalHostPeerId: this.originalHostPeerId,
      actingHostPeerId: this.actingHostPeerId,
      actingHostPublicId: this.actingHostPublicId,
      authorityEpoch: this.authorityEpoch,
      status: this.status,
      unreachablePeerIds: [...this.unreachablePeerIds],
      lastEventMessage: this.lastEventMessage,
      lastTransitionAtMs: this.lastTransitionAtMs,
    };
  }

  recordWorldSequence(seq: number): void {
    if (seq > this.lastWorldSeq) {
      this.lastWorldSeq = seq;
    }
  }

  /**
   * Captures and broadcasts an authoritative warm-standby checkpoint when acting as host.
   */
  broadcastCheckpoint(targetPeerId?: string): AuthoritativeRoomCheckpoint | null {
    if (!this.active || !this.isLocalActingHost() || this.mutationFrozen) return null;
    this.checkpointSeq += 1;
    const cp = this.buildCurrentCheckpoint(this.authorityEpoch);
    this.latestCheckpoint = cp;
    this.sendControl(3, { type: 'host_checkpoint', checkpoint: cp }, targetPeerId);
    return cloneCheckpoint(cp);
  }

  /**
   * Broadcasts `host_heartbeat` on Ch1 when acting as host.
   */
  broadcastHostHeartbeat(targetPeerId?: string): void {
    if (!this.active || !this.isLocalActingHost()) return;
    const msg: HostHeartbeatMessage = {
      type: 'host_heartbeat',
      hostPeerId: this.selfPeerId,
      hostPublicId: this.selfPublicId,
      originalHostPublicId: this.originalHostPublicId ?? this.selfPublicId,
      authorityEpoch: this.authorityEpoch,
      seq: this.checkpointSeq,
      status: this.status,
      unreachableCount: this.unreachablePeerIds.length,
      sentAtMs: this.nowFn(),
    };
    this.sendControl(1, msg, targetPeerId);
  }

  /**
   * Broadcasts this peer's `mesh_reachability` gossip packet on Ch1 to all connected peers.
   */
  broadcastReachabilityGossip(): MeshReachabilityMessage | null {
    if (!this.active) return null;
    const msg: MeshReachabilityMessage = {
      type: 'mesh_reachability',
      peerId: this.selfPeerId,
      publicPlayerId: this.selfPublicId,
      hasLocalEngine: this.callbacks.getLocalHasEngine(),
      reachablePeers: { ...this.callbacks.getDirectReachablePeers() },
      lastWorldSeq: this.lastWorldSeq,
      authorityEpoch: this.authorityEpoch,
      sentAtMs: this.nowFn(),
    };
    this.sendControl(1, msg);
    return msg;
  }

  /**
   * Called when a peer connects over WebRTC.
   * Acting hosts immediately send heartbeat + standby checkpoint so late joiners and returning
   * original owners discover room authority metadata immediately.
   */
  handlePeerJoin(peerId: string): void {
    if (!this.active) return;
    this.excludedElectionPeerIds.delete(peerId);
    this.departedPeerIds.delete(peerId);
    if (this.isLocalActingHost()) {
      if (this.status === 'degraded-partial-mesh' && this.unreachablePeerIds.includes(peerId)) {
        this.unreachablePeerIds = this.unreachablePeerIds.filter((id) => id !== peerId);
        if (this.unreachablePeerIds.length === 0) {
          this.status = this.isLocalOriginalOwner() ? 'normal' : 'migrated';
          this.lastTransitionAtMs = this.nowFn();
          this.callbacks.onAuthorityChanged?.(this.getSnapshot(), true);
        }
      }
      this.broadcastHostHeartbeat(peerId);
      this.broadcastCheckpoint(peerId);
    } else if (
      this.originalHostPublicId &&
      this.originalHostPublicId === this.selfPublicId &&
      this.actingHostPeerId === peerId
    ) {
      this.requestOriginalHostReturn(peerId);
    }
    this.broadcastReachabilityGossip();
  }

  /**
   * Called when a peer disconnects over WebRTC.
   * Immediately triggers deterministic host election if the disconnected peer was `actingHostPeerId`
   * or the expected winner during an active election.
   */
  handlePeerLeave(peerId: string): void {
    if (!this.active) return;
    this.gossipByPeerId.delete(peerId);
    this.pendingOwnerChallenges.delete(peerId);

    // Prune leaving peer from gossip reachability maps we cached
    for (const rec of this.gossipByPeerId.values()) {
      delete rec.msg.reachablePeers[peerId];
    }

    if (this.ownerReturnRequestedToPeerId === peerId) {
      this.ownerReturnRequestedToPeerId = null;
    }

    if (peerId === this.actingHostPeerId && !this.isLocalActingHost()) {
      this.excludedElectionPeerIds.add(peerId);
      this.departedPeerIds.add(peerId);
      this.triggerElection('Acting host disconnected (peer-left)');
    } else if (
      this.status === 'electing' &&
      this.pendingElectionExpectedWinner === peerId &&
      !this.isLocalActingHost()
    ) {
      this.excludedElectionPeerIds.add(peerId);
      this.departedPeerIds.add(peerId);
      this.pendingElectionExpectedWinner = null;
      this.triggerElection('Expected election winner disconnected (peer-left)');
    }
  }

  /**
   * Explicitly initiates original-host return handshake (`owner_return_hello`) toward `actingHostPeerId`.
   */
  requestOriginalHostReturn(actingHostPeerId?: string): boolean {
    if (!this.active || this.isLocalActingHost()) return false;
    const identity = this.callbacks.getLocalIdentity();
    if (!identity) return false;
    const targetPeer = actingHostPeerId ?? this.actingHostPeerId;
    if (!targetPeer) return false;

    this.ownerReturnRequestedToPeerId = targetPeer;
    const msg: OwnerReturnHelloMessage = {
      type: 'owner_return_hello',
      peerId: this.selfPeerId,
      publicPlayerId: identity.publicPlayerId,
      displayName: identity.displayName,
      requestedAtMs: this.nowFn(),
    };
    this.sendControl(3, msg, targetPeer);
    return true;
  }

  /**
   * Deterministic watchdog tick (also invoked periodically when `enableTimers` is true).
   * Triggers election if acting host has missed heartbeats for `>= hostTimeoutMs` (default 3500ms),
   * or re-elects if an expected election winner failed to broadcast `host_claim` within grace window.
   */
  checkWatchdog(): void {
    if (!this.active || this.isLocalActingHost()) return;
    const now = this.nowFn();

    if (this.status === 'electing' && this.pendingElectionExpectedWinner) {
      if (now >= this.pendingElectionDeadlineMs) {
        this.excludedElectionPeerIds.add(this.pendingElectionExpectedWinner);
        this.pendingElectionExpectedWinner = null;
        this.triggerElection('Expected host candidate timed out before claiming authority');
      }
      return;
    }

    if (this.actingHostPeerId && now - this.lastHostHeartbeatMs >= this.hostTimeoutMs) {
      this.excludedElectionPeerIds.add(this.actingHostPeerId);
      this.departedPeerIds.add(this.actingHostPeerId);
      this.triggerElection(`Host heartbeat timeout (>= ${this.hostTimeoutMs}ms)`);
    }
  }

  /**
   * Evaluates deterministic election across all remaining alive non-host peers `V`.
   */
  triggerElection(reason: string): HostElectionResult {
    const now = this.nowFn();
    this.status = 'electing';
    this.lastTransitionAtMs = now;
    this.emitEvent('election-started', `Host election started: ${reason}`);

    const { candidates, gossipReportedPeerIds } = this.buildElectionCandidates();
    const requireLocalEngine = !(
      this.latestCheckpoint?.lobbyRules.allowDirectControl ??
      this.callbacks.captureCheckpointState().lobbyRules.allowDirectControl ??
      true
    );

    const result = electNextHost({
      candidates,
      requireLocalEngine,
      gossipReportedPeerIds,
    });

    if (!result.winner) {
      this.status = 'degraded-partial-mesh';
      this.unreachablePeerIds = [];
      this.lastTransitionAtMs = now;
      this.emitEvent('degraded-partial-mesh', 'No eligible host candidates remain in room.');
      this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
      return result;
    }

    if (result.winner.peerId === this.selfPeerId) {
      this.assumeActingHostAuthority(result, reason);
    } else {
      this.pendingElectionExpectedWinner = result.winner.peerId;
      this.pendingElectionDeadlineMs = now + this.electionClaimGraceMs;
      this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
    }

    return result;
  }

  /**
   * Handles any inbound `SMM1` control or gossip packet received on Ch1 or Ch3.
   */
  async handleControlMessage(
    fromPeerId: string,
    msg: MigrationControlMessage
  ): Promise<void> {
    if (!this.active) return;

    switch (msg.type) {
      case 'mesh_reachability':
        this.handleMeshReachability(fromPeerId, msg);
        break;
      case 'host_heartbeat':
        this.handleHostHeartbeat(fromPeerId, msg);
        break;
      case 'host_checkpoint':
        this.handleHostCheckpoint(fromPeerId, msg);
        break;
      case 'host_claim':
        await this.handleHostClaim(fromPeerId, msg);
        break;
      case 'owner_return_hello':
        this.handleOwnerReturnHello(fromPeerId, msg);
        break;
      case 'owner_return_challenge':
        await this.handleOwnerReturnChallenge(fromPeerId, msg);
        break;
      case 'owner_return_proof':
        await this.handleOwnerReturnProof(fromPeerId, msg);
        break;
      case 'owner_return_rejected':
        this.handleOwnerReturnRejected(msg);
        break;
      case 'host_handover_snapshot':
        this.handleHostHandoverSnapshot(fromPeerId, msg);
        break;
    }
  }

  // ============================================================================
  // Inbound Protocol Handlers
  // ============================================================================

  private handleMeshReachability(fromPeerId: string, msg: MeshReachabilityMessage): void {
    if (!fromPeerId) return;
    const isAuthorizedHostRelay =
      typeof msg.relayedBy === 'string' &&
      msg.relayedBy === fromPeerId &&
      fromPeerId === this.actingHostPeerId &&
      typeof msg.peerId === 'string' &&
      msg.peerId.length > 0 &&
      msg.peerId !== fromPeerId;

    // Prevent peer-ID spoofing: only accept direct reports (peerId === fromPeerId)
    // or targeted gossip relays from the current acting host for NAT-partitioned peers.
    if (!isAuthorizedHostRelay && msg.peerId && msg.peerId !== fromPeerId) return;
    const peerId = isAuthorizedHostRelay ? msg.peerId : fromPeerId;
    if (peerId === this.selfPeerId) return;

    const sentAtMs =
      typeof msg.sentAtMs === 'number' && Number.isFinite(msg.sentAtMs)
        ? msg.sentAtMs
        : this.nowFn();
    const existing = this.gossipByPeerId.get(peerId);
    // Never allow a relayed copy to overwrite a newer direct/existing gossip record
    if (isAuthorizedHostRelay && existing && existing.msg.sentAtMs >= sentAtMs) {
      return;
    }

    if (!existing && this.gossipByPeerId.size >= MAX_GOSSIP_PEERS) {
      let oldestKey: string | null = null;
      let oldestTs = Number.POSITIVE_INFINITY;
      for (const [k, v] of this.gossipByPeerId.entries()) {
        if (v.receivedAtMs < oldestTs) {
          oldestTs = v.receivedAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey) this.gossipByPeerId.delete(oldestKey);
    }

    const sanitizedReachable = sanitizeReachablePeers(msg.reachablePeers);
    const normalizedMsg: MeshReachabilityMessage = {
      type: 'mesh_reachability',
      peerId,
      publicPlayerId: typeof msg.publicPlayerId === 'string' ? msg.publicPlayerId : '',
      hasLocalEngine: Boolean(msg.hasLocalEngine),
      reachablePeers: sanitizedReachable,
      lastWorldSeq:
        typeof msg.lastWorldSeq === 'number' && Number.isFinite(msg.lastWorldSeq)
          ? msg.lastWorldSeq
          : 0,
      authorityEpoch: isValidEpoch(msg.authorityEpoch) ? msg.authorityEpoch : 0,
      sentAtMs,
    };

    this.gossipByPeerId.set(peerId, {
      msg: normalizedMsg,
      receivedAtMs: this.nowFn(),
    });

    // Zero-overhead targeted NAT-partition gossip relay by acting host:
    // In a full mesh every peer is already in `sanitizedReachable` (0 packets sent).
    // In an asymmetric NAT partition, forward `peerId`'s reachability matrix ONLY to peers
    // that `peerId` cannot directly reach so all peers maintain a consistent bidirectional graph!
    if (this.isLocalActingHost() && !isAuthorizedHostRelay) {
      const directPeers = Object.keys(this.callbacks.getDirectReachablePeers());
      for (const targetPeerId of directPeers) {
        if (targetPeerId === peerId || targetPeerId === this.selfPeerId) continue;
        if (Object.prototype.hasOwnProperty.call(sanitizedReachable, targetPeerId)) continue;
        this.sendControl(
          1,
          {
            ...normalizedMsg,
            relayedBy: this.selfPeerId,
          },
          targetPeerId
        );
      }
    }
  }

  private handleHostHeartbeat(fromPeerId: string, msg: HostHeartbeatMessage): void {
    if (!fromPeerId || !isValidEpoch(msg.authorityEpoch)) return;
    if (msg.hostPeerId && msg.hostPeerId !== fromPeerId) return;
    const hostPeerId = fromPeerId;
    if (msg.authorityEpoch < this.authorityEpoch) {
      // Stale heartbeat from an old epoch; ignore to prevent split-brain.
      return;
    }

    // Acting host must NEVER abdicate on an unverified raw heartbeat claiming originalHostPublicId
    if (
      this.isLocalActingHost() &&
      hostPeerId !== this.selfPeerId &&
      this.originalHostPublicId !== null &&
      msg.hostPublicId === this.originalHostPublicId &&
      hostPeerId !== this.originalHostPeerId
    ) {
      return;
    }

    const now = this.nowFn();
    const wasLocalActing = this.isLocalActingHost();
    const epochAdvanced = msg.authorityEpoch > this.authorityEpoch;
    let shouldAccept =
      epochAdvanced || this.actingHostPeerId === null || this.actingHostPeerId === hostPeerId;

    // Same-epoch dual-host split-brain resolution on heartbeats
    if (
      !shouldAccept &&
      msg.authorityEpoch === this.authorityEpoch &&
      this.actingHostPeerId !== null &&
      this.actingHostPeerId !== hostPeerId
    ) {
      const remoteUnreachableCount =
        typeof msg.unreachableCount === 'number' &&
        Number.isSafeInteger(msg.unreachableCount) &&
        msg.unreachableCount >= 0
          ? msg.unreachableCount
          : msg.status === 'degraded-partial-mesh'
            ? 1
            : 0;
      const cmp = compareAuthorityPreference(
        {
          peerId: hostPeerId,
          publicPlayerId: msg.hostPublicId ?? '',
          isVerifiedOriginalOwner:
            this.originalHostPeerId !== null && hostPeerId === this.originalHostPeerId,
          status: msg.status,
          unreachableCount: remoteUnreachableCount,
        },
        {
          peerId: this.actingHostPeerId,
          publicPlayerId: this.actingHostPublicId ?? '',
          isVerifiedOriginalOwner:
            this.originalHostPeerId !== null && this.actingHostPeerId === this.originalHostPeerId,
          status: this.status,
          unreachableCount: this.unreachablePeerIds.length,
        }
      );
      if (cmp < 0) {
        shouldAccept = true;
      } else if (this.isLocalActingHost()) {
        // Local acting host wins same-epoch tie-break: assert authority back to heal split-brain
        this.reassertCurrentAuthority(hostPeerId);
        return;
      }
    }

    if (shouldAccept) {
      this.authorityEpoch = msg.authorityEpoch;
      this.actingHostPeerId = hostPeerId;
      this.actingHostPublicId = msg.hostPublicId;
      if (!this.originalHostPublicId && msg.originalHostPublicId) {
        this.originalHostPublicId = msg.originalHostPublicId;
      }
      if (this.originalHostPublicId && msg.hostPublicId === this.originalHostPublicId) {
        this.originalHostPeerId = hostPeerId;
      }
      this.lastHostHeartbeatMs = now;
      if (this.status === 'electing' && hostPeerId !== this.selfPeerId) {
        this.status = msg.status;
        this.pendingElectionExpectedWinner = null;
      }
      if (wasLocalActing && !this.isLocalActingHost()) {
        this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
      }
    }

    // Automatic Original-Host Return trigger:
    // If we are the immutable original owner reconnecting to a migrated room, initiate return handover!
    if (
      !this.isLocalActingHost() &&
      this.originalHostPublicId !== null &&
      this.selfPublicId === this.originalHostPublicId &&
      hostPeerId !== this.selfPeerId &&
      this.ownerReturnRequestedToPeerId !== hostPeerId
    ) {
      this.requestOriginalHostReturn(hostPeerId);
    }
  }

  private handleHostCheckpoint(fromPeerId: string, msg: HostCheckpointMessage): void {
    const cp = msg.checkpoint;
    if (!cp || !isValidEpoch(cp.authorityEpoch)) return;
    if (typeof cp.seq !== 'number' || !Number.isFinite(cp.seq) || cp.seq < 0) return;
    if (cp.authorityEpoch < this.authorityEpoch) return;
    if (
      cp.authorityEpoch === this.authorityEpoch &&
      this.actingHostPeerId !== null &&
      fromPeerId !== this.actingHostPeerId
    ) {
      return;
    }
    if (cp.authorityEpoch === this.authorityEpoch && cp.seq <= this.checkpointSeq) {
      return;
    }

    const epochAdvanced = cp.authorityEpoch > this.authorityEpoch;
    this.authorityEpoch = cp.authorityEpoch;
    if (!this.originalHostPublicId && cp.originalHostPublicId) {
      this.originalHostPublicId = cp.originalHostPublicId;
    }
    if (this.actingHostPeerId === null) {
      this.actingHostPeerId = fromPeerId;
    }
    this.lastHostHeartbeatMs = this.nowFn();
    this.checkpointSeq = epochAdvanced ? cp.seq : Math.max(this.checkpointSeq, cp.seq);
    this.latestCheckpoint = cloneCheckpoint(cp);

    if (!this.isLocalActingHost()) {
      this.callbacks.applyCheckpointState(cloneCheckpoint(cp));
    }
  }

  private async verifyClaimOwnerProof(
    claimedPeerId: string,
    claimEpoch: number,
    ownerProof: SignedIdentityResponse | undefined
  ): Promise<boolean> {
    if (!ownerProof || !this.originalHostPublicId) return false;
    if (ownerProof.proof?.publicPlayerId !== this.originalHostPublicId) return false;
    const nonce = ownerProof.nonce;
    if (typeof nonce !== 'string' || !nonce.includes(':owner-return:')) return false;
    const expectedPeerSeg = `:${sanitizeNonceSegment(claimedPeerId)}:`;
    if (!nonce.includes(expectedPeerSeg)) return false;

    const parts = nonce.split(':');
    const markerIdx = parts.indexOf('owner-return');
    if (markerIdx < 0 || markerIdx + 1 >= parts.length) return false;
    const nonceEpoch = Number(parts[markerIdx + 1]);
    if (!Number.isSafeInteger(nonceEpoch) || nonceEpoch < 1 || nonceEpoch >= claimEpoch) {
      return false;
    }

    let verifyRes: { valid: boolean };
    try {
      verifyRes = await this.identityService.verifyChallengeSignatureDetailed(ownerProof, nonce);
    } catch {
      return false;
    }
    if (!verifyRes.valid) return false;

    try {
      const pubBytes = base64UrlToBytes(ownerProof.proof.publicKeyB64);
      const derived = await derivePublicPlayerId(pubBytes);
      return derived === this.originalHostPublicId;
    } catch {
      return false;
    }
  }

  private async handleHostClaim(fromPeerId: string, msg: HostClaimMessage): Promise<void> {
    if (!fromPeerId || !isValidEpoch(msg.authorityEpoch)) return;
    if (msg.claimedByPeerId && msg.claimedByPeerId !== fromPeerId) return;
    const claimedPeerId = fromPeerId;

    // Epoch fencing: reject lower epoch claims
    if (msg.authorityEpoch < this.authorityEpoch) {
      return;
    }

    const remoteUnreachable = Array.isArray(msg.unreachablePeerIds)
      ? msg.unreachablePeerIds.filter((id): id is string => typeof id === 'string')
      : [];

    // Cryptographic protection against impostors claiming originalHostPublicId via forged host_claim
    let verifiedOwnerClaim = false;
    if (
      this.originalHostPublicId !== null &&
      msg.claimedByPublicId === this.originalHostPublicId &&
      claimedPeerId !== this.originalHostPeerId
    ) {
      if (this.isLocalActingHost()) {
        this.emitEvent(
          'owner-return-rejected',
          `Rejected unverified host_claim claiming original host from ${claimedPeerId}.`
        );
        return;
      }
      const requiresProof =
        msg.status === 'normal' ||
        this.status !== 'electing' ||
        msg.ownerProof !== undefined;
      if (requiresProof) {
        verifiedOwnerClaim = await this.verifyClaimOwnerProof(
          claimedPeerId,
          msg.authorityEpoch,
          msg.ownerProof
        );
        if (!verifiedOwnerClaim) {
          this.emitEvent(
            'owner-return-rejected',
            `Rejected forged original-host host_claim from ${claimedPeerId}: invalid cryptographic proof.`
          );
          return;
        }
      }
    }

    // Re-check epoch after async cryptographic verification
    if (!this.active || msg.authorityEpoch < this.authorityEpoch) {
      return;
    }

    // Same-epoch deterministic total-order conflict resolution (prevents simultaneous split-brain)
    if (
      msg.authorityEpoch === this.authorityEpoch &&
      this.actingHostPeerId !== null &&
      this.actingHostPeerId !== claimedPeerId
    ) {
      const cmp = compareAuthorityPreference(
        {
          peerId: claimedPeerId,
          publicPlayerId: msg.claimedByPublicId ?? '',
          isVerifiedOriginalOwner:
            verifiedOwnerClaim ||
            (this.originalHostPeerId !== null && claimedPeerId === this.originalHostPeerId),
          status: msg.status,
          unreachableCount: remoteUnreachable.length,
        },
        {
          peerId: this.actingHostPeerId,
          publicPlayerId: this.actingHostPublicId ?? '',
          isVerifiedOriginalOwner:
            this.originalHostPeerId !== null && this.actingHostPeerId === this.originalHostPeerId,
          status: this.status,
          unreachableCount: this.unreachablePeerIds.length,
        }
      );

      if (cmp >= 0) {
        if (this.isLocalActingHost()) {
          this.reassertCurrentAuthority(claimedPeerId);
        }
        return;
      }
    }

    const now = this.nowFn();
    const epochAdvanced = msg.authorityEpoch > this.authorityEpoch;
    this.authorityEpoch = msg.authorityEpoch;
    this.actingHostPeerId = claimedPeerId;
    this.actingHostPublicId = msg.claimedByPublicId;
    if (!this.originalHostPublicId && msg.originalHostPublicId) {
      this.originalHostPublicId = msg.originalHostPublicId;
    }
    if (
      this.originalHostPublicId &&
      msg.claimedByPublicId === this.originalHostPublicId &&
      (verifiedOwnerClaim || this.originalHostPeerId === null || this.originalHostPeerId === claimedPeerId)
    ) {
      this.originalHostPeerId = claimedPeerId;
    }
    this.status = msg.status;
    this.unreachablePeerIds = [...remoteUnreachable];
    this.lastHostHeartbeatMs = now;
    this.lastTransitionAtMs = now;
    this.pendingElectionExpectedWinner = null;
    this.excludedElectionPeerIds.clear();
    this.departedPeerIds.clear();
    this.ownerReturnRequestedToPeerId = null;

    if (msg.checkpoint) {
      this.checkpointSeq = epochAdvanced
        ? msg.checkpoint.seq
        : Math.max(this.checkpointSeq, msg.checkpoint.seq);
      this.latestCheckpoint = cloneCheckpoint(msg.checkpoint);
      this.callbacks.applyCheckpointState(cloneCheckpoint(msg.checkpoint));
    }

    const eventKind =
      msg.status === 'degraded-partial-mesh'
        ? 'degraded-partial-mesh'
        : msg.claimedByPublicId === this.originalHostPublicId
          ? 'owner-return-completed'
          : 'host-migrated';

    this.emitEvent(
      eventKind,
      msg.reason ||
        `Acting host switched to ${msg.claimedByPublicId || claimedPeerId} (epoch ${msg.authorityEpoch})`
    );
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), this.isLocalActingHost());
  }

  private reassertCurrentAuthority(targetPeerId: string): void {
    if (!this.isLocalActingHost()) return;
    const now = this.nowFn();
    const cp = this.latestCheckpoint
      ? cloneCheckpoint(this.latestCheckpoint)
      : this.buildCurrentCheckpoint(this.authorityEpoch);
    this.sendControl(
      3,
      {
        type: 'host_claim',
        claimedByPeerId: this.selfPeerId,
        claimedByPublicId: this.selfPublicId,
        originalHostPublicId: this.originalHostPublicId ?? this.selfPublicId,
        authorityEpoch: this.authorityEpoch,
        status: this.status,
        unreachablePeerIds: [...this.unreachablePeerIds],
        checkpoint: cp,
        reason: `Split-brain resolved in favor of ${this.selfPublicId || this.selfPeerId} (epoch ${this.authorityEpoch})`,
        sentAtMs: now,
      },
      targetPeerId
    );
    this.broadcastHostHeartbeat(targetPeerId);
  }

  private handleOwnerReturnHello(fromPeerId: string, msg: OwnerReturnHelloMessage): void {
    if (!this.isLocalActingHost()) return;
    if (!fromPeerId || fromPeerId === this.selfPeerId) return;
    if (msg.peerId && msg.peerId !== fromPeerId) return;

    const now = this.nowFn();
    for (const [k, pending] of this.pendingOwnerChallenges.entries()) {
      if (now > pending.expiresAtMs) {
        this.pendingOwnerChallenges.delete(k);
      }
    }

    if (!this.originalHostPublicId || msg.publicPlayerId !== this.originalHostPublicId) {
      this.emitEvent(
        'owner-return-rejected',
        `Rejected owner return request from ${fromPeerId}: publicPlayerId does not match original host.`
      );
      this.sendControl(
        3,
        {
          type: 'owner_return_rejected',
          reason: 'PUBLIC_ID_MISMATCH',
          authorityEpoch: this.authorityEpoch,
        },
        fromPeerId
      );
      return;
    }

    if (
      !this.pendingOwnerChallenges.has(fromPeerId) &&
      this.pendingOwnerChallenges.size >= MAX_PENDING_OWNER_CHALLENGES
    ) {
      const oldestKey = this.pendingOwnerChallenges.keys().next().value;
      if (oldestKey) this.pendingOwnerChallenges.delete(oldestKey);
    }

    // Issue a fresh 32-byte cryptographic random nonce challenge bound to authorityEpoch AND claimant peerId
    const safeRoom = this.roomId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'room';
    const safePeer = sanitizeNonceSegment(fromPeerId);
    const nonce32Hex = bytesToHex(getRandomBytes(32));
    const challenge: IdentityChallenge = {
      roomId: safeRoom,
      nonce: `${safeRoom}:owner-return:${this.authorityEpoch}:${safePeer}:${nonce32Hex}`,
      issuedAtMs: now,
    };

    this.pendingOwnerChallenges.set(fromPeerId, {
      peerId: fromPeerId,
      claimedPublicId: msg.publicPlayerId,
      challenge,
      authorityEpoch: this.authorityEpoch,
      expiresAtMs: now + this.ownerChallengeTtlMs,
    });

    this.sendControl(
      3,
      {
        type: 'owner_return_challenge',
        challenge,
        authorityEpoch: this.authorityEpoch,
        fromActingHostPeerId: this.selfPeerId,
      },
      fromPeerId
    );
  }

  private async handleOwnerReturnChallenge(
    fromPeerId: string,
    msg: OwnerReturnChallengeMessage
  ): Promise<void> {
    if (this.isLocalActingHost()) return;
    if (!this.isLocalOriginalOwner()) return;
    if (!msg.challenge || typeof msg.challenge.nonce !== 'string') return;
    // Block MITM signing-oracle relay attacks: only sign challenges from expected acting host bound to our peerId
    if (
      fromPeerId !== this.actingHostPeerId &&
      fromPeerId !== this.ownerReturnRequestedToPeerId
    ) {
      return;
    }
    const expectedPeerSeg = `:${sanitizeNonceSegment(this.selfPeerId)}:`;
    if (
      !msg.challenge.nonce.includes(':owner-return:') ||
      !msg.challenge.nonce.includes(expectedPeerSeg)
    ) {
      return;
    }
    const identity = this.callbacks.getLocalIdentity();
    if (!identity) return;

    const response = await this.identityService.signChallenge(identity, msg.challenge);
    this.sendControl(
      3,
      {
        type: 'owner_return_proof',
        response,
        authorityEpoch: msg.authorityEpoch,
      },
      fromPeerId
    );
  }

  private async handleOwnerReturnProof(
    fromPeerId: string,
    msg: OwnerReturnProofMessage
  ): Promise<void> {
    if (!this.isLocalActingHost()) return;

    const pending = this.pendingOwnerChallenges.get(fromPeerId);
    this.pendingOwnerChallenges.delete(fromPeerId);

    const reject = (reason: string) => {
      this.emitEvent(
        'owner-return-rejected',
        `Rejected owner return proof from ${fromPeerId}: ${reason}`
      );
      this.sendControl(
        3,
        {
          type: 'owner_return_rejected',
          reason,
          authorityEpoch: this.authorityEpoch,
        },
        fromPeerId
      );
    };

    if (!pending) {
      reject('NO_PENDING_CHALLENGE');
      return;
    }
    if (this.nowFn() > pending.expiresAtMs) {
      reject('CHALLENGE_EXPIRED');
      return;
    }
    if (
      !isValidEpoch(msg.authorityEpoch) ||
      msg.authorityEpoch !== this.authorityEpoch ||
      pending.authorityEpoch !== this.authorityEpoch
    ) {
      reject('AUTHORITY_EPOCH_MISMATCH');
      return;
    }
    if (!this.originalHostPublicId) {
      reject('MISSING_ORIGINAL_HOST_ID');
      return;
    }
    if (msg.response?.proof?.publicPlayerId !== this.originalHostPublicId) {
      reject('OWNER_PUBLIC_ID_MISMATCH');
      return;
    }

    // Verify cryptographic signature via IdentityService
    let verifyRes: { valid: boolean; reason?: string };
    try {
      verifyRes = await this.identityService.verifyChallengeSignatureDetailed(
        msg.response,
        pending.challenge.nonce
      );
    } catch {
      reject('VERIFICATION_ERROR');
      return;
    }
    if (!verifyRes.valid) {
      reject(verifyRes.reason ?? 'INVALID_SIGNATURE');
      return;
    }

    // Explicitly re-derive publicPlayerId from raw public key bytes to guarantee zero spoofing
    let derivedPublicId = '';
    try {
      const pubBytes = base64UrlToBytes(msg.response.proof.publicKeyB64);
      derivedPublicId = await derivePublicPlayerId(pubBytes);
    } catch {
      reject('INVALID_PUBLIC_KEY');
      return;
    }

    if (derivedPublicId !== this.originalHostPublicId) {
      reject('DERIVED_PUBLIC_ID_MISMATCH');
      return;
    }

    // Cryptographic verification SUCCEEDED -> execute atomic 1-tick freeze & handover!
    const now = this.nowFn();
    this.status = 'returning-to-owner';
    this.mutationFrozen = true;
    this.lastTransitionAtMs = now;
    this.emitEvent(
      'owner-return-started',
      `Verified original host (${this.originalHostPublicId}) on peer ${fromPeerId}; transferring authoritative state.`
    );

    const nextEpoch = this.authorityEpoch + 1;
    this.checkpointSeq += 1;
    const handoverCheckpoint = this.buildCurrentCheckpoint(nextEpoch);
    handoverCheckpoint.members = this.rewriteMembersForAuthority(
      handoverCheckpoint.members,
      fromPeerId,
      this.originalHostPublicId,
      msg.response.proof.displayName
    );
    this.latestCheckpoint = cloneCheckpoint(handoverCheckpoint);

    // Yield host authority cleanly
    this.authorityEpoch = nextEpoch;
    this.actingHostPeerId = fromPeerId;
    this.actingHostPublicId = this.originalHostPublicId;
    this.originalHostPeerId = fromPeerId;
    this.status = 'normal';
    this.unreachablePeerIds = [];
    this.lastHostHeartbeatMs = now;
    this.lastTransitionAtMs = now;
    this.mutationFrozen = false;

    this.sendControl(
      3,
      {
        type: 'host_handover_snapshot',
        authorityEpoch: nextEpoch,
        targetOwnerPeerId: fromPeerId,
        targetOwnerPublicId: this.originalHostPublicId,
        fromActingHostPeerId: this.selfPeerId,
        checkpoint: handoverCheckpoint,
        ownerProof: msg.response,
      },
      fromPeerId
    );

    this.callbacks.applyCheckpointState(cloneCheckpoint(handoverCheckpoint));
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
  }

  private handleOwnerReturnRejected(msg: OwnerReturnRejectedMessage): void {
    this.ownerReturnRequestedToPeerId = null;
    this.emitEvent(
      'owner-return-rejected',
      `Original host return rejected by acting host: ${msg.reason}`
    );
  }

  private handleHostHandoverSnapshot(
    fromPeerId: string,
    msg: HostHandoverSnapshotMessage
  ): void {
    const identity = this.callbacks.getLocalIdentity();
    if (!identity) return;
    if (!isValidEpoch(msg.authorityEpoch) || !msg.checkpoint) return;
    if (this.actingHostPeerId !== null && fromPeerId !== this.actingHostPeerId) return;
    if (msg.targetOwnerPublicId !== identity.publicPlayerId) return;
    if (msg.authorityEpoch <= this.authorityEpoch && this.authorityEpoch > 0) return;

    const now = this.nowFn();
    const restored = cloneCheckpoint(msg.checkpoint);
    restored.authorityEpoch = msg.authorityEpoch;
    restored.originalHostPublicId = identity.publicPlayerId;
    restored.members = this.rewriteMembersForAuthority(
      restored.members,
      this.selfPeerId,
      identity.publicPlayerId,
      identity.displayName
    );

    this.originalHostPublicId = identity.publicPlayerId;
    this.originalHostPeerId = this.selfPeerId;
    this.actingHostPeerId = this.selfPeerId;
    this.actingHostPublicId = identity.publicPlayerId;
    this.authorityEpoch = msg.authorityEpoch;
    this.status = 'normal';
    this.unreachablePeerIds = [];
    this.lastHostHeartbeatMs = now;
    this.lastTransitionAtMs = now;
    this.ownerReturnRequestedToPeerId = null;
    this.pendingElectionExpectedWinner = null;
    this.excludedElectionPeerIds.clear();
    this.departedPeerIds.clear();
    this.checkpointSeq = Math.max(this.checkpointSeq, restored.seq) + 1;
    restored.seq = this.checkpointSeq;
    this.latestCheckpoint = cloneCheckpoint(restored);

    this.callbacks.applyCheckpointState(cloneCheckpoint(restored));

    const reason = `Original host ${identity.displayName} (${identity.publicPlayerId}) reclaimed authority from ${fromPeerId} at epoch ${msg.authorityEpoch}.`;
    this.emitEvent('owner-return-completed', reason);

    // Broadcast authoritative host_claim at new epoch to ALL peers (carrying verifiable ownerProof)!
    this.sendControl(3, {
      type: 'host_claim',
      claimedByPeerId: this.selfPeerId,
      claimedByPublicId: identity.publicPlayerId,
      originalHostPublicId: identity.publicPlayerId,
      authorityEpoch: this.authorityEpoch,
      status: 'normal',
      unreachablePeerIds: [],
      checkpoint: restored,
      reason,
      sentAtMs: now,
      ...(msg.ownerProof ? { ownerProof: msg.ownerProof } : {}),
    });

    this.broadcastHostHeartbeat();
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), true);
  }

  // ============================================================================
  // Election Assumption & Internal Builders
  // ============================================================================

  private assumeActingHostAuthority(result: HostElectionResult, triggerReason: string): void {
    const now = this.nowFn();
    const previousActingHostPeerId = this.actingHostPeerId;
    const nextEpoch = this.authorityEpoch + 1;

    // Any candidate excluded ONLY due to election claim timeout (never departed via peer-left)
    // and not directly reachable from us is still an unreachable partitioned peer!
    const directReachable = this.callbacks.getDirectReachablePeers();
    const unreachableSet = new Set<string>(result.unreachablePeerIds);
    for (const excludedId of this.excludedElectionPeerIds) {
      if (
        excludedId !== this.selfPeerId &&
        excludedId !== previousActingHostPeerId &&
        !this.departedPeerIds.has(excludedId) &&
        !Object.prototype.hasOwnProperty.call(directReachable, excludedId)
      ) {
        unreachableSet.add(excludedId);
      }
    }
    const unreachable = Array.from(unreachableSet).sort(compareStringsLex);
    const isDegraded = result.status === 'degraded-partial-mesh' || unreachable.length > 0;

    this.authorityEpoch = nextEpoch;
    this.actingHostPeerId = this.selfPeerId;
    this.actingHostPublicId = this.selfPublicId;
    this.status = isDegraded ? 'degraded-partial-mesh' : 'migrated';
    this.unreachablePeerIds = unreachable;
    this.lastHostHeartbeatMs = now;
    this.lastTransitionAtMs = now;
    this.pendingElectionExpectedWinner = null;
    this.excludedElectionPeerIds.clear();
    this.departedPeerIds.clear();
    this.checkpointSeq += 1;

    // Build authoritative checkpoint seeded from latest warm standby checkpoint + live state
    const checkpoint = this.buildCurrentCheckpoint(nextEpoch);
    const localIdentity = this.callbacks.getLocalIdentity();
    checkpoint.members = this.rewriteMembersForAuthority(
      checkpoint.members,
      this.selfPeerId,
      this.selfPublicId,
      localIdentity?.displayName
    );
    // Remove the departed previous acting host from active members while preserving originalHostPublicId
    if (previousActingHostPeerId && previousActingHostPeerId !== this.selfPeerId) {
      checkpoint.members = checkpoint.members.filter(
        (m) => m.peerId !== previousActingHostPeerId
      );
    }

    this.latestCheckpoint = cloneCheckpoint(checkpoint);
    this.callbacks.applyCheckpointState(cloneCheckpoint(checkpoint));

    const hostLabel = localIdentity?.displayName || this.selfPublicId || this.selfPeerId;
    const msgText = isDegraded
      ? `Partial-mesh host migration: ${hostLabel} (${this.selfPeerId}) assumed authority (epoch ${nextEpoch}); unreachable peers may disconnect: [${unreachable.join(', ')}]. Trigger: ${triggerReason}`
      : `Full-mesh host migration: ${hostLabel} (${this.selfPeerId}) assumed authority (epoch ${nextEpoch}). Trigger: ${triggerReason}`;

    this.emitEvent(isDegraded ? 'degraded-partial-mesh' : 'host-migrated', msgText);

    if (isDegraded && unreachable.length > 0) {
      this.callbacks.onRequestIceRestart?.(unreachable);
      this.emitEvent(
        'ice-restart-requested',
        `Requested WebRTC ICE restart / TURN reconnect for unreachable peers: [${unreachable.join(', ')}].`
      );
    }

    this.sendControl(3, {
      type: 'host_claim',
      claimedByPeerId: this.selfPeerId,
      claimedByPublicId: this.selfPublicId,
      originalHostPublicId: this.originalHostPublicId ?? this.selfPublicId,
      authorityEpoch: nextEpoch,
      status: this.status,
      unreachablePeerIds: unreachable,
      checkpoint,
      reason: msgText,
      sentAtMs: now,
    });

    this.broadcastHostHeartbeat();
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), true);
  }

  private buildElectionCandidates(): {
    candidates: ElectionCandidateInput[];
    gossipReportedPeerIds: Set<string>;
  } {
    const candidateMap = new Map<string, ElectionCandidateInput>();
    const gossipReportedPeerIds = new Set<string>();

    const isExcluded = (peerId: string): boolean => {
      if (!peerId) return true;
      if (peerId === this.actingHostPeerId && peerId !== this.selfPeerId) return true;
      return this.excludedElectionPeerIds.has(peerId);
    };

    const directRtts = this.callbacks.getDirectReachablePeers();
    const filteredSelfReachable: Record<string, number> = {};
    for (const [peerId, rtt] of Object.entries(directRtts)) {
      if (!isExcluded(peerId) && peerId !== this.selfPeerId) {
        filteredSelfReachable[peerId] = rtt;
      }
    }

    // 1. Self is always an alive candidate with full direct visibility
    candidateMap.set(this.selfPeerId, {
      peerId: this.selfPeerId,
      publicPlayerId: this.selfPublicId,
      hasLocalEngine: this.callbacks.getLocalHasEngine(),
      reachablePeers: filteredSelfReachable,
    });
    gossipReportedPeerIds.add(this.selfPeerId);

    // 2. Include all peers we received fresh gossip from (pruning long-stale ghost entries)
    const now = this.nowFn();
    const gossipMaxAgeMs = Math.max(this.hostTimeoutMs * 4, this.gossipIntervalMs * 8);
    for (const [peerId, rec] of this.gossipByPeerId.entries()) {
      if (now - rec.receivedAtMs > gossipMaxAgeMs) {
        this.gossipByPeerId.delete(peerId);
        continue;
      }
      if (isExcluded(peerId) || peerId === this.selfPeerId) continue;
      const filteredReachable: Record<string, number> = {};
      for (const [targetId, rtt] of Object.entries(rec.msg.reachablePeers)) {
        if (!isExcluded(targetId) && targetId !== peerId) {
          filteredReachable[targetId] = rtt;
        }
      }
      candidateMap.set(peerId, {
        peerId,
        publicPlayerId: rec.msg.publicPlayerId,
        hasLocalEngine: rec.msg.hasLocalEngine,
        reachablePeers: filteredReachable,
      });
      gossipReportedPeerIds.add(peerId);
    }

    // 3. Ensure all remaining members known from checkpoint or peers' reachability sets are in V
    const knownMembers =
      this.latestCheckpoint?.members ?? this.callbacks.captureCheckpointState().members ?? [];
    const memberByPeer = new Map<string, RoomMemberView>();
    for (const m of knownMembers) {
      if (m.peerId) memberByPeer.set(m.peerId, m);
    }

    const discoveredPeerIds = new Set<string>();
    for (const peerId of Object.keys(filteredSelfReachable)) discoveredPeerIds.add(peerId);
    for (const cand of candidateMap.values()) {
      for (const peerId of Object.keys(cand.reachablePeers)) discoveredPeerIds.add(peerId);
    }
    for (const m of knownMembers) {
      if (m.isOnline && m.peerId && !isExcluded(m.peerId)) {
        discoveredPeerIds.add(m.peerId);
      }
    }

    for (const peerId of discoveredPeerIds) {
      if (isExcluded(peerId) || candidateMap.has(peerId)) continue;
      const member = memberByPeer.get(peerId);
      candidateMap.set(peerId, {
        peerId,
        publicPlayerId: member?.publicPlayerId ?? '',
        hasLocalEngine: member?.hasLocalEngine ?? false,
        reachablePeers: {},
      });
    }

    return {
      candidates: Array.from(candidateMap.values()),
      gossipReportedPeerIds,
    };
  }

  private buildCurrentCheckpoint(epoch: number): AuthoritativeRoomCheckpoint {
    const live = this.callbacks.captureCheckpointState();
    const fallback = this.latestCheckpoint;

    const matchTick = live.matchTick ?? fallback?.matchTick ?? null;
    const controlRemainder: ControlRemainderSnapshot = {
      red:
        live.controlRemainder?.red ??
        matchTick?.red?.controlRemainder ??
        fallback?.controlRemainder.red ??
        0,
      blue:
        live.controlRemainder?.blue ??
        matchTick?.blue?.controlRemainder ??
        fallback?.controlRemainder.blue ??
        0,
    };

    // Ensure MatchTick team stats reflect controlRemainder consistently
    const syncedMatchTick = matchTick ? (JSON.parse(JSON.stringify(matchTick)) as MatchTickMsg) : null;
    if (syncedMatchTick) {
      if (syncedMatchTick.red || controlRemainder.red !== 0) {
        syncedMatchTick.red = {
          ...(syncedMatchTick.red ?? {}),
          controlRemainder: controlRemainder.red,
        };
      }
      if (syncedMatchTick.blue || controlRemainder.blue !== 0) {
        syncedMatchTick.blue = {
          ...(syncedMatchTick.blue ?? {}),
          controlRemainder: controlRemainder.blue,
        };
      }
    }

    return {
      roomId: this.roomId,
      roomCode: this.roomCode,
      originalHostPublicId:
        this.originalHostPublicId ?? fallback?.originalHostPublicId ?? this.selfPublicId,
      authorityEpoch: epoch,
      seq: this.checkpointSeq,
      capturedAtMs: this.nowFn(),
      matchTick: syncedMatchTick,
      controlRemainder,
      roomMeta: live.roomMeta ?? fallback?.roomMeta ?? null,
      lobbyRules: { ...DEFAULT_LOBBY_RULES, ...(fallback?.lobbyRules ?? {}), ...(live.lobbyRules ?? {}) },
      robotParameters: live.robotParameters ?? fallback?.robotParameters ?? null,
      propState:
        live.propState && live.propState.length > 0
          ? live.propState.map((p) => ({ ...p }))
          : (fallback?.propState ?? []).map((p) => ({ ...p })),
      robotStates:
        live.robotStates && live.robotStates.length > 0
          ? live.robotStates.map((r) => ({
              ...r,
              position: { ...r.position },
              orientation: { ...r.orientation },
              linearVelocity: { ...r.linearVelocity },
              joints: { ...r.joints },
            }))
          : (fallback?.robotStates ?? []).map((r) => ({
              ...r,
              position: { ...r.position },
              orientation: { ...r.orientation },
              linearVelocity: { ...r.linearVelocity },
              joints: { ...r.joints },
            })),
      members:
        live.members && live.members.length > 0
          ? live.members.map((m) => ({ ...m }))
          : (fallback?.members ?? []).map((m) => ({ ...m })),
    };
  }

  private rewriteMembersForAuthority(
    members: readonly RoomMemberView[],
    newActingHostPeerId: string,
    newActingHostPublicId: string,
    newActingHostDisplayName?: string
  ): RoomMemberView[] {
    const origPub = this.originalHostPublicId;
    const deduped: RoomMemberView[] = [];
    let foundActing = false;

    for (const m of members) {
      // Remove stale old peerId entry for the returning original owner if peerId changed
      if (
        newActingHostPublicId &&
        m.publicPlayerId === newActingHostPublicId &&
        m.peerId !== newActingHostPeerId
      ) {
        continue;
      }

      const isActing = m.peerId === newActingHostPeerId;
      if (isActing) foundActing = true;
      const isOrig = Boolean(origPub && m.publicPlayerId === origPub);

      deduped.push({
        ...m,
        ...(isActing && newActingHostDisplayName ? { displayName: newActingHostDisplayName } : {}),
        isOwner: isActing,
        isActingHost: isActing,
        isOriginalOwner: isOrig,
        isAdmin: isActing || isOrig || m.isAdmin,
        ...(isActing ? { isOnline: true, isVerifiedIdentity: true } : {}),
      });
    }

    if (!foundActing) {
      const isOrig = Boolean(origPub && newActingHostPublicId === origPub);
      deduped.unshift({
        peerId: newActingHostPeerId,
        publicPlayerId: newActingHostPublicId,
        displayName: newActingHostDisplayName || newActingHostPublicId || newActingHostPeerId,
        role: 0,
        robotId: 0,
        profileId: 'wheel_leg',
        isReady: true,
        isOwner: true,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: newActingHostPeerId === this.selfPeerId ? 'local-host' : 'lan-direct',
        rttMs: newActingHostPeerId === this.selfPeerId ? 0 : -1,
        hasLocalEngine:
          newActingHostPeerId === this.selfPeerId ? this.callbacks.getLocalHasEngine() : false,
        isOriginalOwner: isOrig,
        isActingHost: true,
      });
    }

    return deduped;
  }

  private sendControl(
    channel: DataChannelIndex,
    msg: MigrationControlMessage,
    targetPeerId?: string
  ): void {
    this.callbacks.sendControlFrame(channel, encodeMigrationFrame(msg), targetPeerId);
  }

  private emitEvent(kind: HostMigrationEvent['kind'], message: string): void {
    const now = this.nowFn();
    this.lastEventMessage = message;
    this.callbacks.onMigrationEvent?.({
      kind,
      authorityEpoch: this.authorityEpoch,
      actingHostPeerId: this.actingHostPeerId,
      actingHostPublicId: this.actingHostPublicId,
      originalHostPublicId: this.originalHostPublicId,
      unreachablePeerIds: [...this.unreachablePeerIds],
      status: this.status,
      message,
      timestampMs: now,
    });
  }

  private startTimers(): void {
    this.clearTimers();
    if (!this.enableTimers) return;

    this.gossipTimer = setInterval(() => {
      this.broadcastReachabilityGossip();
    }, this.gossipIntervalMs);

    this.heartbeatTimer = setInterval(() => {
      if (this.isLocalActingHost()) {
        this.broadcastHostHeartbeat();
      }
    }, this.heartbeatIntervalMs);

    this.checkpointTimer = setInterval(() => {
      if (this.isLocalActingHost()) {
        this.broadcastCheckpoint();
      }
    }, this.checkpointIntervalMs);

    this.watchdogTimer = setInterval(() => {
      this.checkWatchdog();
    }, Math.min(500, Math.floor(this.hostTimeoutMs / 4)));
  }

  private clearTimers(): void {
    if (this.gossipTimer !== null) {
      clearInterval(this.gossipTimer);
      this.gossipTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.checkpointTimer !== null) {
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }
}
