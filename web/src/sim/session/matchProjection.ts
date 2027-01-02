import { resolveRobotPowerRails, type MatchRobotSnapshot, type MatchStage } from '@/contracts';
import type { MatchTickMsg } from '@/net/ProtoCodec';
import { isPassiveBuffSource } from '../referee/RuleSet2027';
import type { RemoteSight } from '../control/RemotePeerControlProvider';
import type { WebMatchSnapshot } from '../sessionFrameAssembler';
import type { ProjectileAmmoType } from '../combat/BallisticsEngine';

/** A missing sight provider uses local referee telemetry. A live provider with no sight clears the previous seat. */
export function projectViewedRobot(
  rawBase: WebMatchSnapshot,
  viewedRobotId: number,
  isSpectator: boolean,
  remoteSight: RemoteSight | null | undefined,
  speeds: ReadonlyMap<number, number>,
  launcher: (robotId: number, profileId: string) => ProjectileAmmoType,
): WebMatchSnapshot {
  const robots = rawBase.robots.map(r => {
    const fallback = r.lastShotSpeedMps;
    const lastShotSpeedMps = speeds.get(r.robotId) ??
      (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0 ? fallback : 0);
    if (r.robotId === viewedRobotId) {
      const launcherCaliberMm: 17 | 42 = launcher(r.robotId, r.profileId) === '42mm' ? 42 : 17;
      return { ...r, lastShotSpeedMps, launcherCaliberMm };
    }
    return lastShotSpeedMps === fallback ? r : { ...r, lastShotSpeedMps };
  });
  const speed = viewedRobotId > 0
    ? robots.find(r => r.robotId === viewedRobotId)?.lastShotSpeedMps ?? speeds.get(viewedRobotId) ?? 0
    : 0;
  return {
    ...rawBase,
    robots,
    muzzleSpeedMps: remoteSight === undefined ? speed : remoteSight?.muzzleSpeedMps ?? 0,
    customUiGraphics: isSpectator ? remoteSight?.graphics ?? [] : rawBase.customUiGraphics,
  };
}

type TickRobot = NonNullable<MatchTickMsg['robots']>[number];

function groupBuffs(tick: MatchTickMsg) {
  const buffsByRobot = new Map<number, MatchRobotSnapshot['buffs']>();
  for (const b of tick.robotBuffs ?? []) {
    const rid = b.robotId ?? 0;
    if (rid <= 0) continue;
    const list = buffsByRobot.get(rid) ?? [];
    list.push({
      kind: b.buffKind ?? 0,
      value: b.value ?? 0,
      remainingSeconds: b.remainingSeconds ?? 0,
      totalSeconds: b.totalDurationSeconds ?? 0,
      sourceCode: b.sourceCode ?? 0,
      isSustainedActive: Boolean(b.sustainedActive),
    });
    buffsByRobot.set(rid, list);
  }
  return buffsByRobot;
}

