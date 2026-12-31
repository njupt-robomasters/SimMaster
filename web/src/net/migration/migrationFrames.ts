import type { ParticipantNotice } from '../multiplayer/ParticipantPresence';
import type { SessionReceipt } from './SessionTransfer';
import type { DepartureMessage } from './RoomDeparture';
import type { AuthorityRoster, LeaseCertificate, LeaseRequest, LeaseVote } from './AuthorityLease';
import {
  DEFAULT_LOBBY_RULES,
  type DataChannelIndex,
  type HostMigrationEvent,
  type HostMigrationSnapshot,
  type HostMigrationStatus,
  type IdentityChallenge,
  type LobbyRules,
  type MatchStartingFormations,
  type RoomMemberView,
  type SignedIdentityResponse,
  type VenueId,
} from '@/contracts';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { IdentityService, LocalIdentityRecord } from '@/identity/IdentityService';
import type {
  MatchTickMsg,
  PropPoseStateMsg,
  RobotParametersStateMsg,
  RoomMetaMsg,
} from '../ProtoCodec';
import type { RemoteRobotSyncSnapshotEntry } from '../RemoteRobotSyncAdapter';

/** 4-byte ASCII prefix (`SMM1`) for WebRTC host migration & full-mesh gossip frames. */
const MIGRATION_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x4d, 0x31]);
/** 4-byte ASCII prefix (`SMK1`) for Ch3 chunked control/checkpoint frames (<= 12 KB per SCTP message). */
const CH3_CHUNK_MAGIC = new Uint8Array([0x53, 0x4d, 0x4b, 0x31]);

export const CH3_CHUNK_HEADER_BYTES = 16;
/** Maximum total wire size of a single `SMK1` Ch3 chunk (safely below Firefox/Safari 16 KB SCTP limit). */
export const CH3_CHUNK_MAX_WIRE_BYTES = 12 * 1024;
export const CH3_CHUNK_MAX_PAYLOAD_BYTES = CH3_CHUNK_MAX_WIRE_BYTES - CH3_CHUNK_HEADER_BYTES;
export const CH3_MAX_CHUNK_COUNT = 256;
const CH3_MAX_INFLIGHT_PER_PEER = 8;
const CH3_MAX_TRACKED_PEERS = 128;
const CH3_REASSEMBLY_TTL_MS = 15_000;

export const DEFAULT_GOSSIP_INTERVAL_MS = 1500;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 500;
export const DEFAULT_HOST_TIMEOUT_MS = 8000;
export const DEFAULT_CHECKPOINT_INTERVAL_MS = 5000;
export const DEFAULT_OWNER_CHALLENGE_TTL_MS = 15_000;
export const DEFAULT_ELECTION_CLAIM_GRACE_MS = 2500;

export const MAX_MIGRATION_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_GOSSIP_PEERS = 128;
export const MAX_KNOWN_VERIFIED_PEERS = 128;
export const MAX_REACHABLE_ENTRIES_PER_PEER = 64;
export const MAX_PENDING_OWNER_CHALLENGES = 32;

export interface ControlRemainderSnapshot {
  red: number;
  blue: number;
}

export interface AuthoritativeRoomCheckpoint {
  electorate?: AuthorityRoster;
  roomId: string;
  roomCode: string;
  originalHostPublicId: string;
  authorityEpoch: number;
  metaRevision?: number;
  arenaEpoch?: number;
  venueId?: VenueId;
  startingFormations?: MatchStartingFormations;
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
  /** Verified peers absent from the current transport roster, retained until they rejoin. */
  unreachablePeerIds?: string[];
  membership?: {
    departed: { publicPlayerId: string; isAdmin: boolean; remainingMs: number }[];
    kicked: string[];
    replaced?: [string, string][];
    /** Last local shot sequence per live joinSeq, retained across verified session transfers. */
    shotSequences?: [number, number][];
  };
}

export type CheckpointCapturePayload = Omit<
  AuthoritativeRoomCheckpoint,
  'roomId' | 'roomCode' | 'originalHostPublicId' | 'authorityEpoch' | 'seq' | 'capturedAtMs'
