import { readSeatVehicles, type SeatVehicles } from '@/sim/seatVehicles';
import {
  DEFAULT_LOBBY_RULES,
  MinimapVisibilityMode,
  MatchStage,
  createDefaultMatchFormations,
  getDefaultLobbyRulesForMode,
  type ArenaId,
  type EngineCapabilities,
  type HostMigrationEvent,
  type HostMigrationSnapshot,
  type LobbyRules,
  type MatchStartingFormations,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type VenueId,
} from '@/contracts';
import { isNatType, type NatSummary } from '@/contracts/NatTypes';
import { RoomMembership } from './RoomMembership';
import {
  APP_VERSION,
  FieldOperation,
  type MatchTickMsg,
  type PropPoseStateMsg,
  type RobotParametersStateMsg,
  type RoomMetaMsg,
} from '../ProtoCodec';
import type { RemoteRobotSyncAdapter, RemoteRobotSyncSnapshotEntry } from '../RemoteRobotSyncAdapter';
import type { ResolvedIceConfig } from '../TurnCredentialResolver';
import { RoomAudioClock } from '../sync/RoomAudioClock';
import type {
  AuthoritativeRoomCheckpoint,
  CheckpointCapturePayload,
  ControlRemainderSnapshot,
  FormationUpdateMessage,
  HostMigrationControllerCallbacks,
  StateSyncRequestMessage,
} from '../migration/migrationFrames';
import type { LocalIdentityRecord } from '@/identity/IdentityService';
import {
  arenaIdToFormat,
  arenaIdToMaxMembers,
  isValidVenueId,
  wireFormatToArenaId,
} from '../sync/ArenaMapCodec';
import {
  AuthoritativeRoomStore,
  cloneStartingFormations,
  sanitizeStartingFormations,
  type RoomAuthorityFence,
} from '../sync/AuthoritativeRoomStore';
import {
  encodeRoomShareCode,
  evaluateSeatEligibility,
  type HostRoomOptions,
  type MultiplayerSnapshot,
  type ParsedRoomShareCode,
  type SeatEligibility,
} from './roomShareAndDirectory';

const MAX_MATCH_TICK_ROBOTS = 64;

/** RoomMeta member projection where `profileId` is omitted when absent from `simConfig.slotVehicles`. */
export type InboundRoomMetaMember = Omit<RoomMemberView, 'profileId'> & {
  profileId?: string;
};

const ARENA_ID_TO_FORMAT: Record<ArenaId, string> = {
  lab_flat: 'LAB',
  rmul2027_1v1: '1V1',
  rmul2027_3v3: '3V3',
  rmuc2027_7v7: '7V7',
};

const VALID_MATCH_FORMATS = new Set<string>(['LAB', '1V1', '3V3', '7V7']);

export function resolveAuthoritativeArenaId(mapId: unknown): ArenaId | null {
  if (typeof mapId !== 'string') return null;
  const trimmed = mapId.trim();
  return Object.prototype.hasOwnProperty.call(ARENA_ID_TO_FORMAT, trimmed)
    ? (trimmed as ArenaId)
    : null;
}

export function resolveAuthoritativeFormat(format: unknown, arenaId: ArenaId | null): string | null {
  if (arenaId) return ARENA_ID_TO_FORMAT[arenaId];
  if (typeof format === 'string') {
    const upper = format.trim().toUpperCase();
    if (VALID_MATCH_FORMATS.has(upper)) return upper;
  }
  return null;
}

export function sanitizeLobbyRules(
  raw: unknown,
  fallback: LobbyRules = DEFAULT_LOBBY_RULES,
): LobbyRules {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const r = raw as Record<string, unknown>;
  const minimapRaw = r.minimapVisibility;
  const minimapVisibility =
    minimapRaw === MinimapVisibilityMode.Off ||
    minimapRaw === MinimapVisibilityMode.TeamOnly ||
    minimapRaw === MinimapVisibilityMode.Both
      ? minimapRaw
      : fallback.minimapVisibility;
  return {
    allowDirectControl: typeof r.allowDirectControl === 'boolean' ? r.allowDirectControl : fallback.allowDirectControl,
    allowExtraCameras: typeof r.allowExtraCameras === 'boolean' ? r.allowExtraCameras : fallback.allowExtraCameras,
    allowManualSentryControl:
      typeof r.allowManualSentryControl === 'boolean' ? r.allowManualSentryControl : fallback.allowManualSentryControl,
    allowRobotUpright: typeof r.allowRobotUpright === 'boolean' ? r.allowRobotUpright : fallback.allowRobotUpright,
    allowDebugMode: typeof r.allowDebugMode === 'boolean' ? r.allowDebugMode : fallback.allowDebugMode,
    minimapVisibility,
    allowOverheadHealthBars:
      typeof r.allowOverheadHealthBars === 'boolean' ? r.allowOverheadHealthBars : fallback.allowOverheadHealthBars,
    showEnemyInfo: typeof r.showEnemyInfo === 'boolean' ? r.showEnemyInfo : fallback.showEnemyInfo,
    allowReturnToSpawn: typeof r.allowReturnToSpawn === 'boolean' ? r.allowReturnToSpawn : fallback.allowReturnToSpawn,
    followHostRobotParams:
      typeof r.followHostRobotParams === 'boolean' ? r.followHostRobotParams : fallback.followHostRobotParams,
  };
}

export function isValidMatchTick(tick: MatchTickMsg | undefined): tick is MatchTickMsg {
  if (!tick || typeof tick !== 'object') return false;
  if (tick.sequence !== undefined && (!Number.isSafeInteger(tick.sequence) || tick.sequence < 0)) return false;
  if (tick.resetSequence !== undefined && (!Number.isSafeInteger(tick.resetSequence) || tick.resetSequence < 0)) return false;
  if (
    !isOptionalFiniteNumber(tick.phaseRemainingSeconds) ||
    !isOptionalFiniteNumber(tick.elapsed) ||
    !isOptionalFiniteNumber(tick.redGold) ||
    !isOptionalFiniteNumber(tick.blueGold) ||
    !isOptionalFiniteNumber(tick.redBaseHp) ||
    !isOptionalFiniteNumber(tick.blueBaseHp) ||
    !isOptionalFiniteNumber(tick.redOutpostHp) ||
    !isOptionalFiniteNumber(tick.blueOutpostHp) ||
    !isOptionalFiniteNumber(tick.red?.controlRemainder) ||
    !isOptionalFiniteNumber(tick.blue?.controlRemainder)
  ) {
    return false;
  }
  if (tick.robots) {
    if (tick.robots.length > MAX_MATCH_TICK_ROBOTS) return false;
    for (const r of tick.robots) {
      if (
        !r ||
        !isOptionalFiniteNumber(r.hp) ||
        !isOptionalFiniteNumber(r.maxHp) ||
        !isOptionalFiniteNumber(r.currentHeat) ||
        !isOptionalFiniteNumber(r.chassisPowerWatts) ||
        !isOptionalFiniteNumber(r.chassisPowerLimitWatts) ||
        !isOptionalFiniteNumber(r.baseChassisPowerLimitWatts) ||
        !isOptionalFiniteNumber(r.respawnPowerBoost) ||
        !isOptionalFiniteNumber(r.respawnCount) ||
        !isOptionalFiniteNumber(r.customCoolingRate)
      ) {
        return false;
      }
    }
  }
  return true;
}