function projectRobot(
  r: MatchRobotSnapshot, tr: TickRobot, preserveLocal: boolean, buffs: MatchRobotSnapshot['buffs'],
): MatchRobotSnapshot {
  const hp = tr.hp ?? r.hp;
  const maxHp = tr.maxHp ?? r.maxHp;
  const isOnline = preserveLocal
    ? true
    : tr.online !== undefined
      ? Boolean(tr.online) && !tr.isLoggedOut
      : tr.isLoggedOut === true
        ? false
        : r.isOnline;
  const isRedCardEjected = tr.redCardEjected !== undefined ? Boolean(tr.redCardEjected) : r.isRedCardEjected;
  const isAlive = hp > 0 && !isRedCardEjected;
  const isDisabled = preserveLocal
    ? (!isAlive || isRedCardEjected || (tr.chassisCutSeconds ?? r.chassisCutSeconds) > 0 || (tr.weaknessRemaining ?? r.weaknessRemainingSeconds) > 0)
    : (tr.disabled !== undefined ? Boolean(tr.disabled) : !isAlive || !isOnline);
  const customOverrideMask =
    tr.customOverrideMask !== undefined
      ? tr.customOverrideMask
      : tr.customOverride !== undefined
        ? (tr.customOverride ? 0x0f : 0)
        : r.customOverrideMask;
  return {
    ...r,
    hp,
    maxHp,
    level: tr.level ?? r.level,
    // The hydrated referee already combined fractional XP and applied cooling buffs.
    ammoRemaining: tr.ammoRemaining ?? r.ammoRemaining,
    ammoReserve: tr.reserve ?? r.ammoReserve,
    currentHeat: tr.currentHeat ?? r.currentHeat,
    heatLimit: tr.heatLimit ?? r.heatLimit,
    chassisPowerWatts: tr.chassisPowerWatts ?? r.chassisPowerWatts,
    chassisPowerLimitWatts:
      typeof tr.chassisPowerLimitWatts === 'number' &&
      Number.isFinite(tr.chassisPowerLimitWatts) &&
      tr.chassisPowerLimitWatts > 0
        ? tr.chassisPowerLimitWatts
        : r.chassisPowerLimitWatts,
    hasCustomPerformanceOverride:
      customOverrideMask !== undefined
        ? customOverrideMask !== 0
        : Boolean(tr.customOverride ?? r.hasCustomPerformanceOverride),
    customOverrideMask,
    chassisCutSeconds: tr.chassisCutSeconds ?? r.chassisCutSeconds,
    overpowerRemainingSeconds: tr.overpowerRemainingSeconds ?? r.overpowerRemainingSeconds,
    respawnRemainingSeconds: tr.respawn ?? r.respawnRemainingSeconds,
    respawnTotalSeconds: tr.respawnTotal ?? r.respawnTotalSeconds,
    invulnerableSeconds: tr.invulnerable ?? r.invulnerableSeconds,
    weaknessRemainingSeconds: tr.weaknessRemaining ?? r.weaknessRemainingSeconds,
    readBarRespawn: tr.readBarRespawn ?? r.readBarRespawn,
    fireLockRemainingSeconds: tr.fireLockRemainingSeconds ?? r.fireLockRemainingSeconds,
    isAlive,
    isOnline,
    hasParticipated:
      tr.hasEverJoined !== undefined ? Boolean(tr.hasEverJoined) || isOnline : r.hasParticipated,
    isDisabled,
    isHeatLocked: tr.isHeatLocked !== undefined ? Boolean(tr.isHeatLocked) : r.isHeatLocked,
    isMatchFireLocked:
      tr.isMatchFireLocked !== undefined
        ? Boolean(tr.isMatchFireLocked)
        : tr.locked !== undefined
          ? Boolean(tr.locked)
          : r.isMatchFireLocked,
    isRedCardEjected,
    pendingRedCard: tr.pendingRedCard ?? r.pendingRedCard,
    yellowCards: tr.yellowCards ?? r.yellowCards,
    screenBlockSeconds: isRedCardEjected ? 0 : (tr.screenBlockSeconds ?? r.screenBlockSeconds),
    inSupplyZone: tr.supply !== undefined ? Boolean(tr.supply) : r.inSupplyZone,
    damageDealt: tr.damage ?? r.damageDealt,
    kills: tr.kills ?? r.kills,
    rfidMask1: tr.rfidMask1 ?? tr.rfidMask_1 ?? r.rfidMask1,
    rfidMask2: tr.rfidMask2 ?? tr.rfidMask_2 ?? r.rfidMask2,
    captureSeconds: tr.captureSeconds ?? r.captureSeconds,
    captureHoldSeconds: tr.captureHoldSeconds ?? r.captureHoldSeconds,
    outOfCombatSeconds: tr.combat ?? r.outOfCombatSeconds,
    pendingAmmoDelaySeconds: tr.pendingAmmoDelay ?? r.pendingAmmoDelaySeconds,
    pendingAmmoAmount: tr.pendingAmmo ?? r.pendingAmmoAmount,
    pendingHealDelaySeconds: tr.pendingHealDelay ?? r.pendingHealDelaySeconds,
    pendingHealAmount: tr.pendingHealAmount ?? r.pendingHealAmount,
    deliverySeconds: tr.delivery ?? r.deliverySeconds,
    buffs,
  };
}