>;

export interface HostMigrationControllerCallbacks {
  sendControlFrame: (channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string) => void;
  getLocalIdentity: () => LocalIdentityRecord | null;
  getDirectReachablePeers: () => Record<string, number>;
  getConnectedPeerIds?: () => readonly string[];
  getLocalHasEngine: () => boolean;
  getMemberCount?: () => number;
  canVoteOnRejoin?: (peer: string, roomId: string) => boolean;
  canAssumeAuthority?: () => boolean;
  getMetaRevision?: () => number;
  captureCheckpointState: () => CheckpointCapturePayload;
  applyCheckpointState: (checkpoint: AuthoritativeRoomCheckpoint) => void;
  onHostInterrupted?: (member: RoomMemberView) => void;
  restoreInterruptedSeats?: (members: RoomMemberView[]) => void;
  onAuthorityChanged?: (snapshot: HostMigrationSnapshot, isLocalActingHost: boolean) => void;
  onMigrationEvent?: (event: HostMigrationEvent) => void;
  onRequestIceRestart?: (unreachablePeerIds: string[]) => void;
  onStateDriftDetected?: (remoteMetaRevision: number, remoteCheckpointSeq: number) => void;
  onStateSyncRequested?: (fromPeerId: string, msg: StateSyncRequestMessage) => void;
  onFormationUpdateRequested?: (fromPeerId: string, msg: FormationUpdateMessage) => void;
  onDiagnostic?: (kind: string, detail: Record<string, unknown>) => void;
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
  enableTimers?: boolean;
  nowFn?: () => number;
}

export interface MigrationRuntimeState {
  electorate?: AuthorityRoster;
  active: boolean;
  roomId: string;
  roomCode: string;
  selfPeerId: string;
  selfPublicId: string;
  originalHostPublicId: string | null;
  originalHostPeerId: string | null;
  actingHostPeerId: string | null;
  actingHostPublicId: string | null;
  authorityEpoch: number;
  status: HostMigrationStatus;
  unreachablePeerIds: string[];
  lastEventMessage: string | null;
  lastTransitionAtMs: number;
  checkpointSeq: number;
  lastWorldSeq: number;
  latestCheckpoint: AuthoritativeRoomCheckpoint | null;
  lastHostHeartbeatMs: number;
  mutationFrozen: boolean;
  pendingElectionExpectedWinner: string | null;
  pendingElectionDeadlineMs: number;
  excludedElectionPeerIds: Set<string>;
  departedPeerIds: Set<string>;
  knownVerifiedPeers?: Map<string, string>;
  ownerReturnRequestedToPeerId: string | null;
  ownerReturnRequestedAtMs?: number;
}

export interface MeshReachabilityMessage {
  type: 'mesh_reachability';
  peerId: string;
  publicPlayerId: string;
  hasLocalEngine: boolean;
  /** Optional member role (`0 = player`, `1 = spectator`); defaults to `0` when omitted. */
  role?: number;
  reachablePeers: Record<string, number>;
  lastWorldSeq: number;
  authorityEpoch: number;
  sentAtMs: number;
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
  unreachableCount?: number;
  memberCount?: number;
  metaRevision?: number;
  sentAtMs: number;
}

export interface HostCheckpointMessage {
  type: 'host_checkpoint';
  checkpoint: AuthoritativeRoomCheckpoint;
}

type HandoverKind = 'voluntary-transfer' | 'departing-host' | 'owner-return' | 'session-transfer';

export interface HostClaimMessage {
  type: 'host_claim';
  certificate?: LeaseCertificate;
  transferKind?: HandoverKind;
  claimedByPeerId: string;
  claimedByPublicId: string;
  originalHostPublicId: string;
  authorityEpoch: number;
  status: HostMigrationStatus;
  unreachablePeerIds: string[];
  memberCount?: number;
  metaRevision?: number;
  checkpoint: AuthoritativeRoomCheckpoint;
  reason: string;
  sentAtMs: number;
  ownerProof?: SignedIdentityResponse;
}