export function sanitizeRobotParameters(
  params: RobotParametersStateMsg | null | undefined,
): RobotParametersStateMsg | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out as RobotParametersStateMsg;
}

const PROTO3_ZERO_LOBBY_RULES: LobbyRules = {
  allowDirectControl: false,
  allowExtraCameras: false,
  allowManualSentryControl: false,
  allowRobotUpright: false,
  allowDebugMode: false,
  minimapVisibility: MinimapVisibilityMode.Off,
  allowOverheadHealthBars: false,
  showEnemyInfo: false,
  allowReturnToSpawn: false,
  followHostRobotParams: false,
};

export function extractLobbyRulesFromMeta(rules: NonNullable<RoomMetaMsg['rules']>): LobbyRules {
  return sanitizeLobbyRules(rules, PROTO3_ZERO_LOBBY_RULES);
}

export function applyDirectControlRuleToMembers(
  members: readonly RoomMemberView[],
  allowDirectControl: boolean,
  selfPublicId: string | undefined,
  isHost: boolean,
): RoomMemberView[] {
  return members.map((member) =>
    !allowDirectControl &&
    !member.hasLocalEngine &&
    member.role === 0 &&
    (!selfPublicId || member.publicPlayerId === selfPublicId || isHost)
      ? { ...member, role: 1, robotId: 0, isReady: false }
      : member,
  );
}

export function buildHostedLobbyEntry(snapshot: MultiplayerSnapshot, hostName: string): RoomDirectoryEntry | null {
  if (!snapshot.isHost || !snapshot.roomId || !snapshot.roomCode) return null;
  const natSummary: NatSummary = {};
  let memberCount = 0;
  for (const member of snapshot.members) {
    if (!member.isOnline || !member.isVerifiedIdentity) continue;
    const natType = isNatType(member.natType) ? member.natType : 'unknown';
    natSummary[natType] = (natSummary[natType] ?? 0) + 1;
    memberCount++;
  }
  return {
    roomId: snapshot.roomId,
    protocolVersion: APP_VERSION,
    roomCode: snapshot.roomCode,
    roomName: snapshot.roomName,
    hostName,
    arenaId: snapshot.arenaId,
    venueId: snapshot.venueId,
    format: snapshot.format,
    memberCount,
    natSummary,
    maxMembers: snapshot.maxMembers,
    hasPassword: snapshot.hasPassword,
    allowDirectControl: snapshot.rules.allowDirectControl,
    source: 'webrtc-public',
    lastSeenMs: Date.now(),
  };
}

export function buildHostedSnapshotPatch(params: {
  fence: RoomAuthorityFence;
  roomId: string; roomCode: string; format: string; maxMembers: number;
  allowJoin: boolean; publicVisible: boolean; rules: LobbyRules;
  seatEligibility: SeatEligibility; hostMember: RoomMemberView;
  iceConfig: ResolvedIceConfig; robotParameters: RobotParametersStateMsg | null;
  startingFormations?: MatchStartingFormations;
  options: HostRoomOptions;
}): Partial<MultiplayerSnapshot> {
  return {
    status: 'hosting', isHost: true, transportKind: 'webrtc',
    roomId: params.roomId, roomCode: params.roomCode, roomName: params.options.roomName,
    shareCode: encodeRoomShareCode(params.roomCode, params.options.customRelays),
    arenaId: params.options.arenaId, venueId: params.options.venueId, format: params.format,
    maxMembers: params.maxMembers, hasPassword: Boolean(params.options.password),
    allowJoin: params.allowJoin, publicVisible: params.publicVisible,
    rules: params.rules, seatEligibility: params.seatEligibility, members: [params.hostMember],
    activeIceConfig: params.iceConfig, localConnectionPath: 'local-host', lastError: null,
    robotParameters: params.robotParameters,
    metaRevision: params.fence.metaRevision,
    arenaEpoch: params.fence.arenaEpoch,
    startingFormations: params.startingFormations
      ? cloneStartingFormations(params.startingFormations)
      : createDefaultMatchFormations(),
    propStates: [],
  };
}

export function buildJoinWebRtcSnapshotPatch(
  parsed: ParsedRoomShareCode,
  iceConfig: ResolvedIceConfig,
  initialRoomMeta?: {
    roomName?: string;
    arenaId?: ArenaId;
    venueId?: VenueId;
    format?: string;
    hasPassword?: boolean;
    rules?: LobbyRules;
    seatEligibility?: SeatEligibility;
  },
): Partial<MultiplayerSnapshot> {
  return {
    status: 'joining', isHost: false, transportKind: 'webrtc',
    roomId: `room_${parsed.roomCode}`, roomCode: parsed.roomCode, shareCode: parsed.rawShareCode,
    ...(initialRoomMeta?.roomName ? { roomName: initialRoomMeta.roomName } : {}),
    ...(initialRoomMeta?.arenaId ? { arenaId: initialRoomMeta.arenaId } : {}),
    ...(initialRoomMeta?.venueId ? { venueId: initialRoomMeta.venueId } : {}),
    ...(initialRoomMeta?.format ? { format: initialRoomMeta.format } : {}),
    ...(initialRoomMeta?.hasPassword !== undefined ? { hasPassword: initialRoomMeta.hasPassword } : {}),
    ...(initialRoomMeta?.rules ? { rules: initialRoomMeta.rules } : {}),
    ...(initialRoomMeta?.seatEligibility ? { seatEligibility: initialRoomMeta.seatEligibility } : {}),
    activeIceConfig: iceConfig, localConnectionPath: 'connecting', lastError: null,
    metaRevision: 0,
    arenaEpoch: 0,
    startingFormations: createDefaultMatchFormations(),
    propStates: [],
  };
}

