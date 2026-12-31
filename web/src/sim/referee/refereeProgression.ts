import {
  getInfantryAttributes2027,
  getLevelForExperience2027,
  RefereeBuffSource,
  RuneStage,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  getTeamState,
  isInfantryId,
  isRobotAlive,
  MATCH_STAGE,
  oppositeTeam,
  teamIndex,
  type FieldRewardCallbacks,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { updateHealingRate } from './refereeSupply';
import { updateFortressesState, updateHighGroundState } from './refereeTerritoriesAndFortress';

export function createCombatCallbacks(state: RefereeRuntimeState): FieldRewardCallbacks {
  return {
    addBuff: (robotId, buff) => addBuffState(state, robotId, buff),
    addExperience: (robot, amount) => addExperienceState(state, robot, amount),
  };
}

/** Re-evaluate field rewards when a seat dies, is ejected or leaves the field. */
export function refreshFieldRewards(state: RefereeRuntimeState): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  const callbacks = createCombatCallbacks(state);
  updateHighGroundState(state, callbacks);
  updateFortressesState(state, callbacks);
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

export function creditDamageState(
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

export function creditKillExperience(
  state: RefereeRuntimeState,
  attacker: RobotInternalState | null,
  victim: RobotInternalState,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || attacker?.team === victim.team) return;
  const recipients = experienceRecipients(state, attacker, victim.team);
  if (recipients.length === 0) return;
  const avgExp = recipients.reduce((acc, r) => acc + r.experience, 0) / recipients.length;
  const avgLevel = getLevelForExperience2027(state.rules.arenaId, Math.floor(avgExp));
  const xp = 10 * victim.level * (5 + Math.max(0, victim.level - avgLevel));
  for (const r of recipients) addExperienceState(state, r, xp / recipients.length);
}
