import {
  applyBuffDamage2027,
  getSpeedPenalty2027,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  RefereeTerritoryKind,
} from './RuleSet2027';
import {
  emitRefereeEvent,
  getAttackMultiplier,
  getEffectiveBuffs,
  getTeamState,
  isBaseInvulnerableState,
  isFireLocked,
  isHeavyId,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  teamIndex,
  type RefereeRuntimeState,
  type ShotPermission,
} from './refereeInternalTypes';
import { applyArmorArea, recordArmorShot } from './refereeAdaptiveArmor';
import { recordRobotDamageSource } from './refereeDamageAccounting';
import {
  equipmentDefense, hasHeavyImmunity, heavyHitShielded, recordHeavyShot, updateHeavyUnlocks,
} from './refereeHeavyLauncher';
import {
  addExperienceState,
  createCombatCallbacks,
  creditDamageState,
  enterCombatState,
} from './refereeProgression';
import { onRobotDeathState } from './refereeRespawn';
import { runeDefense } from './refereeRuneScoring';
import { checkImmediateWinnerState } from './refereeSettlement';
import { updateHealingRate } from './refereeSupply';
import { recordOutpostDestroyedState, updateFortressesState } from './refereeTerritoriesAndFortress';

function computeBuildingDamage(
  state: RefereeRuntimeState,
  owner: 'red' | 'blue',
  rawDamage: number,
  attackerId?: number,
): number {
  const attacker = attackerId !== undefined ? state.robots.get(attackerId) : undefined;
  const mult = attacker && attacker.team !== owner ? getAttackMultiplier(attacker) : 1.0;
  const defense = Math.max(equipmentDefense(state, owner), runeDefense(state.runes[teamIndex(owner)]));
  return applyBuffDamage2027(rawDamage, mult, defense, 0);
}

export function tryFireState(
  state: RefereeRuntimeState,
  robotId: number,
  muzzleSpeedMps: number,
  options?: {
    heavy?: boolean;
    shotId?: number;
    protectHeat?: boolean;
    measuredDischarge?: boolean;
  },
): ShotPermission {
  const heavy = options?.heavy ?? isHeavyId(robotId);
  const shotId = options?.shotId ?? 0;
  const protectHeat = options?.protectHeat ?? false;
  const measuredDischarge = options?.measuredDischarge ?? false;

  const robot = state.robots.get(robotId);
  if (robot && measuredDischarge && heavy && state.stage === MATCH_STAGE.InProgress &&
      robot.heavyInstalled && !robot.ejected && !isRobotAlive(robot)) {
    // A late physical report is not a new firing command. It can shield rounds already in flight.
    recordHeavyShot(robot);
  }
  if (
    !robot ||
    !isRobotAlive(robot) ||
    state.stage === MATCH_STAGE.Countdown5s ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return {
      allowed: false,
      reason: 'Robot unavailable or match halted.',
      fpvDisabled: false,
      lockRemainingSeconds: 0,
    };
  }
  const practice = isPracticeStage(state);
  // A yellow-card screen block inhibits commands independently of launcher power.
  if ((!practice && (heavy !== isHeavyId(robot.id) || isFireLocked(robot) || (heavy && !robot.heavyInstalled))) ||
      (heavy && state[robot.team].assembly.difficulty && (robot.activeZoneMask & 2)) ||
      robot.shooterOffline || !robot.isOnline || robot.weaknessRemaining > 0 || robot.screenBlockSeconds > 0) {
    return {
      allowed: false,
      reason: 'Launcher is locked.',
      fpvDisabled: !practice && robot.heatLockActive,
      lockRemainingSeconds: !practice
        ? robot.matchLockActive
          ? state.matchRemaining
          : robot.fireLockRemaining
        : 0,
    };
  }

  const reserveCost = heavy ? 10 : 1;
  const addedHeat = heavy ? state.rules.heatPer42MmShot : state.rules.heatPer17MmShot;
  const noHeat = robot.sentry?.posture === 1 && robot.sentry.enhanced;
  const nextHeat = noHeat ? 0 : robot.heat + addedHeat;
  if (!practice && protectHeat && nextHeat > robot.heatLimit) {
    return { allowed: false, reason: 'Heat protection.', fpvDisabled: false, lockRemainingSeconds: 0 };
  }

  const empty = !practice && robot.ammoRemaining + Math.floor(robot.ammoReserve / reserveCost) <= 0;
  if (!practice && heavy && (!empty || measuredDischarge)) recordHeavyShot(robot);
  if (!empty && robot.ammoReserve >= reserveCost) {
    robot.ammoReserve -= reserveCost;
    const ti = teamIndex(robot.team);
    if (state.fortressOwner[ti] === robot.id) {
      state.fortressSpent[ti] += reserveCost;
    }
  } else if (practice) {
    // Free warmup/practice firing does not decrement ammoRemaining into negative debt.
  } else if (
    (!empty && robot.ammoRemaining > 0) ||
    (measuredDischarge && state.stage === MATCH_STAGE.InProgress)
  ) {
    robot.ammoRemaining--;
  } else {
    return {
      allowed: false,
      reason: 'No permitted ammunition remains.',
      fpvDisabled: false,
      lockRemainingSeconds: 0,
    };
  }

  robot.lastAcceptedShot = shotId;
  robot.heat = practice ? Math.min(robot.heatLimit, nextHeat) : nextHeat;
  robot.lastShotSpeedMps = muzzleSpeedMps;
  state.lastMuzzleSpeedMps = muzzleSpeedMps;
  state.lastShooterRobotId = robotId;

  const team = getTeamState(state, robot.team);
  team.ammoFired++;
  recordArmorShot(state, robot.team);
  if (team.firstShotTime === null) team.firstShotTime = state.matchElapsed;
  enterCombatState(state, robot);

  if (state.rules.arenaId === 'rmuc2027_7v7') {
    addExperienceState(state, robot, 1);
  }

  if (practice) {
    state.sequence++;
    return { allowed: true, reason: '', fpvDisabled: false, lockRemainingSeconds: 0 };
  }

  const penalty = getSpeedPenalty2027(state.rules.arenaId, muzzleSpeedMps, heavy);
  if (penalty.permanent || penalty.seconds > 0) {
    emitRefereeEvent(
      state,
      'launcher_overspeed',
      penalty.permanent
        ? `[#${robotId}] 当前机器人射击初速度严重超限！发射机构锁定且不再解锁`
        : `[#${robotId}] 当前机器人射击初速度已超限`,
      'error',
      robot.team === 'red' ? 1 : 2,
    );
    robot.matchLockActive = robot.matchLockActive || penalty.permanent;
    robot.fireLockTotal = robot.fireLockRemaining = penalty.seconds;
  }

  if (robot.heat > robot.heatLimit) {
    const severe = robot.heat > robot.heatLimit + (heavy ? 200 : 100);
    if (severe) {
      robot.matchLockActive = true;
    }
    emitRefereeEvent(
      state,
      'launcher_overheat',
      severe
        ? `[#${robotId}] 当前机器人热量严重超限！发射机构锁定且不再解锁`
        : `[#${robotId}] 当前机器人射击热量已超限`,
      'error',
      robot.team === 'red' ? 1 : 2,
    );
    robot.heatLockActive = true;
    robot.heatAtLock = robot.heat;
  }

  state.sequence++;
  return {
    allowed: true,
    reason: isFireLocked(robot) ? 'Launcher penalty applied.' : '',
    fpvDisabled: robot.heatLockActive,
    lockRemainingSeconds: robot.matchLockActive ? state.matchRemaining : robot.fireLockRemaining,
  };
}

