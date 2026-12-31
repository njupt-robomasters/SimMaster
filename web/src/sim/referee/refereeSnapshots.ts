import type {
  MatchControlZoneSnapshot,
  MatchRobotSnapshot,
  MatchRuneSnapshot,
  MatchSnapshot,
  MatchTerritorySnapshot,
} from '@/contracts';
import { splitRfidMask } from './RuleSet2027';
import { displayedControl } from './refereeSettlement';
import { getRobotDamageBreakdown } from './refereeDamageAccounting';
import {
  computeRobotPowerRails,
  effectiveChassisPowerLimit,
  effectiveCoolingRate,
  getLogisticsLambdaForTeam,
  isBaseInvulnerableState,
  isFireLocked,
  isRobotAlive,
  MATCH_STAGE,
  outOfCombatRemaining,
  teamIndex,
  type RefereeRuntimeState,
  type RobotInternalState,
  type RuneSideState,
} from './refereeInternalTypes';

export function buildTeamStats(state: RefereeRuntimeState, team: 'red' | 'blue') {
  const t = state[team];
  const control = displayedControl(state, t.control);
  const controlRemainder = t.control - control;
  return {
    control,
    compensationSteps: t.compensationSteps,
    controlRemainder: Math.abs(controlRemainder) > 1e-9 ? controlRemainder : 0,
    damageDealt: t.damageDealt,
    ammoFired: t.ammoFired,
    ammoPurchased: t.ammoPurchased,
    dartWindowSeconds: t.dartWindowSeconds,
    minimumBaseHp: t.minimumBaseHp,
    firstDamageTime: t.firstDamageTime,
    firstShotTime: t.firstShotTime,
    shield: state.baseShields[teamIndex(team)],
    logistics: getLogisticsLambdaForTeam(state, team),
  };
}

export function buildRobotSnapshot(state: RefereeRuntimeState, r: RobotInternalState): MatchRobotSnapshot {
  const { rfidMask1, rfidMask2 } = splitRfidMask(r.rfidMask);
  const alive = isRobotAlive(r);
  const fireLocked =
    isFireLocked(r) || r.weaknessRemaining > 0 || (r.participated && !r.isOnline);
  const reserve =
    state.stage !== MATCH_STAGE.Settlement &&
    state.fortressOwner[teamIndex(r.team)] === r.id &&
    alive &&
    r.weaknessRemaining <= 0
      ? r.ammoReserve
      : 0;
  const { chassisPowerOn, gimbalPowerOn, shooterPowerOn } = computeRobotPowerRails(
    state,
    r,
    reserve,
  );
  const robotSnap: MatchRobotSnapshot = {
    robotId: r.id,
    team: r.team,
    profileId: r.profileId,
    hp: r.hp,
    maxHp: r.maxHp,
    level: r.level,
    experience: r.experience,
    ammoRemaining: state.stage === MATCH_STAGE.Settlement ? 0 : r.ammoRemaining,
    ammoReserve: reserve,
    currentHeat: r.heat,
    heatLimit: r.heatLimit,
    coolingRate: effectiveCoolingRate(r),
    baseCoolingRate: r.coolingPerSecond,
    chassisPowerWatts: r.measuredPowerWatts,
    chassisPowerLimitWatts: effectiveChassisPowerLimit(r),
    superCapEnergyRatio: r.superCapEnergyRatio,
    chassisCutSeconds: r.chassisCutSeconds,
    overpowerRemainingSeconds: r.overpowerRemainingSeconds,
    respawnRemainingSeconds: r.respawnRemaining,
    respawnTotalSeconds: r.respawnTotal,
    invulnerableSeconds: r.invulnerableRemaining,
    weaknessRemainingSeconds: r.weaknessRemaining,
    readBarRespawn: r.invulnerableFromReadBarRespawn,
    fireLockRemainingSeconds: r.matchLockActive ? state.matchRemaining : r.fireLockRemaining,
    isAlive: alive,
    isOnline: r.isOnline,
    hasParticipated: r.participated,
    hasCustomPerformanceOverride: r.customPerformanceOverride,
    isDisabled: !alive || !r.isOnline || r.ejected || fireLocked || r.chassisCutSeconds > 0,
    isHeatLocked: r.heatLockActive,
    isMatchFireLocked: r.matchLockActive,
    isRedCardEjected: r.ejected,
    chassisPowerOn,
    gimbalPowerOn,
    shooterPowerOn,
    yellowCards: r.yellowCards,
    yellowWindowSeconds: r.ejected ? 0 : r.yellowWindowSeconds,
    screenBlockSeconds: r.ejected ? 0 : r.screenBlockSeconds,
    penaltyPercent: !r.ejected && r.screenBlockSeconds > 0 ? (r.penaltyPercent > 0 ? r.penaltyPercent : 15) : 0,
    ...(!r.ejected && r.screenBlockSeconds > 0 ? { penaltyOffenderId: r.penaltyOffenderId } : {}),
    lastShotSpeedMps: r.lastShotSpeedMps,
    inSupplyZone: r.atSupply,
    damageDealt: r.damageDealt,
    kills: r.kills,
    rfidMask1,
    rfidMask2,
    captureSeconds: r.captureSeconds,
    captureHoldSeconds: r.captureHoldSeconds,
    outOfCombatSeconds: outOfCombatRemaining(state, r),
    pendingAmmoDelaySeconds: r.pendingAmmoDelay,
    pendingAmmoAmount: r.pendingAmmo,
    pendingHealDelaySeconds: r.pendingHealDelay,
    pendingHealAmount: r.pendingHealAmount,
    deliverySeconds: Math.max(r.pendingAmmoDelay, r.pendingHealDelay),
    damageBreakdown: getRobotDamageBreakdown(r),
    buffs: r.buffs.map((b) => ({
      kind: b.kind,
      value: b.value,
      remainingSeconds: b.remainingSeconds,
      totalSeconds: b.totalSeconds,
      sourceCode: b.sourceCode,
      outpostSide: b.outpostSide,
      isSustainedActive: b.isSustainedActive,
    })),
  };
  return robotSnap;
}

