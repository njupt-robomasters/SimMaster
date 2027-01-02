import { resolveRobotPowerRails } from '@/contracts';
import type {
  MatchControlZoneSnapshot,
  MatchRobotSnapshot,
  MatchRuneSnapshot,
  MatchSnapshot,
  MatchTerritorySnapshot,
} from '@/contracts';
import { getImmediateRespawnCost2027, RefereeBuffKind, RefereeBuffSource, splitRfidMask } from './RuleSet2027';
import { sentryEffects } from './refereeRobotStats';
import { remainingZoneGrace } from './refereeZoneActivations';
import { equipmentDefense, hasHeavyProtection, heavyUnlocked } from './refereeHeavyLauncher';
import { sentrySnapshot } from './refereeSentry';
import { canRespawn } from './refereeRespawn';
import { canTriggerPowerRune } from './refereePowerRune';
import { getActiveZoneMask, getFortressAmmo } from './refereeTerritoriesAndFortress';
import { displayedControl } from './refereeSettlement';
import { getRobotDamageBreakdown } from './refereeDamageAccounting';
import {
  effectiveChassisPowerLimit,
  effectiveCoolingRate,
  getCustomOverrideMask,
  getLogisticsLambdaForTeam,
  isBaseInvulnerableState,
  isFireLocked,
  isHeavyId,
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
    ammo42Purchased: t.ammo42Purchased,
    outpostStoppedAt: t.outpostStoppedAt,
    assemblyLevel: t.assemblyLevel,
    assemblyIncome: t.assemblyIncome,
    assemblyClock: t.assemblyClock,
    maxBaseDeficit: t.maxBaseDeficit,
    maxControlDeficit: t.maxControlDeficit,
    dualYellowCards: t.dualYellowCards,
    warning: t.warning ? { ...t.warning } : undefined,
    assembly: t.assembly.difficulty || t.assembly.immunityUsed || t.assembly.escape ? { ...t.assembly } : undefined,
    armor: (t.armor.used || t.armor.shots || t.armor.hits.length || t.armor.recentShots || t.armor.recentHits) ? {
      used: t.armor.used,
      x: t.armor.x,
      y: t.armor.y,
      radius: t.armor.radius,
      active: t.armor.active,
      shots: t.armor.shots,
      recentShots: t.armor.recentShots,
      recentHits: t.armor.recentHits,
      hits: [...t.armor.hits],
    } : undefined,
    dartWindowSeconds: t.dartWindowSeconds,
    minimumBaseHp: t.minimumBaseHp,
    firstDamageTime: t.firstDamageTime,
    firstShotTime: t.firstShotTime,
    shield: state.baseShields[teamIndex(team)],
    logistics: getLogisticsLambdaForTeam(state, team),
  };
}

function projectBuffs(state: RefereeRuntimeState, r: RobotInternalState): MatchRobotSnapshot['buffs'] {
  const buffs: MatchRobotSnapshot['buffs'] = r.buffs.map((b) => {
    // The point stays active through the grace period. Its HUD clock starts
    // counting down as soon as the final physical card has been lost.
    const grace = b.isSustainedActive && r.zoneGrace.size
      ? remainingZoneGrace(r, b, state.fieldClockSeconds) : undefined;
    return {
      kind: b.kind,
      value: b.value,
      remainingSeconds: grace ?? b.remainingSeconds,
      totalSeconds: b.totalSeconds,
      sourceCode: b.sourceCode,
      outpostSide: b.outpostSide,
      isSustainedActive: grace === undefined && b.isSustainedActive,
    };
  });
  if (!isRobotAlive(r) || !r.isOnline) return buffs;
  const passive = (kind: RefereeBuffKind, value: number, sourceCode: RefereeBuffSource) => {
    if (value > 0) buffs.push({
      kind, value, sourceCode, remainingSeconds: state.matchRemaining,
      totalSeconds: state.rules.matchSeconds, isSustainedActive: true,
    });
  };
  passive(RefereeBuffKind.Defense, equipmentDefense(state, r.team), RefereeBuffSource.Assembly);
  if (hasHeavyProtection(state, r)) {
    buffs.push({
      kind: RefereeBuffKind.Defense, value: equipmentDefense(state, r.team, r),
      sourceCode: RefereeBuffSource.HeavyProtection, remainingSeconds: 180 - state.matchElapsed,
      totalSeconds: 180,
    });
  }
  if (r.sentry) {
    const { defense, vulnerability, coolingMultiplier } = sentryEffects(r);
    passive(RefereeBuffKind.Defense, defense, RefereeBuffSource.SentryPosture);
    passive(RefereeBuffKind.Vulnerability, vulnerability, RefereeBuffSource.SentryPosture);
    if (coolingMultiplier > 1) {
      passive(RefereeBuffKind.CoolingMultiplier, coolingMultiplier, RefereeBuffSource.SentryPosture);
    }
  }
  return buffs;
}

