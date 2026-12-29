import {
  applyBuffDamage2027,
  getImmediateRespawnCost2027,
  getInfantryAttributes2027,
  getLevelForExperience2027,
  getRemoteHealthCost2027,
  getSpeedPenalty2027,
  HERO_42MM_QUOTA_WEIGHT,
  HERO_42MM_SUPPLY_STEP,
  HERO_42MM_UNIT_COST,
  INFANTRY_17MM_RAW_DAMAGE,
  RefereeBuffSource,
  RefereeTerritoryKind,
  REMOTE_42MM_AMMO_AMOUNT,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  RuneStage,
  SUPPLY_AMMO_STEP,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  canActivateRobot,
  emitRefereeEvent,
  getAttackMultiplier,
  getEffectiveBuffs,
  getLogisticsLambdaForTeam,
  getTeamState,
  isBaseInvulnerableState,
  isFireLocked,
  isHeavyId,
  isInfantryId,
  isOutOfCombat,
  isPracticeStage,
  isRobotAlive,
  isSentryId,
  MATCH_STAGE,
  oppositeTeam,
  teamIndex,
  type RefereeActionResult,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
  type ShotPermission,
} from './refereeInternalTypes';
import type { MatchRobotDamageBreakdownSnapshot } from '@/contracts';
import { runeDefense } from './refereePowerRune';
import { checkImmediateWinnerState } from './refereeSnapshots';
import {
  recordOutpostDestroyedState,
  updateFortressesState,
  updateHealingRate,
  updateHighGroundState,
  type ZoneFieldCallbacks,
} from './refereeTerritoriesAndFortress';

export type RobotDamageBreakdownSnapshot = MatchRobotDamageBreakdownSnapshot;

export type RobotDamageSourceKind =
  | 'projectile17mm'
  | 'projectile42mm'
  | 'collision'
  | 'overspeed'
  | 'overheat'
  | 'overpower'
  | 'offline'
  | 'penalty';

const robotDamageCounters = new WeakMap<RobotInternalState, RobotDamageBreakdownSnapshot>();

function getOrCreateDamageCounters(robot: RobotInternalState): RobotDamageBreakdownSnapshot {
  let entry = robotDamageCounters.get(robot);
  if (!entry) {
    entry = {
      projectile17mm: 0,
      projectile42mm: 0,
      collision: 0,
      moduleOffline: 0,
      penalty: 0,
      armorHit: 0,
      overspeed: 0,
      overheat: 0,
      overpower: 0,
      offline: 0,
    };
    robotDamageCounters.set(robot, entry);
  }
  return entry;
}

export function recordRobotDamageSource(
  robot: RobotInternalState,
  source: RobotDamageSourceKind,
  amount: number,
): void {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const delta = Math.round(amount);
  if (delta <= 0) return;
  const c = getOrCreateDamageCounters(robot);
  switch (source) {
    case 'projectile17mm':
      c.projectile17mm += delta;
      c.armorHit += delta;
      break;
    case 'projectile42mm':
      c.projectile42mm += delta;
      c.armorHit += delta;
      break;
    case 'collision':
      c.collision += delta;
      break;
    case 'overspeed':
      c.overspeed += delta;
      c.penalty += delta;
      break;
    case 'overheat':
      c.overheat += delta;
      c.penalty += delta;
      break;
    case 'overpower':
      c.overpower += delta;
      c.penalty += delta;
      break;
    case 'offline':
      c.offline += delta;
      c.moduleOffline += delta;
      break;
    case 'penalty':
      c.penalty += delta;
      break;
  }
}

export function getRobotDamageBreakdown(robot: RobotInternalState): RobotDamageBreakdownSnapshot {
  const c = robotDamageCounters.get(robot);
  if (!c) {
    return {
      projectile17mm: 0,
      projectile42mm: 0,
      collision: 0,
      moduleOffline: 0,
      penalty: 0,
      armorHit: 0,
      overspeed: 0,
      overheat: 0,
      overpower: 0,
      offline: 0,
    };
  }
  return { ...c };
}

