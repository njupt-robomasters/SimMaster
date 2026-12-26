import {
  DEFAULT_LOBBY_RULES,
  type ArenaId,
  type EngineCapabilities,
  type HostMigrationEvent,
  type HostMigrationSnapshot,
  type LobbyRules,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type VenueId,
} from '@/contracts';
import {
  FieldOperation,
  type MatchTickMsg,
  type PropPoseStateMsg,
  type RobotParametersStateMsg,
  type RoomMetaMsg,
} from '../ProtoCodec';
import type { RemoteRobotSyncAdapter, RemoteRobotSyncSnapshotEntry } from '../RemoteRobotSyncAdapter';
import type { ResolvedIceConfig } from '../TurnCredentialResolver';
import type {
  AuthoritativeRoomCheckpoint,
  CheckpointCapturePayload,
  ControlRemainderSnapshot,
  HostMigrationControllerCallbacks,
} from '../migration/migrationFrames';
import type { LocalIdentityRecord } from '@/identity/IdentityService';
import {
  encodeRoomShareCode,
  evaluateSeatEligibility,
  type HostRoomOptions,
  type MultiplayerSnapshot,
  type ParsedRoomShareCode,
  type SeatEligibility,
} from './roomShareAndDirectory';

const MAX_MATCH_TICK_ROBOTS = 64;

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
    typeof minimapRaw === 'number' &&
    Number.isSafeInteger(minimapRaw) &&
    minimapRaw >= 0 &&
    minimapRaw <= 2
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
        !isOptionalFiniteNumber(r.chassisPowerWatts)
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

