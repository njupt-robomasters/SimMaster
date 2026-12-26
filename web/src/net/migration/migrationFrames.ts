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

export const DEFAULT_GOSSIP_INTERVAL_MS = 1500;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 1000;
export const DEFAULT_HOST_TIMEOUT_MS = 8000;
export const DEFAULT_CHECKPOINT_INTERVAL_MS = 2000;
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
  getMetaRevision?: () => number;
  captureCheckpointState: () => CheckpointCapturePayload;
  applyCheckpointState: (checkpoint: AuthoritativeRoomCheckpoint) => void;
  onAuthorityChanged?: (snapshot: HostMigrationSnapshot, isLocalActingHost: boolean) => void;
  onMigrationEvent?: (event: HostMigrationEvent) => void;
  onRequestIceRestart?: (unreachablePeerIds: string[]) => void;
  onStateDriftDetected?: (remoteMetaRevision: number, remoteCheckpointSeq: number) => void;
  onStateSyncRequested?: (fromPeerId: string, msg: StateSyncRequestMessage) => void;
  onFormationUpdateRequested?: (fromPeerId: string, msg: FormationUpdateMessage) => void;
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

export interface HostClaimMessage {
  type: 'host_claim';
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

export interface StateSyncRequestMessage {
  type: 'state_sync_request';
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
  | FormationUpdateMessage;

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
  'host_step_down',
  'state_sync_request',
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
  const matchTick = live.matchTick ?? fallback?.matchTick ?? null;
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

  const robotStates = live.robotStates?.length ? live.robotStates : (fallback?.robotStates ?? []);
  const propState = live.propState?.length ? live.propState : (fallback?.propState ?? []);
  const members = live.members?.length ? live.members : (fallback?.members ?? []);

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
    robotParameters: live.robotParameters ?? fallback?.robotParameters ?? null,
    propState: propState.map((p) => ({ ...p })),
    robotStates: robotStates.map((r) => ({
      ...r,
      position: { ...r.position },
      orientation: { ...r.orientation },
      linearVelocity: { ...r.linearVelocity },
      joints: { ...r.joints },
    })),
    members: members.map((m) => ({ ...m })),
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
