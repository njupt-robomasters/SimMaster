import type {
  EngineCapabilities,
  HostMigrationSnapshot,
  LobbyRules,
  RoomDirectoryEntry,
  RoomMemberView,
} from '@/contracts';
import {
  FieldOperation,
  type MatchTickMsg,
  type PropPoseStateMsg,
  type RobotParametersStateMsg,
  type RoomMetaMsg,
} from '../ProtoCodec';
import type { RemoteRobotSyncAdapter } from '../RemoteRobotSyncAdapter';
import type { ResolvedIceConfig } from '../TurnCredentialResolver';
import type {
  AuthoritativeRoomCheckpoint,
  CheckpointCapturePayload,
  ControlRemainderSnapshot,
  HostMigrationControllerCallbacks,
} from '../migration/migrationFrames';
import type { HostMigrationEvent } from '@/contracts';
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
  params: RobotParametersStateMsg | undefined,
): RobotParametersStateMsg | null {
  if (!params || typeof params !== 'object') return null;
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
  return {
    allowDirectControl: rules.allowDirectControl ?? true,
    allowExtraCameras: rules.allowExtraCameras ?? true,
    allowManualSentryControl: rules.allowManualSentryControl ?? true,
    allowRobotUpright: rules.allowRobotUpright ?? true,
    allowDebugMode: rules.allowDebugMode ?? false,
    minimapVisibility: rules.minimapVisibility ?? 0,
    allowOverheadHealthBars: rules.allowOverheadHealthBars ?? true,
    showEnemyInfo: rules.showEnemyInfo ?? false,
    allowReturnToSpawn: rules.allowReturnToSpawn ?? true,
    followHostRobotParams: rules.followHostRobotParams ?? true,
  };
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
  roomId: string; roomCode: string; format: string; rules: LobbyRules;
  seatEligibility: SeatEligibility; hostMember: RoomMemberView;
  iceConfig: ResolvedIceConfig; robotParameters: RobotParametersStateMsg | null;
  options: HostRoomOptions;
}): Partial<MultiplayerSnapshot> {
  return {
    status: 'hosting', isHost: true, transportKind: 'webrtc',
    roomId: params.roomId, roomCode: params.roomCode, roomName: params.options.roomName,
    shareCode: encodeRoomShareCode(params.roomCode, params.options.customRelays),
    arenaId: params.options.arenaId, venueId: params.options.venueId, format: params.format,
    rules: params.rules, seatEligibility: params.seatEligibility, members: [params.hostMember],
    activeIceConfig: params.iceConfig, localConnectionPath: 'local-host', lastError: null,
    robotParameters: params.robotParameters,
  };
}

export function buildJoinWebRtcSnapshotPatch(parsed: ParsedRoomShareCode, iceConfig: ResolvedIceConfig): Partial<MultiplayerSnapshot> {
  return {
    status: 'joining', isHost: false, transportKind: 'webrtc',
    roomId: `room_${parsed.roomCode}`, roomCode: parsed.roomCode, shareCode: parsed.rawShareCode,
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
    rules, seatEligibility, localConnectionPath: 'offline-lan', lastError: null,
  };
}

export function buildIdleSnapshotPatch(hostMigration: HostMigrationSnapshot): Partial<MultiplayerSnapshot> {
  return {
    status: 'idle', isHost: false, transportKind: 'none', roomId: null, roomCode: null,
    shareCode: null, members: [], localConnectionPath: 'connecting', hostMigration, robotParameters: null,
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
      deps.updateSnapshot({
        isHost: isLocalActingHost,
        localConnectionPath: isLocalActingHost ? 'local-host' : deps.getSnapshot().localConnectionPath,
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
    this.latestRobotParameters = robotParameters ? { ...robotParameters } : null;
    this.roomMetaRevision = 1;
    return this.getRobotParametersCopy();
  }

  getRobotParametersCopy(): RobotParametersStateMsg | null {
    return this.latestRobotParameters ? { ...this.latestRobotParameters } : null;
  }

  updateLocalRobotParameters(params: RobotParametersStateMsg): RobotParametersStateMsg {
    this.latestRobotParameters = { ...(this.latestRobotParameters ?? {}), ...params };
    return { ...this.latestRobotParameters };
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
    robotParameters?: RobotParametersStateMsg;
    rules?: LobbyRules;
  } {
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

    return { accepted: true, robotParameters, rules: meta.rules ? extractLobbyRulesFromMeta(meta.rules) : undefined };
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
    if (checkpoint.matchTick && isValidMatchTick(checkpoint.matchTick)) {
      this.lastMatchResetSequence =
        typeof checkpoint.matchTick.resetSequence === 'number' ? checkpoint.matchTick.resetSequence : 0;
      this.lastMatchTickSequence =
        typeof checkpoint.matchTick.sequence === 'number' ? checkpoint.matchTick.sequence : -1;
      this.recordMatchTickState(checkpoint.matchTick, onWorldSeq);
    }
    this.latestControlRemainder = {
      red: Number.isFinite(checkpoint.controlRemainder?.red) ? checkpoint.controlRemainder.red : 0,
      blue: Number.isFinite(checkpoint.controlRemainder?.blue) ? checkpoint.controlRemainder.blue : 0,
    };
    if (checkpoint.roomMeta) {
      this.latestRoomMeta = checkpoint.roomMeta;
      if (typeof checkpoint.roomMeta.revision === 'number') {
        this.roomMetaRevision = Math.max(this.roomMetaRevision, checkpoint.roomMeta.revision);
      }
    }
    if (checkpoint.robotParameters) this.latestRobotParameters = { ...checkpoint.robotParameters };
    this.latestPropStates = checkpoint.propState.map((p) => ({ ...p }));
    if (checkpoint.robotStates.length > 0) {
      remoteSync.restoreSnapshotEntries(checkpoint.robotStates, Date.now(), 'webrtc');
    }

    const rules: LobbyRules = { ...currentSnapshot.rules, ...checkpoint.lobbyRules };
    return {
      roomName: checkpoint.roomMeta?.roomName || currentSnapshot.roomName,
      rules,
      seatEligibility: evaluateSeatEligibility(rules, capabilities),
      members: checkpoint.members.map((m) => ({ ...m })),
      robotParameters: this.getRobotParametersCopy(),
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