export function buildIdleSnapshotPatch(
  hostMigration: HostMigrationSnapshot,
  capabilities?: EngineCapabilities,
  restoredRobotParameters: RobotParametersStateMsg | null = null,
  arenaId: ArenaId = 'rmuc2027_7v7',
): Partial<MultiplayerSnapshot> {
  const defaultRules: LobbyRules = getDefaultLobbyRulesForMode(arenaId, false);
  return {
    status: 'idle', isHost: false, transportKind: 'none', roomId: null, roomCode: null,
    roomName: '', shareCode: null, maxMembers: 6, hasPassword: false, allowJoin: true, publicVisible: false,
    rules: defaultRules,
    ...(capabilities ? { seatEligibility: evaluateSeatEligibility(defaultRules, capabilities) } : {}),
    members: [], localConnectionPath: 'connecting', hostMigration, activeIceConfig: null,
    robotParameters: restoredRobotParameters,
    metaRevision: 0,
    arenaEpoch: 0,
    startingFormations: createDefaultMatchFormations(),
    propStates: [],
  };
}

export function createMigrationControllerCallbacks(deps: {
  stateSync: MultiplayerStateSync;
  remoteSync: RemoteRobotSyncAdapter;
  getSnapshot: () => MultiplayerSnapshot;
  getCapabilities: () => EngineCapabilities;
  getLocalIdentity: () => LocalIdentityRecord | null;
  getDirectReachablePeers: () => Record<string, number>;
  getConnectedPeerIds?: () => readonly string[];
  canVoteOnRejoin?: (peer: string, roomId: string) => boolean;
  canAssumeAuthority?: () => boolean;
  shouldApplyCheckpoint?: (cp: AuthoritativeRoomCheckpoint) => boolean;
  onHostInterrupted?: (member: RoomMemberView) => void;
  restoreInterruptedSeats?: (members: RoomMemberView[]) => void;
  sendControlFrame: (ch: 0 | 1 | 2 | 3, bytes: Uint8Array, target?: string) => void;
  requestIceRestart: (ids: string[]) => void;
  recordWorldSequence: (seq: number) => void;
  getMigrationSnapshot: () => HostMigrationSnapshot;
  updateSnapshot: (patch: Partial<MultiplayerSnapshot>) => void;
  notifyMigrationEvent: (ev: HostMigrationEvent) => void;
  onAuthorityTransition?: (migSnap: HostMigrationSnapshot, isLocalActingHost: boolean, prevActingHostPeerId: string | null) => void;
  onHostCheckpointApplied?: (cp: AuthoritativeRoomCheckpoint, appliedMatchTick?: MatchTickMsg) => void;
  onStateDriftDetected?: (remoteMetaRevision: number, remoteCheckpointSeq: number) => void;
  onStateSyncRequested?: (fromPeerId: string, msg: StateSyncRequestMessage) => void;
  onFormationUpdateRequested?: (fromPeerId: string, msg: FormationUpdateMessage) => void;
  onDiagnostic?: (kind: string, detail: Record<string, unknown>) => void;
}): HostMigrationControllerCallbacks {
  let prevActingHostPeerId: string | null = null;
  return {
    sendControlFrame: deps.sendControlFrame,
    getLocalIdentity: deps.getLocalIdentity,
    getDirectReachablePeers: deps.getDirectReachablePeers,
    getConnectedPeerIds: deps.getConnectedPeerIds,
    canVoteOnRejoin: deps.canVoteOnRejoin,
    canAssumeAuthority: deps.canAssumeAuthority,
    onHostInterrupted: deps.onHostInterrupted,
    restoreInterruptedSeats: deps.restoreInterruptedSeats,
    getLocalHasEngine: () => deps.getCapabilities().localEngineConnected,
    getMemberCount: () => deps.getSnapshot().members.filter((m) => m.isOnline && m.isVerifiedIdentity).length,
    getMetaRevision: () => deps.stateSync.getAuthorityFence().metaRevision,
    captureCheckpointState: () => deps.stateSync.captureCheckpointState(deps.getSnapshot(), deps.remoteSync),
    applyCheckpointState: (cp) => {
      if (deps.shouldApplyCheckpoint?.(cp) === false) return;
      let appliedMatchTick: MatchTickMsg | undefined;
      const applied = deps.stateSync.applyAuthoritativeCheckpoint(
        cp,
        deps.getSnapshot(),
        deps.getCapabilities(),
        deps.remoteSync,
        deps.recordWorldSequence,
        (tick) => { appliedMatchTick = tick; },
      );
      if (!applied.members) return;
      deps.updateSnapshot({ ...applied, hostMigration: deps.getMigrationSnapshot() });
      deps.onHostCheckpointApplied?.(cp, appliedMatchTick);
    },
    onAuthorityChanged: (migSnap, isLocalActingHost) => {
      const previous = prevActingHostPeerId;
      prevActingHostPeerId = migSnap.actingHostPeerId;
      if (
        !isLocalActingHost &&
        migSnap.actingHostPeerId &&
        previous !== null &&
        previous !== migSnap.actingHostPeerId
      ) {
        deps.stateSync.rebaseForHostSwitch(migSnap.authorityEpoch);
      } else {
        deps.stateSync.syncAuthorityEpoch(migSnap.authorityEpoch);
      }
      const snap = deps.getSnapshot();
      deps.updateSnapshot({
        isHost: isLocalActingHost,
        localConnectionPath: isLocalActingHost ? 'local-host' : snap.localConnectionPath,
        robotParameters: deps.stateSync.resolveEffectiveRobotParameters(isLocalActingHost, snap.rules.followHostRobotParams),
        hostMigration: migSnap,
      });
      deps.onAuthorityTransition?.(migSnap, isLocalActingHost, previous);
    },
    onMigrationEvent: (ev) => {
      deps.updateSnapshot({ hostMigration: deps.getMigrationSnapshot() });
      deps.notifyMigrationEvent(ev);
    },
    onRequestIceRestart: deps.requestIceRestart,
    onStateDriftDetected: deps.onStateDriftDetected,
    onStateSyncRequested: deps.onStateSyncRequested,
    onFormationUpdateRequested: deps.onFormationUpdateRequested,
    onDiagnostic: deps.onDiagnostic,
  };
}