export function resetRobotDamageBreakdown(robot: RobotInternalState): void {
  robotDamageCounters.delete(robot);
}

export function createCombatCallbacks(state: RefereeRuntimeState): ZoneFieldCallbacks {
  return {
    addBuff: (robotId, buff) => addBuffState(state, robotId, buff),
    addExperience: (robot, amount) => addExperienceState(state, robot, amount),
  };
}

export function enterCombatState(state: RefereeRuntimeState, robot: RobotInternalState): void {
  robot.lastCombatActionTime = state.fieldClockSeconds;
  updateHealingRate(state, robot);
}

export function addBuffState(
  state: RefereeRuntimeState,
  robotId: number,
  buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number },
): void {
  const robot = state.robots.get(robotId);
  if (!robot || buff.remainingSeconds <= 0) return;
  if (robot.weaknessRemaining > 0 && buff.sourceCode !== RefereeBuffSource.PowerRune) return;
  const normalized: RefereeBuffState = {
    ...buff,
    totalSeconds:
      buff.totalSeconds && buff.totalSeconds > 0 ? buff.totalSeconds : buff.remainingSeconds,
  };
  robot.buffs = robot.buffs.filter(
    (existing) =>
      !(
        existing.kind === normalized.kind &&
        existing.source === normalized.source &&
        existing.outpostSide === normalized.outpostSide
      ),
  );
  robot.buffs.push(normalized);
}

function experienceRecipients(
  state: RefereeRuntimeState,
  attacker: RobotInternalState | null,
  defenderTeam: 'red' | 'blue',
): RobotInternalState[] {
  if (attacker && isInfantryId(attacker.id) && attacker.team !== defenderTeam) {
    return [attacker];
  }
  return Array.from(state.robots.values()).filter(
    (r) => r.team !== defenderTeam && isRobotAlive(r) && r.isOnline && isInfantryId(r.id),
  );
}

export function addExperienceState(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  amount: number,
): void {
  if (
    state.stage === MATCH_STAGE.Settlement ||
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !isInfantryId(robot.id) ||
    robot.customPerformanceOverride ||
    amount <= 0
  ) {
    return;
  }
  const ti = teamIndex(robot.team);
  const side = state.runes[ti];
  let totalAmount = amount;
  if (side.stage === RuneStage.Active && !side.large && !side.noTimeout) {
    const bonus = Math.min(amount, 1200 - side.bonusExperience);
    totalAmount += bonus;
    side.bonusExperience += bonus;
  }
  robot.experience = Math.round((robot.experience + totalAmount) * 10) / 10;
  const level = getLevelForExperience2027(state.rules.arenaId, Math.floor(robot.experience));
  if (level <= robot.level) return;
  const prevMax = robot.maxHp;
  robot.level = level;
  const attrs = getInfantryAttributes2027(
    state.rules.arenaId,
    robot.level,
    robot.chassisPriority,
    robot.weaponPriority,
  );
  applyRobotAttributes(robot, attrs, false);
  if (isRobotAlive(robot)) robot.hp += Math.max(0, robot.maxHp - prevMax);
  updateHealingRate(state, robot);
  emitRefereeEvent(
    state,
    'robot_level_up',
    `[#${robot.id}] 当前机器人已升到${level}级`,
    'success',
    robot.team === 'red' ? 1 : 2,
  );
}

function creditDamageState(
  state: RefereeRuntimeState,
  attacker: RobotInternalState | null,
  defenderTeam: 'red' | 'blue',
  damage: number,
  experience: number,
): void {
  if (damage <= 0 || (attacker && attacker.team === defenderTeam)) return;
  getTeamState(state, oppositeTeam(defenderTeam)).damageDealt += damage;
  if (attacker && attacker.team !== defenderTeam) attacker.damageDealt += damage;
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  const recipients = experienceRecipients(state, attacker, defenderTeam);
  for (const r of recipients) addExperienceState(state, r, experience / recipients.length);
}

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