/** Projects internal referee runtime state into an immutable `MatchSnapshot` for HUD & sync. */
export function buildMatchSnapshot(state: RefereeRuntimeState): MatchSnapshot {
  const phaseTime =
    state.stage === MATCH_STAGE.InProgress || state.stage === MATCH_STAGE.Settlement
      ? state.matchRemaining
      : state.phaseRemaining;

  const robots: MatchRobotSnapshot[] = Array.from(state.robots.values())
    .sort((a, b) => a.id - b.id)
    .map((r) => buildRobotSnapshot(state, r));

  const territories: MatchTerritorySnapshot[] = state.territories.map((t) => ({
    team: t.team,
    kind: t.kind,
    fullOwner: t.fullOwner,
    temporaryOwner: t.temporaryOwner ?? 'none',
    captureProgressSeconds: t.captureProgress,
    fullControlProgressSeconds: t.fullControlProgress,
    highGroundHolder: t.highGroundHolder ?? 'none',
    redActive: t.redActive,
    blueActive: t.blueActive,
  }));

  const controlZones: MatchControlZoneSnapshot[] = state.controlZones.map((z) => ({
    id: z.id,
    owner: z.owner ?? 'none',
    redActive: z.redActive,
    blueActive: z.blueActive,
    redCaptureProgressSeconds: z.redProgress,
    blueCaptureProgressSeconds: z.blueProgress,
  }));

  const rune: MatchRuneSnapshot = {
    angleRad: state.runeMotion.angle,
    direction: state.runeMotion.direction,
    redStage: state.runes[0].stage,
    blueStage: state.runes[1].stage,
    redLitMask: state.runes[0].lit,
    blueLitMask: state.runes[1].lit,
    redRemainingSec: state.runes[0].remaining,
    blueRemainingSec: state.runes[1].remaining,
    isLarge: state.runes[0].large || state.runes[1].large,
    isStopped: state.runeStopped,
    redOpportunities: state.runes[0].opportunities,
    blueOpportunities: state.runes[1].opportunities,
    redLarge: state.runes[0].large,
    blueLarge: state.runes[1].large,
  };

  const redControl = displayedControl(state, state.red.control);
  const blueControl = displayedControl(state, state.blue.control);

  return {
    sequence: state.sequence,
    resetSequence: state.resetSequence,
    arenaId: state.rules.arenaId,
    stage: state.stage,
    phaseRemainingSeconds: phaseTime,
    elapsedSeconds: state.matchElapsed,
    redGold: state.red.gold,
    blueGold: state.blue.gold,
    redBaseHp: state.red.baseHp,
    blueBaseHp: state.blue.baseHp,
    redBaseInvulnerable: isBaseInvulnerableState(state, 'red'),
    blueBaseInvulnerable: isBaseInvulnerableState(state, 'blue'),
    redOutpostHp: state.red.outpostHp,
    blueOutpostHp: state.blue.outpostHp,
    redScore: state.redScore,
    blueScore: state.blueScore,
    redControl,
    blueControl,
    winnerTeam: state.winner === 'red' ? 1 : state.winner === 'blue' ? 2 : 0,
    winReasonCode: state.winReason,
    currentRound: state.currentRound,
    totalRounds: state.totalRounds,
    robots,
    territories,
    controlZones,
    redOutpostRebuilds: state.rebuildCounts[0],
    blueOutpostRebuilds: state.rebuildCounts[1],
    recentEvents: state.recentEvents.map((evt) => ({
      seq: evt.seq,
      timestampSec: evt.timestampSec,
      code: evt.code,
      message: evt.message,
      tone: evt.severity === 'warn' ? 'warning' : evt.severity,
      targetTeam: evt.targetTeam,
    })),
    rune,
    customUiGraphics: state.customUiGraphics,
    muzzleSpeedMps: state.lastMuzzleSpeedMps,
    pausedFromStage: state.pausedFrom,
    redDamageDealt: state.red.damageDealt,
    blueDamageDealt: state.blue.damageDealt,
    redAmmoPurchased: state.red.ammoPurchased,
    blueAmmoPurchased: state.blue.ammoPurchased,
    redDartWindowSeconds: state.red.dartWindowSeconds,
    blueDartWindowSeconds: state.blue.dartWindowSeconds,
  };
}

