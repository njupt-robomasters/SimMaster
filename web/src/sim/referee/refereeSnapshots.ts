import type {
  MatchControlZoneSnapshot,
  MatchRobotSnapshot,
  MatchRuneSnapshot,
  MatchSnapshot,
  MatchTerritorySnapshot,
} from '@/contracts';
import { MatchWinReasonCode, splitRfidMask } from './RuleSet2027';
import { getRobotDamageBreakdown } from './refereeCombatAndEconomy';
import {
  computeRobotPowerRails,
  effectiveChassisPowerLimit,
  effectiveCoolingRate,
  emitRefereeEvent,
  isBaseInvulnerableState,
  isFireLocked,
  isRobotAlive,
  MATCH_STAGE,
  outOfCombatRemaining,
  teamIndex,
  type RefereeRuntimeState,
} from './refereeInternalTypes';

function sumLivingHp(state: RefereeRuntimeState, team: 'red' | 'blue'): number {
  let sum = 0;
  for (const r of state.robots.values()) {
    if (r.team === team && isRobotAlive(r)) sum += r.hp;
  }
  return sum;
}

function laterTimeWinner(red: number | null, blue: number | null): 'red' | 'blue' | null {
  if (red === null) return blue === null ? null : 'red';
  if (blue === null) return 'blue';
  return red === blue ? null : red > blue ? 'red' : 'blue';
}

function earlierTimeWinner(red: number | null, blue: number | null): 'red' | 'blue' | null {
  if (red === null) return blue === null ? null : 'blue';
  if (blue === null) return 'red';
  return red === blue ? null : red < blue ? 'red' : 'blue';
}

const MATCH_END_REASON_ZH: Readonly<Record<number, string>> = {
  [MatchWinReasonCode.BaseDestroyed]: '敌方基地被摧毁',
  [MatchWinReasonCode.AllAnnihilated]: '对方战车全部战亡',
  [MatchWinReasonCode.VpZero]: '对方控制度归零',
  [MatchWinReasonCode.HigherVp]: '按控制度判定',
  [MatchWinReasonCode.HigherBaseHp]: '按基地剩余血量判定',
  [MatchWinReasonCode.HigherOutpostHp]: '按前哨站剩余血量判定',
  [MatchWinReasonCode.HigherDamage]: '按总攻击伤害判定',
  [MatchWinReasonCode.HigherLivingHp]: '按存活总血量判定',
  [MatchWinReasonCode.EarlierFirstDamage]: '按首次扣血时间判定',
  [MatchWinReasonCode.HigherAmmoFired]: '按总发弹量判定',
  [MatchWinReasonCode.EarlierFirstShot]: '按首次发弹时间判定',
  [MatchWinReasonCode.HigherControl]: '按累计控制度判定',
};

export function emitMatchEndEvent(state: RefereeRuntimeState): void {
  if (state.winReason === MatchWinReasonCode.Aborted || state.aborted) {
    emitRefereeEvent(state, 'match_end', '比赛已中止', 'warn', 0);
    return;
  }
  if (!state.winner) {
    emitRefereeEvent(state, 'match_end', '比赛结束，双方平局', 'info', 0);
    return;
  }
  const teamZh = state.winner === 'red' ? '红方' : '蓝方';
  if (state.winReason === MatchWinReasonCode.ManualDecision) {
    emitRefereeEvent(state, 'match_end', `比赛结束，主裁判判定${teamZh}获胜`, 'info', 0);
    return;
  }
  const reasonZh = MATCH_END_REASON_ZH[state.winReason];
  emitRefereeEvent(
    state,
    'match_end',
    reasonZh ? `比赛结束，${teamZh}获胜（${reasonZh}）` : `比赛结束，${teamZh}获胜`,
    'info',
    0,
  );
}

/**
 * Evaluates immediate win conditions during a running match:
 * - 1V1: AllAnnihilated
 * - 3V3: VpZero (control <= 0)
 * - 7V7: BaseDestroyed (baseHp <= 0)
 */
export function checkImmediateWinnerState(state: RefereeRuntimeState): boolean {
  if (state.stage !== MATCH_STAGE.InProgress || state.rules.isFreeRoam) return false;
  let w: 'red' | 'blue' | null = null;
  let reason = MatchWinReasonCode.None;

  if (state.rules.arenaId === 'rmul2027_1v1') {
    const red = state.robots.get(3);
    const blue = state.robots.get(103);
    if (red && blue && isRobotAlive(red) !== isRobotAlive(blue)) {
      w = isRobotAlive(red) ? 'red' : 'blue';
      reason = MatchWinReasonCode.AllAnnihilated;
    }
  } else if (state.rules.arenaId === 'rmul2027_3v3') {
    if ((state.red.control <= 0) !== (state.blue.control <= 0)) {
      w = state.red.control > 0 ? 'red' : 'blue';
      reason = MatchWinReasonCode.VpZero;
    }
  } else if (state.rules.arenaId === 'rmuc2027_7v7') {
    if ((state.red.baseHp <= 0) !== (state.blue.baseHp <= 0)) {
      w = state.red.baseHp > 0 ? 'red' : 'blue';
      reason = MatchWinReasonCode.BaseDestroyed;
    }
  }

  if (w !== null) {
    state.winner = w;
    state.winReason = reason;
    state.stage = MATCH_STAGE.Settlement;
    state.phaseRemaining = 0;
    if (w === 'red') state.redScore++;
    else state.blueScore++;
    emitMatchEndEvent(state);
    state.sequence++;
    return true;
  }
  return false;
}