export function extractLobbyRulesFromMeta(rules: NonNullable<RoomMetaMsg['rules']>): LobbyRules {
  return sanitizeLobbyRules(rules, DEFAULT_LOBBY_RULES);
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

export function buildHostedLobbyEntry(params: {
  roomId: string;
  roomCode: string;
  hostName: string;
  format: string;
  maxMembers: number;
  allowDirectControl: boolean;
  options: HostRoomOptions;
}): RoomDirectoryEntry {
  return {
    roomId: params.roomId,
    roomCode: params.roomCode,
    roomName: params.options.roomName,
    hostName: params.hostName,
    arenaId: params.options.arenaId,
    venueId: params.options.venueId,
    format: params.format,
    memberCount: 1,
    maxMembers: params.maxMembers,
    hasPassword: Boolean(params.options.password),
    allowDirectControl: params.allowDirectControl,
    source: 'webrtc-public',
    lastSeenMs: Date.now(),
  };
}

export function buildHostedSnapshotPatch(params: {
  roomId: string; roomCode: string; format: string; maxMembers: number;
  allowJoin: boolean; publicVisible: boolean; rules: LobbyRules;
  seatEligibility: SeatEligibility; hostMember: RoomMemberView;
  iceConfig: ResolvedIceConfig; robotParameters: RobotParametersStateMsg | null;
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
  };
}

export function buildLanJoinSnapshotPatch(
  entry: RoomDirectoryEntry, rules: LobbyRules, seatEligibility: SeatEligibility,
): Partial<MultiplayerSnapshot> {
  return {
    status: 'joining', isHost: false, transportKind: 'lan-ws',
    roomId: entry.roomId, roomCode: entry.roomCode, roomName: entry.roomName,
    shareCode: /^\d{6}$/.test(entry.roomCode) ? encodeRoomShareCode(entry.roomCode) : null,
    arenaId: entry.arenaId, venueId: entry.venueId, format: entry.format,
    maxMembers: entry.maxMembers, hasPassword: Boolean(entry.hasPassword), allowJoin: true, publicVisible: false,
    rules, seatEligibility, localConnectionPath: 'offline-lan', lastError: null,
  };
}

export function buildIdleSnapshotPatch(
  hostMigration: HostMigrationSnapshot,
  capabilities?: EngineCapabilities,
  restoredRobotParameters: RobotParametersStateMsg | null = null,
): Partial<MultiplayerSnapshot> {
  const defaultRules: LobbyRules = { ...DEFAULT_LOBBY_RULES };
  return {
    status: 'idle', isHost: false, transportKind: 'none', roomId: null, roomCode: null,
    roomName: '', shareCode: null, maxMembers: 6, hasPassword: false, allowJoin: true, publicVisible: false,
    rules: defaultRules,
    ...(capabilities ? { seatEligibility: evaluateSeatEligibility(defaultRules, capabilities) } : {}),
    members: [], localConnectionPath: 'connecting', hostMigration,
    robotParameters: restoredRobotParameters,
  };
}

export function createMigrationControllerCallbacks(deps: {
  stateSync: MultiplayerStateSync;
  remoteSync: RemoteRobotSyncAdapter;
  getSnapshot: () => MultiplayerSnapshot;
  getCapabilities: () => EngineCapabilities;
  getLocalIdentity: () => LocalIdentityRecord | null;
  getDirectReachablePeers: () => Record<string, number>;
  sendControlFrame: (ch: 0 | 1 | 2 | 3, bytes: Uint8Array, target?: string) => void;
  requestIceRestart: (ids: string[]) => void;
  recordWorldSequence: (seq: number) => void;
  getMigrationSnapshot: () => HostMigrationSnapshot;
  updateSnapshot: (patch: Partial<MultiplayerSnapshot>) => void;
  notifyMigrationEvent: (ev: HostMigrationEvent) => void;
}): HostMigrationControllerCallbacks {
  return {
    sendControlFrame: deps.sendControlFrame,
    getLocalIdentity: deps.getLocalIdentity,
    getDirectReachablePeers: deps.getDirectReachablePeers,
    getLocalHasEngine: () => deps.getCapabilities().localEngineConnected,
    captureCheckpointState: () => deps.stateSync.captureCheckpointState(deps.getSnapshot(), deps.remoteSync),
    applyCheckpointState: (cp) => {
      const applied = deps.stateSync.applyAuthoritativeCheckpoint(
        cp, deps.getSnapshot(), deps.getCapabilities(), deps.remoteSync, deps.recordWorldSequence,
      );
      deps.updateSnapshot({ ...applied, hostMigration: deps.getMigrationSnapshot() });
    },
    onAuthorityChanged: (migSnap, isLocalActingHost) => {
      const snap = deps.getSnapshot();
      deps.updateSnapshot({
        isHost: isLocalActingHost,
        localConnectionPath: isLocalActingHost ? 'local-host' : snap.localConnectionPath,
        robotParameters: deps.stateSync.resolveEffectiveRobotParameters(isLocalActingHost, snap.rules.followHostRobotParams),
        hostMigration: migSnap,
      });
    },
    onMigrationEvent: (ev) => {
      deps.updateSnapshot({ hostMigration: deps.getMigrationSnapshot() });
      deps.notifyMigrationEvent(ev);
    },
    onRequestIceRestart: deps.requestIceRestart,
  };
}

/**
 * Maintains synchronized room metadata, monotonic `MatchTick` sequence state, prop overrides,
 * robot physical parameters, and checkpoint capture/replay for `UnifiedMultiplayerManager`.
 */
export class MultiplayerStateSync {
  private latestMatchTick: MatchTickMsg | null = null;
  private lastMatchTickSequence = -1;
  private lastMatchResetSequence = -1;
  private latestControlRemainder: ControlRemainderSnapshot = { red: 0, blue: 0 };
  private latestRoomMeta: RoomMetaMsg | null = null;
  private latestRobotParameters: RobotParametersStateMsg | null = null;
  private localRobotParameters: RobotParametersStateMsg | null = null;
  private latestPropStates: PropPoseStateMsg[] = [];
  private roomMetaRevision = 0;

  clear(): void {
    this.latestMatchTick = null;
    this.lastMatchTickSequence = -1;
    this.lastMatchResetSequence = -1;
    this.latestControlRemainder = { red: 0, blue: 0 };
    this.latestRoomMeta = null;
    this.latestRobotParameters = null;
    this.latestPropStates = [];
    this.roomMetaRevision = 0;
  }

  initForHostedRoom(robotParameters?: RobotParametersStateMsg): RobotParametersStateMsg | null {
    const initial = robotParameters ? { ...robotParameters } : this.localRobotParameters ? { ...this.localRobotParameters } : null;
    this.latestRobotParameters = initial ? { ...initial } : null;
    if (initial) this.localRobotParameters = { ...initial };
    this.roomMetaRevision = 1;
    return this.getRobotParametersCopy();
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

  bumpAndBuildRoomMeta(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    this.roomMetaRevision += 1;
    const meta = this.buildRoomMeta(snapshot);
    this.latestRoomMeta = meta;
    return meta;
  }

  setLatestRoomMetaFromSnapshot(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    const meta = this.buildRoomMeta(snapshot);
    this.latestRoomMeta = meta;
    return meta;
  }

  acceptInboundMatchTick(tick: MatchTickMsg, onWorldSeq: (seq: number) => void): boolean {
    if (!isValidMatchTick(tick)) return false;
    const resetSeq = typeof tick.resetSequence === 'number' ? tick.resetSequence : 0;
    const seq = typeof tick.sequence === 'number' ? tick.sequence : -1;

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

  acceptInboundRoomMeta(meta: RoomMetaMsg): {
    accepted: boolean;
    roomName?: string;
    arenaId?: ArenaId;
    format?: string;
    hasPassword?: boolean;
    allowJoin?: boolean;
    publicVisible?: boolean;
    robotParameters?: RobotParametersStateMsg;
    rules?: LobbyRules;
    members?: RoomMemberView[];
  } {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      return { accepted: false };
    }
    const rev = meta.revision;
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0 && this.roomMetaRevision > 0 && rev < this.roomMetaRevision) {
      return { accepted: false };
    }
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
      this.roomMetaRevision = Math.max(this.roomMetaRevision, rev);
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
    const roomName =
      typeof meta.roomName === 'string' && meta.roomName.trim().length > 0 ? meta.roomName.trim() : undefined;
    const hasPassword = typeof meta.hasPassword === 'boolean' ? meta.hasPassword : undefined;
    const allowJoin = typeof meta.acceptsNewConnections === 'boolean' ? meta.acceptsNewConnections : undefined;
    const publicVisible = typeof meta.broadcastInLobby === 'boolean' ? meta.broadcastInLobby : undefined;
    const members: RoomMemberView[] | undefined = Array.isArray(meta.members) && meta.members.length > 0
      ? meta.members
          .filter((m) => Boolean(m) && typeof m.peerId === 'string' && m.peerId.length > 0)
          .map((m) => ({
            peerId: m.peerId!,
            publicPlayerId: typeof m.accountId === 'string' ? m.accountId : '',
            displayName: typeof m.displayName === 'string' && m.displayName ? m.displayName : m.peerId!,
            role: typeof m.role === 'number' ? m.role : 1,
            robotId: typeof m.robotId === 'number' ? m.robotId : 0,
            profileId: 'wheel_leg',
            isReady: Boolean(m.isReady),
            isOwner: Boolean(m.isOwner),
            isActingHost: Boolean(m.isOwner),
            isAdmin: Boolean(m.isAdmin || m.isOwner),
            isOnline: m.isOnline !== false,
            isVerifiedIdentity: Boolean(m.accountId),
            connectionPath: m.isOwner ? 'offline-lan' : 'lan-direct',
            rttMs: -1,
            hasLocalEngine: m.platformKind === 'desktop',
          }))
      : undefined;

    return {
      accepted: true,
      roomName,
      arenaId,
      format,
      hasPassword,
      allowJoin,
      publicVisible,
      robotParameters,
      rules: meta.rules ? extractLobbyRulesFromMeta(meta.rules) : undefined,
      members,
    };
  }

  captureCheckpointState(snapshot: MultiplayerSnapshot, remoteSync: RemoteRobotSyncAdapter): CheckpointCapturePayload {
    return {
      matchTick: this.latestMatchTick,
      controlRemainder: { ...this.latestControlRemainder },
      roomMeta: this.latestRoomMeta ?? this.buildRoomMeta(snapshot),
      lobbyRules: { ...snapshot.rules },
      robotParameters: this.getRobotParametersCopy(),
      propState: this.latestPropStates.map((p) => ({ ...p })),
      robotStates: remoteSync.exportSnapshotEntries(),
      members: snapshot.members.map((m) => ({ ...m })),
    };
  }

  applyAuthoritativeCheckpoint(
    checkpoint: AuthoritativeRoomCheckpoint,
    currentSnapshot: MultiplayerSnapshot,
    capabilities: EngineCapabilities,
    remoteSync: RemoteRobotSyncAdapter,
    onWorldSeq: (seq: number) => void,
  ): Partial<MultiplayerSnapshot> {
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
      return {};
    }

    if (checkpoint.matchTick && isValidMatchTick(checkpoint.matchTick)) {
      this.lastMatchResetSequence =
        typeof checkpoint.matchTick.resetSequence === 'number' ? checkpoint.matchTick.resetSequence : 0;
      this.lastMatchTickSequence =
        typeof checkpoint.matchTick.sequence === 'number' ? checkpoint.matchTick.sequence : -1;
      this.recordMatchTickState(checkpoint.matchTick, onWorldSeq);
    }

    const rawRemainder =
      checkpoint.controlRemainder && typeof checkpoint.controlRemainder === 'object' && !Array.isArray(checkpoint.controlRemainder)
        ? checkpoint.controlRemainder
        : null;
    this.latestControlRemainder = {
      red: typeof rawRemainder?.red === 'number' && Number.isFinite(rawRemainder.red) ? rawRemainder.red : 0,
      blue: typeof rawRemainder?.blue === 'number' && Number.isFinite(rawRemainder.blue) ? rawRemainder.blue : 0,
    };

    const rawRoomMeta =
      checkpoint.roomMeta && typeof checkpoint.roomMeta === 'object' && !Array.isArray(checkpoint.roomMeta)
        ? checkpoint.roomMeta
        : null;
    if (rawRoomMeta) {
      this.latestRoomMeta = rawRoomMeta;
      if (typeof rawRoomMeta.revision === 'number' && Number.isFinite(rawRoomMeta.revision) && rawRoomMeta.revision >= 0) {
        this.roomMetaRevision = Math.max(this.roomMetaRevision, rawRoomMeta.revision);
      }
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

    if (Array.isArray(checkpoint.robotStates) && checkpoint.robotStates.length > 0) {
      const validRobotStates = checkpoint.robotStates.filter(
        (r): r is RemoteRobotSyncSnapshotEntry =>
          Boolean(r) &&
          typeof r === 'object' &&
          !Array.isArray(r) &&
          typeof r.robotId === 'number' &&
          Number.isSafeInteger(r.robotId) &&
          r.robotId > 0 &&
          Boolean(r.position) &&
          typeof r.position === 'object' &&
          Boolean(r.orientation) &&
          typeof r.orientation === 'object',
      );
      if (validRobotStates.length > 0) {
        remoteSync.restoreSnapshotEntries(validRobotStates, Date.now(), 'webrtc');
      }
    }

    const rules: LobbyRules = sanitizeLobbyRules(checkpoint.lobbyRules, currentSnapshot.rules);
    const members: RoomMemberView[] = Array.isArray(checkpoint.members)
      ? checkpoint.members
          .filter(
            (m): m is RoomMemberView =>
              Boolean(m) && typeof m === 'object' && !Array.isArray(m) && typeof m.peerId === 'string' && m.peerId.length > 0,
          )
          .map((m) => ({ ...m }))
      : currentSnapshot.members.map((m) => ({ ...m }));

    const resolvedArenaId = resolveAuthoritativeArenaId(rawRoomMeta?.mapId);
    const resolvedFormat = resolveAuthoritativeFormat(rawRoomMeta?.format, resolvedArenaId);
    const resolvedRoomName =
      typeof rawRoomMeta?.roomName === 'string' && rawRoomMeta.roomName.trim().length > 0
        ? rawRoomMeta.roomName.trim()
        : currentSnapshot.roomName;

    return {
      roomName: resolvedRoomName,
      ...(resolvedArenaId ? { arenaId: resolvedArenaId } : {}),
      ...(resolvedFormat ? { format: resolvedFormat } : {}),
      rules,
      seatEligibility: evaluateSeatEligibility(rules, capabilities),
      members,
      robotParameters: this.resolveEffectiveRobotParameters(currentSnapshot.isHost, rules.followHostRobotParams),
    };
  }

  buildRoomMeta(snapshot: MultiplayerSnapshot): RoomMetaMsg {
    return {
      roomId: snapshot.roomId ?? '',
      roomName: snapshot.roomName,
      mapId: snapshot.arenaId,
      format: snapshot.format,
      roomCode: snapshot.roomCode ?? '',
      revision: this.roomMetaRevision,
      hasPassword: snapshot.hasPassword,
      acceptsNewConnections: snapshot.allowJoin,
      broadcastInLobby: snapshot.publicVisible,
      rules: { ...snapshot.rules },
      ...(this.latestRobotParameters ? { robotParameters: { ...this.latestRobotParameters } } : {}),
      members: snapshot.members.map((m) => ({
        peerId: m.peerId,
        accountId: m.publicPlayerId,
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
