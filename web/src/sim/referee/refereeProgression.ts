import {
  getExperienceThreshold2027,
  getInfantryAttributes2027,
  getInfantryLevelCap2027,
  getLevelForExperience2027,
  isLivingGroundCompetitor,
  RefereeBuffSource,
  RuneStage,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  getTeamState,
  isInfantryId,
  isRobotAlive,
  isSentryId,
  MATCH_STAGE,
  oppositeTeam,
  teamIndex,
  type FieldRewardCallbacks,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { updateHealingRate } from './refereeSupply';
import { refreshOccupants } from './refereeZonesAndRfid';

export function createCombatCallbacks(state: RefereeRuntimeState): FieldRewardCallbacks {
  return {
    addBuff: (robotId, buff) => addBuffState(state, robotId, buff),
    addExperience: (robot, amount) => addExperienceState(state, robot, amount),
  };
}

/** Re-evaluate field rewards when a seat dies, is ejected or leaves the field. */
export function refreshFieldRewards(state: RefereeRuntimeState): void {
  refreshOccupants(state, createCombatCallbacks(state));
}

/** Only connected, participating ground robots count toward team HP and shared awards. */
export function isLivingCompetitor(robot: RobotInternalState): boolean {
  return isLivingGroundCompetitor(robot.id, robot.participated, robot.isOnline, isRobotAlive(robot));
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

/** RMUC tables 5-13 and 5-15. Keep fractions in tenths, including the shared rune pool. */
function availableExperienceTenths(state: RefereeRuntimeState, robot: RobotInternalState): number {
  if (
    state.stage === MATCH_STAGE.Settlement ||
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !robot.participated ||
    robot.ejected ||
    !isInfantryId(robot.id) ||
    robot.customPerformanceOverride
  ) return 0;
  const assembly = getTeamState(state, robot.team).assemblyLevel;
  const cap = getInfantryLevelCap2027(state.rules.arenaId, assembly);
  if (robot.level >= cap) return 0;
  const ceiling = getExperienceThreshold2027(state.rules.arenaId, cap);
  return Math.max(0, ceiling * 10 - Math.round(robot.experience * 10));
}

function experienceRecipients(
  state: RefereeRuntimeState,
  attacker: RobotInternalState | null,
  defenderTeam: 'red' | 'blue',
  ammoType?: '17mm' | '42mm',
): RobotInternalState[] {
  // No 42 mm launcher belongs to a robot in the infantry experience system.
  if (ammoType === '42mm') return [];
  // A known shooter can still earn experience while disconnected (RMUC §5.1.5.1).
  if (attacker && attacker.team !== defenderTeam && availableExperienceTenths(state, attacker) > 0) {
    return [attacker];
  }
  return Array.from(state.robots.values()).filter(
    (r) => r.team !== defenderTeam && isLivingCompetitor(r) && availableExperienceTenths(state, r) > 0,
  );
}

/** Returns XP actually awarded, including any small-rune bonus. */
export function addExperienceState(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  amount: number,
): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const capacity = availableExperienceTenths(state, robot);
  const base = Math.min(capacity, Math.round(amount * 10));
  if (base <= 0) return 0;
  const side = state.runes[teamIndex(robot.team)];
  let bonus = 0;
  if (side.stage === RuneStage.Active && !side.large && !side.noTimeout) {
    const used = Math.round(side.bonusExperience * 10);
    bonus = Math.max(0, Math.min(base, capacity - base, 1200 * 10 - used));
    side.bonusExperience = (used + bonus) / 10;
  }
  const credited = (base + bonus) / 10;
  robot.experience = (Math.round(robot.experience * 10) + base + bonus) / 10;
  const level = getLevelForExperience2027(state.rules.arenaId, robot.experience);
  if (level <= robot.level) return credited;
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
  return credited;
}

export function creditDamageState(
  state: RefereeRuntimeState,
  attacker: RobotInternalState | null,
  defenderTeam: 'red' | 'blue',
  damage: number,
  experience: number,
  ammoType?: '17mm' | '42mm',
): void {
  if (state.stage === MATCH_STAGE.Settlement || !Number.isFinite(damage) || damage <= 0) return;
  if (attacker?.team !== defenderTeam) {
    getTeamState(state, oppositeTeam(defenderTeam)).damageDealt += damage;
    if (attacker) attacker.damageDealt += damage;
  }
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  const recipients = experienceRecipients(state, attacker, defenderTeam, ammoType);
  for (const r of recipients) addExperienceState(state, r, experience / recipients.length);
}

export function creditKillExperience(
  state: RefereeRuntimeState,
  attacker: RobotInternalState | null,
  victim: RobotInternalState,
  ammoType?: '17mm' | '42mm',
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  const recipients = experienceRecipients(state, attacker, victim.team, ammoType);
  if (recipients.length === 0) return;
  const killerLevel = recipients[0] === attacker
    ? attacker.level
    : getLevelForExperience2027(
        state.rules.arenaId,
        recipients.reduce((sum, r) => sum + Math.round(r.experience * 10), 0) / (10 * recipients.length),
      );
  const victimLevel = isSentryId(victim.id) ? 1 : victim.level;
  const xp = 10 * victimLevel * (5 + Math.max(0, victimLevel - killerLevel));
  for (const r of recipients) addExperienceState(state, r, xp / recipients.length);
}