export function applyRobotDamageState(
  state: RefereeRuntimeState,
  attackerId: number,
  victimId: number,
  incomingDamage?: number,
  ammoType: '17mm' | '42mm' = isHeavyId(attackerId) ? '42mm' : '17mm',
  xMm?: number,
  yMm?: number,
): number {
  const rawDamage = incomingDamage ?? (ammoType === '42mm' ? HERO_42MM_RAW_DAMAGE : INFANTRY_17MM_RAW_DAMAGE);
  if (
    rawDamage <= 0 ||
    attackerId === victimId ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return 0;
  }
  const attacker = state.robots.get(attackerId) ?? null;
  const victim = state.robots.get(victimId);
  if (!victim || !victim.isOnline || !isRobotAlive(victim) || victim.invulnerableRemaining > 0 ||
      hasHeavyImmunity(state, victim) || heavyHitShielded(state, victim.team, attacker, ammoType)) return 0;

  const buffs = getEffectiveBuffs(victim);
  const damage = Math.min(victim.hp, applyBuffDamage2027(
    applyArmorArea(state, victim.team, rawDamage, xMm, yMm, attacker?.team),
    attacker ? getAttackMultiplier(attacker) : 1,
    Math.max(buffs.defense, equipmentDefense(state, victim.team, victim)),
    buffs.vulnerability,
  ));
  if (damage <= 0) return 0;
  victim.hp -= damage;
  recordRobotDamageSource(state, victim, ammoType === '42mm' ? 'projectile42mm' : 'projectile17mm', damage);
  creditDamageState(state, attacker, victim.team, damage, damage * 4, ammoType);
  if (state.rules.allowsHealingVampire && attacker && attacker.team !== victim.team &&
      attacker.isOnline && isRobotAlive(attacker)) {
    attacker.hp = Math.min(attacker.maxHp, attacker.hp + Math.round(damage * 0.5));
  }
  if (!isRobotAlive(victim)) onRobotDeathState(state, victim, attacker, ammoType);
  state.sequence++;
  return damage;
}