export function collectCollidableRobotIds(state: RefereeRuntimeState): Set<number> {
  const ids = new Set<number>();
  for (const robot of state.robots.values()) {
    if (robot.isOnline && isRobotAlive(robot) && !robot.ejected) ids.add(robot.id);
  }
  return ids;
}

export function buildArenaPropState(state: RefereeRuntimeState): Pick<MatchSnapshot,
  'redBaseHp' | 'blueBaseHp' | 'redOutpostHp' | 'blueOutpostHp' | 'redOutpostRebuilds' | 'blueOutpostRebuilds'
> & { rune: Pick<MatchSnapshot['rune'], 'angleRad' | 'isStopped'> } {
  return {
    redBaseHp: state.red.baseHp, blueBaseHp: state.blue.baseHp,
    redOutpostHp: state.red.outpostHp, blueOutpostHp: state.blue.outpostHp,
    redOutpostRebuilds: state.rebuildCounts[0], blueOutpostRebuilds: state.rebuildCounts[1],
    rune: { angleRad: state.runeMotion.angle, isStopped: state.runeStopped },
  };
}

export function copyRuneSides(state: RefereeRuntimeState): [RuneSideState, RuneSideState] {
  return [
    { ...state.runes[0], rings: [...state.runes[0].rings] },
    { ...state.runes[1], rings: [...state.runes[1].rings] },
  ];
}

export { checkImmediateWinnerState, determineTimedWinnerState, emitMatchEndEvent } from './refereeSettlement';
