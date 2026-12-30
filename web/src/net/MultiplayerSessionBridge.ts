import { recordedShotSpeed } from '@/sim/launcherSettings';
import { lengthVec3 } from '@/sim/math3d';
import type { RobotParameters } from '@/sim/types';
import { MatchStage, resolveRobotPowerRails, type ArenaId, type DataChannelIndex, type MatchSnapshot } from '@/contracts';
import { getRandomBytes } from '@/identity/cryptoPrimitives';
import type { ArmorHitEvent0x0206, ProjectileInstance } from '@/sim/combat/BallisticsEngine';
import type { RemoteRobotMotionTarget } from '@/sim/physics/KinematicFallbackWorld';
import type { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { buffSourceId } from '@/sim/referee/refereeTerrainSync';
import type { ShotPolicy, WebLocalSession, WebMatchSnapshot } from '@/sim/WebLocalSession';
import {
  AmmoType,
  HitTargetType,
  PlayerActionType,
  type DecodedNetEnvelope,
  type FireShotMsg,
  type HitReportMsg,
  type MatchTickMsg,
  type PlayerActionReqMsg,
  type PropPoseStateMsg,
  type RefereeCommandMsg,
  type RestingShotMsg,
  type RestingShotsMsg,
  type RobotParametersStateMsg,
  type WorldFrameMsg,
} from './ProtoCodec';
import {
  arenaIdToWireFormat,
  arenaIdToWireMapId,
  decodeRefereeCommandAction,
  isRobotSeatAvailableInArena,
  isValidRobotSeatForArena,
  wireFormatToArenaId,
} from './sync/ArenaMapCodec';
import type { AuthoritativeRoomCheckpoint } from './HostMigrationController';
import type { NormalizedRemoteRobotPose, RemoteSyncSource } from './RemoteRobotSyncAdapter';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from './UnifiedMultiplayerManager';
import { MAX_RESTING_CONTACTS, RoomProjectiles } from './multiplayer/CombatRelay';
import { RoomSightSync } from './sync/RoomSightSync';
import { slideRemotePrediction } from './sync/RemoteMotion';

const MAX_DEDUP_ENTRIES = 2048;

export interface MultiplayerSessionBridgeOptions {
  /** Pose broadcast rate in Hz (default: 30 Hz). */
  poseHz?: number;
  /** Authoritative MatchTick broadcast rate in Hz (default: 10 Hz). */
  matchTickHz?: number;
  /** Resting shots sync rate in Hz (default: 5 Hz). */
  restingShotsHz?: number;
  /** Enable fallback interval timer when stepFrame is not ticking (default: true). */
  enableFallbackTimer?: boolean;
  nowFn?: () => number;
  onMatchSnapshotUpdated?: (snap: WebMatchSnapshot) => void;
  onRoomRobotParametersUpdated?: (params: Partial<RobotParameters> | null) => void;
}

export interface BuildMatchTickExtras {
  metaRevision?: number;
  arenaEpoch?: number;
  referee?: RefereeEngine2027;
}

/**
 * Projects a local `MatchSnapshot` (+ optional live `RefereeEngine2027`) into a canonical
 * Desktop `0.13.0`-compatible Proto3 `MatchTickMsg` with strictly monotonic `sequence` and `resetSequence`.
 */
export function buildMatchTickFromSnapshot(
  snap: MatchSnapshot,
  monotonicSequence: number,
  nowMs = Date.now(),
  extras?: BuildMatchTickExtras,
): MatchTickMsg {
  const ref = extras?.referee;
  const robotBuffs: NonNullable<MatchTickMsg['robotBuffs']> = [];
  const u32 = (v: number | undefined): number =>
    Number.isFinite(v) ? Math.max(0, Math.round(v as number)) : 0;
  const i32 = (v: number | undefined): number =>
    Number.isFinite(v) ? Math.round(v as number) : 0;

  const robots: NonNullable<MatchTickMsg['robots']> = snap.robots.map((r) => {
    const internal = ref?.getRobotInternal(r.robotId);
    const experienceTenths = u32(r.experience * 10);
    for (const b of internal?.buffs ?? r.buffs) {
      const source = 'source' in b && typeof b.source === 'string' ? b.source : '';
      const sourceId = buffSourceId(source);
      robotBuffs.push({
        sourceId,
        ...(!sourceId && source ? { customSource: source.slice(0, 64) } : {}),
        robotId: r.robotId,
        buffKind: b.kind,
        value: b.value,
        remainingSeconds: b.remainingSeconds,
        sourceCode: b.sourceCode,
        ...(b.outpostSide ? { outpostSide: b.outpostSide === 'red' ? 1 : 2 } : {}),
        totalDurationSeconds: b.totalSeconds,
        sustainedActive: b.isSustainedActive,
      });
    }
    return {
      robotId: u32(r.robotId),
      terrain: ref?.getTerrainState(r.robotId),
      hp: i32(r.hp),
      maxHp: i32(r.maxHp),
      heatLimit: i32(r.heatLimit),
      ammoRemaining: i32(r.ammoRemaining),
      level: u32(r.level),
      rfidMask1: u32(r.rfidMask1),
      rfidMask2: u32(r.rfidMask2),
      currentHeat: r.currentHeat,
      cooling: r.baseCoolingRate ?? r.coolingRate,
      reserve: i32(r.ammoReserve),
      ...(ref ? { isFortressActive: ref.isFortressActive(r.robotId) } : {}),
      experience: Math.floor(experienceTenths / 10),
      ...(experienceTenths % 10 ? { experienceTenths: experienceTenths % 10 } : {}),
      online: r.isOnline,
      locked: Boolean(
        r.isHeatLocked ||
          r.fireLockRemainingSeconds > 0 ||
          r.weaknessRemainingSeconds > 0 ||
          (internal && (internal.matchLockActive || internal.heatLockActive || internal.fireLockRemaining > 0)),
      ),
      disabled: r.isDisabled,
      isLoggedOut: !r.isOnline,
      combat: r.outOfCombatSeconds,
      respawn: r.respawnRemainingSeconds,
      invulnerable: r.invulnerableSeconds,
      ...(internal ? {
        chassis: internal.chassisPriority === 'power' ? 1 : 0,
        weapon: internal.weaponPriority === 'burst' ? 1 : 0,
        hasEverJoined: internal.participated,
        ...(internal.sentryMinutesCollected ? { sentryMinutesCollected: internal.sentryMinutesCollected } : {}),
        yellowWindowSeconds: internal.yellowWindowSeconds,
        weaknessTotal: internal.weaknessTotal,
        invulnerableTotal: internal.invulnerableTotal,
        invulnerableElapsed: internal.invulnerableElapsed,
        ...(internal.respawnCount > 0 ? { respawnCount: internal.respawnCount } : {}),
        ...(internal.respawnPowerBoostRemaining > 0 ? {
          respawnPowerBoost: internal.respawnPowerBoostRemaining,
          baseChassisPowerLimitWatts: u32(internal.chassisPowerWatts),
        } : {}),
        fireLockTotalSeconds: internal.fireLockTotal,
        isMatchFireLocked: internal.matchLockActive,
        heatAtLock: internal.heatAtLock,
        lastAcceptedShot: u32(internal.lastAcceptedShot),
      } : {}),
      damage: i32(r.damageDealt),
      kills: u32(r.kills),
      supply: r.inSupplyZone,
      delivery: r.deliverySeconds,
      chassisPowerWatts: u32(r.chassisPowerWatts),
      weaknessRemaining: r.weaknessRemainingSeconds,
      readBarRespawn: r.readBarRespawn,
      pendingAmmoDelay: r.pendingAmmoDelaySeconds,
      pendingHealDelay: r.pendingHealDelaySeconds,
      respawnTotal: r.respawnTotalSeconds,
      pendingAmmo: i32(r.pendingAmmoAmount),
      pendingHealAmount: i32(r.pendingHealAmount),
      redCardEjected: r.isRedCardEjected,
      yellowCards: u32(r.yellowCards),
      screenBlockSeconds: r.screenBlockSeconds,
      ...(r.penaltyPercent !== undefined ? { penaltyPercent: i32(r.penaltyPercent) } : {}),
      ...(r.penaltyOffenderId !== undefined ? { penaltyOffenderId: u32(r.penaltyOffenderId) } : {}),
      chassisCutSeconds: r.chassisCutSeconds,
      fireLockRemainingSeconds: r.fireLockRemainingSeconds,
      isHeatLocked: r.isHeatLocked,
      captureSeconds: r.captureSeconds,
      captureHoldSeconds: r.captureHoldSeconds,
      overpowerRemainingSeconds: r.overpowerRemainingSeconds,
      customOverride: Boolean(r.hasCustomPerformanceOverride),
      chassisPowerLimitWatts: u32(r.chassisPowerLimitWatts),
      ...(r.hasCustomPerformanceOverride ? { customCoolingRate: i32(r.coolingRate) } : {}),
    };
  });

  const redStats = ref?.getTeamInternalStats('red');
  const blueStats = ref?.getTeamInternalStats('blue');
  const [redFortressSec, blueFortressSec] = ref?.getFortressSeconds() ?? [0, 0];
  const [redFortressSpent, blueFortressSpent] = ref?.getFortressSpent() ?? [0, 0];
  const runeMotion = ref?.getRuneMotion();
  const runeMeta = ref?.getRuneMeta();
  const runeSides = ref?.getRuneSides();

  const zones: NonNullable<MatchTickMsg['zones']> = (snap.controlZones ?? []).map((z) => ({
    id: i32(z.id),
    owner: z.owner === 'red' ? 1 : z.owner === 'blue' ? 2 : 0,
    red: z.redCaptureProgressSeconds,
    blue: z.blueCaptureProgressSeconds,
    redActive: z.redActive,
    blueActive: z.blueActive,
  }));

  const territories: NonNullable<MatchTickMsg['territories']> = (snap.territories ?? []).map((t) => ({
    team: t.team === 'blue' ? 1 : 0,
    territoryKind: u32(t.kind),
    fullOwner: t.fullOwner === 'blue' ? 1 : 0,
    temporaryOwner: t.temporaryOwner === 'red' ? 1 : t.temporaryOwner === 'blue' ? 2 : 0,
    captureProgressSeconds: t.captureProgressSeconds,
    fullControlProgressSeconds: t.fullControlProgressSeconds,
    redActive: Boolean(t.redActive),
    blueActive: Boolean(t.blueActive),
    highGroundHolder: t.highGroundHolder === 'red' ? 1 : t.highGroundHolder === 'blue' ? 2 : 0,
  }));

  const redOutpostOwner = ref
    ? (ref.getOutpostOwner('red') === 'blue' ? 1 : 0)
    : (snap.territories.find((t) => t.team === 'red' && t.kind === 0)?.fullOwner === 'blue' ? 1 : 0);
  const blueOutpostOwner = ref
    ? (ref.getOutpostOwner('blue') === 'blue' ? 1 : 0)
    : (snap.territories.find((t) => t.team === 'blue' && t.kind === 0)?.fullOwner === 'blue' ? 1 : 0);

  const effectiveResetSeq = Math.max(
    typeof snap.resetSequence === 'number' && Number.isSafeInteger(snap.resetSequence) ? snap.resetSequence : 0,
    typeof extras?.arenaEpoch === 'number' && Number.isSafeInteger(extras.arenaEpoch) ? extras.arenaEpoch : 0,
  );

  return {
    sequence: monotonicSequence,
    eventSequence: ref?.eventSequence,
    heatAccumulator: ref?.heatAccumulator,
    resetSequence: effectiveResetSeq,
    ...(typeof extras?.metaRevision === 'number' && extras.metaRevision > 0 ? { metaRevision: extras.metaRevision } : {}),
    format: arenaIdToWireFormat(snap.arenaId),
    stage: snap.stage,
    pausedFromPhase: ref ? ref.pausedFromStage : undefined,
    totalSeconds: ref ? ref.getMatchTotalSeconds() : undefined,
    phaseRemainingSeconds: snap.phaseRemainingSeconds,
    elapsed: snap.elapsedSeconds,
    redGold: snap.redGold,
    blueGold: snap.blueGold,
    redBaseHp: snap.redBaseHp,
    blueBaseHp: snap.blueBaseHp,
    redOutpostHp: snap.redOutpostHp,
    blueOutpostHp: snap.blueOutpostHp,
    redScore: snap.redScore,
    blueScore: snap.blueScore,
    winnerTeam: snap.winnerTeam,
    winReasonCode: snap.winReasonCode,
    currentRound: snap.currentRound,
    totalRounds: snap.totalRounds,
    redRebuilds: snap.redOutpostRebuilds,
    blueRebuilds: snap.blueOutpostRebuilds,
    openBaseMask: ref ? ref.openBaseBitmask : 0,
    stoppedOutposts: ref ? ref.outpostSpinStoppedMask : 0,
    redOutpostOwner,
    blueOutpostOwner,
    redFortressSeconds: redFortressSec,
    blueFortressSeconds: blueFortressSec,
    redFortressSpent,
    blueFortressSpent,
    red: {
      control: snap.redControl,
      ...(redStats ? {
        damage: i32(redStats.damageDealt),
        shots: i32(redStats.ammoFired),
        logistics: redStats.logistics,
        shield: redStats.shield,
        ammoPurchased: i32(redStats.ammoPurchased),
        ...(redStats.dartWindowSeconds !== null ? { dartWindowSeconds: redStats.dartWindowSeconds } : {}),
        minimumBaseHp: i32(redStats.minimumBaseHp),
        controlRemainder: redStats.controlRemainder,
        compensationSteps: redStats.compensationSteps,
        ...(redStats.firstDamageTime !== null ? { firstDamage: redStats.firstDamageTime } : {}),
        ...(redStats.firstShotTime !== null ? { firstShot: redStats.firstShotTime } : {}),
      } : {}),
    },
    blue: {
      control: snap.blueControl,
      ...(blueStats ? {
        damage: i32(blueStats.damageDealt),
        shots: i32(blueStats.ammoFired),
        logistics: blueStats.logistics,
        shield: blueStats.shield,
        ammoPurchased: i32(blueStats.ammoPurchased),
        ...(blueStats.dartWindowSeconds !== null ? { dartWindowSeconds: blueStats.dartWindowSeconds } : {}),
        minimumBaseHp: i32(blueStats.minimumBaseHp),
        controlRemainder: blueStats.controlRemainder,
        compensationSteps: blueStats.compensationSteps,
        ...(blueStats.firstDamageTime !== null ? { firstDamage: blueStats.firstDamageTime } : {}),
        ...(blueStats.firstShotTime !== null ? { firstShot: blueStats.firstShotTime } : {}),
      } : {}),
    },
    zones,
    territories,
    robots,
    robotBuffs,
    rune: {
      angle: runeMotion?.angle ?? snap.rune.angleRad,
      direction: runeMotion?.direction ?? snap.rune.direction,
      time: runeMotion?.time ?? 0,
      amplitude: runeMotion?.amplitude ?? 0,
      frequency: runeMotion?.frequency ?? 0,
      granted: runeMeta?.granted ?? 0,
      stopped: runeMeta?.stopped ?? snap.rune.isStopped,
      practiceLarge: runeMeta?.practiceLarge ?? snap.rune.isLarge,
      red: {
        stage: runeSides?.[0]?.stage ?? snap.rune.redStage,
        lit: runeSides?.[0]?.lit ?? snap.rune.redLitMask,
        locked: runeSides?.[0]?.locked ?? 0,
        groups: runeSides?.[0]?.groups ?? 0,
        remaining: runeSides?.[0]?.remaining ?? snap.rune.redRemainingSec,
        large: runeSides?.[0]?.large ?? snap.rune.isLarge,
        noTimeout: runeSides?.[0]?.noTimeout ?? false,
        inStepMode: runeSides?.[0]?.inStepMode,
        autoStepRemaining: runeSides?.[0]?.autoStepRemaining,
        opportunities: runeSides?.[0]?.opportunities ?? 1,
        completedLarge: runeSides?.[0]?.completedLarge ?? 0,
        armTime: runeSides?.[0]?.armTime ?? 0,
        blanking: runeSides?.[0]?.blanking ?? 0,
        bonusExperience: runeSides?.[0]?.bonusExperience ?? 0,
        rings: runeSides?.[0]?.rings ? [...runeSides[0].rings] : undefined,
      },
      blue: {
        stage: runeSides?.[1]?.stage ?? snap.rune.blueStage,
        lit: runeSides?.[1]?.lit ?? snap.rune.blueLitMask,
        locked: runeSides?.[1]?.locked ?? 0,
        groups: runeSides?.[1]?.groups ?? 0,
        remaining: runeSides?.[1]?.remaining ?? snap.rune.blueRemainingSec,
        large: runeSides?.[1]?.large ?? snap.rune.isLarge,
        noTimeout: runeSides?.[1]?.noTimeout ?? false,
        inStepMode: runeSides?.[1]?.inStepMode,
        autoStepRemaining: runeSides?.[1]?.autoStepRemaining,
        opportunities: runeSides?.[1]?.opportunities ?? 1,
        completedLarge: runeSides?.[1]?.completedLarge ?? 0,
        armTime: runeSides?.[1]?.armTime ?? 0,
        blanking: runeSides?.[1]?.blanking ?? 0,
        bonusExperience: runeSides?.[1]?.bonusExperience ?? 0,
        rings: runeSides?.[1]?.rings ? [...runeSides[1].rings] : undefined,
      },
    },
    serverUnixMs: nowMs,
  };
}

function addBoundedKey(set: Set<string>, key: string): boolean {
  if (set.has(key)) return false;
  if (set.size >= MAX_DEDUP_ENTRIES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
  return true;
}

/**
 * Live 4-Channel Gameplay Bridge connecting `UnifiedMultiplayerManager` ↔ `WebLocalSession`:
 * - Ch0: Host broadcasts `WorldFrame`, Clients transmit `ClientFrame` & apply `remoteMotion`
 *        without overwriting their local controlled robot.
 * - Ch1: Host broadcasts authoritative `MatchTick`; both sides sync deduplicated `RestingShots`.
 * - Ch2: Bidirectional `FireShot` (strictly echo-excluded by `senderPeerId`) and
 *        idempotent `HitReport` (deduplicated by `(attackerId, shotId)`).
 * - Automatically binds/unbinds on room join, leave, and host migration / host transfer.
 */
export class MultiplayerSessionBridge {
  private readonly mp: UnifiedMultiplayerManager;
  private readonly session: WebLocalSession;
  private readonly sight: RoomSightSync;
  private readonly poseIntervalMs: number;
  private readonly matchTickIntervalMs: number;
  private readonly restingIntervalMs: number;
  private readonly enableFallbackTimer: boolean;
  private readonly nowFn: () => number;
  private readonly onMatchSnapshotUpdated?: (snap: WebMatchSnapshot) => void;
  private readonly onRoomRobotParametersUpdated?: MultiplayerSessionBridgeOptions['onRoomRobotParametersUpdated'];

  private started = false;
  private activeRoomId: string | null = null;
  private activeIsHost = false;
  private hasReceivedAuthoritativeMeta = false;
  private lastHandledResetEpoch = 0;
  private lastSyncedArenaId: string | null = null;
  private lastSyncedArenaEpoch = -1;
  private lastHydratedHostAuthorityEpoch = 0;
  private lastGuestTick: { authority: number; reset: number; sequence: number } | null = null;
  private lastAppliedRobotParamsJson = '';
  private lastAppliedFormationsJson = '';
  private lastAppliedPropStatesJson = '';
  private clientTickSeq = 0;
  private outboundMatchTickSeq = 0;
  private lastPoseSendMs = 0;
  private lastMatchTickSendMs = 0;
  private lastRestingSendMs = 0;

  private readonly onlineRemoteRobotProfiles = new Map<number, string>();
  private readonly knownMatchParticipantSeats = new Set<number>();
  private lastObservedStage: MatchStage = MatchStage.NotStarted;
  private readonly projectiles = new RoomProjectiles();
  private pendingCombatPublication = false;
  private fallbackShotSequence = 0;
  private readonly fallbackShotPrefix = new DataView(getRandomBytes(2).buffer).getUint16(0);
  private readonly acceptedHostShots = new Set<string>();
  private readonly seenFireShotKeys = new Set<string>();
  private readonly seenHitKeys = new Set<string>();
  private readonly seenRestingKeys = new Set<string>();
  private outboundPlayerActionReqId = 0;

  private unsubMpState: (() => void) | null = null;
  private roomUnsubs: Array<() => void> = [];
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    multiplayer: UnifiedMultiplayerManager,
    session: WebLocalSession,
    options: MultiplayerSessionBridgeOptions = {},
  ) {
    this.mp = multiplayer;
    this.session = session;
    this.sight = new RoomSightSync(multiplayer, session);
    this.poseIntervalMs = Math.max(10, Math.round(1000 / Math.max(1, options.poseHz ?? 30)));
    this.matchTickIntervalMs = Math.max(25, Math.round(1000 / Math.max(1, options.matchTickHz ?? 10)));
    this.restingIntervalMs = Math.max(100, Math.round(1000 / Math.max(0.5, options.restingShotsHz ?? 5)));
    this.enableFallbackTimer = options.enableFallbackTimer ?? true;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onMatchSnapshotUpdated = options.onMatchSnapshotUpdated;
    this.onRoomRobotParametersUpdated = options.onRoomRobotParametersUpdated;
  }

  isBound(): boolean {
    return this.activeRoomId !== null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.session.setAuthorityGuard(() => this.mp.getHostMigrationController().isMutationFrozen());
    this.unsubMpState = this.mp.subscribe((snap) => this.reconcileRoomLifecycle(snap));
    this.reconcileRoomLifecycle(this.mp.getSnapshot());
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.session.setAuthorityGuard();
    this.unsubMpState?.();
    this.unsubMpState = null;
    this.unbindRoom();
  }

  /**
   * Synchronously pumps outbound Ch0 poses, Ch1 `MatchTick` (host) & `RestingShots`
   * according to their configured cadences. Automatically driven on every `session.stepFrame()`
   * and callable directly in deterministic headless tests.
   */
  pumpNow(nowMs = this.nowFn(), force = false): void {
    if (!this.activeRoomId || this.mp.getHostMigrationController().isMutationFrozen()) return;
    const snap = this.mp.getSnapshot();
    if (!snap.roomId || snap.status === 'idle' || snap.arenaId !== this.session.getArenaId()) return;

    if (force || nowMs - this.lastPoseSendMs >= this.poseIntervalMs) {
      this.lastPoseSendMs = nowMs;
      this.reconcileRemoteMembers(snap);
      this.pumpPoseFrame(snap);
      this.sight.publish(snap, nowMs);
    }

    if (this.pendingCombatPublication) this.publishMatchSnapshot();

    if (snap.isHost && (force || nowMs - this.lastMatchTickSendMs >= this.matchTickIntervalMs)) {
      this.pumpAuthoritativeMatchTick(nowMs);
    }

    if (force || nowMs - this.lastRestingSendMs >= this.restingIntervalMs) {
      this.lastRestingSendMs = nowMs;
      this.pumpRestingShots(nowMs);
    }
  }

  private reconcileRoomLifecycle(snap: MultiplayerSnapshot): void {
    this.session.setAdjudicationSuspended(this.mp.getHostMigrationController().isMutationFrozen());
    if (snap.roomId && this.mp.getHostMigrationController().isMutationFrozen()) return;
    this.sight.reconcile(snap, this.nowFn());
    const inRoom = Boolean(snap.roomId && snap.status !== 'idle');
    if (!inRoom) {
      if (this.activeRoomId !== null) this.unbindRoom();
      return;
    }

    if (this.activeRoomId !== snap.roomId) {
      this.unbindRoom();
      this.bindRoom(snap);
      this.syncAuthoritativeSessionState(snap);
      this.reconcileRemoteMembers(snap);
      return;
    }

    if (this.activeIsHost !== snap.isHost) {
      this.handleHostRoleChanged(snap);
    }

    this.syncAuthoritativeSessionState(snap);
    this.reconcileRemoteMembers(snap);
  }

  private bindRoom(snap: MultiplayerSnapshot): void {
    this.activeRoomId = snap.roomId;
    this.session.setAdjudicationSuspended(this.mp.getHostMigrationController().isMutationFrozen());
    this.activeIsHost = snap.isHost;
    this.clientTickSeq = 0;
    this.outboundMatchTickSeq = Math.max(1, this.session.getLatestMatchSnapshot().sequence);
    this.lastPoseSendMs = 0;
    this.lastMatchTickSendMs = 0;
    this.lastRestingSendMs = 0;
    this.clearTrackingSets();

    this.restoreRoomMatch(snap);

    this.mp.remoteSync.setMotionConstraint((id, start, predicted) => {
      const physics = this.session.getPhysicsBridge();
      const radius = physics.buildRobotObstacle(id)?.radiusM ?? 0;
      return slideRemotePrediction(this.session.getArenaId(), physics.getArenaCollider(), radius, start, predicted);
    });
    this.session.setRemoteMotionProvider(() => this.sampleRemoteMotionTargets());
    this.session.setAuthoritativeOnlineSeatsProvider(() => this.resolveAuthoritativeOnlineSeatsForReset());
    this.session.setArmorHitFilter((hit) => {
      const canonicalShotId = this.projectiles.get(hit.shotId)?.wireId ?? hit.shotId;
      return !this.seenHitKeys.has(`${hit.shooterId}:${canonicalShotId}`);
    });

    this.roomUnsubs = [
      this.session.subscribeStepFrame(() => this.pumpNow(this.nowFn())),
      this.session.subscribeShotFired((shot, policy) => this.handleLocalShotFired(shot, policy)),
      this.session.subscribeArmorHit((hit) => this.handleLocalArmorHit(hit)),
      this.session.subscribeOverpowerTripped((robotId) => this.handleLocalOverpowerTripped(robotId)),
      this.session.subscribeArenaStarted((arenaId) => this.handleSessionArenaStarted(arenaId)),
      this.session.subscribeMatchReset((resetSeq) => this.handleHostMatchReset(resetSeq)),
      this.mp.onWorldFrame((frame, robots, source, peerId) =>
        this.handleInboundWorldFrame(frame, robots, source, peerId),
      ),
      this.mp.onMatchTick((tick, peerId) => this.handleInboundMatchTick(tick, peerId)),
      this.mp.onAuthoritativeCheckpoint((cp, appliedMatchTick) =>
        this.handleAuthoritativeCheckpointApplied(cp, appliedMatchTick),
      ),
      this.mp.onEnvelope((peerId, channel, env) => this.handleInboundEnvelope(peerId, channel, env)),
    ];

    if (this.enableFallbackTimer) {
      this.fallbackTimer = setInterval(() => {
        this.pumpNow(this.nowFn());
      }, Math.min(this.poseIntervalMs, 50));
    }
  }

  private unbindRoom(): void {
    if (this.fallbackTimer !== null) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    for (const unsub of this.roomUnsubs) unsub();
    this.roomUnsubs = [];

    this.sight.clear();
    this.session.setAdjudicationSuspended(false);
    this.mp.remoteSync.setMotionConstraint(undefined);
    this.session.setRemoteMotionProvider(null);
    this.session.setAuthoritativeOnlineSeatsProvider(null);
    this.session.setArmorHitFilter(null);
    this.session.applyAuthoritativeMatchTick(null);

    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    for (const robotId of this.onlineRemoteRobotProfiles.keys()) {
      if (robotId !== localRobotId) {
        this.session.setRemotePlayerOnline(robotId, false);
      }
    }

    this.clearTrackingSets();
    this.activeRoomId = null;
    this.activeIsHost = false;
  }

  private hydrateHostMatchTick(snap: MultiplayerSnapshot, tick: MatchTickMsg): void {
    // The winning partition can predate our return. Its match data is authoritative,
    // but the merged roster decides whether we still pilot this local physics body.
    const self = this.findSelfMemberInSnap(snap);
    const preserveOnlineRobotId =
      self?.isOnline && self.role === 0 && self.robotId > 0 &&
      !this.session.isSpectatorMode() && self.robotId === this.session.getLocalRobotId()
        ? self.robotId
        : undefined;
    this.recordParticipantsFromMatchTick(tick);
    this.session.getRefereeEngine().hydrateFromMatchTick(tick, { preserveOnlineRobotId });
    if (typeof tick.resetSequence === 'number') this.session.syncResetSequence(tick.resetSequence);
    this.outboundMatchTickSeq = Math.max(this.outboundMatchTickSeq, tick.sequence ?? 0);
  }

  // A verified takeover can finish before the provisional room ID resolves or the arena loads.
  // Both transitions discard local state. Replay the accepted frame before any roster edit or
  // host publication, including a newer Ch1 frame than the last reliable checkpoint.
  private restoreRoomMatch(snap: MultiplayerSnapshot): boolean {
    if (snap.arenaId !== this.session.getArenaId()) return false;
    const tick = this.mp.getAcceptedMatchTick();
    const epoch = this.mp.getAuthorityFence().authorityEpoch;
    if (snap.isHost) {
      this.lastHydratedHostAuthorityEpoch = epoch;
      if (tick) this.hydrateHostMatchTick(snap, tick);
      this.session.applyAuthoritativeMatchTick(null);
    } else if (tick) {
      this.lastGuestTick = null;
      if (!this.acceptGuestTick(tick, epoch)) return false;
      this.recordParticipantsFromMatchTick(tick);
      this.session.applyAuthoritativeMatchTick(tick);
    }
    if (tick) this.publishMatchSnapshot();
    return Boolean(tick);
  }

  private handleHostRoleChanged(snap: MultiplayerSnapshot): void {
    this.activeIsHost = snap.isHost;
    if (snap.isHost) {
      // Promoted to Acting Host: ensure local RefereeEngine2027, props & formations are hydrated from
      // the latest authoritative checkpoint before releasing the client overlay so active matches NEVER reset!
      const cp = this.mp.getHostMigrationController().getLatestCheckpoint();
      this.restoreRoomMatch(snap);
      if (cp?.propState && cp.propState.length > 0) {
        this.session.hydrateFromPropStates(cp.propState);
      }
      if (cp?.startingFormations) {
        this.session.setStartingFormations(cp.startingFormations);
      }
      this.outboundMatchTickSeq = Math.max(this.outboundMatchTickSeq, this.session.getLatestMatchSnapshot().sequence);
      this.pumpNow(this.nowFn(), true);
    }
  }

  private recordParticipantsFromMatchTick(tick: MatchTickMsg | null | undefined): void {
    if (!tick || !Array.isArray(tick.robots)) return;
    const stage = tick.stage as MatchStage | undefined;
    const pausedFrom = tick.pausedFromPhase as MatchStage | undefined;
    const isMatchActive =
      stage === MatchStage.InProgress ||
      stage === MatchStage.Settlement ||
      (stage === MatchStage.Paused && pausedFrom === MatchStage.InProgress);
    if (!isMatchActive) return;
    const localArenaId = this.session.getArenaId();
    for (const tr of tick.robots) {
      const rid = tr?.robotId ?? 0;
      if (rid > 0 && isValidRobotSeatForArena(localArenaId, rid) && (tr.hasEverJoined || tr.online)) {
        this.knownMatchParticipantSeats.add(rid);
      }
    }
  }

  /** Ch1 samples and the tick inside Ch3 checkpoints share one sequence space per authority and reset. */
  private acceptGuestTick(tick: MatchTickMsg, authority: number): boolean {
    const { sequence, resetSequence: reset = 0 } = tick;
    if (sequence === undefined || !Number.isSafeInteger(sequence) || sequence < 0 ||
        !Number.isSafeInteger(reset) || reset < this.mp.getArenaEpoch()) return false;
    const last = this.lastGuestTick;
    if (last && (authority < last.authority || (authority === last.authority &&
        (reset < last.reset || (reset === last.reset && sequence <= last.sequence))))) return false;
    this.lastGuestTick = { authority, reset, sequence };
    this.outboundMatchTickSeq = Math.max(this.outboundMatchTickSeq, sequence);
    return true;
  }

  private handleAuthoritativeCheckpointApplied(
    cp: AuthoritativeRoomCheckpoint,
    appliedMatchTick?: MatchTickMsg,
  ): void {
    if (!this.activeRoomId) return;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;

    if (this.activeIsHost) {
      // Split-brain handover on a live Original Owner whose `isHost` remained `true` across epoch advance:
      // hydrate the winning reconciled checkpoint into local RefereeEngine2027 & props so stale local state
      // NEVER overwrites the healed room's live match progress!
      if (cp.authorityEpoch <= this.lastHydratedHostAuthorityEpoch) return;
      this.restoreRoomMatch(snap);
      if (Array.isArray(cp.propState) && cp.propState.length > 0) {
        this.session.hydrateFromPropStates(cp.propState);
      }
      if (cp.startingFormations) {
        this.session.setStartingFormations(cp.startingFormations);
      }
      this.reconcileRemoteMembers(snap, { suppressHostTick: true });
      return;
    }

    // Guest mid-match join/reconnect or Ch3 checkpoint hydration: restore authoritative MatchTick immediately
    // even if Ch1 unreliable MatchTick packets are dropped or the match is paused!
    if (!appliedMatchTick) return;
    if (typeof appliedMatchTick.format === 'number') {
      const tickArena = wireFormatToArenaId(appliedMatchTick.format);
      if (tickArena && tickArena !== localArenaId) return;
    }
    if (cp.authorityEpoch !== this.mp.getAuthorityFence().authorityEpoch ||
        !this.acceptGuestTick(appliedMatchTick, cp.authorityEpoch)) return;
    const tickResetSeq = typeof appliedMatchTick.resetSequence === 'number' ? appliedMatchTick.resetSequence : 0;
    this.hasReceivedAuthoritativeMeta = true;
    if (tickResetSeq > this.lastHandledResetEpoch) {
      this.lastHandledResetEpoch = tickResetSeq;
    }
    this.recordParticipantsFromMatchTick(appliedMatchTick);
    this.session.applyAuthoritativeMatchTick(appliedMatchTick);
    this.reconcileRemoteMembers(snap, { suppressHostTick: true });
    this.publishMatchSnapshot();
  }

  private clearCombatDedupCaches(): void {
    this.projectiles.clear();
    this.pendingCombatPublication = false;
    this.acceptedHostShots.clear();
    this.seenFireShotKeys.clear();
    this.seenHitKeys.clear();
    this.seenRestingKeys.clear();
  }

  private syncRemoteTracksToSessionPoses(nowMs = this.nowFn()): void {
    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const refSnap = this.session.getRefereeEngine().getSnapshot();
    const onlineIds = new Set<number>();
    for (const r of refSnap.robots) {
      if (r.isOnline) onlineIds.add(r.robotId);
    }
    for (const rid of Array.from(this.onlineRemoteRobotProfiles.keys())) {
      if (!onlineIds.has(rid)) {
        this.onlineRemoteRobotProfiles.delete(rid);
        this.mp.remoteSync.removeRobot(rid);
      }
    }
    for (const r of refSnap.robots) {
      if (!r.isOnline) {
        if (r.robotId !== localRobotId) this.mp.remoteSync.removeRobot(r.robotId);
        continue;
      }
      if (r.robotId === localRobotId) continue;
      const phys = this.session.getPhysicsBridge().getRobotState(r.robotId);
      if (phys) {
        this.mp.remoteSync.resetTrackToPose(
          r.robotId,
          {
            profileId: phys.profileId,
            position: phys.position,
            orientation: phys.orientation,
            gimbalWorldYawRad: phys.gimbalWorldYawRad,
            gimbalPitchRad: phys.gimbalPitchRad,
            joints: phys.joints,
          },
          nowMs,
        );
      }
    }
  }

  private handleSessionArenaStarted(arenaId: string): void {
    if (!this.activeRoomId) return;
    this.onlineRemoteRobotProfiles.clear();
    this.knownMatchParticipantSeats.clear();
    this.lastObservedStage = this.session.getRefereeEngine().currentStage;
    const snap = this.mp.getSnapshot();
    if (!snap.roomId || snap.status === 'idle' || snap.arenaId !== arenaId) return;
    const restored = this.restoreRoomMatch(snap);
    this.reconcileRemoteMembers(snap, { forceResetToOnlineOnly: !restored, suppressHostTick: true });
    const nowMs = this.nowFn();
    if (snap.isHost && !restored) {
      this.syncRemoteTracksToSessionPoses(nowMs);
    }
    this.pumpNow(nowMs, true);
  }

  private handleHostMatchReset(resetSeq: number): void {
    if (!this.activeRoomId || !this.activeIsHost) return;
    const nowMs = this.nowFn();
    const snap = this.mp.getSnapshot();
    this.clearCombatDedupCaches();
    this.knownMatchParticipantSeats.clear();
    this.lastObservedStage = MatchStage.NotStarted;
    this.reconcileRemoteMembers(snap, { forceResetToOnlineOnly: true, suppressHostTick: true });
    this.syncRemoteTracksToSessionPoses(nowMs);
    const effectiveEpoch =
      this.mp.getArenaEpoch() < resetSeq
        ? this.mp.bumpArenaEpoch(resetSeq)
        : this.mp.getArenaEpoch();
    this.lastHandledResetEpoch = Math.max(this.lastHandledResetEpoch, effectiveEpoch);
    this.lastSyncedArenaEpoch = Math.max(this.lastSyncedArenaEpoch, effectiveEpoch);
    this.publishMatchSnapshot();
    this.pumpPoseFrame(snap);
    this.pumpAuthoritativeMatchTick(nowMs);
  }

  private applyGuestMatchReset(nextResetSeq: number): void {
    const snap = this.mp.getSnapshot();
    this.lastHandledResetEpoch = Math.max(this.lastHandledResetEpoch, nextResetSeq);
    this.lastSyncedArenaEpoch = Math.max(this.lastSyncedArenaEpoch, nextResetSeq);
    this.clearCombatDedupCaches();
    this.knownMatchParticipantSeats.clear();
    this.lastObservedStage = MatchStage.NotStarted;
    this.mp.remoteSync.clear();
    this.reconcileRemoteMembers(snap, { forceResetToOnlineOnly: true, suppressHostTick: true });
    this.session.applyRemoteMatchReset(nextResetSeq);
    this.pumpPoseFrame(snap);
    this.publishMatchSnapshot();
  }

  private syncAuthoritativeSessionState(snap: MultiplayerSnapshot): void {
    if (!this.activeRoomId) return;

    const hadAuthoritativeMeta = this.hasReceivedAuthoritativeMeta;
    const sameArena = this.lastSyncedArenaId === snap.arenaId;
    if (!this.hasReceivedAuthoritativeMeta && (snap.isHost || snap.metaRevision > 0)) {
      this.hasReceivedAuthoritativeMeta = true;
      this.lastHandledResetEpoch = Math.max(
        typeof snap.arenaEpoch === 'number' ? snap.arenaEpoch : 0,
        this.session.getMonotonicResetSequence(),
      );
    }

    // 1. Keep session monotonic resetSequence aligned with authoritative arenaEpoch.
    if (typeof snap.arenaEpoch === 'number' && snap.arenaEpoch > 0) {
      this.session.syncResetSequence(snap.arenaEpoch);
    }

    // 2. Clear combat dedup caches whenever authoritative arena or arenaEpoch advances.
    if (this.lastSyncedArenaId !== snap.arenaId || this.lastSyncedArenaEpoch !== snap.arenaEpoch) {
      if (this.lastSyncedArenaId !== null) {
        this.clearCombatDedupCaches();
      }
      if (!sameArena && typeof snap.arenaEpoch === 'number') {
        this.lastHandledResetEpoch = Math.max(this.lastHandledResetEpoch, snap.arenaEpoch);
      }
      this.lastSyncedArenaId = snap.arenaId;
      this.lastSyncedArenaEpoch = snap.arenaEpoch;
    }

    // 3. The host also consumes approved admin edits. Guests opt in via the room rule.
    this.syncRoomRobotParameters(snap.isHost || snap.rules.followHostRobotParams ? snap.robotParameters : null);

    // 4. Synchronize authoritative startingFormations onto session BEFORE any reset snap.
    if (snap.startingFormations) {
      const formJson = JSON.stringify(snap.startingFormations);
      if (formJson !== this.lastAppliedFormationsJson) {
        this.lastAppliedFormationsJson = formJson;
        this.session.setStartingFormations(snap.startingFormations);
        if (this.session.getRefereeEngine().currentStage === MatchStage.NotStarted) {
          if (snap.isHost) {
            this.syncRemoteTracksToSessionPoses(this.nowFn());
          }
          this.pumpPoseFrame(snap);
        }
      }
    }

    // 5. If Guest observes a same-arena epoch advance via checkpoint before MatchTick,
    //    snap local & remote runtime cleanly to their configured starting formations.
    if (
      hadAuthoritativeMeta &&
      sameArena &&
      !snap.isHost &&
      typeof snap.arenaEpoch === 'number' &&
      snap.arenaEpoch > this.lastHandledResetEpoch
    ) {
      this.applyGuestMatchReset(snap.arenaEpoch);
    }

    // 6. Hydrate authoritative checkpoint propStates onto Guest session.
    if (!snap.isHost && Array.isArray(snap.propStates)) {
      const propJson = JSON.stringify(snap.propStates);
      if (propJson !== this.lastAppliedPropStatesJson) {
        this.lastAppliedPropStatesJson = propJson;
        if (snap.propStates.length > 0) {
          this.session.hydrateFromPropStates(snap.propStates);
        }
      }
    }
  }

  private syncRoomRobotParameters(params: RobotParametersStateMsg | null): void {
    const json = params ? JSON.stringify(params) : '';
    if (json === this.lastAppliedRobotParamsJson) return;
    this.lastAppliedRobotParamsJson = json;
    const patch = params ? this.convertProtoRobotParams(params) : null;
    this.session.setRoomRobotParameters(patch);
    this.onRoomRobotParametersUpdated?.(patch);
  }

  private convertProtoRobotParams(p: RobotParametersStateMsg): Partial<RobotParameters> {
    const patch: Partial<RobotParameters> = {};
    if (typeof p.directControlMoveSpeedMps === 'number') patch.directControlMoveSpeedMps = p.directControlMoveSpeedMps;
    if (typeof p.directControlSpinRateRadS === 'number') patch.directControlSpinRateRadS = p.directControlSpinRateRadS;
    if (typeof p.jumpHeightM === 'number') patch.jumpHeightM = p.jumpHeightM;
    if (typeof p.wheelFriction === 'number') patch.wheelFriction = p.wheelFriction;
    if (typeof p.superCapEnabled === 'boolean') patch.superCapEnabled = p.superCapEnabled;
    if (typeof p.chassisUnlimitedPower === 'boolean') patch.chassisUnlimitedPower = p.chassisUnlimitedPower;
    if (typeof p.projectileMuzzleSpeedMps === 'number') patch.projectileMuzzleSpeedMps = p.projectileMuzzleSpeedMps;
    if (typeof p.directControlFireRateHz === 'number') patch.directControlFireRateHz = p.directControlFireRateHz;
    if (typeof p.projectileSpeedRangeMps === 'number') patch.projectileSpeedRangeMps = p.projectileSpeedRangeMps;
    if (typeof p.heavyMuzzleSpeedMps === 'number') patch.heavyMuzzleSpeedMps = p.heavyMuzzleSpeedMps;
    if (typeof p.heavySpeedRangeMps === 'number') patch.heavySpeedRangeMps = p.heavySpeedRangeMps;
    if (typeof p.dispersionDistanceM === 'number') patch.dispersionDistanceM = p.dispersionDistanceM;
    if (typeof p.directControlHeatProtectionEnabled === 'boolean') {
      patch.directControlHeatProtectionEnabled = p.directControlHeatProtectionEnabled;
    }
    if (typeof p.autoAimMode === 'number') {
      patch.autoAimMode = p.autoAimMode === 0 ? 'off' : p.autoAimMode === 2 ? 'both' : 'enemy';
    }
    if (typeof p.autoAimFovDeg === 'number') patch.autoAimFovDeg = p.autoAimFovDeg;
    if (typeof p.directControlMoveAccelMps2 === 'number') {
      patch.directControlMoveAccelMps2 = p.directControlMoveAccelMps2;
    }
    if (typeof p.directControlSpinAccelRadS2 === 'number') {
      patch.directControlSpinAccelRadS2 = p.directControlSpinAccelRadS2;
    }
    return patch;
  }

  private clearTrackingSets(): void {
    this.onlineRemoteRobotProfiles.clear();
    this.knownMatchParticipantSeats.clear();
    this.lastObservedStage = MatchStage.NotStarted;
    this.clearCombatDedupCaches();
    this.hasReceivedAuthoritativeMeta = false;
    this.lastHandledResetEpoch = 0;
    this.lastSyncedArenaId = null;
    this.lastSyncedArenaEpoch = -1;
    this.lastHydratedHostAuthorityEpoch = 0;
    this.lastGuestTick = null;
    this.fallbackShotSequence = 0;
    this.syncRoomRobotParameters(null);
    this.lastAppliedFormationsJson = '';
    this.lastAppliedPropStatesJson = '';
  }

  private hasAuthoritativeMemberRoster(snap: MultiplayerSnapshot): boolean {
    if (snap.isHost) return true;
    if (snap.metaRevision > 0) return true;
    return snap.members.some((m) => m.isVerifiedIdentity || (m.role === 0 && m.robotId > 0));
  }

  private findSelfMemberInSnap(snap: MultiplayerSnapshot) {
    const selfPeerId = this.mp.getSelfPeerId();
    const selfPublicId = this.mp.getActiveIdentity()?.publicPlayerId;
    return snap.members.find(
      (m) => m.peerId === selfPeerId || Boolean(selfPublicId && m.publicPlayerId === selfPublicId),
    );
  }

  private collectRosterSeatSets(snap: MultiplayerSnapshot, arenaId: ArenaId): {
    onlineSeatIds: Set<number>;
    offlineSeatIds: Set<number>;
    profileByRobotId: Map<number, string | undefined>;
  } {
    const onlineSeatIds = new Set<number>();
    const offlineSeatIds = new Set<number>();
    const profileByRobotId = new Map<number, string | undefined>();
    for (const m of snap.members) {
      if (m.role !== 0 || m.robotId <= 0) continue;
      if (!isRobotSeatAvailableInArena(arenaId, m.robotId, snap.rules)) continue;
      const pid =
        typeof m.profileId === 'string' && m.profileId.trim().length > 0
          ? m.profileId.trim()
          : undefined;
      if (m.isOnline) {
        onlineSeatIds.add(m.robotId);
        profileByRobotId.set(m.robotId, pid);
      }
    }
    for (const m of snap.members) {
      if (m.role !== 0 || m.robotId <= 0) continue;
      if (!isValidRobotSeatForArena(arenaId, m.robotId)) continue;
      if (!m.isOnline && !onlineSeatIds.has(m.robotId)) {
        offlineSeatIds.add(m.robotId);
      }
    }
    return { onlineSeatIds, offlineSeatIds, profileByRobotId };
  }

  private resolveAuthoritativeOnlineSeatsForReset(): ReadonlySet<number> | null {
    if (!this.activeRoomId) return null;
    const snap = this.mp.getSnapshot();
    if (!snap.roomId || snap.status === 'idle') return null;
    if (!this.hasAuthoritativeMemberRoster(snap)) return null;
    return this.collectRosterSeatSets(snap, this.session.getArenaId()).onlineSeatIds;
  }

  private resolveDesiredRemoteProfileId(
    robotId: number,
    frameProfileId: string | undefined,
    snap?: MultiplayerSnapshot,
  ): string | undefined {
    const fromFrame =
      typeof frameProfileId === 'string' && frameProfileId.trim().length > 0
        ? frameProfileId.trim()
        : undefined;
    const mpSnap = snap ?? this.mp.getSnapshot();
    const seatedMember = mpSnap.members.find(
      (m) => m.isOnline && m.role === 0 && m.robotId === robotId,
    );
    const fromMeta =
      typeof seatedMember?.profileId === 'string' && seatedMember.profileId.trim().length > 0
        ? seatedMember.profileId.trim()
        : undefined;
    // Unordered pose frames may predate a vehicle change on the control channel.
    return fromMeta ?? this.mp.getSeatProfile(robotId) ?? fromFrame;
  }

  private ensureRemoteRobotSynced(robotId: number, desiredProfileId: string | undefined): void {
    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    if (robotId <= 0 || robotId === localRobotId) return;

    const physState = this.session.getPhysicsBridge().getRobotState(robotId);
    const isRefereeOnline = Boolean(this.session.getRefereeEngine().getRobotInternal(robotId)?.isOnline);
    const trackedProfile = this.onlineRemoteRobotProfiles.get(robotId);

    if (!physState || !isRefereeOnline) {
      const initialProfile = desiredProfileId || trackedProfile || physState?.profileId;
      this.session.setRemotePlayerOnline(robotId, true, initialProfile);
      const actualProfile =
        this.session.getPhysicsBridge().getRobotState(robotId)?.profileId ||
        initialProfile ||
        'wheel_leg';
      this.onlineRemoteRobotProfiles.set(robotId, actualProfile);
      return;
    }

    if (
      desiredProfileId &&
      (desiredProfileId !== trackedProfile || desiredProfileId !== physState.profileId)
    ) {
      this.session.syncRemoteRobotProfile(robotId, desiredProfileId);
      const actualProfile =
        this.session.getPhysicsBridge().getRobotState(robotId)?.profileId || desiredProfileId;
      this.onlineRemoteRobotProfiles.set(robotId, actualProfile);
    } else if (trackedProfile === undefined) {
      this.onlineRemoteRobotProfiles.set(robotId, physState.profileId);
    }
  }

  private reconcileRemoteMembers(
    snap: MultiplayerSnapshot,
    options?: { forceResetToOnlineOnly?: boolean; suppressHostTick?: boolean },
  ): void {
    if (!this.activeRoomId) return;
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (!this.hasAuthoritativeMemberRoster(snap)) return;

    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const ref = this.session.getRefereeEngine();
    const stage = ref.currentStage;
    const isMatchActive =
      stage === MatchStage.InProgress ||
      stage === MatchStage.Settlement ||
      (stage === MatchStage.Paused && ref.pausedFromStage === MatchStage.InProgress);
    const transitionedToNotStarted =
      this.lastObservedStage !== MatchStage.NotStarted && stage === MatchStage.NotStarted;
    this.lastObservedStage = stage;

    if (!isMatchActive || options?.forceResetToOnlineOnly || transitionedToNotStarted) {
      this.knownMatchParticipantSeats.clear();
    }

    const { onlineSeatIds, offlineSeatIds, profileByRobotId } = this.collectRosterSeatSets(
      snap,
      localArenaId,
    );

    if (isMatchActive && !options?.forceResetToOnlineOnly) {
      for (const rid of onlineSeatIds) {
        this.knownMatchParticipantSeats.add(rid);
      }
    }

    // 1. Prune ALL orphan/offline tracks from remoteSync strictly against authoritative onlineSeatIds.
    const prunedTracks = this.mp.remoteSync.pruneRobotsNotIn(onlineSeatIds);

    // 2. Reconcile RefereeEngine2027, PhysicsBridge, pilotedRobotIds, and cached MatchTick overlay
    //    strictly against authoritative online/offline member seats (zero ghost robots possible!).
    const reconcileRes = this.session.reconcileMultiplayerRobots({
      onlineSeatIds,
      offlineSeatIds,
      knownMatchParticipantSeatIds: this.knownMatchParticipantSeats,
      profileByRobotId,
      vacantSeatProfile: (robotId) => this.mp.getSeatProfile(robotId),
      preserveForcedLogin:
        this.activeIsHost && !options?.forceResetToOnlineOnly && !transitionedToNotStarted,
      forceResetToOnlineOnly: Boolean(options?.forceResetToOnlineOnly || transitionedToNotStarted),
    });

    // 3. Synchronize bridge profile tracking maps strictly to online remote seats.
    for (const rid of Array.from(this.onlineRemoteRobotProfiles.keys())) {
      if (rid === localRobotId || !onlineSeatIds.has(rid)) {
        this.onlineRemoteRobotProfiles.delete(rid);
      }
    }
    for (const rid of onlineSeatIds) {
      if (rid === localRobotId) continue;
      const memberProfileId = profileByRobotId.get(rid);
      const actualProfile =
        this.session.getPhysicsBridge().getRobotState(rid)?.profileId ||
        memberProfileId ||
        'wheel_leg';
      this.onlineRemoteRobotProfiles.set(rid, actualProfile);
    }

    if (reconcileRes.changed || prunedTracks.length > 0) {
      this.publishMatchSnapshot();
      if (this.activeIsHost && reconcileRes.changed && !options?.suppressHostTick) {
        this.pumpAuthoritativeMatchTick(this.nowFn());
      }
    }
  }

  private sampleRemoteMotionTargets(): readonly RemoteRobotMotionTarget[] {
    const nowMs = this.nowFn();
    const snap = this.mp.getSnapshot();
    // Always reconcile & prune orphan remoteSync tracks BEFORE sampling motion targets!
    this.reconcileRemoteMembers(snap);

    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const targets = this.mp.remoteSync.toRemoteRobotMotionTargets(
      nowMs,
      localRobotId > 0 ? localRobotId : undefined,
    );
    const hasRoster = this.hasAuthoritativeMemberRoster(snap);
    const onlineSeatIds = hasRoster
      ? this.collectRosterSeatSets(snap, this.session.getArenaId()).onlineSeatIds
      : null;

    const validTargets: RemoteRobotMotionTarget[] = [];
    for (const t of targets) {
      if (t.robotId <= 0 || t.robotId === localRobotId) continue;
      if (onlineSeatIds && !onlineSeatIds.has(t.robotId)) {
        this.mp.remoteSync.removeRobot(t.robotId);
        continue;
      }
      const latest = this.mp.remoteSync.getLatestRobotPose(t.robotId, nowMs);
      const desiredProfileId = this.resolveDesiredRemoteProfileId(
        t.robotId,
        t.profileId ?? latest?.profileId,
        snap,
      );
      this.ensureRemoteRobotSynced(t.robotId, desiredProfileId);
      validTargets.push(t);
    }
    return validTargets;
  }

  private pumpPoseFrame(snap: MultiplayerSnapshot): void {
    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const localState = localRobotId > 0 ? this.session.getPhysicsBridge().getRobotState(localRobotId) : null;
    const selfMember = this.findSelfMemberInSnap(snap);
    const ownsLocalRobot =
      localRobotId > 0 &&
      (!selfMember || (selfMember.isOnline && selfMember.role === 0 && selfMember.robotId === localRobotId));

    if (localState && ownsLocalRobot) {
      this.mp.sendLocalRobotPose({
        robotId: localRobotId,
        clientTick: ++this.clientTickSeq,
        profileId: localState.profileId,
        position: localState.position,
        orientation: localState.orientation,
        linearVelocity: localState.linearVelocity,
        angularVelocityZ: localState.angularVelocity.z,
        gimbalWorldYawRad: localState.gimbalWorldYawRad,
        gimbalPitchRad: localState.gimbalPitchRad,
        joints: localState.joints,
        includeJoints: true,
      });
    } else if (snap.isHost) {
      // Host in spectator mode (or mid-seat-transition) still broadcasts WorldFrame for all online players!
      this.mp.broadcastWorldFrame(true);
    }
  }

  private publishMatchSnapshot(): void {
    this.pendingCombatPublication = false;
    this.onMatchSnapshotUpdated?.(this.session.getLatestMatchSnapshot());
  }

  private queueCombatPublication(previousStage: MatchStage): void {
    this.pendingCombatPublication = true;
    // Settlement must not wait for the next periodic tick.
    if (this.activeIsHost && previousStage !== this.session.getRefereeEngine().currentStage) {
      this.publishMatchSnapshot();
      this.pumpAuthoritativeMatchTick(this.nowFn());
    }
  }

  private pumpAuthoritativeMatchTick(nowMs: number, resetAudio = false): void {
    if (this.mp.getHostMigrationController().isMutationFrozen() ||
        this.mp.getSnapshot().arenaId !== this.session.getArenaId()) return;
    this.lastMatchTickSendMs = nowMs;
    const matchSnap = this.session.getLatestMatchSnapshot();
    const fence = this.mp.getAuthorityFence();
    const effectiveArenaEpoch = Math.max(fence.arenaEpoch, matchSnap.resetSequence, this.session.getMonotonicResetSequence());
    if (effectiveArenaEpoch > fence.arenaEpoch) {
      this.mp.syncArenaEpoch(effectiveArenaEpoch);
    }
    this.outboundMatchTickSeq = Math.max(this.outboundMatchTickSeq + 1, matchSnap.sequence + 1);
    const tick = buildMatchTickFromSnapshot(matchSnap, this.outboundMatchTickSeq, nowMs, {
      metaRevision: fence.metaRevision,
      arenaEpoch: effectiveArenaEpoch,
      referee: this.session.getRefereeEngine(),
    });
    this.mp.publishAuthoritativeMatchTick(tick, resetAudio);
  }

  private pumpRestingShots(nowMs: number): void {
    const pending = this.projectiles.pendingResting();
    if (!pending.length) return;
    const actingHost = this.activeIsHost ? undefined : this.mp.getHostMigrationSnapshot().actingHostPeerId;
    if (!this.activeIsHost && !actingHost) return;
    const sent = this.mp.sendRestingBatch({
      contacts: pending.map(({ shot, wireId }) => ({
        shooterId: shot.shooterId,
        shotId: wireId,
        position: { ...shot.position },
        firedAtMs: nowMs,
        ammoType: shot.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
      })),
      resetSequence: Math.max(this.mp.getArenaEpoch(), this.session.getLatestMatchSnapshot().resetSequence),
      mapId: arenaIdToWireMapId(this.session.getArenaId()),
    }, actingHost ? { only: actingHost } : undefined);
    if (!sent) return;
    for (const entry of pending) {
      this.projectiles.markSent(entry);
      addBoundedKey(this.seenRestingKeys, `${entry.shot.shooterId}:${entry.wireId}`);
    }
  }

  private handleLocalShotFired(shot: ProjectileInstance, policy: ShotPolicy): void {
    if (!this.activeRoomId) return;
    // The upper 16 bits identify this admission. Advance the low bits only on local
    // fire, so mirrored projectiles cannot consume the sequence or shorten its wrap.
    const member = this.findSelfMemberInSnap(this.mp.getSnapshot());
    const joinSeq = member?.joinSeq;
    const prefix = joinSeq || this.fallbackShotPrefix;
    const previous = joinSeq ? this.mp.lastShotSequence(joinSeq) : this.fallbackShotSequence;
    const seq = (previous % 0xffff) + 1;
    const shotId = (prefix & 0xffff) * 0x10000 + seq;
    // Any verified peer can become the acting host before the next checkpoint.
    if (joinSeq) this.mp.recordRoomShot(joinSeq, shotId);
    else this.fallbackShotSequence = seq;
    this.projectiles.track(shot, shotId, true);
    const key = `${shot.shooterId}:${shotId}`;
    addBoundedKey(this.seenFireShotKeys, key);
    if (this.activeIsHost) addBoundedKey(this.acceptedHostShots, key);

    const msg: FireShotMsg = {
      shotId,
      shooterId: shot.shooterId,
      delayMs: 0,
      muzzlePos: { x: shot.position.x, y: shot.position.y, z: shot.position.z },
      muzzleVel: { x: shot.velocity.x, y: shot.velocity.y, z: shot.velocity.z },
      ammoType: shot.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
      serverTimeMs: this.nowFn(),
      protectHeat: policy.protectHeat,
      measuredSpeedMps: policy.measuredSpeedMps,
    };
    if (this.activeIsHost) {
      this.mp.sendEnvelope({ fireShot: msg });
    } else {
      const actingHost = this.mp.getHostMigrationSnapshot().actingHostPeerId;
      if (actingHost) {
        this.mp.sendEnvelope({ fireShot: msg }, actingHost);
      }
    }
  }

  private handleLocalOverpowerTripped(robotId: number): void {
    if (!this.activeRoomId || robotId <= 0) return;
    if (this.activeIsHost) {
      this.publishMatchSnapshot();
      this.pumpAuthoritativeMatchTick(this.nowFn());
      return;
    }
    this.mp.sendPlayerActionIntent({
      reqId: ++this.outboundPlayerActionReqId,
      robotId,
      action: PlayerActionType.CHASSIS_OVERPOWER,
      overpower: {
        mapId: arenaIdToWireMapId(this.session.getArenaId()),
        resetSequence: Math.max(this.mp.getArenaEpoch(), this.session.getLatestMatchSnapshot().resetSequence),
      },
    });
  }

  private handleLocalArmorHit(hit: ArmorHitEvent0x0206): void {
    if (!this.activeRoomId) return;
    // Only report hits for locally originated shots (or authoritative host hits) once per (attackerId, canonicalShotId).
    const tracked = this.projectiles.get(hit.shotId);
    if (!tracked?.local && !this.activeIsHost) return;
    const canonicalShotId = tracked?.wireId ?? hit.shotId;
    const hitKey = `${hit.shooterId}:${canonicalShotId}`;
    if (!addBoundedKey(this.seenHitKeys, hitKey)) return;

    const msg: HitReportMsg = {
      shotId: canonicalShotId,
      attackerId: hit.shooterId,
      targetType:
        hit.surfaceKind === 'power-rune-blade'
          ? HitTargetType.HIT_TARGET_RUNE
          : HitTargetType.HIT_TARGET_ARMOR,
      victimId: hit.targetId,
      armorId: hit.armorId,
      impactSpeed: hit.impactNormalSpeedMps,
      hitPosXMm: hit.hitPosXMm,
      hitPosYMm: hit.hitPosYMm,
      hitWorldPos: {
        x: hit.worldPosition.x,
        y: hit.worldPosition.y,
        z: hit.worldPosition.z,
      },
      flightTimeS: hit.flightTimeSeconds,
      ammoType: hit.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
    };
    if (this.activeIsHost) {
      this.mp.sendEnvelope({ hitReport: msg });
    } else {
      const actingHost = this.mp.getHostMigrationSnapshot().actingHostPeerId;
      if (actingHost) {
        this.mp.sendEnvelope({ hitReport: msg }, actingHost);
      }
    }
  }

  private handleInboundWorldFrame(
    frame: WorldFrameMsg,
    robots: NormalizedRemoteRobotPose[],
    _source: RemoteSyncSource,
    _peerId: string,
  ): void {
    if (!this.activeRoomId || this.activeIsHost) return;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if ((frame.mapId ?? 0) !== arenaIdToWireMapId(localArenaId)) return;

    const localRobotId = this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
    const hasRoster = this.hasAuthoritativeMemberRoster(snap);
    const onlineSeatIds = hasRoster ? this.collectRosterSeatSets(snap, localArenaId).onlineSeatIds : null;
    for (const r of robots) {
      if (r.robotId <= 0 || r.robotId === localRobotId) continue;
      if (!isValidRobotSeatForArena(localArenaId, r.robotId)) continue;
      if (onlineSeatIds && !onlineSeatIds.has(r.robotId)) {
        this.mp.remoteSync.removeRobot(r.robotId);
        continue;
      }
      const desiredProfileId = this.resolveDesiredRemoteProfileId(r.robotId, r.profileId, snap);
      this.ensureRemoteRobotSynced(r.robotId, desiredProfileId);
    }
  }

  private handleInboundMatchTick(tick: MatchTickMsg, _peerId: string): void {
    if (!this.activeRoomId || this.activeIsHost || this.mp.getHostMigrationController().isMutationFrozen()) return;
    const fence = this.mp.getAuthorityFence();
    const localArenaId = this.session.getArenaId();

    // STRICT FENCING: drop stale resetSequence or stale metaRevision; trigger Ch3 state_sync_request if ahead!
    if (typeof tick.resetSequence === 'number' && tick.resetSequence < fence.arenaEpoch) {
      return;
    }
    if (typeof tick.metaRevision === 'number' && tick.metaRevision > 0 && fence.metaRevision > 0) {
      if (tick.metaRevision < fence.metaRevision) return;
      if (tick.metaRevision > fence.metaRevision) {
        this.mp.requestStateSync();
      }
    }
    if (typeof tick.format === 'number') {
      const tickArena = wireFormatToArenaId(tick.format);
      if (tickArena && tickArena !== localArenaId) {
        this.mp.requestStateSync();
        return;
      }
    }

    if (!this.acceptGuestTick(tick, fence.authorityEpoch)) return;
    const tickResetSeq = typeof tick.resetSequence === 'number' ? tick.resetSequence : 0;
    const isRemoteMatchReset =
      tickResetSeq > this.lastHandledResetEpoch &&
      (this.hasReceivedAuthoritativeMeta || tick.stage === MatchStage.NotStarted);
    this.hasReceivedAuthoritativeMeta = true;
    this.recordParticipantsFromMatchTick(tick);
    this.session.applyAuthoritativeMatchTick(tick);
    if (isRemoteMatchReset) {
      this.applyGuestMatchReset(tickResetSeq);
      return;
    }
    if (tickResetSeq > this.lastHandledResetEpoch) {
      this.lastHandledResetEpoch = tickResetSeq;
    }
    // Reconcile immediately after MatchTick so any orphan robot or non-match offline seat self-heals on Guest too!
    this.reconcileRemoteMembers(this.mp.getSnapshot(), { suppressHostTick: true });
    this.publishMatchSnapshot();
  }

  private handleInboundEnvelope(
    senderPeerId: string,
    channel: DataChannelIndex,
    envelope: DecodedNetEnvelope,
  ): void {
    if (!this.activeRoomId || this.mp.getHostMigrationController().isMutationFrozen()) return;
    const selfPeerId = this.mp.getSelfPeerId();
    // Strict echo exclusion by senderPeerId!
    if (!senderPeerId || senderPeerId === selfPeerId || senderPeerId === 'local') return;

    if (envelope.sightState && channel === 3) {
      this.sight.receive(senderPeerId, envelope.sightState, this.nowFn());
    } else if (envelope.fireShot) {
      this.handleInboundFireShot(senderPeerId, envelope.fireShot);
    } else if (envelope.hitReport) {
      this.handleInboundHitReport(senderPeerId, envelope.hitReport);
    } else if (envelope.restingShots) {
      this.handleInboundRestingShots(senderPeerId, envelope.restingShots);
    } else if (envelope.refereeCmd && this.activeIsHost) {
      this.handleInboundRefereeCommand(senderPeerId, envelope.refereeCmd);
    } else if (envelope.playerAction && this.activeIsHost) {
      this.handleInboundPlayerAction(senderPeerId, envelope.playerAction);
    } else if (envelope.propOverride?.state) {
      this.handleInboundPropOverride(senderPeerId, envelope.propOverride.state);
    } else if (envelope.clientFrame && this.activeIsHost) {
      // Ensure newly arriving client robots are immediately brought online on Host too.
      this.sampleRemoteMotionTargets();
    }
  }

  private handleInboundRefereeCommand(senderPeerId: string, cmd: RefereeCommandMsg): void {
    const snap = this.mp.getSnapshot();
    const sender = snap.members.find((m) => m.peerId === senderPeerId && m.isVerifiedIdentity);
    if (!sender || !(sender.isOwner || sender.isActingHost || sender.isAdmin)) return;
    const decoded = decodeRefereeCommandAction(cmd);
    if (!decoded) return;

    if (decoded.action === 'set-red-gold' || decoded.action === 'set-blue-gold') {
      const isBlue = decoded.action === 'set-blue-gold';
      const cur = isBlue
        ? this.session.getLatestMatchSnapshot().blueGold
        : this.session.getLatestMatchSnapshot().redGold;
      const delta = (decoded.value ?? cur) - cur;
      this.session.applyRefereeCommand('add-gold', isBlue ? 2 : 1, delta);
    } else {
      this.session.applyRefereeCommand(decoded.action, decoded.targetId, decoded.value);
    }

    if (decoded.action === 'reset') {
      const latestResetSeq = this.session.getLatestMatchSnapshot().resetSequence;
      if (this.mp.getArenaEpoch() < latestResetSeq) {
        this.mp.bumpArenaEpoch(latestResetSeq);
      }
    }
    this.publishMatchSnapshot();
    this.pumpAuthoritativeMatchTick(this.nowFn(), decoded.action === 'reset');
  }

  private handleInboundPlayerAction(senderPeerId: string, req: PlayerActionReqMsg): void {
    const snap = this.mp.getSnapshot();
    const sender = snap.members.find((m) => m.peerId === senderPeerId && m.isVerifiedIdentity);
    if (!sender) return;

    const isPrivileged = Boolean(sender.isAdmin || sender.isOwner || sender.isActingHost);
    const robotId = typeof req.robotId === 'number' && req.robotId > 0 ? req.robotId : sender.robotId;
    if (!Number.isInteger(robotId) || robotId <= 0 || !isValidRobotSeatForArena(this.session.getArenaId(), robotId)) {
      return;
    }
    if (!isPrivileged && (sender.role !== 0 || sender.robotId <= 0 || sender.robotId !== robotId)) {
      return;
    }

    const ref = this.session.getRefereeEngine();
    let respawned = false;
    switch (req.action) {
      case PlayerActionType.BUY_AMMO:
        ref.buyAmmo(robotId, { amount: req.amount });
        break;
      case PlayerActionType.BUY_HP:
        ref.buyRemoteHealth(robotId);
        break;
      case PlayerActionType.CONFIRM_RESPAWN:
        if (ref.isPractice) {
          respawned = ref.respawnOutsideMatch(robotId) || ref.beginRespawn(robotId);
        } else {
          respawned = ref.beginRespawn(robotId) || ref.respawnOutsideMatch(robotId);
        }
        break;
      case PlayerActionType.BUY_RESPAWN:
        respawned = ref.buyRespawn(robotId).accepted;
        break;
      case PlayerActionType.SELECT_PERFORMANCE:
        ref.setPerformance(
          robotId,
          req.chassisPriority === 1 ? 'power' : 'health',
          req.weaponPriority === 1 ? 'burst' : 'cooling',
        );
        break;
      case PlayerActionType.REMOTE_AMMO:
        ref.buyAmmo(robotId, { remote: true, amount: req.amount });
        break;
      case PlayerActionType.TRIGGER_POWER_RUNE:
        ref.triggerPowerRune(robotId);
        break;
      case PlayerActionType.SELECT_PRACTICE_RUNE:
        ref.selectPracticeRune(robotId, Boolean(req.amount));
        break;
      case PlayerActionType.CHASSIS_OVERPOWER:
        if (!sender.isOnline || sender.role !== 0 || sender.robotId !== robotId || !req.overpower ||
            (req.overpower.mapId ?? 0) !== arenaIdToWireMapId(this.session.getArenaId()) ||
            (req.overpower.resetSequence ?? 0) !== Math.max(this.mp.getArenaEpoch(), this.session.getMonotonicResetSequence())) return;
        if (!ref.applyChassisOverpower(robotId)) return;
        break;
      default:
        return;
    }

    if (respawned) {
      const postSnap = ref.getSnapshot();
      const revived = postSnap.robots.find((r) => r.robotId === robotId);
      if (revived) {
        const rails = resolveRobotPowerRails(revived, postSnap);
        this.session.getPhysicsBridge().setChassisPowerLimit(
          revived.robotId,
          revived.chassisPowerLimitWatts,
          revived.chassisCutSeconds,
          rails.chassisPowerOn,
          rails.gimbalPowerOn,
        );
      }
    }

    this.session.applyAuthoritativeMatchTick(null);
    this.publishMatchSnapshot();
    this.pumpAuthoritativeMatchTick(this.nowFn());
  }

  private handleInboundPropOverride(senderPeerId: string, prop: PropPoseStateMsg): void {
    const snap = this.mp.getSnapshot();
    if (this.activeIsHost) {
      const sender = snap.members.find((m) => m.peerId === senderPeerId && m.isVerifiedIdentity);
      if (!sender || !(sender.isOwner || sender.isActingHost || sender.isAdmin)) return;
      this.session.applyPropPoseState(prop);
      this.mp.publishAuthoritativePropOverride(prop);
      this.publishMatchSnapshot();
      this.pumpAuthoritativeMatchTick(this.nowFn());
      return;
    }

    const actingHost = snap.hostMigration.actingHostPeerId;
    const isAuthoritativeHost = Boolean(actingHost && senderPeerId === actingHost);
    if (!isAuthoritativeHost) return;
    this.session.applyPropPoseState(prop);
    this.publishMatchSnapshot();
  }

  private handleInboundFireShot(senderPeerId: string, shot: FireShotMsg): void {
    const shooterId = shot.shooterId ?? 0;
    const shotId = shot.shotId ?? 0;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (shooterId <= 0 || !isValidRobotSeatForArena(localArenaId, shooterId) || !shot.muzzlePos || !shot.muzzleVel) return;

    // Enforce sender authority BEFORE mutating seenFireShotKeys so unauthorized peers cannot poison dedup.
    let senderJoinSeq: number | undefined;
    if (this.activeIsHost) {
      const sender = snap.members.find(
        (m) => m.peerId === senderPeerId && m.isVerifiedIdentity && m.isOnline,
      );
      if (!sender) return;
      const isPrivileged = Boolean(sender.isAdmin || sender.isOwner || sender.isActingHost);
      const ownsShooter = sender.role === 0 && sender.robotId === shooterId;
      if (!ownsShooter && !isPrivileged) return;
      senderJoinSeq = sender.joinSeq;
    } else {
      const actingHost = snap.hostMigration.actingHostPeerId;
      if (!actingHost || senderPeerId !== actingHost) return;
      senderJoinSeq = snap.members.find(m => m.isVerifiedIdentity && m.role === 0 && m.robotId === shooterId)?.joinSeq;
    }

    const pos = {
      x: shot.muzzlePos.x ?? 0,
      y: shot.muzzlePos.y ?? 0,
      z: shot.muzzlePos.z ?? 0,
    };
    const vel = {
      x: shot.muzzleVel.x ?? 0,
      y: shot.muzzleVel.y ?? 0,
      z: shot.muzzleVel.z ?? 0,
    };
    if (
      !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z) ||
      !Number.isFinite(vel.x) || !Number.isFinite(vel.y) || !Number.isFinite(vel.z)
    ) {
      return;
    }

    const speedMps = recordedShotSpeed(lengthVec3(vel), shot.measuredSpeedMps);
    if (!Number.isFinite(speedMps) || speedMps <= 0.1) return;
    const dedupKey = `${shooterId}:${shotId}`;
    if (!addBoundedKey(this.seenFireShotKeys, dedupKey)) return;
    this.mp.recordRoomShot(senderJoinSeq, shotId);

    const ammoType = shot.ammoType === AmmoType.AMMO_42MM ? '42mm' : '17mm';

    // Host enforces authoritative ammo/heat/fire-lock accounting on inbound remote FireShots
    // so Guests consume real ammo & accrue barrel heat instead of having infinite ammo/zero heat.
    if (this.activeIsHost) {
      const ref = this.session.getRefereeEngine();
      const refRobot = ref.getRobotInternal(shooterId);
      if (!refRobot?.isOnline) return;
      const previousStage = ref.currentStage;
      const perm = ref.tryFire(shooterId, speedMps, {
        heavy: ammoType === '42mm',
        shotId,
        protectHeat: Boolean(shot.protectHeat),
        measuredDischarge: Boolean(shot.measuredSpeedMps),
      });
      this.session.invalidateRemoteCombat();
      this.queueCombatPublication(previousStage);
      if (!perm.allowed) return;
      if (shotId > 0) {
        addBoundedKey(this.acceptedHostShots, dedupKey);
      }
    }

    // Ch1 may already have delivered the final position before this Ch2 fire event.
    if (!this.seenRestingKeys.has(dedupKey)) {
      const spawned = this.session.spawnRemoteProjectile({
        shooterId, position: pos, velocity: vel, ammoType, measuredSpeedMps: shot.measuredSpeedMps,
      });
      if (shotId > 0) this.projectiles.track(spawned, shotId, false);
    }

    // Host relays remote peer's FireShot to all OTHER peers, strictly excluding senderPeerId (zero echo).
    if (this.activeIsHost) this.mp.sendCombatRelay(senderPeerId, { fireShot: shot });
  }

  private handleInboundHitReport(senderPeerId: string, hit: HitReportMsg): void {
    const attackerId = hit.attackerId ?? 0;
    const shotId = hit.shotId ?? 0;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (attackerId <= 0 || shotId <= 0 || !isValidRobotSeatForArena(localArenaId, attackerId)) return;

    // Enforce sender authority BEFORE mutating seenHitKeys so unauthorized peers cannot forge or DOS hits.
    if (this.activeIsHost) {
      const sender = snap.members.find(
        (m) => m.peerId === senderPeerId && m.isVerifiedIdentity && m.isOnline,
      );
      if (!sender) return;
      const isPrivileged = Boolean(sender.isAdmin || sender.isOwner || sender.isActingHost);
      const ownsAttacker = sender.role === 0 && sender.robotId === attackerId;
      if (!ownsAttacker && !isPrivileged) return;
    } else {
      const actingHost = snap.hostMigration.actingHostPeerId;
      if (!actingHost || senderPeerId !== actingHost) return;
    }

    const impactSpeed = hit.impactSpeed ?? 20;
    const hitPosXMm = hit.hitPosXMm ?? 0;
    const hitPosYMm = hit.hitPosYMm ?? 0;
    if (
      !Number.isFinite(impactSpeed) ||
      !Number.isFinite(hitPosXMm) ||
      !Number.isFinite(hitPosYMm)
    ) {
      return;
    }

    const victimId = hit.victimId ?? 0;
    const targetType = hit.targetType ?? HitTargetType.HIT_TARGET_ARMOR;
    if (targetType === HitTargetType.HIT_TARGET_RUNE && localArenaId !== 'rmuc2027_7v7') return;
    if (targetType === HitTargetType.HIT_TARGET_ARMOR && victimId > 0) {
      const slot = victimId % 100;
      const isStructure = slot === 10 || slot === 11 || slot === 12;
      if (isStructure && localArenaId !== 'rmuc2027_7v7') return;
      if (!isStructure && !isValidRobotSeatForArena(localArenaId, victimId)) return;
    }

    // Strict idempotent deduplication by (attackerId, shotId) + Host shot-acceptance verification!
    const dedupKey = `${attackerId}:${shotId}`;
    if (this.activeIsHost && !this.acceptedHostShots.has(dedupKey)) return;
    if (!addBoundedKey(this.seenHitKeys, dedupKey)) return;

    const previousStage = this.session.getRefereeEngine().currentStage;
    this.session.applyRemoteArmorHit({
      attackerId,
      victimId,
      armorId: hit.armorId ?? 0,
      targetType,
      impactSpeedMps: impactSpeed,
      hitPosXMm,
      hitPosYMm,
      ammoType: hit.ammoType === AmmoType.AMMO_42MM ? '42mm' : '17mm',
    });
    if (this.activeIsHost) this.mp.sendCombatRelay(senderPeerId, { hitReport: hit });
    this.queueCombatPublication(previousStage);
  }

  private handleInboundRestingShots(senderPeerId: string, msg: RestingShotsMsg): void {
    const contacts = msg.contacts;
    if (!Array.isArray(contacts) || contacts.length === 0) return;

    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if ((msg.mapId ?? 0) !== arenaIdToWireMapId(localArenaId)) return;
    const localArenaEpoch = this.mp.getArenaEpoch();
    if (typeof msg.resetSequence === 'number' && msg.resetSequence > 0 && msg.resetSequence < localArenaEpoch) {
      return;
    }

    let senderMember: MultiplayerSnapshot['members'][number] | undefined;
    let isPrivileged = false;
    if (this.activeIsHost) {
      senderMember = snap.members.find(
        (m) => m.peerId === senderPeerId && m.isVerifiedIdentity && m.isOnline,
      );
      if (!senderMember) return;
      isPrivileged = Boolean(senderMember.isAdmin || senderMember.isOwner || senderMember.isActingHost);
    } else {
      const actingHost = snap.hostMigration.actingHostPeerId;
      if (!actingHost || senderPeerId !== actingHost) return;
    }

    const freshContacts: RestingShotMsg[] = [];
    const limit = Math.min(contacts.length, MAX_RESTING_CONTACTS);
    for (let i = 0; i < limit; i++) {
      const c = contacts[i];
      const shooterId = c?.shooterId ?? 0;
      const shotId = c?.shotId ?? 0;
      const pos = c?.position;
      if (shooterId <= 0 || shotId <= 0 || !pos || !isValidRobotSeatForArena(localArenaId, shooterId)) continue;
      if (
        this.activeIsHost &&
        !isPrivileged &&
        !(senderMember && senderMember.role === 0 && senderMember.robotId === shooterId)
      ) {
        continue;
      }
      const x = pos.x ?? 0;
      const y = pos.y ?? 0;
      const z = pos.z ?? 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;

      const kind = c.ammoType ?? AmmoType.AMMO_17MM;
      if (kind !== AmmoType.AMMO_17MM && kind !== AmmoType.AMMO_42MM) continue;
      const ammoType = kind === AmmoType.AMMO_42MM ? '42mm' : '17mm';
      const key = `${shooterId}:${shotId}`;
      if (this.seenRestingKeys.has(key)) continue;
      const existing = this.projectiles.findByWire(key);
      if (existing && existing.ammoType !== ammoType) continue;
      addBoundedKey(this.seenRestingKeys, key);
      this.session.addRemoteRestingShot({ shooterId, position: { x, y, z }, ammoType }, existing);
      freshContacts.push(c);
    }

    if (this.activeIsHost && freshContacts.length > 0) {
      const relayMsg: RestingShotsMsg = {
        contacts: freshContacts,
        resetSequence: msg.resetSequence ?? localArenaEpoch,
        mapId: arenaIdToWireMapId(localArenaId),
      };
      this.mp.sendRestingBatch(relayMsg, { except: senderPeerId });
    }
  }
}