/** Ordered, direct Ch3 only. No configuration or issuer key belongs on the wire. */
export interface RoomTurnMessage {
  type: 'room_turn_credentials';
  roomId: string;
  authorityEpoch: number;
  targetPeerId: string;
  lease: { urls: string[]; username: string; credential: string; expiresAtUnixSec: number } | null;
}

export interface StateSyncRequestMessage {
  type: 'state_sync_request';
  knownAuthorityEpoch?: number;
  fromPeerId: string;
  localMetaRevision: number;
  localArenaEpoch: number;
  requestedAtMs: number;
}

export interface FormationUpdateMessage {
  type: 'formation_update';
  fromPeerId: string;
  team?: 'red' | 'blue';
  formations: MatchStartingFormations;
  sentAtMs: number;
}

export interface OwnerReturnHelloMessage {
  type: 'owner_return_hello';
  peerId: string;
  publicPlayerId: string;
  displayName: string;
  requestedAtMs: number;
  /** Live owner partition asks the deputy to identify itself before reconciling its state. */
  reclaim?: { authorityEpoch: number; nonce: string };
}

export interface OwnerReturnChallengeMessage {
  type: 'owner_return_challenge';
  challenge: IdentityChallenge;
  authorityEpoch: number;
  fromActingHostPeerId: string;
  actingHostProof?: SignedIdentityResponse;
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
  transferKind: HandoverKind;
  authorityEpoch: number;
  targetOwnerPeerId: string;
  targetOwnerPublicId: string;
  fromActingHostPeerId: string;
  fromStatus?: HostMigrationStatus;
  checkpoint: AuthoritativeRoomCheckpoint;
  ownerProof?: SignedIdentityResponse;
}

export interface HostStepDownMessage {
  type: 'host_step_down';
  fromPeerId: string;
  newHostPeerId: string;
  newHostPublicId: string;
  authorityEpoch: number;
  reason: string;
  sentAtMs: number;
}

export type MigrationControlMessage =
  | LeaseRequest | LeaseVote | SessionReceipt | ParticipantNotice
  | MeshReachabilityMessage
  | HostHeartbeatMessage
  | HostCheckpointMessage
  | HostClaimMessage
  | OwnerReturnHelloMessage
  | OwnerReturnChallengeMessage
  | OwnerReturnProofMessage
  | OwnerReturnRejectedMessage
  | HostHandoverSnapshotMessage
  | HostStepDownMessage
  | StateSyncRequestMessage
  | RoomTurnMessage
  | DepartureMessage
  | FormationUpdateMessage;

const VALID_MIGRATION_TYPES = new Set<MigrationControlMessage['type']>([
  'authority_lease', 'authority_vote', 'session_receipt', 'participant_presence',
  'mesh_reachability',
  'host_heartbeat',
  'host_checkpoint',
  'host_claim',
  'owner_return_hello',
  'owner_return_challenge',
  'owner_return_proof',
  'owner_return_rejected',
  'host_handover_snapshot',
  'host_step_down',
  'state_sync_request',
  'room_turn_credentials',
  'member_departure', 'departure_ack',
  'formation_update',
]);

export function createInitialMigrationState(): MigrationRuntimeState {
  return {
    active: false,
    roomId: '',
    roomCode: '',
    selfPeerId: '',
    selfPublicId: '',
    originalHostPublicId: null,
    originalHostPeerId: null,
    actingHostPeerId: null,
    actingHostPublicId: null,
    authorityEpoch: 0,
    status: 'normal',
    unreachablePeerIds: [],
    lastEventMessage: null,
    lastTransitionAtMs: 0,
    checkpointSeq: 0,
    lastWorldSeq: 0,
    latestCheckpoint: null,
    lastHostHeartbeatMs: 0,
    mutationFrozen: false,
    pendingElectionExpectedWinner: null,
    pendingElectionDeadlineMs: 0,
    excludedElectionPeerIds: new Set<string>(),
    departedPeerIds: new Set<string>(),
    knownVerifiedPeers: new Map<string, string>(),
    ownerReturnRequestedToPeerId: null,
    ownerReturnRequestedAtMs: 0,
  };
}

