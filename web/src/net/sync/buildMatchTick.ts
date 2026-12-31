import type { MatchSnapshot } from '@/contracts';
import type { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { buffSourceId } from '@/sim/referee/refereeTerrainSync';
import type { MatchTickMsg, RuneSideTickMsg, TeamStatsMsg } from '../ProtoCodec';
import { arenaIdToWireFormat } from './ArenaMapCodec';

export interface BuildMatchTickExtras {
  metaRevision?: number;
  arenaEpoch?: number;
  referee?: RefereeEngine2027;
}

const u32 = (v: number | undefined): number =>
  Number.isFinite(v) ? Math.max(0, Math.round(v as number)) : 0;
const i32 = (v: number | undefined): number =>
  Number.isFinite(v) ? Math.round(v as number) : 0;

function robotEntries(snap: MatchSnapshot, ref?: RefereeEngine2027) {
  const robotBuffs: NonNullable<MatchTickMsg['robotBuffs']> = [];
  const participants = snap.robots.filter((r) => r.isOnline || r.hasParticipated);
  const robots: NonNullable<MatchTickMsg['robots']> = participants.map((r) => {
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
      hasEverJoined: r.hasParticipated,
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
  return { robots, robotBuffs };
}

function teamStats(control: number, stats?: ReturnType<RefereeEngine2027['getTeamInternalStats']>): TeamStatsMsg {
  if (!stats) return { control };
  return {
    control,
    damage: i32(stats.damageDealt),
    shots: i32(stats.ammoFired),
    logistics: stats.logistics,
    shield: stats.shield,
    ammoPurchased: i32(stats.ammoPurchased),
    ...(stats.dartWindowSeconds !== null ? { dartWindowSeconds: stats.dartWindowSeconds } : {}),
    minimumBaseHp: i32(stats.minimumBaseHp),
    controlRemainder: stats.controlRemainder,
    compensationSteps: stats.compensationSteps,
    ...(stats.firstDamageTime !== null ? { firstDamage: stats.firstDamageTime } : {}),
    ...(stats.firstShotTime !== null ? { firstShot: stats.firstShotTime } : {}),
  };
}

function runeSide(
  rune: MatchSnapshot['rune'],
  team: 'red' | 'blue',
  side?: ReturnType<RefereeEngine2027['getRuneSides']>[number],
): RuneSideTickMsg {
  return {
    stage: side?.stage ?? rune[`${team}Stage`],
    lit: side?.lit ?? rune[`${team}LitMask`],
    locked: side?.locked ?? 0,
    groups: side?.groups ?? 0,
    remaining: side?.remaining ?? rune[`${team}RemainingSec`],
    large: side?.large ?? rune.isLarge,
    noTimeout: side?.noTimeout ?? false,
    inStepMode: side?.inStepMode,
    autoStepRemaining: side?.autoStepRemaining,
    opportunities: side?.opportunities ?? 1,
    completedLarge: side?.completedLarge ?? 0,
    armTime: side?.armTime ?? 0,
    blanking: side?.blanking ?? 0,
    bonusExperience: side?.bonusExperience ?? 0,
    rings: side?.rings ? [...side.rings] : undefined,
  };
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
  const { robots, robotBuffs } = robotEntries(snap, ref);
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
    red: teamStats(snap.redControl, redStats),
    blue: teamStats(snap.blueControl, blueStats),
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
      red: runeSide(snap.rune, 'red', runeSides?.[0]),
      blue: runeSide(snap.rune, 'blue', runeSides?.[1]),
    },
    serverUnixMs: nowMs,
  };
}