/**
 * Maintains synchronized room metadata, monotonic `(authorityEpoch, metaRevision, arenaEpoch)` fencing,
 * `MatchTick` sequence state, prop overrides, robot physical parameters, starting formations,
 * and unified checkpoint capture/replay for `UnifiedMultiplayerManager`.
 */
export class MultiplayerStateSync {
  readonly roomStore = new AuthoritativeRoomStore();
  readonly audioClock = new RoomAudioClock();
  readonly membership: RoomMembership;

  constructor(now?: () => number) {
    this.membership = new RoomMembership(now);
  }

  private latestMatchTick: MatchTickMsg | null = null;
  private lastMatchTickSequence = -1;
  private lastMatchResetSequence = -1;
  private latestControlRemainder: ControlRemainderSnapshot = { red: 0, blue: 0 };
  private latestRoomMeta: RoomMetaMsg | null = null;
  private latestRobotParameters: RobotParametersStateMsg | null = null;
  private localRobotParameters: RobotParametersStateMsg | null = null;
  private latestPropStates: PropPoseStateMsg[] = [];

  clear(): void {
    this.roomStore.reset();
    this.membership.clear();
    this.audioClock.reset();
    this.latestMatchTick = null;
    this.lastMatchTickSequence = -1;
    this.lastMatchResetSequence = -1;
    this.latestControlRemainder = { red: 0, blue: 0 };
    this.latestRoomMeta = null;
    this.latestRobotParameters = null;
    this.latestPropStates = [];
  }

  getAuthorityFence(): RoomAuthorityFence {
    return this.roomStore.getFence();
  }

  /** Replay only the tick already accepted from Ch1 or a checkpoint for the current arena. */
  getAcceptedMatchTick(): MatchTickMsg | null {
    const tick = this.latestMatchTick;
    if (!tick || (tick.resetSequence ?? 0) < this.roomStore.getFence().arenaEpoch) return null;
    const arena = wireFormatToArenaId(tick.format);
    if (arena && arena !== this.roomStore.getState().arenaId) return null;
    return structuredClone(tick);
  }

  syncAudioTick(tick: MatchTickMsg, authority: string): void {
    this.audioClock.receive(tick, this.latestRoomMeta, authority);
  }

  /** Command-driven snapshots and periodic bridge ticks share one outgoing sequence. */
  nextHostTickSequence(sequence: number, resetSequence: number): number {
    return resetSequence === this.lastMatchResetSequence
      ? Math.max(this.lastMatchTickSequence + 1, sequence) : sequence;
  }

  syncCheckpointAudio(checkpoint: AuthoritativeRoomCheckpoint, authority: string): void {
    const { roomMeta, matchTick } = checkpoint;
    if (!roomMeta || roomMeta !== this.latestRoomMeta || !matchTick || !this.latestMatchTick) return;
    const latest = this.latestMatchTick;
    // A newer Ch1 packet may already have advanced the sequence in this same pause.
    // The accepted checkpoint still carries the exact paired cursor when its tick is redundant.
    if (matchTick.stage !== latest.stage || matchTick.resetSequence !== latest.resetSequence) return;
    if (matchTick.sequence !== latest.sequence &&
        (matchTick.stage !== MatchStage.Paused || matchTick.metaRevision !== latest.metaRevision)) return;
    this.audioClock.receive(matchTick, roomMeta, authority, true);
  }

  syncAuthorityEpoch(epoch: number): void {
    this.roomStore.syncAuthorityEpoch(epoch);
  }

  rebaseForHostSwitch(authorityEpoch?: number): void {
    this.roomStore.rebaseForHostSwitch(authorityEpoch);
    this.lastMatchTickSequence = -1;
  }

  syncArenaEpoch(epoch: number): number {
    const next = this.roomStore.syncArenaEpoch(epoch);
    if (next > this.lastMatchResetSequence) {
      this.lastMatchResetSequence = next;
    }
    return next;
  }

  bumpArenaEpoch(minEpoch?: number): number {
    const next = this.roomStore.bumpArenaEpoch(minEpoch);
    if (next > this.lastMatchResetSequence) {
      this.lastMatchResetSequence = next;
      this.lastMatchTickSequence = -1;
      this.latestMatchTick = null;
    }
    return next;
  }

  initForHostedRoom(
    robotParameters?: RobotParametersStateMsg,
    initArena?: {
      arenaId: ArenaId;
      venueId: VenueId;
      format?: string;
      startingFormations?: MatchStartingFormations;
      slotVehicles?: SeatVehicles;
      authorityEpoch?: number;
      metaRevision?: number;
      arenaEpoch?: number;
    },
  ): RobotParametersStateMsg | null {
    const initial = robotParameters ? { ...robotParameters } : this.localRobotParameters ? { ...this.localRobotParameters } : null;
    this.latestRobotParameters = initial ? { ...initial } : null;
    this.latestRoomMeta = initArena?.slotVehicles ? { simConfig: { slotVehicles: { ...initArena.slotVehicles } } } : null;
    if (initial) this.localRobotParameters = { ...initial };
    this.latestMatchTick = null;
    this.lastMatchTickSequence = -1;
    this.lastMatchResetSequence = -1;
    this.latestPropStates = [];
    this.roomStore.initAsHost({
      arenaId: initArena?.arenaId ?? 'rmul2027_3v3',
      venueId: initArena?.venueId ?? 'default_studio',
      format: initArena?.format,
      authorityEpoch: initArena?.authorityEpoch,
      metaRevision: initArena?.metaRevision,
      arenaEpoch: initArena?.arenaEpoch,
      startingFormations: initArena?.startingFormations,
    });
    return this.getRobotParametersCopy();
  }

  initForMemberRoom(params: { arenaId?: ArenaId; venueId?: VenueId; format?: string } = {}): void {
    this.latestMatchTick = null;
    this.lastMatchTickSequence = -1;
    this.lastMatchResetSequence = -1;
    this.latestRoomMeta = null;
    this.latestPropStates = [];
    this.roomStore.initAsMember(params);
  }

  getStartingFormationsCopy(): MatchStartingFormations {
    return this.roomStore.getState().startingFormations;
  }

  getPropStatesCopy(): PropPoseStateMsg[] {
    return this.latestPropStates.map((p) => ({ ...p }));
  }

  setPropStates(states: readonly PropPoseStateMsg[]): void {
    this.latestPropStates = states.map((p) => ({ ...p }));
  }

  getRobotParametersCopy(): RobotParametersStateMsg | null {
    return this.latestRobotParameters ? { ...this.latestRobotParameters } : null;
  }

