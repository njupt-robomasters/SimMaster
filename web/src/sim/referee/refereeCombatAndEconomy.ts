import {
  applyBuffDamage2027,
  getSpeedPenalty2027,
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
import { recordRobotDamageSource } from './refereeDamageAccounting';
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
  return applyBuffDamage2027(rawDamage, mult, runeDefense(state.runes[teamIndex(owner)]), 0);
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
  if (
    !robot ||
    !isRobotAlive(robot) ||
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
  if ((!practice && isFireLocked(robot)) || !robot.isOnline || robot.weaknessRemaining > 0 || robot.screenBlockSeconds > 0) {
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
  const nextHeat = robot.heat + addedHeat;
  if (!practice && protectHeat && nextHeat > robot.heatLimit) {
    return { allowed: false, reason: 'Heat protection.', fpvDisabled: false, lockRemainingSeconds: 0 };
  }

  const empty = !practice && !heavy && robot.ammoRemaining + robot.ammoReserve <= 0;
  if (!empty && robot.ammoReserve >= reserveCost) {
    robot.ammoReserve -= reserveCost;
    const ti = teamIndex(robot.team);
    if (state.fortressOwner[ti] === robot.id) {
      state.fortressSpent[ti] += reserveCost;
    }
  } else if (practice) {
    // Free warmup/practice firing does not decrement ammoRemaining into negative debt.
  } else if (
    robot.ammoRemaining > 0 ||
    (measuredDischarge && !heavy && state.stage === MATCH_STAGE.InProgress)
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
    const severe = robot.heat >= robot.heatLimit + (heavy ? 200 : 100);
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
  rawDamage = INFANTRY_17MM_RAW_DAMAGE,
): number {
  if (
    rawDamage <= 0 ||
    attackerId === victimId ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return 0;
  }
  const attacker = state.robots.get(attackerId);
  const victim = state.robots.get(victimId);
  if (!attacker || !victim || !isRobotAlive(victim) || victim.invulnerableRemaining > 0) {
    return 0;
  }

  const buffs = getEffectiveBuffs(victim);
  let damage = applyBuffDamage2027(
    rawDamage,
    getAttackMultiplier(attacker),
    buffs.defense,
    buffs.vulnerability,
  );
  if (damage > 0) enterCombatState(state, victim);
  enterCombatState(state, attacker);
  damage = Math.min(damage, victim.hp);
  victim.hp -= damage;
  if (damage > 0) {
    recordRobotDamageSource(
      victim,
      isHeavyId(attackerId) ? 'projectile42mm' : 'projectile17mm',
      damage,
    );
  }

  if (state.stage === MATCH_STAGE.InProgress) {
    const victimTeam = getTeamState(state, victim.team);
    if (victimTeam.firstDamageTime === null) victimTeam.firstDamageTime = state.matchElapsed;
  }

  if (attacker.team !== victim.team) {
    creditDamageState(state, attacker, victim.team, damage, damage * 4);
  }
  if (
    attacker.team !== victim.team &&
    isRobotAlive(attacker) &&
    state.rules.allowsHealingVampire
  ) {
    attacker.hp = Math.min(attacker.maxHp, attacker.hp + Math.round(damage * 0.5));
  }

  if (!isRobotAlive(victim)) {
    onRobotDeathState(state, victim, attacker);
  }
  state.sequence++;
  return damage;
}

export function applyBaseDamageState(
  state: RefereeRuntimeState,
  defender: 'red' | 'blue',
  rawDamage: number,
  attackerId?: number,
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
  const baseOwner = getTeamState(state, defender);
  const prevHp = baseOwner.baseHp;
  const damage = Math.min(
    baseOwner.baseHp,
    computeBuildingDamage(state, defender, rawDamage, attackerId),
  );
  baseOwner.baseHp -= damage;
  baseOwner.minimumBaseHp = Math.min(baseOwner.minimumBaseHp, baseOwner.baseHp);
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
  const attacker = attackerId !== undefined ? state.robots.get(attackerId) ?? null : null;
  creditDamageState(state, attacker, defender, damage, Math.floor((damage + 1) / 2));
  checkImmediateWinnerState(state);
  state.sequence++;
  return damage;
}

export function applyOutpostDamageState(
  state: RefereeRuntimeState,
  defender: 'red' | 'blue',
  rawDamage: number,
  attackerId?: number,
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
  const damage = Math.min(
    outpostTeam.outpostHp,
    computeBuildingDamage(state, owner, rawDamage, attackerId),
  );
  outpostTeam.outpostHp -= damage;
  const attacker = attackerId !== undefined ? state.robots.get(attackerId) ?? null : null;
  creditDamageState(state, attacker, owner, damage, damage * 2);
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
