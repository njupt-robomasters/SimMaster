import {
  applyRobotAttributes, isSentryId, MATCH_STAGE,
  type RefereeRuntimeState, type RobotInternalState, type SentryState,
} from './refereeInternalTypes';
import { getRobotBaseAttributes2027 } from './RuleSet2027';
import { beginRespawnState, buyRespawnState } from './refereeRespawn';
import { buyAmmoState, buyRemoteHealthState } from './refereeSupply';
import { triggerPowerRuneState } from './refereePowerRune';

const NORMAL_SECONDS = 180;
const ENHANCED_SECONDS = 15;

export function currentSentryAttributes(state: RefereeRuntimeState, robot: RobotInternalState) {
  return robot.sentry?.semiAutomatic
    ? { maxHp: 200, chassisPowerWatts: 60, heatLimit: 100, coolingPerSecond: 10 }
    : getRobotBaseAttributes2027(state.rules.arenaId, robot.id);
}

export function initializeSentry(
  state: RefereeRuntimeState, robot: RobotInternalState, semiAutomatic: boolean,
): void {
  if (!isSentryId(robot.id) || state.rules.arenaId !== 'rmuc2027_7v7') return;
  robot.sentry = {
    semiAutomatic, posture: 3, enhanced: false, used: [0, 0, 0], enhancedUsed: [0, 0, 0],
    switchCooldown: 0, ammoPurchased: 0, remoteAmmoOrders: 0, remoteHealOrders: 0,
  };
  applyRobotAttributes(robot, currentSentryAttributes(state, robot), false);
}

export function configureSentryState(state: RefereeRuntimeState, robotId: number, semiAutomatic: boolean): void {
  const robot = state.robots.get(robotId);
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.Preparation ||
      !robot || !isSentryId(robotId) || robot.ejected) return;
  initializeSentry(state, robot, semiAutomatic);
  state.sequence++;
}

export function advanceSentryState(state: RefereeRuntimeState, seconds: number): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  for (const id of [7, 107]) {
    const sentry = state.robots.get(id)?.sentry;
    if (!sentry) continue;
    sentry.switchCooldown = Math.max(0, sentry.switchCooldown - seconds);
    const idx = sentry.posture - 1;
    sentry.used[idx] += seconds;
    if (!sentry.enhanced) continue;
    sentry.enhancedUsed[idx] = Math.min(ENHANCED_SECONDS, sentry.enhancedUsed[idx] + seconds);
    if (sentry.enhancedUsed[idx] >= ENHANCED_SECONDS - 1e-8) {
      sentry.enhancedUsed[idx] = ENHANCED_SECONDS;
      sentry.enhanced = false;
    }
  }
}

export function sentrySnapshot(sentry: SentryState, runeAvailable: boolean) {
  return {
    posture: sentry.posture,
    enhanced: sentry.enhanced,
    remaining: sentry.used.map(t => Math.max(0, NORMAL_SECONDS - t)),
    enhancedRemaining: sentry.enhancedUsed.map(t => Math.max(0, ENHANCED_SECONDS - t)),
    ammoPurchased: sentry.ammoPurchased,
    remoteAmmoOrders: sentry.remoteAmmoOrders,
    remoteHealOrders: sentry.remoteHealOrders,
    runeAvailable,
  };
}

function changePosture(robot: RobotInternalState, sentry: SentryState, request: number): boolean {
  const enhanced = request > 3;
  const posture = enhanced ? request - 3 : request;
  if (posture === sentry.posture && enhanced === sentry.enhanced) return true;
  if (request < 1 || request > 6 || sentry.switchCooldown > 1e-8 ||
      (enhanced && sentry.enhancedUsed[posture - 1] >= ENHANCED_SECONDS)) return false;
  sentry.posture = posture;
  sentry.enhanced = enhanced;
  sentry.switchCooldown = 5;
  if (posture === 1 && enhanced) {
    robot.heat = 0;
    robot.heatAtLock = 0;
    robot.heatLockActive = false;
  }
  return true;
}

/**
 * 0x0301/0x0120 (protocol table 1-33). Apply low bits first. A failure prevents
 * later operations, while earlier successful transactions stay committed.
 */
export function executeSentryCommandState(
  state: RefereeRuntimeState, robotId: number, command: number, commander = false,
): boolean {
  const robot = state.robots.get(robotId);
  const sentry = robot?.sentry;
  if (!sentry || !robot || !isSentryId(robotId) || !robot.isOnline || robot.ejected ||
      state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.InProgress ||
      !Number.isInteger(command) || command < 0 || command > 0x1ffffff) return false;
  const team = state[robot.team];
  const fee = commander && !sentry.semiAutomatic ? 50 : 0;
  const execute = (action: () => boolean): boolean => {
    if (team.gold < fee) return false;
    team.gold -= fee;
    if (action()) return true;
    team.gold += fee;
    return false;
  };

  // Protocol table 1-33: bit 0 is consent when the free read bar is complete. It can
  // accompany a bit 1 buyback request while the bar is still running.
  if ((command & 1) && robot.respawnRemaining === 0 && robot.hp === 0) {
    if (!execute(() => beginRespawnState(state, robotId))) return false;
  } else if ((command & 2) && robot.hp === 0) {
    if (!execute(() => buyRespawnState(state, robotId).accepted)) return false;
  }
  if (robot.hp === 0) return false;

  const amount = (command >>> 2) & 0x7ff;
  if (amount !== sentry.ammoPurchased) {
    if (amount < sentry.ammoPurchased || !execute(() =>
      buyAmmoState(state, robotId, { amount: amount - sentry.ammoPurchased }, true))) return false;
    sentry.ammoPurchased = amount;
  }

  const ammoOrders = (command >>> 13) & 15;
  if (ammoOrders !== sentry.remoteAmmoOrders) {
    if (ammoOrders !== sentry.remoteAmmoOrders + 1 || !execute(() =>
      buyAmmoState(state, robotId, { remote: true }, true))) return false;
    sentry.remoteAmmoOrders = ammoOrders;
  }
  const healOrders = (command >>> 17) & 15;
  if (healOrders !== sentry.remoteHealOrders) {
    if (healOrders !== sentry.remoteHealOrders + 1 || !execute(() =>
      buyRemoteHealthState(state, robotId, true).accepted)) return false;
    sentry.remoteHealOrders = healOrders;
  }

  const posture = (command >>> 21) & 7;
  if (posture && posture !== sentry.posture + (sentry.enhanced ? 3 : 0)) {
    if (!execute(() => changePosture(robot, sentry, posture))) return false;
    state.sequence++;
  }
  if ((command & (1 << 24)) && (commander || !triggerPowerRuneState(state, robotId, true))) return false;
  return true;
}