export function computeRemoteHealing(state: RefereeRuntimeState, robot: RobotInternalState): number {
  return Math.round(robot.maxHp * 0.6 * getLogisticsLambdaForTeam(state, robot.team));
}

function calculateRespawnSeconds(state: RefereeRuntimeState, robot: RobotInternalState): number {
  if (state.rules.arenaId === 'rmul2027_3v3') {
    const diff =
      getTeamState(state, oppositeTeam(robot.team)).control - getTeamState(state, robot.team).control;
    const factor = diff >= 400 ? 0.5 : diff >= 200 ? 0.67 : 1.0;
    return (5.0 + robot.respawnCount * 5.0) * factor;
  }
  const baseSeconds = 10.0 + Math.round(state.matchElapsed / 10.0) + robot.respawnCount * 20.0;
  const lambda = getLogisticsLambdaForTeam(state, robot.team);
  return baseSeconds / Math.max(0.5, lambda);
}

export function onRobotDeathState(
  state: RefereeRuntimeState,
  victim: RobotInternalState,
  attacker: RobotInternalState | null,
): void {
  victim.hp = 0;
  victim.heat = 0;
  victim.heatAtLock = 0;
  victim.heatLockActive = false;
  // Cancel any in-flight 6s remote ammo/health deliveries safely on death
  if (victim.pendingHealDelay > 0) {
    emitRefereeEvent(
      state,
      'remote_heal_invalid',
      `${victim.id % 100}号机器人远程兑换 60% 血量无效`,
      'error',
      victim.team === 'red' ? 1 : 2,
    );
  }
  victim.pendingAmmo = 0;
  victim.pendingHealAmount = 0;
  victim.pendingHealCost = 0;
  victim.pendingAmmoDelay = 0;
  victim.pendingHealDelay = 0;
  victim.weaknessRemaining = 0;
  victim.weaknessTotal = 0;
  victim.invulnerableRemaining = 0;
  victim.invulnerableTotal = 0;
  victim.invulnerableElapsed = 0;
  victim.invulnerableFromReadBarRespawn = false;
  victim.respawnPowerBoostRemaining = 0;
  victim.canBuyHere = false;
  // RMUC 2027 §5.6.4.9 & Native OnRobotDeath: enemy fortress captureSeconds is retained
  // (paused) for 3s after death via advanceFieldState, never cleared immediately on death.
  victim.healingAccumulator = 0;
  victim.buffs = victim.buffs.filter((b) => b.sourceCode === RefereeBuffSource.PowerRune);

  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const callbacks = createCombatCallbacks(state);
    updateHighGroundState(state, callbacks);
    updateFortressesState(state, callbacks);
  }
  if (attacker && attacker.team !== victim.team) {
    attacker.kills++;
    const isFirstBlood =
      state.stage === MATCH_STAGE.InProgress && !state.firstBloodClaimed;
    if (isFirstBlood) state.firstBloodClaimed = true;
    emitRefereeEvent(
      state,
      'robot_destroyed',
      isFirstBlood
        ? `[#${attacker.id}] 击毁 [#${victim.id}]（第一滴血）`
        : `[#${attacker.id}] 击毁 [#${victim.id}]`,
      'warn',
      0,
    );
  } else {
    emitRefereeEvent(state, 'robot_destroyed', `[#${victim.id}] 战亡`, 'warn', 0);
  }
  state.crossings.delete(victim.id);
  state.lastCard.delete(victim.id);

  if (state.rules.arenaId === 'rmul2027_3v3') {
    const team = getTeamState(state, victim.team);
    team.control = Math.max(0, team.control - 10);
  }

  const isFriendlyKill = attacker !== null && attacker.team === victim.team;
  if (state.rules.arenaId === 'rmuc2027_7v7' && !isFriendlyKill) {
    const recipients = experienceRecipients(state, attacker, victim.team);
    if (recipients.length > 0) {
      const avgExp = recipients.reduce((acc, r) => acc + r.experience, 0) / recipients.length;
      const avgLevel = getLevelForExperience2027(state.rules.arenaId, Math.floor(avgExp));
      const xp = 10 * victim.level * (5 + Math.max(0, victim.level - avgLevel));
      for (const r of recipients) addExperienceState(state, r, xp / recipients.length);
    }
  }

  victim.respawnRemaining = state.rules.allowsRespawn
    ? calculateRespawnSeconds(state, victim)
    : 0;
  victim.respawnTotal = victim.respawnRemaining;
  checkImmediateWinnerState(state);
}