/**
 * Evaluates 2027 timed tie-breaker rules matching native `RefereeEngine.Scoring.cs`:
 * - 1V1: HigherLivingHp -> EarlierFirstDamage -> HigherAmmoFired -> EarlierFirstShot -> Draw
 * - 3V3: HigherVp -> HigherDamage -> HigherLivingHp -> Draw
 * - 7V7: HigherControl -> HigherDamage -> HigherLivingHp -> Draw
 */
export function determineTimedWinnerState(state: RefereeRuntimeState): 'red' | 'blue' | null {
  const decide = (redVal: number, blueVal: number, reason: MatchWinReasonCode) => {
    state.winReason = reason;
    return redVal === blueVal ? null : redVal > blueVal ? 'red' : 'blue';
  };

  if (state.rules.arenaId === 'rmul2027_1v1') {
    const red = state.robots.get(3)!;
    const blue = state.robots.get(103)!;
    if (red.hp !== blue.hp) return decide(red.hp, blue.hp, MatchWinReasonCode.HigherLivingHp);
    if (state.red.firstDamageTime !== state.blue.firstDamageTime) {
      state.winReason = MatchWinReasonCode.EarlierFirstDamage;
      return laterTimeWinner(state.red.firstDamageTime, state.blue.firstDamageTime);
    }
    if (red.hp === red.maxHp && blue.hp === blue.maxHp) {
      if (state.red.ammoFired !== state.blue.ammoFired) {
        return decide(state.red.ammoFired, state.blue.ammoFired, MatchWinReasonCode.HigherAmmoFired);
      }
      if (state.red.firstShotTime !== state.blue.firstShotTime) {
        state.winReason = MatchWinReasonCode.EarlierFirstShot;
        return earlierTimeWinner(state.red.firstShotTime, state.blue.firstShotTime);
      }
    }
    state.winReason = MatchWinReasonCode.Draw;
    return null;
  }

  const redControl =
    state.rules.arenaId === 'rmul2027_3v3'
      ? Math.max(0, Math.ceil(state.red.control - 1e-8)) || 0
      : Math.max(0, Math.floor(state.red.control + 1e-8)) || 0;
  const blueControl =
    state.rules.arenaId === 'rmul2027_3v3'
      ? Math.max(0, Math.ceil(state.blue.control - 1e-8)) || 0
      : Math.max(0, Math.floor(state.blue.control + 1e-8)) || 0;

  if (redControl !== blueControl) {
    return decide(
      redControl,
      blueControl,
      state.rules.arenaId === 'rmul2027_3v3'
        ? MatchWinReasonCode.HigherVp
        : MatchWinReasonCode.HigherControl,
    );
  }

  if (state.red.damageDealt !== state.blue.damageDealt) {
    return decide(state.red.damageDealt, state.blue.damageDealt, MatchWinReasonCode.HigherDamage);
  }

  const redLivingHp = sumLivingHp(state, 'red');
  const blueLivingHp = sumLivingHp(state, 'blue');
  if (redLivingHp !== blueLivingHp) {
    return decide(redLivingHp, blueLivingHp, MatchWinReasonCode.HigherLivingHp);
  }

  state.winReason = MatchWinReasonCode.Draw;
  return null;
}

/** Projects internal referee runtime state into an immutable `MatchSnapshot` for HUD & sync. */
export function buildMatchSnapshot(state: RefereeRuntimeState): MatchSnapshot {
  const phaseTime =
    state.stage === MATCH_STAGE.InProgress || state.stage === MATCH_STAGE.Settlement
      ? state.matchRemaining
      : state.phaseRemaining;

  const robots: MatchRobotSnapshot[] = Array.from(state.robots.values())
    .sort((a, b) => a.id - b.id)
    .map((r) => {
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
          isSustainedActive: b.isSustainedActive,
        })),
      };
      return robotSnap;
    });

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

  const redControl =
    state.rules.arenaId === 'rmul2027_3v3'
      ? Math.max(0, Math.ceil(state.red.control - 1e-8)) || 0
      : Math.max(0, Math.floor(state.red.control + 1e-8)) || 0;
  const blueControl =
    state.rules.arenaId === 'rmul2027_3v3'
      ? Math.max(0, Math.ceil(state.blue.control - 1e-8)) || 0
      : Math.max(0, Math.floor(state.blue.control + 1e-8)) || 0;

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
    customUiGraphics: state.customUiGraphics.slice(),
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