export function buildRobotSnapshot(state: RefereeRuntimeState, r: RobotInternalState): MatchRobotSnapshot {
  const { rfidMask1, rfidMask2 } = splitRfidMask(r.rfidMask);
  const alive = isRobotAlive(r);
  const team = state[r.team];
  const respawn = state.rules.arenaId === 'rmuc2027_7v7' && canRespawn(state, r);
  const buyRespawnCost = getImmediateRespawnCost2027(state.matchElapsed, r.level);
  const heavy = isHeavyId(r.id);
  const assemblyActive = heavy && team.assembly.difficulty > 0 && (r.activeZoneMask & 2) !== 0;
  const fireLocked =
    isFireLocked(r) || r.shooterOffline || assemblyActive ||
    r.weaknessRemaining > 0 || (r.participated && !r.isOnline);
  const reserve =
    state.stage !== MATCH_STAGE.Settlement &&
    state.fortressOwner[teamIndex(r.team)] === r.id &&
    alive &&
    r.weaknessRemaining <= 0
      ? r.ammoReserve
      : 0;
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
    pendingRedCard: r.pendingRedCard,
    activeZoneMask: getActiveZoneMask(state, r),
    canConfirmRespawn: respawn && r.respawnRemaining === 0,
    canBuyRespawn: respawn && r.respawnRemaining > 0 && team.gold >= buyRespawnCost,
    buyRespawnCost,
    shooterOffline: r.shooterOffline,
    ...(heavy ? {
      heavyInstalled: r.heavyInstalled,
      heavyUnlocked: heavyUnlocked(state, team),
      assemblyActive,
      assemblyEscapeSeconds: team.assembly.escape,
    } : {}),
    ...(r.sentry ? { sentry: sentrySnapshot(r.sentry, canTriggerPowerRune(state, r.id)) } : {}),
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
    hasCustomPerformanceOverride: getCustomOverrideMask(r) !== 0,
    customOverrideMask: getCustomOverrideMask(r),
    isDisabled: !alive || !r.isOnline || r.ejected || fireLocked || r.chassisCutSeconds > 0,
    isHeatLocked: r.heatLockActive,
    isMatchFireLocked: r.matchLockActive,
    isRedCardEjected: r.ejected,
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
    buffs: projectBuffs(state, r),
  };
  return Object.assign(robotSnap, resolveRobotPowerRails(robotSnap, {
    arenaId: state.rules.arenaId, stage: state.stage, pausedFromStage: state.pausedFrom,
  }));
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
    openBaseMask: state.openBaseMask,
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
    redAmmoFired: state.red.ammoFired,
    blueAmmoFired: state.blue.ammoFired,
    redOutpostStoppedAt: state.red.outpostStoppedAt ?? undefined,
    blueOutpostStoppedAt: state.blue.outpostStoppedAt ?? undefined,
    redWarning: state.red.warning ? { ...state.red.warning } : undefined,
    blueWarning: state.blue.warning ? { ...state.blue.warning } : undefined,
    redFortressAmmo: getFortressAmmo(state, 'red'),
    blueFortressAmmo: getFortressAmmo(state, 'blue'),
    redAssemblyLevel: state.red.assemblyLevel,
    blueAssemblyLevel: state.blue.assemblyLevel,
    redAmmo42Purchased: state.red.ammo42Purchased,
    blueAmmo42Purchased: state.blue.ammo42Purchased,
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
  'elapsedSeconds' | 'redOutpostStoppedAt' | 'blueOutpostStoppedAt' |
  'redBaseHp' | 'blueBaseHp' | 'redOutpostHp' | 'blueOutpostHp' | 'redOutpostRebuilds' | 'blueOutpostRebuilds'
> & { rune: Pick<MatchSnapshot['rune'], 'angleRad' | 'isStopped'> } {
  return {
    elapsedSeconds: state.matchElapsed,
    redOutpostStoppedAt: state.red.outpostStoppedAt ?? undefined,
    blueOutpostStoppedAt: state.blue.outpostStoppedAt ?? undefined,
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