/**
 * 2027 UC §5.1.4 / UL §3.3.1.4:
 * 5-second chassis power cut in BOTH Preparation and InProgress.
 * Non-lethal 1 HP penalty applied ONLY in InProgress.
 */
export function applyChassisOverpowerState(state: RefereeRuntimeState, robotId: number): boolean {
  if (state.stage !== MATCH_STAGE.Preparation && state.stage !== MATCH_STAGE.InProgress) {
    return false;
  }
  const robot = state.robots.get(robotId);
  if (!robot || !isRobotAlive(robot) || !robot.isOnline || robot.chassisCutSeconds > 0) {
    return false;
  }
  if (state.stage === MATCH_STAGE.InProgress && robot.hp > 1) {
    robot.hp--;
    recordRobotDamageSource(robot, 'overpower', 1);
    enterCombatState(state, robot);
  }
  robot.chassisCutSeconds = 5.0;
  robot.overpowerRemainingSeconds = 5.0;
  emitRefereeEvent(
    state,
    'chassis_overpower',
    `[#${robotId}] 当前机器人功率已超限`,
    'error',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return true;
}

const YELLOW_WINDOW_SECONDS = 30;
const SENTRY_CARD_CUT_SECONDS = 2;

/** The synced card window keeps this timer independent of an overlapping power trip. */
export function sentryCardCutSeconds(robot: RobotInternalState): number {
  if (!isSentryId(robot.id)) return 0;
  const elapsed = YELLOW_WINDOW_SECONDS - robot.yellowWindowSeconds;
  const remaining = SENTRY_CARD_CUT_SECONDS - elapsed;
  return remaining > 1e-8 ? remaining : 0;
}

export function issueYellowCardState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (!robot || robot.ejected) return false;
  robot.yellowCards++;
  enterCombatState(state, robot);
  // 2027 CardPenalty.cs parity: 3 yellow cards auto-escalate to permanent red-card ejection.
  const limit = 3;
  if (robot.yellowCards >= limit) {
    return issueRedCardState(state, robotId);
  }
  const percent = robot.yellowWindowSeconds > 0 ? 30 : 15;
  robot.yellowWindowSeconds = YELLOW_WINDOW_SECONDS;
  if (isSentryId(robotId)) {
    robot.chassisCutSeconds = Math.max(robot.chassisCutSeconds, SENTRY_CARD_CUT_SECONDS);
  } else {
    robot.screenBlockSeconds += 5.0;
    robot.penaltyPercent = percent;
    robot.penaltyOffenderId = robotId;
  }
  if (robot.hp > 0) {
    const deduct = Math.round((robot.maxHp * percent) / 100);
    const prevHp = robot.hp;
    robot.hp = Math.max(1, robot.hp - deduct);
    const actualDeduct = prevHp - robot.hp;
    if (actualDeduct > 0) recordRobotDamageSource(robot, 'penalty', actualDeduct);
  }

  // Legacy CardPenalty.cs & Rulebook Table 7-2 parity:
  // Same-team alive teammates (other than offender) take -5% max HP (min 1 HP floor) + 2s screen block.
  for (const teammate of state.robots.values()) {
    if (teammate.id === robotId || teammate.team !== robot.team || !isRobotAlive(teammate)) {
      continue;
    }
    const tmPercent = 5;
    const tmDeduct = Math.round((teammate.maxHp * tmPercent) / 100);
    const prevHp = teammate.hp;
    teammate.hp = Math.max(1, teammate.hp - tmDeduct);
    const actualDeduct = prevHp - teammate.hp;
    if (actualDeduct > 0) recordRobotDamageSource(teammate, 'penalty', actualDeduct);
    teammate.screenBlockSeconds += 2.0;
    teammate.penaltyPercent = tmPercent;
    teammate.penaltyOffenderId = robotId;
  }

  const cardMsg =
    robot.yellowCards >= limit - 1
      ? `[#${robotId}] 黄牌已累计${robot.yellowCards}张，再次收到将罚下机器人`
      : `[#${robotId}] 黄牌已累计${robot.yellowCards}张，累计达${limit}张将罚下机器人`;
  emitRefereeEvent(
    state,
    'yellow_card',
    cardMsg,
    'error',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return true;
}

/**
 * Legacy CardPenalty.cs (`target == null`) & Rulebook Table 7-2 dual yellow card (`双方黄牌`):
 * Applies -5% max HP (min 1 HP floor for alive robots) + 2s screen block across both teams with `penaltyOffenderId = 0`.
 */
export function issueDualYellowCardState(state: RefereeRuntimeState): boolean {
  let affected = false;
  const dualPercent = 5;
  for (const robot of state.robots.values()) {
    if (!isRobotAlive(robot) || !robot.isOnline) continue;
    affected = true;
    enterCombatState(state, robot);
    const deduct = Math.round((robot.maxHp * dualPercent) / 100);
    const prevHp = robot.hp;
    robot.hp = Math.max(1, robot.hp - deduct);
    const actualDeduct = prevHp - robot.hp;
    if (actualDeduct > 0) recordRobotDamageSource(robot, 'penalty', actualDeduct);
    // Both teams: every operator's screen is blocked. Only an individual
    // sentry offence cuts chassis power under the 2027 RMUC and RMUL rules.
    robot.screenBlockSeconds += 2.0;
    robot.penaltyPercent = dualPercent;
    robot.penaltyOffenderId = 0;
  }
  if (!affected) return false;
  emitRefereeEvent(state, 'yellow_both', '双方黄牌警告', 'error', 0);
  state.sequence++;
  return true;
}

export function issueRedCardState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (!robot || robot.ejected) return false;
  robot.ejected = true;
  robot.yellowWindowSeconds = 0;
  robot.screenBlockSeconds = 0;
  robot.penaltyPercent = 0;
  robot.penaltyOffenderId = 0;
  const prevHp = robot.hp;
  robot.hp = 0;
  if (prevHp > 0) recordRobotDamageSource(robot, 'penalty', prevHp);
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.heat = 0;
  robot.heatAtLock = 0;
  robot.heatLockActive = false;
  robot.matchLockActive = true;
  if (robot.pendingHealDelay > 0) {
    emitRefereeEvent(
      state,
      'remote_heal_invalid',
      `${robotId % 100}号机器人远程兑换 60% 血量无效`,
      'error',
      robot.team === 'red' ? 1 : 2,
    );
  }
  robot.pendingAmmo = 0;
  robot.pendingAmmoDelay = 0;
  robot.pendingHealAmount = 0;
  robot.pendingHealCost = 0;
  robot.pendingHealDelay = 0;
  robot.weaknessRemaining = 0;
  robot.weaknessTotal = 0;
  robot.invulnerableRemaining = 0;
  robot.invulnerableTotal = 0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = false;
  robot.respawnPowerBoostRemaining = 0;
  robot.chassisCutSeconds = 0;
  robot.overpowerRemainingSeconds = 0;
  robot.canBuyHere = false;
  robot.captureSeconds = 0;
  robot.captureHoldSeconds = 0;
  robot.healingAccumulator = 0;
  robot.buffs = [];
  state.crossings.delete(robotId);
  state.lastCard.delete(robotId);
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(
    state,
    'red_card',
    `${teamZh}${robotId % 100}号机器人违规罚下`,
    'error',
    0,
  );
  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const callbacks = createCombatCallbacks(state);
    updateHighGroundState(state, callbacks);
    updateFortressesState(state, callbacks);
  }
  checkImmediateWinnerState(state);
  state.sequence++;
  return true;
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

