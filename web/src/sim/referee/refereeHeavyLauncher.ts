import { getHeavyAttributes2027 } from './RuleSet2027';
import {
  applyRobotAttributes,
  canActivateRobot,
  isHeavyId,
  isInMatchStage,
  isRobotAlive,
  oppositeTeam,
  type RefereeRuntimeState,
  type RobotInternalState,
  type TeamInternalState,
} from './refereeInternalTypes';

const HEAVY_LEVELS = [1, 5, 7, 10, 10] as const;

/** RMUC §5.7.1 uses two independent high-water marks, not the current score. */
export function heavyUnlocked(state: RefereeRuntimeState, team: TeamInternalState): boolean {
  return state.rules.arenaId !== 'rmuc2027_7v7' || team.assemblyLevel >= 3 ||
    state.matchElapsed + 1e-8 >= 300 - team.maxBaseDeficit / 50 - 2 * team.maxControlDeficit / 3;
}

export function currentHeavyAttributes(state: RefereeRuntimeState, robot: RobotInternalState) {
  const installed = !isInMatchStage(state) || robot.heavyInstalled;
  return getHeavyAttributes2027(state.rules.arenaId, state[robot.team].assemblyLevel, installed);
}

export function refreshHeavyAttributes(state: RefereeRuntimeState, robot: RobotInternalState): void {
  const team = state[robot.team];
  const prevMax = robot.maxHp;
  robot.level = HEAVY_LEVELS[team.assemblyLevel];
  applyRobotAttributes(robot, currentHeavyAttributes(state, robot), false);
  if (isRobotAlive(robot)) robot.hp += Math.max(0, robot.maxHp - prevMax);
}

/**
 * With no physical workbench sensor, the simulator uses a live home-supply card
 * as the workbench contact. An expired card's 2 s grace is not a physical visit.
 */
export function tryInstallLauncher(
  state: RefereeRuntimeState, robot: RobotInternalState, measured = false,
): void {
  if (!isHeavyId(robot.id) || robot.heavyInstalled || robot.shooterOffline ||
      !isInMatchStage(state) || !canActivateRobot(robot) ||
      (!measured && !(robot.rfidMask & 1n)) || !heavyUnlocked(state, state[robot.team])) return;
  robot.heavyInstalled = true;
  refreshHeavyAttributes(state, robot);
}

export function updateHeavyUnlocks(state: RefereeRuntimeState): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  for (const team of [state.red, state.blue]) {
    const rival = state[oppositeTeam(team.team)];
    team.maxBaseDeficit = Math.max(team.maxBaseDeficit, rival.baseHp - team.baseHp);
    team.maxControlDeficit = Math.max(team.maxControlDeficit, rival.control - team.control);
    const robot = state.robots.get(team.team === 'red' ? 1 : 101);
    if (robot) tryInstallLauncher(state, robot);
  }
}

/** A speed sensor fault locks only its own rail. It never clears an overspeed lock. */
export function setShooterTelemetryState(
  state: RefereeRuntimeState, robotId: number, online: boolean, packetLossRatio: number,
): void {
  const robot = state.robots.get(robotId);
  if (!robot || !Number.isFinite(packetLossRatio) || packetLossRatio < 0 || packetLossRatio > 1) return;
  robot.shooterOffline = !online;
  robot.shooterLossRatio = packetLossRatio;
  if (online) tryInstallLauncher(state, robot, true);
  state.sequence++;
}

function hasHeavyAmmo(robot: RobotInternalState): boolean {
  return robot.ammoRemaining + Math.floor(robot.ammoReserve / 10) > 0;
}

export function advanceHeavyShield(robot: RobotInternalState, seconds: number): void {
  if (!isHeavyId(robot.id)) return;
  robot.heavyShotWindow = Math.max(0, robot.heavyShotWindow - seconds);
  if (isRobotAlive(robot) && robot.isOnline) {
    robot.heavyInactiveSeconds = 0;
    robot.heavyShotsAfterDeath = 0;
    if (hasHeavyAmmo(robot)) robot.heavyBlocked = false;
  } else if (robot.participated) {
    robot.heavyInactiveSeconds = Math.min(3, robot.heavyInactiveSeconds + seconds);
    if (robot.heavyInactiveSeconds >= 3 - 1e-8) robot.heavyBlocked = true;
  }
}

/** The physical measurement can arrive even when the command would have been rejected. */
export function recordHeavyShot(robot: RobotInternalState): void {
  advanceHeavyShield(robot, 0);
  robot.heavyShotWindow = 4;
  if (!hasHeavyAmmo(robot)) robot.heavyBlocked = true;
  if (!isRobotAlive(robot) && ++robot.heavyShotsAfterDeath >= 3) robot.heavyBlocked = true;
}

/** RMUC table 5-8 / RMUL table 3-13: evaluate the shooter's state at impact. */
export function heavyHitShielded(
  state: RefereeRuntimeState,
  victimTeam: 'red' | 'blue',
  attacker: RobotInternalState | null,
  caliber: '17mm' | '42mm' | undefined,
): boolean {
  if (caliber !== '42mm' || !isInMatchStage(state) || attacker?.team === victimTeam) return false;
  const source = attacker ?? state.robots.get(victimTeam === 'red' ? 101 : 1);
  if (!source) return true;
  advanceHeavyShield(source, 0);
  return !source.heavyInstalled || source.heavyBlocked ||
    source.heavyShotWindow <= 1e-8 || source.shooterLossRatio >= 0.05;
}

export function hasHeavyImmunity(state: RefereeRuntimeState, robot: RobotInternalState): boolean {
  if (!isInMatchStage(state) || !isHeavyId(robot.id) || !canActivateRobot(robot)) return false;
  const task = state[robot.team].assembly;
  if ((robot.activeZoneMask & 2) && task.difficulty && task.immunityUsed < 45 - 1e-8) return true;
  if (!robot.atSupply) return false;
  return state.rules.arenaId === 'rmuc2027_7v7' ||
    (state.rules.arenaId === 'rmul2027_3v3' && !robot.heavyInstalled);
}

export function hasHeavyProtection(state: RefereeRuntimeState, robot: RobotInternalState): boolean {
  return isHeavyId(robot.id) && !robot.heavyInstalled && state.matchElapsed < 180 - 1e-8 &&
    state.rules.arenaId === 'rmuc2027_7v7' && isInMatchStage(state);
}

export function equipmentDefense(
  state: RefereeRuntimeState,
  team: 'red' | 'blue',
  robot?: RobotInternalState,
): number {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || !isInMatchStage(state)) return 0;
  if (robot && hasHeavyProtection(state, robot)) return 0.5;
  const level = state[team].assemblyLevel;
  return level === 4 ? 0.5 : level === 3 ? 0.25 : 0;
}