/** Overlay the host's partial wire state without advancing local timers or replacing the smoothed rune angle. */
export function projectMatchTick(
  base: WebMatchSnapshot, tick: MatchTickMsg | null, preserveLocalOnlineId: number,
): WebMatchSnapshot {
  if (!tick) return base;
  // Complete participant records were already hydrated by the referee. Only a
  // sparse overlay needs its own list, lest it erase projected RFID grace clocks.
  const overlay = Array.isArray(tick.robotBuffs) && tick.robots?.some(r => r.hasEverJoined === undefined);
  const buffsByRobot = overlay ? groupBuffs(tick) : undefined;
  const tickRobotMap = new Map<number, TickRobot>();
  for (const tr of tick.robots ?? []) {
    if (typeof tr.robotId === 'number' && tr.robotId > 0) tickRobotMap.set(tr.robotId, tr);
  }

  const mergedStage = (tick.stage !== undefined ? tick.stage : base.stage) as MatchStage;
  const mergedPausedFromStage =
    tick.pausedFromPhase !== undefined
      ? (tick.pausedFromPhase as MatchStage)
      : base.pausedFromStage;
  const powerStage = { arenaId: base.arenaId, stage: mergedStage, pausedFromStage: mergedPausedFromStage };
  const robots = base.robots.map(r => {
    const tr = tickRobotMap.get(r.robotId);
    const buffs = buffsByRobot && tr?.hasEverJoined === undefined
      ? [...(buffsByRobot.get(r.robotId) ?? []), ...r.buffs.filter(b => isPassiveBuffSource(b.sourceCode))]
      : r.buffs;
    const preserve = preserveLocalOnlineId > 0 && r.robotId === preserveLocalOnlineId;
    const robot = tr ? projectRobot(r, tr, preserve, buffs) : r;
    const rails = resolveRobotPowerRails({
      ...robot, chassisPowerOn: undefined, gimbalPowerOn: undefined,
      shooterPowerOn: tr?.isMatchFireLocked || tr?.locked ? false : undefined,
    }, powerStage);
    return { ...robot, ...rails };
  });

  const rune: WebMatchSnapshot['rune'] = tick.rune
    ? {
        angleRad: base.rune.angleRad,
        direction: tick.rune.direction === -1 ? -1 : 1,
        redStage: tick.rune.red?.stage ?? base.rune.redStage,
        blueStage: tick.rune.blue?.stage ?? base.rune.blueStage,
        redLitMask: tick.rune.red?.lit ?? base.rune.redLitMask,
        blueLitMask: tick.rune.blue?.lit ?? base.rune.blueLitMask,
        redRemainingSec: tick.rune.red?.remaining ?? base.rune.redRemainingSec,
        blueRemainingSec: tick.rune.blue?.remaining ?? base.rune.blueRemainingSec,
        isLarge: Boolean(tick.rune.red?.large || tick.rune.blue?.large || tick.rune.practiceLarge),
        isStopped: Boolean(tick.rune.stopped),
        redOpportunities: tick.rune.red?.opportunities ?? base.rune.redOpportunities,
        blueOpportunities: tick.rune.blue?.opportunities ?? base.rune.blueOpportunities,
        redLarge: tick.rune.red?.large ?? base.rune.redLarge,
        blueLarge: tick.rune.blue?.large ?? base.rune.blueLarge,
      }
    : base.rune;

  return {
    ...base,
    sequence: tick.sequence ?? base.sequence,
    resetSequence: tick.resetSequence ?? base.resetSequence,
    stage: mergedStage,
    phaseRemainingSeconds: tick.phaseRemainingSeconds ?? base.phaseRemainingSeconds,
    elapsedSeconds: tick.elapsed ?? base.elapsedSeconds,
    redGold: tick.redGold ?? base.redGold,
    blueGold: tick.blueGold ?? base.blueGold,
    redBaseHp: tick.redBaseHp ?? base.redBaseHp,
    blueBaseHp: tick.blueBaseHp ?? base.blueBaseHp,
    redOutpostHp: tick.redOutpostHp ?? base.redOutpostHp,
    blueOutpostHp: tick.blueOutpostHp ?? base.blueOutpostHp,
    redScore: tick.redScore ?? base.redScore,
    blueScore: tick.blueScore ?? base.blueScore,
    redAmmoFired: tick.red?.shots ?? base.redAmmoFired,
    blueAmmoFired: tick.blue?.shots ?? base.blueAmmoFired,
    redAmmoPurchased: tick.red?.ammoPurchased ?? base.redAmmoPurchased,
    blueAmmoPurchased: tick.blue?.ammoPurchased ?? base.blueAmmoPurchased,
    redAmmo42Purchased: tick.red?.ammo42Purchased ?? base.redAmmo42Purchased,
    blueAmmo42Purchased: tick.blue?.ammo42Purchased ?? base.blueAmmo42Purchased,
    redDamageDealt: tick.red?.damage ?? base.redDamageDealt,
    blueDamageDealt: tick.blue?.damage ?? base.blueDamageDealt,
    redAssemblyLevel: tick.red?.assemblyLevel ?? base.redAssemblyLevel,
    blueAssemblyLevel: tick.blue?.assemblyLevel ?? base.blueAssemblyLevel,
    redControl: tick.red?.control ?? base.redControl,
    blueControl: tick.blue?.control ?? base.blueControl,
    winnerTeam: (tick.winnerTeam !== undefined ? tick.winnerTeam : base.winnerTeam) as 0 | 1 | 2,
    winReasonCode: tick.winReasonCode ?? base.winReasonCode,
    currentRound: tick.currentRound ?? base.currentRound,
    totalRounds: tick.totalRounds ?? base.totalRounds,
    redOutpostRebuilds: tick.redRebuilds ?? base.redOutpostRebuilds,
    blueOutpostRebuilds: tick.blueRebuilds ?? base.blueOutpostRebuilds,
    robots,
    rune,
  };
}