export function buyAmmoState(
  state: RefereeRuntimeState,
  robotId: number,
  options: {
    atSupplyOrBuffPoint?: boolean;
    remote?: boolean;
    isOutOfCombat?: boolean;
    amount?: number;
  } = {},
): boolean {
  const robot = state.robots.get(robotId);
  const heavy = isHeavyId(robotId);
  if (
    !robot ||
    !state.rules.allowsRespawn ||
    !isRobotAlive(robot) ||
    !robot.isOnline ||
    (!isInfantryId(robotId) && !heavy) ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return false;
  }

  const practice = isPracticeStage(state);
  const remote = options.remote ?? false;
  const step = heavy ? HERO_42MM_SUPPLY_STEP : SUPPLY_AMMO_STEP;
  const remoteAmount = heavy ? REMOTE_42MM_AMMO_AMOUNT : REMOTE_AMMO_AMOUNT;
  const unitCost = heavy ? HERO_42MM_UNIT_COST : 1;
  const quotaWeight = heavy ? HERO_42MM_QUOTA_WEIGHT : 1;
  const amount =
    options.amount && options.amount !== 0
      ? options.amount
      : remote
        ? remoteAmount
        : step;

  if (remote && amount !== remoteAmount) return false;
  if (amount <= 0 || !Number.isInteger(amount) || amount % step !== 0) return false;

  const cost = remote ? REMOTE_AMMO_COST : amount * unitCost;
  const quotaCost = amount * quotaWeight;
  if (remote) {
    const oocAllowed = options.isOutOfCombat ?? true;
    if (
      state.rules.arenaId !== 'rmuc2027_7v7' ||
      !oocAllowed ||
      !isOutOfCombat(state, robot) ||
      robot.pendingAmmoDelay > 0
    ) {
      return false;
    }
  } else {
    const atPoint = options.atSupplyOrBuffPoint ?? (robot.canBuyHere || practice);
    if ((!practice && (!atPoint || !robot.canBuyHere)) || !canActivateRobot(robot)) {
      return false;
    }
  }

  const team = getTeamState(state, robot.team);
  if (!practice && (team.gold < cost || team.ammoPurchased + quotaCost > state.rules.teamAmmoQuota)) {
    return false;
  }

  const actualCost = practice ? 0 : cost;
  const slot = robot.id % 100;
  const caliber = heavy ? '42mm' : '17mm';
  const targetTeam: 1 | 2 = robot.team === 'red' ? 1 : 2;
  if (!practice) {
    team.gold -= cost;
    team.ammoPurchased += quotaCost;
  }
  if (remote) {
    robot.pendingAmmo += amount;
    robot.pendingAmmoDelay = 6.0;
    emitRefereeEvent(
      state,
      'remote_ammo_start',
      `${slot}号机器人远程兑换 ${caliber} 弹丸，消耗${actualCost}金币`,
      'info',
      targetTeam,
    );
  } else {
    // Signed ammoRemaining automatically deducts any negative debt first.
    robot.ammoRemaining += amount;
    emitRefereeEvent(
      state,
      'exchange_bullet',
      `${slot}号机器人兑换${caliber}弹丸, 消耗${actualCost}金币`,
      'info',
      targetTeam,
    );
    state.onSupplyDelivered?.(robot.id, amount, 0);
  }
  state.sequence++;
  return true;
}