  getLocalRobotParametersCopy(): RobotParametersStateMsg | null {
    return this.localRobotParameters ? { ...this.localRobotParameters } : null;
  }

  resolveEffectiveRobotParameters(isHost: boolean, followHostRobotParams: boolean): RobotParametersStateMsg | null {
    if (isHost) return this.getRobotParametersCopy();
    if (followHostRobotParams && this.latestRobotParameters) return this.getRobotParametersCopy();
    return this.getLocalRobotParametersCopy();
  }

  updateLocalRobotParameters(params: RobotParametersStateMsg, isHost = true): RobotParametersStateMsg {
    this.localRobotParameters = { ...(this.localRobotParameters ?? {}), ...params };
    if (isHost) {
      this.latestRobotParameters = { ...(this.latestRobotParameters ?? {}), ...params };
      return { ...this.latestRobotParameters };
    }
    return { ...this.localRobotParameters };
  }

  setAuthoritativeRobotParameters(params: RobotParametersStateMsg): RobotParametersStateMsg {
    const sanitized = sanitizeRobotParameters(params);
    if (sanitized && Object.keys(sanitized).length > 0) {
      this.latestRobotParameters = { ...(this.latestRobotParameters ?? {}), ...sanitized };
    }
    return this.latestRobotParameters ? { ...this.latestRobotParameters } : {};
  }

  commitHostMutation(
    snapshot: MultiplayerSnapshot,
    options?: {
      authorityEpoch?: number;
      arenaId?: ArenaId;
      venueId?: VenueId;
      startingFormations?: MatchStartingFormations;
      bumpArenaEpoch?: boolean;
    },
  ): { meta: RoomMetaMsg; fence: RoomAuthorityFence; arenaChanged: boolean } {
    const res = this.roomStore.commitHostMutation({
      authorityEpoch: options?.authorityEpoch ?? snapshot.hostMigration.authorityEpoch,
      arenaId: options?.arenaId ?? snapshot.arenaId,
      venueId: options?.venueId ?? snapshot.venueId,
      startingFormations: options?.startingFormations,
      bumpArenaEpoch: options?.bumpArenaEpoch,
    });
    if (res.arenaChanged || options?.bumpArenaEpoch) {
      this.latestMatchTick = null;
      this.latestControlRemainder = { red: 0, blue: 0 };
      this.lastMatchTickSequence = -1;
      this.lastMatchResetSequence = Math.max(this.lastMatchResetSequence, res.fence.arenaEpoch);
      if (res.arenaChanged) {
        this.latestPropStates = [];
      }
    }
    const meta = this.buildRoomMeta({
      ...snapshot,
      arenaId: this.roomStore.getState().arenaId,
      venueId: this.roomStore.getState().venueId,
      format: this.roomStore.getState().format,
    });
    this.latestRoomMeta = meta;
    return { meta, fence: res.fence, arenaChanged: res.arenaChanged };
  }

  bumpAndBuildRoomMeta(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    return this.commitHostMutation(snapshot).meta;
  }

  buildCurrentRoomMeta(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    const meta = this.buildRoomMeta(snapshot);
    this.latestRoomMeta = meta;
    return meta;
  }

  setLatestRoomMetaFromSnapshot(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    const meta = this.buildRoomMeta(snapshot);
    this.latestRoomMeta = meta;
    return meta;
  }

  acceptInboundMatchTick(
    tick: MatchTickMsg,
    onWorldSeq: (seq: number) => void,
    onResyncNeeded?: () => void,
  ): boolean {
    if (!isValidMatchTick(tick)) return false;

    const resetSeq = typeof tick.resetSequence === 'number' ? tick.resetSequence : 0;
    const seq = typeof tick.sequence === 'number' ? tick.sequence : -1;
    const fenceDecision = this.roomStore.evaluateInboundMatchTick(tick.metaRevision, tick.resetSequence);
    if (fenceDecision === 'drop-stale') return false;
    if (fenceDecision === 'need-resync') {
      onResyncNeeded?.();
    }

    if (typeof tick.format === 'number') {
      const tickArena = wireFormatToArenaId(tick.format);
      if (tickArena && tickArena !== this.roomStore.getState().arenaId) {
        onResyncNeeded?.();
        return false;
      }
    }

    if (this.lastMatchResetSequence >= 0) {
      if (resetSeq < this.lastMatchResetSequence) return false;
      if (resetSeq === this.lastMatchResetSequence && seq >= 0 && this.lastMatchTickSequence >= 0 && seq <= this.lastMatchTickSequence) {
        return false;
      }
    }
    this.recordMatchTickState(tick, onWorldSeq);
    return true;
  }

  recordMatchTickState(tick: MatchTickMsg, onWorldSeq: (seq: number) => void): void {
    if (!isValidMatchTick(tick)) return;
    this.latestMatchTick = JSON.parse(JSON.stringify(tick)) as MatchTickMsg;
    const resetSeq = typeof tick.resetSequence === 'number' ? tick.resetSequence : 0;
    this.roomStore.syncArenaEpoch(resetSeq);
    if (resetSeq > this.lastMatchResetSequence) {
      this.lastMatchResetSequence = resetSeq;
      this.lastMatchTickSequence = typeof tick.sequence === 'number' ? tick.sequence : -1;
    } else if (typeof tick.sequence === 'number') {
      this.lastMatchResetSequence = Math.max(this.lastMatchResetSequence, resetSeq);
      this.lastMatchTickSequence = Math.max(this.lastMatchTickSequence, tick.sequence);
    }
    if (typeof tick.red?.controlRemainder === 'number' && Number.isFinite(tick.red.controlRemainder)) {
      this.latestControlRemainder.red = tick.red.controlRemainder;
    }
    if (typeof tick.blue?.controlRemainder === 'number' && Number.isFinite(tick.blue.controlRemainder)) {
      this.latestControlRemainder.blue = tick.blue.controlRemainder;
    }
    if (typeof tick.sequence === 'number' && Number.isFinite(tick.sequence)) onWorldSeq(tick.sequence);
  }

