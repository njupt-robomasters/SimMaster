import {
  isFullCustomPerformanceOverride, isMatchCountdown, MatchStage,
  type MatchRobotSnapshot, type MatchSnapshot, type PlayerActionKind,
} from '@/contracts';
import { isHeavyId } from '@/sim/launcherSettings';
import { getImmediateRespawnCost2027 } from '@/sim/referee/RuleSet2027';
import { playerScreenMask } from './PlayerScreen';

type Phase = Pick<MatchSnapshot, 'arenaId' | 'stage' | 'pausedFromStage'>;

export function playerPracticeStage(snapshot: Phase): boolean {
  const phase = snapshot.stage === MatchStage.Paused ? snapshot.pausedFromStage : snapshot.stage;
  return snapshot.arenaId === 'lab_flat' || phase === MatchStage.NotStarted ||
    phase === MatchStage.Preparation || phase === MatchStage.SelfCheck;
}

export function isPlayerInfantry(id: number): boolean {
  const slot = id % 100;
  return slot === 3 || slot === 4;
}

/** Only infantry selects a chassis/launcher, and the 1V1 rules fix both attributes. */
export function canChoosePerformance(
  snapshot: Phase,
  robotId: number,
  customOverride = false,
): boolean {
  return isPlayerInfantry(robotId) && snapshot.arenaId !== 'rmul2027_1v1' &&
    !customOverride && playerPracticeStage(snapshot) && !isMatchCountdown(snapshot) &&
    snapshot.stage !== MatchStage.Paused && snapshot.stage !== MatchStage.Settlement;
}

/** Sentry exchanges use its referee serial or commander channel, never the ordinary O/I/H keys. */
export function canOpenExchange(
  snapshot: MatchSnapshot,
  robot: MatchRobotSnapshot | undefined,
  mode: 'ammo' | 'hp',
): boolean {
  if (!robot?.isOnline || !robot.isAlive || robot.hasParticipated === false ||
      playerScreenMask(snapshot.stage, robot) ||
      isMatchCountdown(snapshot) || snapshot.stage === MatchStage.Paused ||
      snapshot.stage === MatchStage.Settlement) return false;
  if (snapshot.arenaId === 'rmul2027_1v1') return false;
  if (mode === 'hp' && snapshot.arenaId !== 'rmuc2027_7v7') return false;
  return isHeavyId(robot.robotId) || isPlayerInfantry(robot.robotId);
}

export function respawnPrice(snapshot: MatchSnapshot, robot: MatchRobotSnapshot): number {
  if (playerPracticeStage(snapshot)) return 0;
  return robot.buyRespawnCost ?? getImmediateRespawnCost2027(snapshot.elapsedSeconds, robot.level);
}

/** Only seated infantry can interact with the player-client rune control. */
export function canUseOperatorRune(snapshot: MatchSnapshot, robot: MatchRobotSnapshot | undefined): boolean {
  return snapshot.arenaId === 'rmuc2027_7v7' &&
    (snapshot.stage === MatchStage.NotStarted || snapshot.stage === MatchStage.InProgress) &&
    Boolean(robot?.isOnline && robot.isAlive && robot.hasParticipated !== false && isPlayerInfantry(robot.robotId) &&
      !playerScreenMask(snapshot.stage, robot));
}

export function canApplyPerformance(snapshot: MatchSnapshot, robot: MatchRobotSnapshot | undefined): boolean {
  return Boolean(robot?.isOnline && robot.isAlive && !playerScreenMask(snapshot.stage, robot) &&
    canChoosePerformance(snapshot, robot.robotId, isFullCustomPerformanceOverride(robot)));
}

/** Check the current seat again before forwarding an input from a possibly stale panel. */
export function canSendPlayerAction(
  snapshot: MatchSnapshot,
  robot: MatchRobotSnapshot | undefined,
  action: PlayerActionKind,
): boolean {
  if (!robot?.isOnline || isMatchCountdown(snapshot) || snapshot.stage === MatchStage.Settlement) return false;
  if (action === 'buy-respawn') return canBuyRespawn(snapshot, robot);
  if (action === 'confirm-respawn') return canConfirmRespawn(snapshot, robot);
  if (!robot.isAlive || playerScreenMask(snapshot.stage, robot)) return false;
  switch (action) {
    case 'toggle-chassis-priority':
    case 'toggle-weapon-priority':
      return canApplyPerformance(snapshot, robot);
    case 'buy-ammo': return canOpenExchange(snapshot, robot, 'ammo');
    case 'buy-hp':
    case 'remote-ammo': return canOpenExchange(snapshot, robot, 'hp');
    case 'trigger-power-rune': return canUseOperatorRune(snapshot, robot);
    case 'upright-robot': return true;
  }
}

/** RMUC §5.3.2 separates paid revival during the countdown and free revival after completion. */
export function canBuyRespawn(snapshot: MatchSnapshot, robot: MatchRobotSnapshot | undefined): boolean {
  if (!robot || snapshot.arenaId !== 'rmuc2027_7v7' || snapshot.stage === MatchStage.Paused ||
      isMatchCountdown(snapshot) || playerScreenMask(snapshot.stage, robot) !== 'respawn') return false;
  if (playerPracticeStage(snapshot)) return true;
  const gold = robot.team === 'red' ? snapshot.redGold : snapshot.blueGold;
  return snapshot.stage === MatchStage.InProgress && robot.hasParticipated !== false &&
    robot.respawnRemainingSeconds > 0 && robot.canBuyRespawn !== false && gold >= respawnPrice(snapshot, robot);
}

export function canConfirmRespawn(snapshot: MatchSnapshot, robot: MatchRobotSnapshot | undefined): boolean {
  if (!robot || snapshot.stage === MatchStage.Paused || isMatchCountdown(snapshot) ||
      playerScreenMask(snapshot.stage, robot) !== 'respawn') return false;
  if (playerPracticeStage(snapshot)) return true;
  return snapshot.arenaId === 'rmuc2027_7v7' && snapshot.stage === MatchStage.InProgress &&
    robot.hasParticipated !== false && robot.respawnRemainingSeconds === 0 && robot.canConfirmRespawn !== false;
}