export function recordKnownVerifiedPeer(
  state: Pick<MigrationRuntimeState, 'knownVerifiedPeers'>,
  peerId: string,
  publicPlayerId: string,
): void {
  if (!peerId || !publicPlayerId) return;
  if (!state.knownVerifiedPeers) state.knownVerifiedPeers = new Map<string, string>();
  if (!state.knownVerifiedPeers.has(peerId) && state.knownVerifiedPeers.size >= MAX_KNOWN_VERIFIED_PEERS) {
    const oldest = state.knownVerifiedPeers.keys().next().value;
    if (oldest !== undefined) state.knownVerifiedPeers.delete(oldest);
  }
  state.knownVerifiedPeers.set(peerId, publicPlayerId);
}

export function recordKnownVerifiedMembers(
  state: Pick<MigrationRuntimeState, 'knownVerifiedPeers'>,
  members: readonly RoomMemberView[] | undefined,
): void {
  if (!Array.isArray(members)) return;
  for (const m of members) {
    if (m && m.isVerifiedIdentity && m.peerId && m.publicPlayerId) {
      recordKnownVerifiedPeer(state, m.peerId, m.publicPlayerId);
    }
  }
}

export function snapshotFromState(s: MigrationRuntimeState): HostMigrationSnapshot {
  return {
    originalHostPublicId: s.originalHostPublicId,
    originalHostPeerId: s.originalHostPeerId,
    actingHostPeerId: s.actingHostPeerId,
    actingHostPublicId: s.actingHostPublicId,
    authorityEpoch: s.authorityEpoch,
    status: s.status,
    unreachablePeerIds: [...s.unreachablePeerIds],
    lastEventMessage: s.lastEventMessage,
    lastTransitionAtMs: s.lastTransitionAtMs,
  };
}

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