export function buyRemoteHealthState(
  state: RefereeRuntimeState,
  robotId: number,
): RefereeActionResult {
  const robot = state.robots.get(robotId);
  if (
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !robot ||
    !isRobotAlive(robot) ||
    (!isInfantryId(robotId) && !isHeavyId(robotId)) ||
    !robot.isOnline ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement ||
    robot.pendingHealDelay > 0 ||
    !isOutOfCombat(state, robot)
  ) {
    return { accepted: false, reason: 'Remote health purchase unavailable.', amount: 0, delaySeconds: 0 };
  }
  const practice = isPracticeStage(state);
  const cost = getRemoteHealthCost2027(state.matchElapsed);
  const team = getTeamState(state, robot.team);
  if (!practice && team.gold < cost) {
    return { accepted: false, reason: 'Insufficient gold.', amount: 0, delaySeconds: 0 };
  }
  const actualCost = practice ? 0 : cost;
  if (!practice) team.gold -= cost;
  robot.pendingHealCost = actualCost;
  robot.pendingHealAmount = computeRemoteHealing(state, robot);
  robot.pendingHealDelay = 6.0;
  emitRefereeEvent(
    state,
    'remote_heal_start',
    `${robot.id % 100}号机器人远程兑换 60% 血量，消耗${actualCost}金币`,
    'info',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return { accepted: true, reason: '', amount: robot.pendingHealAmount, delaySeconds: 6.0 };
}

export function beginRespawnState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (
    !robot ||
    isRobotAlive(robot) ||
    robot.ejected ||
    !robot.isOnline ||
    !state.rules.allowsRespawn ||
    state.rules.isFreeRoam ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement ||
    robot.respawnRemaining > 0.05
  ) {
    return false;
  }
  const revivedFraction = state.rules.arenaId === 'rmul2027_3v3' ? 0.2 : 0.1;
  robot.hp = Math.max(1, Math.round(robot.maxHp * revivedFraction));
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.invulnerableRemaining = 30.0;
  robot.invulnerableTotal = 30.0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = true;
  robot.weaknessRemaining = 30.0;
  robot.weaknessTotal = 30.0;
  robot.respawnPowerBoostRemaining = 0;
  if (state.rules.arenaId === 'rmul2027_3v3') robot.respawnCount++;
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(state, 'respawned', `${teamZh}${robotId % 100}号机器人已复活`, 'success', 0);
  state.sequence++;
  return true;
}