  mergePropState(prop: PropPoseStateMsg): void {
    if (prop.operation === FieldOperation.RESET_ALL) {
      this.latestPropStates = [];
      return;
    }
    if (prop.operation === FieldOperation.RESET_DEVICE) {
      this.latestPropStates = this.latestPropStates.filter(
        (p) => !(p.team === prop.team && p.device === prop.device),
      );
      return;
    }
    if (prop.operation === FieldOperation.EDIT || prop.operation === undefined) {
      const idx = this.latestPropStates.findIndex(
        (p) => p.team === prop.team && p.device === prop.device && p.corePoseIndex === prop.corePoseIndex,
      );
      if (idx >= 0) {
        const existingRev = this.latestPropStates[idx].revision;
        if (typeof existingRev === 'number' && typeof prop.revision === 'number' && prop.revision < existingRev) return;
        this.latestPropStates[idx] = { ...this.latestPropStates[idx], ...prop };
      } else {
        this.latestPropStates.push({ ...prop });
      }
    }
  }

  acceptInboundRoomMeta(
    meta: RoomMetaMsg,
    authorityEpoch?: number,
  ): {
    accepted: boolean;
    arenaChanged?: boolean;
    metaRevision?: number;
    arenaEpoch?: number;
    roomName?: string;
    arenaId?: ArenaId;
    format?: string;
    maxMembers?: number;
    hasPassword?: boolean;
    allowJoin?: boolean;
    publicVisible?: boolean;
    robotParameters?: RobotParametersStateMsg;
    rules?: LobbyRules;
    members?: InboundRoomMetaMember[];
  } {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      return { accepted: false };
    }
    const rev =
      typeof meta.revision === 'number' && Number.isFinite(meta.revision) && meta.revision > 0
        ? Math.floor(meta.revision)
        : undefined;
    if (!this.roomStore.shouldAcceptRoomMeta(rev, authorityEpoch)) {
      return { accepted: false };
    }
    this.latestRoomMeta = meta;

    let robotParameters: RobotParametersStateMsg | undefined;
    const sanitizedParams = sanitizeRobotParameters(meta.robotParameters);
    if (sanitizedParams && Object.keys(sanitizedParams).length > 0) {
      this.latestRobotParameters = { ...sanitizedParams };
      robotParameters = { ...this.latestRobotParameters };
    }

    const arenaId = resolveAuthoritativeArenaId(meta.mapId) ?? undefined;
    const format = resolveAuthoritativeFormat(meta.format, arenaId ?? null) ?? undefined;
    const committed = this.roomStore.commitInboundState({
      authorityEpoch,
      metaRevision: rev,
      arenaId,
      format,
    });
    if (committed.arenaChanged) {
      this.latestMatchTick = null;
      this.latestControlRemainder = { red: 0, blue: 0 };
      this.lastMatchTickSequence = -1;
      this.lastMatchResetSequence = Math.max(this.lastMatchResetSequence, committed.fence.arenaEpoch);
      this.latestPropStates = [];
    } else if (committed.authorityEpochAdvanced) {
      this.lastMatchTickSequence = -1;
      this.lastMatchResetSequence = committed.fence.arenaEpoch;
    }

    const roomName =
      typeof meta.roomName === 'string' && meta.roomName.trim().length > 0 ? meta.roomName.trim() : undefined;
    const hasPassword = typeof meta.hasPassword === 'boolean' ? meta.hasPassword : undefined;
    const allowJoin = typeof meta.acceptsNewConnections === 'boolean' ? meta.acceptsNewConnections : undefined;
    const publicVisible = typeof meta.broadcastInLobby === 'boolean' ? meta.broadcastInLobby : undefined;
    const slotVehicles = readSeatVehicles(meta.simConfig?.slotVehicles);
    const members: InboundRoomMetaMember[] | undefined = Array.isArray(meta.members) && meta.members.length > 0
      ? meta.members
          .filter((m) => Boolean(m) && typeof m.peerId === 'string' && m.peerId.length > 0)
          .map((m) => {
            const robotId = typeof m.robotId === 'number' ? m.robotId : 0;
            const role = typeof m.role === 'number' ? m.role : robotId > 0 ? 0 : 1;
            const profileId = role === 0 && robotId > 0 ? slotVehicles[robotId] : undefined;
            return {
              peerId: m.peerId!,
              joinSeq: m.joinSeq,
              publicPlayerId: typeof m.accountId === 'string' ? m.accountId : '',
              displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : m.peerId!,
              role,
              robotId,
              ...(profileId ? { profileId } : {}),
              isReady: Boolean(m.isReady),
              isOwner: Boolean(m.isOwner),
              isActingHost: Boolean(m.isOwner),
              isAdmin: Boolean(m.isAdmin || m.isOwner),
              isOnline: m.isOnline !== false,
              isVerifiedIdentity: Boolean(m.accountId),
              natType: m.accountId ? m.natType : undefined,
              connectionPath: 'lan-direct',
              rttMs: -1,
              hasLocalEngine: m.platformKind === 'desktop',
            };
          })
      : undefined;