export function tryDecodeMigrationFrame(bytes: Uint8Array): MigrationControlMessage | null {
  if (!isMigrationFrame(bytes) || bytes.byteLength > MAX_MIGRATION_FRAME_BYTES) return null;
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

export interface DecodedCh3ChunkFrame {
  transferId: number;
  chunkIndex: number;
  chunkCount: number;
  totalLength: number;
  payload: Uint8Array;
}

export function isChunkedControlFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength <= CH3_CHUNK_HEADER_BYTES) return false;
  for (let i = 0; i < CH3_CHUNK_MAGIC.length; i++) {
    if (bytes[i] !== CH3_CHUNK_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Splits a Ch3 control/checkpoint payload exceeding `CH3_CHUNK_MAX_WIRE_BYTES` (12 KB) into
 * ordered `SMK1`-prefixed chunks so every emitted SCTP message stays strictly `<= 12 KB`.
 */
export function encodeCh3Chunks(
  payload: Uint8Array,
  transferId: number,
  maxPayloadBytes = CH3_CHUNK_MAX_PAYLOAD_BYTES,
): Uint8Array[] {
  const safeMaxPayload = Math.max(
    64,
    Math.min(CH3_CHUNK_MAX_PAYLOAD_BYTES, Math.floor(maxPayloadBytes)),
  );
  const totalLength = payload.byteLength;
  if (totalLength === 0 || totalLength > MAX_MIGRATION_FRAME_BYTES) {
    throw new Error(`Invalid Ch3 chunk payload size: ${totalLength}`);
  }
  const chunkCount = Math.ceil(totalLength / safeMaxPayload);
  if (chunkCount < 1 || chunkCount > CH3_MAX_CHUNK_COUNT) {
    throw new Error(`Ch3 chunk count exceeds limit (${chunkCount} > ${CH3_MAX_CHUNK_COUNT})`);
  }

  const tid = transferId >>> 0;
  const out: Uint8Array[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * safeMaxPayload;
    const end = Math.min(totalLength, start + safeMaxPayload);
    const slice = payload.subarray(start, end);
    const frame = new Uint8Array(CH3_CHUNK_HEADER_BYTES + slice.byteLength);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    frame.set(CH3_CHUNK_MAGIC, 0);
    view.setUint32(4, tid, false);
    view.setUint16(8, i, false);
    view.setUint16(10, chunkCount, false);
    view.setUint32(12, totalLength >>> 0, false);
    frame.set(slice, CH3_CHUNK_HEADER_BYTES);
    out.push(frame);
  }
  return out;
}

export function tryDecodeCh3Chunk(bytes: Uint8Array): DecodedCh3ChunkFrame | null {
  if (!isChunkedControlFrame(bytes) || bytes.byteLength > CH3_CHUNK_MAX_WIRE_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const transferId = view.getUint32(4, false);
  const chunkIndex = view.getUint16(8, false);
  const chunkCount = view.getUint16(10, false);
  const totalLength = view.getUint32(12, false);
  const payload = bytes.subarray(CH3_CHUNK_HEADER_BYTES);

  if (
    chunkCount < 1 ||
    chunkCount > CH3_MAX_CHUNK_COUNT ||
    chunkIndex >= chunkCount ||
    totalLength === 0 ||
    totalLength > MAX_MIGRATION_FRAME_BYTES ||
    payload.byteLength === 0 ||
    payload.byteLength > CH3_CHUNK_MAX_PAYLOAD_BYTES
  ) {
    return null;
  }

  return { transferId, chunkIndex, chunkCount, totalLength, payload };
}

interface PendingCh3Transfer {
  chunkCount: number;
  totalLength: number;
  receivedCount: number;
  receivedBytes: number;
  chunks: Array<Uint8Array | undefined>;
  updatedAtMs: number;
}

/**
 * Bounded per-peer reassembler for `SMK1` chunked Ch3 control/checkpoint frames.
 */
export class Ch3ChunkReassembler {
  private readonly byPeer = new Map<string, Map<number, PendingCh3Transfer>>();

  clear(): void {
    this.byPeer.clear();
  }

  deletePeer(peerId: string): void {
    this.byPeer.delete(peerId);
  }

  ingest(peerId: string, bytes: Uint8Array, nowMs = Date.now()): Uint8Array | null {
    if (!peerId) return null;
    const chunk = tryDecodeCh3Chunk(bytes);
    if (!chunk) return null;

    let peerMap = this.byPeer.get(peerId);
    if (!peerMap) {
      if (this.byPeer.size >= CH3_MAX_TRACKED_PEERS) {
        const oldestPeer = this.byPeer.keys().next().value;
        if (oldestPeer !== undefined) this.byPeer.delete(oldestPeer);
      }
      peerMap = new Map<number, PendingCh3Transfer>();
      this.byPeer.set(peerId, peerMap);
    }

    // Sweep stale incomplete transfers for this peer.
    for (const [tid, pending] of peerMap.entries()) {
      if (nowMs - pending.updatedAtMs > CH3_REASSEMBLY_TTL_MS) {
        peerMap.delete(tid);
      }
    }

    let transfer = peerMap.get(chunk.transferId);
    if (!transfer) {
      if (peerMap.size >= CH3_MAX_INFLIGHT_PER_PEER) {
        const oldestTid = peerMap.keys().next().value;
        if (oldestTid !== undefined) peerMap.delete(oldestTid);
      }
      transfer = {
        chunkCount: chunk.chunkCount,
        totalLength: chunk.totalLength,
        receivedCount: 0,
        receivedBytes: 0,
        chunks: new Array<Uint8Array | undefined>(chunk.chunkCount),
        updatedAtMs: nowMs,
      };
      peerMap.set(chunk.transferId, transfer);
    } else if (
      transfer.chunkCount !== chunk.chunkCount ||
      transfer.totalLength !== chunk.totalLength
    ) {
      peerMap.delete(chunk.transferId);
      return null;
    }

    transfer.updatedAtMs = nowMs;
    if (transfer.chunks[chunk.chunkIndex] === undefined) {
      const copy = chunk.payload.slice();
      transfer.chunks[chunk.chunkIndex] = copy;
      transfer.receivedCount += 1;
      transfer.receivedBytes += copy.byteLength;
      if (transfer.receivedBytes > transfer.totalLength) {
        peerMap.delete(chunk.transferId);
        return null;
      }
    }

    if (transfer.receivedCount < transfer.chunkCount) {
      return null;
    }

    peerMap.delete(chunk.transferId);
    if (peerMap.size === 0) {
      this.byPeer.delete(peerId);
    }

    if (transfer.receivedBytes !== transfer.totalLength) {
      return null;
    }

    const out = new Uint8Array(transfer.totalLength);
    let offset = 0;
    for (let i = 0; i < transfer.chunkCount; i++) {
      const part = transfer.chunks[i];
      if (!part || offset + part.byteLength > out.byteLength) {
        return null;
      }
      out.set(part, offset);
      offset += part.byteLength;
    }
    return offset === transfer.totalLength ? out : null;
  }
}

export function isValidEpoch(epoch: unknown): epoch is number {
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 1;
}

export function sanitizeNonceSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'peer';
}

export function sanitizeReachablePeers(raw: unknown): Record<string, number> {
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

export function compareStringsLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function cloneCheckpoint(cp: AuthoritativeRoomCheckpoint): AuthoritativeRoomCheckpoint {
  return JSON.parse(JSON.stringify(cp)) as AuthoritativeRoomCheckpoint;
}

export function buildCheckpointSnapshot(
  state: MigrationRuntimeState,
  epoch: number,
  capturedAtMs: number,
  live: CheckpointCapturePayload,
): AuthoritativeRoomCheckpoint {
  const fallback = state.latestCheckpoint;
  // A map switch or reset explicitly clears the tick, poses and device overrides.
  const { matchTick, robotStates, propState, members } = live;
  const controlRemainder: ControlRemainderSnapshot = {
    red: live.controlRemainder?.red ?? matchTick?.red?.controlRemainder ?? fallback?.controlRemainder.red ?? 0,
    blue: live.controlRemainder?.blue ?? matchTick?.blue?.controlRemainder ?? fallback?.controlRemainder.blue ?? 0,
  };

  const syncedMatchTick = matchTick ? (JSON.parse(JSON.stringify(matchTick)) as MatchTickMsg) : null;
  if (syncedMatchTick) {
    if (syncedMatchTick.red || controlRemainder.red !== 0) {
      syncedMatchTick.red = { ...(syncedMatchTick.red ?? {}), controlRemainder: controlRemainder.red };
    }
    if (syncedMatchTick.blue || controlRemainder.blue !== 0) {
      syncedMatchTick.blue = { ...(syncedMatchTick.blue ?? {}), controlRemainder: controlRemainder.blue };
    }
  }

  const resolvedRoomMeta = live.roomMeta ?? fallback?.roomMeta ?? null;
  const resolvedMetaRevision =
    typeof live.metaRevision === 'number' && Number.isSafeInteger(live.metaRevision) && live.metaRevision > 0
      ? live.metaRevision
      : typeof resolvedRoomMeta?.revision === 'number' && Number.isSafeInteger(resolvedRoomMeta.revision) && resolvedRoomMeta.revision > 0
        ? resolvedRoomMeta.revision
        : fallback?.metaRevision;
  const resolvedArenaEpoch =
    typeof live.arenaEpoch === 'number' && Number.isSafeInteger(live.arenaEpoch) && live.arenaEpoch >= 0
      ? live.arenaEpoch
      : typeof syncedMatchTick?.resetSequence === 'number' && Number.isSafeInteger(syncedMatchTick.resetSequence) && syncedMatchTick.resetSequence >= 0
        ? syncedMatchTick.resetSequence
        : fallback?.arenaEpoch;
  const resolvedVenueId = live.venueId ?? fallback?.venueId;
  const sourceFormations = live.startingFormations ?? fallback?.startingFormations;
  const resolvedFormations: MatchStartingFormations | undefined = sourceFormations
    ? {
        red: { ...sourceFormations.red },
        blue: { ...sourceFormations.blue },
        ...(sourceFormations.red3v3 ? { red3v3: { ...sourceFormations.red3v3 } } : {}),
        ...(sourceFormations.blue3v3 ? { blue3v3: { ...sourceFormations.blue3v3 } } : {}),
      }
    : undefined;

  return {
    roomId: state.roomId,
    roomCode: state.roomCode,
    ...(state.electorate ? { electorate: state.electorate } : {}),
    originalHostPublicId: state.originalHostPublicId ?? fallback?.originalHostPublicId ?? state.selfPublicId,
    authorityEpoch: epoch,
    ...(resolvedMetaRevision !== undefined ? { metaRevision: resolvedMetaRevision } : {}),
    ...(resolvedArenaEpoch !== undefined ? { arenaEpoch: resolvedArenaEpoch } : {}),
    ...(resolvedVenueId !== undefined ? { venueId: resolvedVenueId } : {}),
    ...(resolvedFormations !== undefined ? { startingFormations: resolvedFormations } : {}),
    seq: state.checkpointSeq,
    capturedAtMs,
    matchTick: syncedMatchTick,
    controlRemainder,
    roomMeta: resolvedRoomMeta,
    lobbyRules: { ...DEFAULT_LOBBY_RULES, ...(fallback?.lobbyRules ?? {}), ...(live.lobbyRules ?? {}) },
    robotParameters: live.robotParameters,
    propState: propState.map((p) => ({ ...p })),
    robotStates: robotStates.map((r) => ({
      ...r,
      position: { ...r.position },
      orientation: { ...r.orientation },
      linearVelocity: { ...r.linearVelocity },
      joints: { ...r.joints },
    })),
    members: members.map((m) => ({ ...m })),
    ...(state.unreachablePeerIds.length ? { unreachablePeerIds: [...state.unreachablePeerIds] } : {}),
    ...(live.membership ? { membership: live.membership } : {}),
  };
}

export function rewriteMembersForAuthority(params: {
  members: readonly RoomMemberView[];
  originalHostPublicId: string | null;
  selfPeerId: string;
  localHasEngine: boolean;
  newActingHostPeerId: string;
  newActingHostPublicId: string;
  newActingHostDisplayName?: string;
}): RoomMemberView[] {
  const { originalHostPublicId: origPub, newActingHostPeerId, newActingHostPublicId } = params;
  const deduped: RoomMemberView[] = [];
  let foundActing = false;

  for (const m of params.members) {
    if (newActingHostPublicId && m.publicPlayerId === newActingHostPublicId && m.peerId !== newActingHostPeerId) {
      continue;
    }
    const isActing = m.peerId === newActingHostPeerId;
    if (isActing) foundActing = true;
    const resolvedPublicId = isActing && newActingHostPublicId ? newActingHostPublicId : m.publicPlayerId;
    const isOrig = Boolean(origPub && resolvedPublicId === origPub);
    deduped.push({
      ...m,
      publicPlayerId: resolvedPublicId,
      ...(isActing && params.newActingHostDisplayName ? { displayName: params.newActingHostDisplayName } : {}),
      isOwner: isActing,
      isActingHost: isActing,
      isOriginalOwner: isOrig,
      isAdmin: isActing || isOrig || m.isAdmin,
      ...(isActing ? { isOnline: true, isVerifiedIdentity: true } : {}),
    });
  }

  if (!foundActing) {
    const isOrig = Boolean(origPub && newActingHostPublicId === origPub);
    const isSelf = newActingHostPeerId === params.selfPeerId;
    deduped.unshift({
      peerId: newActingHostPeerId,
      publicPlayerId: newActingHostPublicId,
      displayName: params.newActingHostDisplayName || newActingHostPublicId || newActingHostPeerId,
      role: 0,
      robotId: 0,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: true,
      isAdmin: true,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: isSelf ? 'local-host' : 'lan-direct',
      rttMs: isSelf ? 0 : -1,
      hasLocalEngine: isSelf ? params.localHasEngine : false,
      isOriginalOwner: isOrig,
      isActingHost: true,
    });
  }

  return deduped;
}