export function buyRespawnState(state: RefereeRuntimeState, robotId: number): RefereeActionResult {
  const robot = state.robots.get(robotId);
  if (
    state.stage === MATCH_STAGE.Settlement ||
    state.stage === MATCH_STAGE.Paused ||
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !robot ||
    isRobotAlive(robot) ||
    robot.ejected ||
    !robot.isOnline
  ) {
    return { accepted: false, reason: 'Immediate respawn is unavailable.', amount: 0, delaySeconds: 0 };
  }
  const practice = isPracticeStage(state);
  const cost = getImmediateRespawnCost2027(state.matchElapsed, robot.level);
  const team = getTeamState(state, robot.team);
  if (!practice && team.gold < cost) {
    return { accepted: false, reason: 'Insufficient gold.', amount: 0, delaySeconds: 0 };
  }
  if (!practice) team.gold -= cost;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.hp = robot.maxHp;
  robot.invulnerableRemaining = 3.0;
  robot.invulnerableTotal = 3.0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = false;
  robot.weaknessRemaining = 3.0;
  robot.weaknessTotal = 3.0;
  robot.respawnPowerBoostRemaining = 4.0;
  robot.respawnCount++;
  const actualCost = practice ? 0 : cost;
  emitRefereeEvent(
    state,
    'buy_respawn',
    `${robotId % 100}号机器人兑换立即复活，消耗${actualCost}金币`,
    'info',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return { accepted: true, reason: '', amount: cost, delaySeconds: 0 };
}

export function respawnOutsideMatchState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (!isPracticeStage(state) || !robot || isRobotAlive(robot) || !robot.isOnline || robot.ejected) {
    return false;
  }
  robot.hp = robot.maxHp;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.invulnerableRemaining = 0;
  robot.invulnerableTotal = 0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = false;
  robot.weaknessRemaining = 0;
  robot.weaknessTotal = 0;
  robot.respawnPowerBoostRemaining = 0;
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(state, 'respawned', `${teamZh}${robotId % 100}号机器人已复活`, 'success', 0);
  state.sequence++;
  return true;
}
