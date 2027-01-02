import type { MatchTickMsg, RobotMatchStatusMsg } from '@/net/ProtoCodec';
import { clamp } from '../math3d';
import {
  RefereeBuffKind,
  RefereeBuffSource,
  REMOTE_42MM_AMMO_AMOUNT,
  REMOTE_AMMO_AMOUNT,
} from './RuleSet2027';
import {
  CUSTOM_OVERRIDE_ALL,
  CUSTOM_OVERRIDE_COOLING_RATE,
  CUSTOM_OVERRIDE_HEAT_LIMIT,
  CUSTOM_OVERRIDE_MAX_HP,
  CUSTOM_OVERRIDE_POWER_LIMIT,
  isHeavyId,
  MATCH_STAGE,
  OUT_OF_COMBAT_DELAY_SECONDS,
  teamIndex,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { finiteField } from './refereeMatchSync';
import { resetRobotDamageBreakdown, restoreRobotDamageBreakdown } from './refereeDamageAccounting';
import { canBuyAtZone, computeRemoteHealing } from './refereeSupply';
import { buffSourceName, hydrateFortressQueue, hydrateTerrain } from './refereeTerrainSync';

function indexRobotBuffs(tick: MatchTickMsg): Map<number, RefereeBuffState[]> | undefined {
  if (!Array.isArray(tick.robotBuffs)) return undefined;
  const buffsByRobot = new Map<number, RefereeBuffState[]>();
  for (const b of tick.robotBuffs) {
    const rid = b?.robotId ?? 0;
    if (rid <= 0) continue;
    const list = buffsByRobot.get(rid) ?? [];
    list.push({
      kind: (b.buffKind ?? 0) as RefereeBuffKind,
      value: finiteField(b.value) ? b.value : 0,
      remainingSeconds: finiteField(b.remainingSeconds) ? b.remainingSeconds : 0,
      totalSeconds: finiteField(b.totalDurationSeconds) ? b.totalDurationSeconds : 0,
      source: buffSourceName(b.sourceCode ?? 0, b.sourceId, b.customSource),
      sourceCode: (b.sourceCode ?? 0) as RefereeBuffSource,
      isSustainedActive: Boolean(b.sustainedActive),
      ...(b.outpostSide === 1 ? { outpostSide: 'red' as const } : b.outpostSide === 2 ? { outpostSide: 'blue' as const } : {}),
    });
    buffsByRobot.set(rid, list);
  }
  return buffsByRobot;
}

function hydratePerformance(r: RobotInternalState, tr: RobotMatchStatusMsg): void {
  if (finiteField(tr.hp)) r.hp = Math.max(0, Math.round(tr.hp));
  if (finiteField(tr.maxHp) && tr.maxHp > 0) r.maxHp = Math.round(tr.maxHp);
  if (finiteField(tr.heatLimit)) r.heatLimit = Math.max(0, tr.heatLimit);
  if (finiteField(tr.ammoRemaining)) r.ammoRemaining = Math.round(tr.ammoRemaining);
  if (finiteField(tr.level) && tr.level >= 1) r.level = Math.round(tr.level);
  if (finiteField(tr.currentHeat)) r.heat = Math.max(0, tr.currentHeat);
  const syncedCooling =
    finiteField(tr.customCoolingRate)
      ? Math.max(0, tr.customCoolingRate)
      : finiteField(tr.cooling)
        ? Math.max(0, tr.cooling)
        : undefined;
  if (syncedCooling !== undefined) r.coolingPerSecond = syncedCooling;
  // A buyback temporarily doubles the base limit, capped at 200 W. Never
  // use that boosted display value as the base when authority transfers.
  const basePower = tr.sentry || (tr.respawnPowerBoost ?? 0) > 0
    ? tr.baseChassisPowerLimitWatts
    : tr.chassisPowerLimitWatts;
  if (finiteField(basePower) && basePower > 0) {
    r.chassisPowerWatts = Math.round(basePower);
  }
  const overrideMask =
    typeof tr.customOverrideMask === 'number' && Number.isSafeInteger(tr.customOverrideMask)
      ? tr.customOverrideMask & CUSTOM_OVERRIDE_ALL
      : tr.customOverride
        ? CUSTOM_OVERRIDE_ALL
        : 0;
  r.customPerformanceOverride = overrideMask !== 0;
  r.maxHpOverride = (overrideMask & CUSTOM_OVERRIDE_MAX_HP) !== 0 ? r.maxHp : null;
  r.powerLimitOverride = (overrideMask & CUSTOM_OVERRIDE_POWER_LIMIT) !== 0 ? r.chassisPowerWatts : null;
  r.heatLimitOverride = (overrideMask & CUSTOM_OVERRIDE_HEAT_LIMIT) !== 0 ? r.heatLimit : null;
  r.coolingRateOverride = (overrideMask & CUSTOM_OVERRIDE_COOLING_RATE) !== 0 ? r.coolingPerSecond : null;
  if (finiteField(tr.chassisPowerWatts)) {
    r.measuredPowerWatts = Math.max(0, tr.chassisPowerWatts);
  }
  if (typeof tr.chassis === 'number') r.chassisPriority = tr.chassis === 1 ? 'power' : 'health';
  if (typeof tr.weapon === 'number') r.weaponPriority = tr.weapon === 1 ? 'burst' : 'cooling';
}

function hydrateField(s: RefereeRuntimeState, r: RobotInternalState, tr: RobotMatchStatusMsg): void {
  const mask1 = tr.rfidMask1 ?? tr.rfidMask_1;
  const mask2 = tr.rfidMask2 ?? tr.rfidMask_2;
  if (mask1 !== undefined || mask2 !== undefined) {
    r.rfidMask = (BigInt((mask2 ?? 0) >>> 0) << 32n) | BigInt((mask1 ?? 0) >>> 0);
  }
  if (finiteField(tr.reserve)) {
    r.ammoReserve = tr.isFortressActive === false ? 0 : Math.max(0, Math.round(tr.reserve));
  }
  if (tr.isFortressActive || (tr.isFortressActive === undefined && (tr.reserve ?? 0) > 0)) {
    s.fortressOwner[teamIndex(r.team)] = r.id;
  }
  if (finiteField(tr.captureSeconds)) r.captureSeconds = Math.max(0, tr.captureSeconds);
  if (finiteField(tr.captureHoldSeconds)) r.captureHoldSeconds = Math.max(0, tr.captureHoldSeconds);
  hydrateTerrain(s, r.id, tr.terrain);
  if (mask1 === undefined && mask2 === undefined && tr.supply !== undefined) r.atSupply = tr.supply;
  r.canBuyHere = canBuyAtZone(s, r);
}

function hydrateParticipation(
  s: RefereeRuntimeState,
  r: RobotInternalState,
  tr: RobotMatchStatusMsg,
  preserveOnlineRobotId?: number,
): void {
  if (finiteField(tr.experience)) {
    const tenths =
      finiteField(tr.experienceTenths)
        ? Math.max(0, Math.min(9, Math.round(tr.experienceTenths))) / 10
        : 0;
    r.experience = Math.max(0, tr.experience + (Number.isInteger(tr.experience) ? tenths : 0));
  }
  if (typeof tr.online === 'boolean') {
    if (preserveOnlineRobotId === r.id) {
      r.isOnline = true;
      r.participated = true;
    } else {
      r.isOnline = tr.online && !tr.isLoggedOut;
      if (r.isOnline) r.participated = true;
    }
  } else if (tr.isLoggedOut === true && preserveOnlineRobotId !== r.id) {
    r.isOnline = false;
  }
  if (typeof tr.hasEverJoined === 'boolean') r.participated = tr.hasEverJoined || r.isOnline;
  if (finiteField(tr.combat)) {
    r.lastCombatActionTime =
      s.stage === MATCH_STAGE.Settlement || tr.combat <= 0
        ? null
        : s.fieldClockSeconds +
          clamp(tr.combat, 0, OUT_OF_COMBAT_DELAY_SECONDS) -
          OUT_OF_COMBAT_DELAY_SECONDS;
  }
  if (finiteField(tr.damage)) r.damageDealt = Math.max(0, tr.damage);
  if (finiteField(tr.kills)) {
    r.kills = Math.max(0, Math.round(tr.kills));
    if (r.kills > 0) s.firstBloodClaimed = true;
  }
}

function hydrateRespawn(r: RobotInternalState, tr: RobotMatchStatusMsg): void {
  if (finiteField(tr.respawn)) r.respawnRemaining = Math.max(0, tr.respawn);
  if (finiteField(tr.respawnTotal)) r.respawnTotal = Math.max(0, tr.respawnTotal);
  if (finiteField(tr.invulnerable)) r.invulnerableRemaining = Math.max(0, tr.invulnerable);
  if (finiteField(tr.invulnerableTotal)) r.invulnerableTotal = Math.max(0, tr.invulnerableTotal);
  if (finiteField(tr.invulnerableElapsed)) r.invulnerableElapsed = Math.max(0, tr.invulnerableElapsed);
  // Ch3 uses the compact checkpoint directly, without Ch1's protobuf default normalization.
  const { respawnCount = 0, respawnPowerBoost = 0, sentryMinutesCollected = 0 } = tr;
  if (Number.isSafeInteger(respawnCount)) r.respawnCount = Math.max(0, respawnCount);
  if (Number.isFinite(respawnPowerBoost)) r.respawnPowerBoostRemaining = Math.max(0, respawnPowerBoost);
  if (Number.isSafeInteger(sentryMinutesCollected)) r.sentryMinutesCollected = Math.max(0, sentryMinutesCollected);
  if (finiteField(tr.weaknessRemaining)) {
    r.weaknessRemaining = Math.max(0, tr.weaknessRemaining);
  } else if (tr.isWeak) {
    r.weaknessRemaining = Math.max(0.1, r.invulnerableRemaining);
  }
  if (finiteField(tr.weaknessTotal)) r.weaknessTotal = Math.max(0, tr.weaknessTotal);
  if (typeof tr.readBarRespawn === 'boolean') r.invulnerableFromReadBarRespawn = tr.readBarRespawn;
}

function hydrateDeliveries(s: RefereeRuntimeState, r: RobotInternalState, tr: RobotMatchStatusMsg): void {
  if (finiteField(tr.pendingAmmoDelay)) r.pendingAmmoDelay = Math.max(0, tr.pendingAmmoDelay);
  if (finiteField(tr.pendingAmmo)) r.pendingAmmo = Math.max(0, Math.round(tr.pendingAmmo));
  if (r.pendingAmmoDelay > 0 && r.pendingAmmo === 0) {
    r.pendingAmmo = isHeavyId(r.id) ? REMOTE_42MM_AMMO_AMOUNT : REMOTE_AMMO_AMOUNT;
  }
  if (finiteField(tr.pendingHealDelay)) r.pendingHealDelay = Math.max(0, tr.pendingHealDelay);
  if (finiteField(tr.pendingHealAmount)) r.pendingHealAmount = Math.max(0, Math.round(tr.pendingHealAmount));
  if (r.pendingHealDelay > 0 && r.pendingHealAmount === 0) r.pendingHealAmount = computeRemoteHealing(s, r);
}

function hydratePenalties(r: RobotInternalState, tr: RobotMatchStatusMsg): void {
  if (finiteField(tr.lastAcceptedShot)) {
    r.lastAcceptedShot = Math.max(0, Math.round(tr.lastAcceptedShot));
  }
  if (typeof tr.redCardEjected === 'boolean') r.ejected = tr.redCardEjected;
  if (finiteField(tr.yellowCards)) r.yellowCards = Math.max(0, Math.round(tr.yellowCards));
  if (finiteField(tr.yellowWindowSeconds)) r.yellowWindowSeconds = Math.max(0, tr.yellowWindowSeconds);
  if (finiteField(tr.screenBlockSeconds)) {
    r.screenBlockSeconds = r.ejected ? 0 : Math.max(0, tr.screenBlockSeconds);
  } else if (r.ejected) {
    r.screenBlockSeconds = 0;
  }
  if (r.ejected || r.screenBlockSeconds <= 0) {
    r.penaltyPercent = 0;
    r.penaltyOffenderId = 0;
  } else {
    if (finiteField(tr.penaltyPercent)) {
      r.penaltyPercent = Math.max(0, Math.round(tr.penaltyPercent));
    }
    if (finiteField(tr.penaltyOffenderId)) {
      r.penaltyOffenderId = Math.max(0, Math.round(tr.penaltyOffenderId));
    } else if ((tr.penaltyPercent ?? 0) > 0) {
      // Proto3 omits default 0 (`0 = both teams` per proto/match.proto)
      r.penaltyOffenderId = 0;
    }
  }
  if (finiteField(tr.chassisCutSeconds)) r.chassisCutSeconds = Math.max(0, tr.chassisCutSeconds);
  if (finiteField(tr.fireLockRemainingSeconds)) r.fireLockRemaining = Math.max(0, tr.fireLockRemainingSeconds);
  if (finiteField(tr.fireLockTotalSeconds)) r.fireLockTotal = Math.max(0, tr.fireLockTotalSeconds);
  if (typeof tr.isMatchFireLocked === 'boolean') r.matchLockActive = tr.isMatchFireLocked;
  if (typeof tr.isHeatLocked === 'boolean') r.heatLockActive = tr.isHeatLocked;
  if (finiteField(tr.heatAtLock)) r.heatAtLock = Math.max(0, tr.heatAtLock);
  if (finiteField(tr.overpowerRemainingSeconds)) r.overpowerRemainingSeconds = Math.max(0, tr.overpowerRemainingSeconds);
}

function hydrateRobotRules(robot: RobotInternalState, tr: RobotMatchStatusMsg): void {
  // A full participant record omits empty nested state. A sparse operator
  // update (for instance only HP) must not uninstall the launcher or lose damage.
  const full = tr.hasEverJoined !== undefined;
  if (full || tr.pendingRedCard !== undefined) robot.pendingRedCard = Boolean(tr.pendingRedCard);
  if (full || tr.healingRemainder !== undefined) robot.healingAccumulator = tr.healingRemainder ?? 0;
  if (full || tr.offlineRemainder !== undefined) robot.offlineDamageAccumulator = tr.offlineRemainder ?? 0;
  if (full || tr.offlineModules !== undefined) {
    robot.offlineModules = tr.offlineModules ?? 0;
    robot.moduleTimer = tr.moduleTimer ?? 0;
  }
  if (full || tr.launcher) {
    robot.shooterOffline = Boolean(tr.launcher?.offline);
    robot.heavyInstalled = Boolean(tr.launcher?.installed);
    robot.shooterLossRatio = tr.launcher?.lossRatio ?? 0;
    robot.heavyShotWindow = tr.launcher?.shotWindow ?? 0;
    robot.heavyInactiveSeconds = tr.launcher?.inactive ?? 0;
    robot.heavyShotsAfterDeath = tr.launcher?.shotsAfterDeath ?? 0;
    robot.heavyBlocked = Boolean(tr.launcher?.blocked);
  }
  const sentry = tr.sentry;
  if (sentry) {
    robot.sentry = {
      semiAutomatic: Boolean(sentry.semiAutomatic),
      posture: sentry.posture ?? 3,
      enhanced: Boolean(sentry.enhanced),
      used: sentry.used ? [...sentry.used] : [0, 0, 0],
      enhancedUsed: sentry.enhancedUsed ? [...sentry.enhancedUsed] : [0, 0, 0],
      switchCooldown: sentry.switchCooldown ?? 0,
      ammoPurchased: sentry.ammoPurchased ?? 0,
      remoteAmmoOrders: sentry.remoteAmmoOrders ?? 0,
      remoteHealOrders: sentry.remoteHealOrders ?? 0,
    };
  } else if (full) robot.sentry = undefined;
  const damage = tr.damageBreakdown;
  if (damage) {
    restoreRobotDamageBreakdown(robot, {
      projectile17mm: damage.projectile17mm ?? 0,
      projectile42mm: damage.projectile42mm ?? 0,
      armorHit: damage.armorHit ?? 0,
      collision: damage.collision ?? 0,
      moduleOffline: damage.moduleOffline ?? 0,
      penalty: damage.penalty ?? 0,
      overheat: damage.overheat ?? 0,
      overspeed: damage.overspeed ?? 0,
      overpower: damage.overpower ?? 0,
      offline: damage.offline ?? 0,
    });
  } else if (full) resetRobotDamageBreakdown(robot);
}

export function hydrateRobots(
  s: RefereeRuntimeState,
  tick: MatchTickMsg,
  preserveOnlineRobotId?: number,
): void {
  if (!Array.isArray(tick.robots)) return;
  const buffsByRobot = indexRobotBuffs(tick);
  // A full roster replaces the previous round, including its first kill.
  if (tick.robots.length === s.robots.size) s.firstBloodClaimed = false;
  s.fortressQueue.length = 0;
  s.fortressOwner[0] = s.fortressOwner[1] = null;
  for (const tr of tick.robots) {
    const rid = tr?.robotId ?? 0;
    if (rid <= 0) continue;
    const r = s.robots.get(rid);
    if (!r) continue;
    hydratePerformance(r, tr);
    hydrateParticipation(s, r, tr, preserveOnlineRobotId);
    hydrateRespawn(r, tr);
    hydrateDeliveries(s, r, tr);
    hydratePenalties(r, tr);
    hydrateRobotRules(r, tr);
    hydrateField(s, r, tr);
    if (buffsByRobot) r.buffs = buffsByRobot.get(rid) ?? [];
  }
  hydrateFortressQueue(s, tick.robots);
}