export function applyBaseDamageState(
  state: RefereeRuntimeState,
  defender: 'red' | 'blue',
  rawDamage: number,
  attackerId?: number,
  ammoType: '17mm' | '42mm' | undefined =
    attackerId === undefined ? undefined : isHeavyId(attackerId) ? '42mm' : '17mm',
  xMm?: number,
  yMm?: number,
): number {
  if (
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    rawDamage <= 0 ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement ||
    isBaseInvulnerableState(state, defender)
  ) {
    return 0;
  }
  const attacker = attackerId !== undefined ? state.robots.get(attackerId) ?? null : null;
  if (heavyHitShielded(state, defender, attacker, ammoType)) return 0;
  const baseOwner = getTeamState(state, defender);
  const prevHp = baseOwner.baseHp;
  const damage = Math.min(
    baseOwner.baseHp,
    computeBuildingDamage(state, defender, applyArmorArea(state, defender, rawDamage, xMm, yMm, attacker?.team), attackerId),
  );
  baseOwner.baseHp -= damage;
  baseOwner.minimumBaseHp = Math.min(baseOwner.minimumBaseHp, baseOwner.baseHp);
  if (state.stage === MATCH_STAGE.InProgress) updateHeavyUnlocks(state);
  for (const robot of state.robots.values()) {
    if (robot.team === defender) updateHealingRate(state, robot);
  }
  updateFortressesState(state, createCombatCallbacks(state));
  if (damage > 0 && prevHp >= 4000 && baseOwner.baseHp > 0 && baseOwner.baseHp < 4000) {
    const defIdx = teamIndex(defender);
    if (!state.baseLowHpNotified[defIdx]) {
      state.baseLowHpNotified[defIdx] = true;
      const teamZh = defender === 'red' ? '红方' : '蓝方';
      emitRefereeEvent(
        state,
        'base_low_hp_accel',
        `${teamZh}基地血量低于 4000，复活读条加速至 4 倍`,
        'warn',
        0,
      );
    }
  }
  if (damage > 0 && baseOwner.baseHp === 0) {
    const teamZh = defender === 'red' ? '红方' : '蓝方';
    emitRefereeEvent(state, 'base_destroyed', `${teamZh}基地已被摧毁`, 'error', 0);
  }
  creditDamageState(state, attacker, defender, damage, Math.ceil(damage / 2), ammoType);
  checkImmediateWinnerState(state);
  state.sequence++;
  return damage;
}

export function applyOutpostDamageState(
  state: RefereeRuntimeState,
  defender: 'red' | 'blue',
  rawDamage: number,
  attackerId?: number,
  ammoType: '17mm' | '42mm' | undefined =
    attackerId === undefined ? undefined : isHeavyId(attackerId) ? '42mm' : '17mm',
  xMm?: number,
  yMm?: number,
): number {
  if (
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    rawDamage <= 0 ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return 0;
  }
  const outpostTeam = getTeamState(state, defender);
  const territory = state.territories.find(
    (t) => t.team === defender && t.kind === RefereeTerritoryKind.Outpost,
  );
  const owner = territory?.fullOwner ?? defender;
  const attacker = attackerId !== undefined ? state.robots.get(attackerId) ?? null : null;
  if (heavyHitShielded(state, owner, attacker, ammoType)) return 0;
  const damage = Math.min(
    outpostTeam.outpostHp,
    computeBuildingDamage(state, owner, applyArmorArea(state, owner, rawDamage, xMm, yMm, attacker?.team), attackerId),
  );
  outpostTeam.outpostHp -= damage;
  creditDamageState(state, attacker, owner, damage, damage * 2, ammoType);
  if (damage > 0 && outpostTeam.outpostHp === 0) {
    recordOutpostDestroyedState(state, defender, createCombatCallbacks(state));
  }
  state.sequence++;
  return damage;
}

export {
  getRobotDamageBreakdown,
  recordRobotDamageSource,
  resetRobotDamageBreakdown,
  type RobotDamageBreakdownSnapshot,
  type RobotDamageSourceKind,
} from './refereeDamageAccounting';
export {
  applyChassisOverpowerState,
  issueDualYellowCardState,
  issueRedCardState,
  issueYellowCardState,
  sentryCardCutSeconds,
} from './refereePenalties';
export { addBuffState, addExperienceState, createCombatCallbacks, enterCombatState } from './refereeProgression';
export { beginRespawnState, buyRespawnState, onRobotDeathState, respawnOutsideMatchState } from './refereeRespawn';
export { buyAmmoState, buyRemoteHealthState, computeRemoteHealing } from './refereeSupply';