    return {
      accepted: true,
      arenaChanged: committed.arenaChanged,
      metaRevision: committed.fence.metaRevision,
      arenaEpoch: committed.fence.arenaEpoch,
      roomName,
      arenaId,
      format,
      ...(arenaId ? { maxMembers: arenaIdToMaxMembers(arenaId) } : {}),
      hasPassword,
      allowJoin,
      publicVisible,
      robotParameters,
      rules: meta.rules ? extractLobbyRulesFromMeta(meta.rules) : undefined,
      members,
    };
  }

  captureCheckpointState(snapshot: MultiplayerSnapshot, remoteSync: RemoteRobotSyncAdapter): CheckpointCapturePayload {
    const fence = this.roomStore.getFence();
    const roomMeta = this.latestRoomMeta ?? this.buildRoomMeta(snapshot);
    return {
      metaRevision: fence.metaRevision,
      arenaEpoch: fence.arenaEpoch,
      venueId: snapshot.venueId,
      startingFormations: this.getStartingFormationsCopy(),
      matchTick: this.latestMatchTick,
      controlRemainder: { ...this.latestControlRemainder },
      roomMeta: snapshot.isHost && this.audioClock.current?.paused
        ? { ...roomMeta, bgmEpochUnixMs: this.audioClock.epochFor(this.latestMatchTick) } : roomMeta,
      lobbyRules: { ...snapshot.rules },
      robotParameters: this.getRobotParametersCopy(),
      propState: this.latestPropStates.map((p) => ({ ...p })),
      robotStates: remoteSync.exportSnapshotEntries(),
      members: snapshot.members.map((m) => ({ ...m })),
      membership: this.membership.capture(snapshot.members),
    };
  }

  applyAuthoritativeCheckpoint(
    checkpoint: AuthoritativeRoomCheckpoint,
    currentSnapshot: MultiplayerSnapshot,
    capabilities: EngineCapabilities,
    remoteSync: RemoteRobotSyncAdapter,
    onWorldSeq: (seq: number) => void,
    onAppliedMatchTick?: (tick: MatchTickMsg) => void,
  ): Partial<MultiplayerSnapshot> {
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
      return {};
    }

    const rawRoomMeta =
      checkpoint.roomMeta && typeof checkpoint.roomMeta === 'object' && !Array.isArray(checkpoint.roomMeta)
        ? checkpoint.roomMeta
        : null;

    const cpMetaRevision =
      typeof checkpoint.metaRevision === 'number' && Number.isFinite(checkpoint.metaRevision) && checkpoint.metaRevision > 0
        ? Math.floor(checkpoint.metaRevision)
        : typeof rawRoomMeta?.revision === 'number' && Number.isFinite(rawRoomMeta.revision) && rawRoomMeta.revision > 0
          ? Math.floor(rawRoomMeta.revision)
          : undefined;
    const cpArenaEpoch =
      typeof checkpoint.arenaEpoch === 'number' && Number.isFinite(checkpoint.arenaEpoch) && checkpoint.arenaEpoch >= 0
        ? Math.floor(checkpoint.arenaEpoch)
        : typeof checkpoint.matchTick?.resetSequence === 'number' && Number.isFinite(checkpoint.matchTick.resetSequence) && checkpoint.matchTick.resetSequence >= 0
          ? Math.floor(checkpoint.matchTick.resetSequence)
          : undefined;

    // STRICT REVISION GATE: an older host_checkpoint can NEVER overwrite a newer RoomMeta or arenaEpoch!
    if (
      !this.roomStore.shouldAcceptCheckpoint({
        authorityEpoch: checkpoint.authorityEpoch,
        metaRevision: cpMetaRevision,
        arenaEpoch: cpArenaEpoch,
      })
    ) {
      return {};
    }

    this.membership.restore(checkpoint.membership, checkpoint.members);
    const resolvedArenaId = resolveAuthoritativeArenaId(rawRoomMeta?.mapId);
    const resolvedFormat = resolveAuthoritativeFormat(rawRoomMeta?.format, resolvedArenaId);
    const resolvedVenueId = isValidVenueId(checkpoint.venueId) ? checkpoint.venueId : undefined;
    const resolvedFormations = checkpoint.startingFormations
      ? sanitizeStartingFormations(checkpoint.startingFormations, this.getStartingFormationsCopy())
      : undefined;

    const committed = this.roomStore.commitInboundState({
      authorityEpoch: checkpoint.authorityEpoch,
      metaRevision: cpMetaRevision,
      arenaEpoch: cpArenaEpoch,
      arenaId: resolvedArenaId ?? undefined,
      venueId: resolvedVenueId,
      format: resolvedFormat ?? undefined,
      startingFormations: resolvedFormations,
    });

    if (committed.arenaChanged) {
      remoteSync.clear();
      this.latestMatchTick = null;
      this.lastMatchTickSequence = -1;
      this.lastMatchResetSequence = committed.authorityEpochAdvanced
        ? committed.fence.arenaEpoch
        : Math.max(this.lastMatchResetSequence, committed.fence.arenaEpoch);
    } else if (committed.authorityEpochAdvanced) {
      this.lastMatchTickSequence = -1;
      this.lastMatchResetSequence = committed.fence.arenaEpoch;
    }

    if (checkpoint.matchTick && isValidMatchTick(checkpoint.matchTick)) {
      const tickResetSeq =
        typeof checkpoint.matchTick.resetSequence === 'number' ? checkpoint.matchTick.resetSequence : 0;
      const tickSeq =
        typeof checkpoint.matchTick.sequence === 'number' ? checkpoint.matchTick.sequence : -1;
      const isFresherTick =
        committed.arenaChanged ||
        committed.authorityEpochAdvanced ||
        this.lastMatchResetSequence < 0 ||
        tickResetSeq > this.lastMatchResetSequence ||
        (tickResetSeq === this.lastMatchResetSequence &&
          (this.lastMatchTickSequence < 0 || tickSeq > this.lastMatchTickSequence));
      if (isFresherTick) {
        this.lastMatchResetSequence = committed.authorityEpochAdvanced
          ? tickResetSeq
          : Math.max(this.lastMatchResetSequence, tickResetSeq);
        this.lastMatchTickSequence = tickSeq;
        this.recordMatchTickState(checkpoint.matchTick, onWorldSeq);
        if (this.latestMatchTick) {
          onAppliedMatchTick?.(JSON.parse(JSON.stringify(this.latestMatchTick)) as MatchTickMsg);
        }
      }
    }

    const rawRemainder =
      checkpoint.controlRemainder && typeof checkpoint.controlRemainder === 'object' && !Array.isArray(checkpoint.controlRemainder)
        ? checkpoint.controlRemainder
        : null;
    this.latestControlRemainder = {
      red: typeof rawRemainder?.red === 'number' && Number.isFinite(rawRemainder.red) ? rawRemainder.red : 0,
      blue: typeof rawRemainder?.blue === 'number' && Number.isFinite(rawRemainder.blue) ? rawRemainder.blue : 0,
    };

    if (rawRoomMeta) {
      this.latestRoomMeta = rawRoomMeta;
    }

    if (checkpoint.robotParameters === null) {
      this.latestRobotParameters = null;
    } else if (checkpoint.robotParameters !== undefined) {
      const sanitizedParams = sanitizeRobotParameters(checkpoint.robotParameters);
      if (sanitizedParams) {
        this.latestRobotParameters = { ...sanitizedParams };
      }
    }

    if (Array.isArray(checkpoint.propState)) {
      this.latestPropStates = checkpoint.propState
        .filter((p): p is PropPoseStateMsg => Boolean(p) && typeof p === 'object' && !Array.isArray(p))
        .map((p) => ({ ...p }));
    }

    const rules: LobbyRules = sanitizeLobbyRules(checkpoint.lobbyRules, currentSnapshot.rules);
    const hasExplicitMembers = Array.isArray(checkpoint.members) && checkpoint.members.length > 0;
    const members: RoomMemberView[] = Array.isArray(checkpoint.members)
      ? checkpoint.members
          .filter(
            (m): m is RoomMemberView =>
              Boolean(m) && typeof m === 'object' && !Array.isArray(m) && typeof m.peerId === 'string' && m.peerId.length > 0,
          )
          .map((m) => ({ ...m, natType: m.isVerifiedIdentity && isNatType(m.natType) ? m.natType : undefined }))
      : currentSnapshot.members.map((m) => ({ ...m }));

    const activeSeatedIds = new Set<number>();
    for (const m of members) {
      if (m.isOnline && m.role === 0 && m.robotId > 0) {
        activeSeatedIds.add(m.robotId);
      }
    }

    if (hasExplicitMembers) {
      remoteSync.pruneRobotsNotIn(activeSeatedIds);
    } else {
      for (const prev of currentSnapshot.members) {
        if (prev.robotId > 0 && !activeSeatedIds.has(prev.robotId)) {
          remoteSync.removeRobot(prev.robotId);
        }
      }
    }

    if (Array.isArray(checkpoint.robotStates) && checkpoint.robotStates.length > 0) {
      const validRobotStates = checkpoint.robotStates.filter(
        (r): r is RemoteRobotSyncSnapshotEntry =>
          Boolean(r) &&
          typeof r === 'object' &&
          !Array.isArray(r) &&
          typeof r.robotId === 'number' &&
          Number.isSafeInteger(r.robotId) &&
          r.robotId > 0 &&
          (!hasExplicitMembers || activeSeatedIds.has(r.robotId)) &&
          Boolean(r.position) &&
          typeof r.position === 'object' &&
          Boolean(r.orientation) &&
          typeof r.orientation === 'object',
      );
      if (validRobotStates.length > 0) {
        // Periodic Ch3 checkpoints can arrive behind Ch0 and must not restart a live curve.
        const preserveLive = !committed.authorityEpochAdvanced && !committed.arenaChanged &&
          currentSnapshot.arenaEpoch === committed.fence.arenaEpoch;
        const owners = new Map(members.filter((m) => m.isOnline && m.isVerifiedIdentity && m.robotId > 0)
          .map((m) => [m.robotId, m.peerId]));
        remoteSync.restoreSnapshotEntries(validRobotStates, undefined, 'webrtc', preserveLive, owners);
      }
    }

    const resolvedRoomName =
      typeof rawRoomMeta?.roomName === 'string' && rawRoomMeta.roomName.trim().length > 0
        ? rawRoomMeta.roomName.trim()
        : currentSnapshot.roomName;
    const resolvedHasPassword =
      typeof rawRoomMeta?.hasPassword === 'boolean' ? rawRoomMeta.hasPassword : undefined;
    const resolvedAllowJoin =
      typeof rawRoomMeta?.acceptsNewConnections === 'boolean' ? rawRoomMeta.acceptsNewConnections : undefined;
    const resolvedPublicVisible =
      typeof rawRoomMeta?.broadcastInLobby === 'boolean' ? rawRoomMeta.broadcastInLobby : undefined;

    return {
      ...(checkpoint.roomId && checkpoint.roomCode === currentSnapshot.roomCode ? { roomId: checkpoint.roomId } : {}),
      roomName: resolvedRoomName,
      ...(resolvedArenaId ? { arenaId: resolvedArenaId, maxMembers: arenaIdToMaxMembers(resolvedArenaId) } : {}),
      ...(resolvedVenueId ? { venueId: resolvedVenueId } : {}),
      ...(resolvedFormat ? { format: resolvedFormat } : {}),
      ...(resolvedHasPassword !== undefined ? { hasPassword: resolvedHasPassword } : {}),
      ...(resolvedAllowJoin !== undefined ? { allowJoin: resolvedAllowJoin } : {}),
      ...(resolvedPublicVisible !== undefined ? { publicVisible: resolvedPublicVisible } : {}),
      rules,
      seatEligibility: evaluateSeatEligibility(rules, capabilities),
      members,
      robotParameters: this.resolveEffectiveRobotParameters(currentSnapshot.isHost, rules.followHostRobotParams),
      metaRevision: committed.fence.metaRevision,
      arenaEpoch: committed.fence.arenaEpoch,
      startingFormations: cloneStartingFormations(this.getStartingFormationsCopy()),
      propStates: this.getPropStatesCopy(),
    };
  }

  getSeatVehicles(): Record<string, string> {
    return readSeatVehicles(this.latestRoomMeta?.simConfig?.slotVehicles);
  }

  getSeatProfile(robotId: number): string | undefined {
    const profile = this.latestRoomMeta?.simConfig?.slotVehicles?.[robotId];
    return typeof profile === 'string' && profile.length <= 64 ? profile.trim() || undefined : undefined;
  }

  buildRoomMeta(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    // Vacating a seat releases the driver, while the vehicle stays with the seat.
    const slotVehicles = this.getSeatVehicles();
    for (const m of snapshot.members) {
      if (m.isOnline && m.role === 0 && m.robotId > 0) {
        const pid = typeof m.profileId === 'string' ? m.profileId.trim() : '';
        if (pid.length > 0) {
          slotVehicles[String(m.robotId)] = pid;
        }
      }
    }
    const fence = this.roomStore.getFence();
    return {
      roomId: snapshot.roomId ?? '',
      roomName: snapshot.roomName,
      mapId: snapshot.arenaId,
      format: snapshot.format || arenaIdToFormat(snapshot.arenaId),
      roomCode: snapshot.roomCode ?? '',
      revision: fence.metaRevision,
      bgmEpochUnixMs: this.audioClock.epochFor(this.latestMatchTick),
      hasPassword: snapshot.hasPassword,
      acceptsNewConnections: snapshot.allowJoin,
      broadcastInLobby: snapshot.publicVisible,
      rules: { ...snapshot.rules },
      ...(Object.keys(slotVehicles).length > 0 ? { simConfig: { slotVehicles } } : {}),
      ...(this.latestRobotParameters ? { robotParameters: { ...this.latestRobotParameters } } : {}),
      members: snapshot.members.map((m) => ({
        peerId: m.peerId,
        joinSeq: m.joinSeq,
        accountId: m.isVerifiedIdentity ? m.publicPlayerId : undefined,
        natType: m.isVerifiedIdentity ? m.natType : undefined,
        displayName: m.displayName,
        role: m.role,
        robotId: m.robotId,
        isReady: m.isReady,
        isOwner: m.isOwner,
        isAdmin: m.isAdmin,
        isOnline: m.isOnline,
        platformKind: m.hasLocalEngine ? 'desktop' : 'web',
      })),
    };
  }
}

function isOptionalFiniteNumber(v: unknown): boolean {
  return v === undefined || (typeof v === 'number' && Number.isFinite(v));
}
