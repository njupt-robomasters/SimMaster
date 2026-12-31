import { RefereeBuffKind } from './RuleSet2027';
import {
  canActivateRobot,
  effectiveCoolingRate,
  getTeamState,
  isRobotAlive,
  MATCH_STAGE,
  teamIndex,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { beginRespawnState, onRobotDeathState } from './refereeRespawn';
import { recordRobotDamageSource } from './refereeDamageAccounting';
import { advanceHeavyShield } from './refereeHeavyLauncher';
import { advanceDeliveries, updateHealingRate } from './refereeSupply';
import {
  isFortressShieldBuff,
  releaseFortressState,
} from './refereeTerritoriesAndFortress';

/** Advances per-robot cooldowns, card screen-block, offline decay, buff healing, 6s remote deliveries, and respawn timers. */
export function advanceRobotTimersState(state: RefereeRuntimeState, dt: number): void {
  for (const robot of state.robots.values()) {
    const aliveAtStart = isRobotAlive(robot);
    if (state.stage === MATCH_STAGE.InProgress) advanceHeavyShield(robot, dt);
    if (robot.chassisCutSeconds > 0) {
      robot.chassisCutSeconds = Math.max(0, robot.chassisCutSeconds - dt);
      if (robot.chassisCutSeconds < 1e-8) robot.chassisCutSeconds = 0;
    }
    if (robot.overpowerRemainingSeconds > 0) {
      robot.overpowerRemainingSeconds = Math.max(0, robot.overpowerRemainingSeconds - dt);
      if (robot.overpowerRemainingSeconds < 1e-8) robot.overpowerRemainingSeconds = 0;
    }
    if (robot.yellowWindowSeconds > 0) {
      robot.yellowWindowSeconds = Math.max(0, robot.yellowWindowSeconds - dt);
      if (robot.yellowWindowSeconds < 1e-8) robot.yellowWindowSeconds = 0;
    }
    if (robot.screenBlockSeconds > 0) {
      robot.screenBlockSeconds = Math.max(0, robot.screenBlockSeconds - dt);
      if (robot.screenBlockSeconds < 1e-8) {
        robot.screenBlockSeconds = 0;
        robot.penaltyPercent = 0;
        robot.penaltyOffenderId = 0;
      }
    }
    if (robot.fireLockRemaining > 0) {
      robot.fireLockRemaining -= dt;
      if (robot.fireLockRemaining < 1e-8) {
        robot.fireLockRemaining = 0;
        robot.fireLockTotal = 0;
      }
    }
    if (robot.invulnerableRemaining > 0) {
      robot.invulnerableElapsed += dt;
      robot.invulnerableRemaining = Math.max(0, robot.invulnerableRemaining - dt);
      if (robot.invulnerableRemaining <= 1e-8) {
        robot.invulnerableRemaining = 0;
        robot.invulnerableTotal = 0;
        if (robot.weaknessRemaining <= 0) robot.invulnerableFromReadBarRespawn = false;
      }
    }
    if (robot.weaknessRemaining > 0 && !robot.invulnerableFromReadBarRespawn) {
      robot.weaknessRemaining = Math.max(0, robot.weaknessRemaining - dt);
      if (robot.weaknessRemaining <= 1e-8) {
        robot.weaknessRemaining = 0;
        robot.weaknessTotal = 0;
      }
    }
    robot.respawnPowerBoostRemaining = Math.max(0, robot.respawnPowerBoostRemaining - dt);

    if (
      state.stage === MATCH_STAGE.InProgress &&
      robot.participated &&
      !robot.isOnline &&
      isRobotAlive(robot)
    ) {
      robot.offlineDamageAccumulator += dt * robot.maxHp * 0.05;
      const offlineDmg = Math.floor(robot.offlineDamageAccumulator + 1e-8);
      if (offlineDmg > 0) {
        robot.offlineDamageAccumulator -= offlineDmg;
        const damage = Math.min(robot.hp, offlineDmg);
        robot.hp -= damage;
        recordRobotDamageSource(state, robot, 'offline', damage);
        if (!isRobotAlive(robot)) onRobotDeathState(state, robot, null);
      }
    } else if (state.stage === MATCH_STAGE.InProgress && robot.isOnline && isRobotAlive(robot) &&
        robot.offlineModules > 0) {
      robot.moduleTimer += dt;
      if (robot.moduleTimer >= 0.5 - 1e-8) {
        robot.moduleTimer = Math.max(0, robot.moduleTimer - 0.5);
        const damage = Math.min(robot.hp, 4 * robot.offlineModules);
        robot.hp -= damage;
        recordRobotDamageSource(state, robot, 'moduleOffline', damage);
        if (!isRobotAlive(robot)) onRobotDeathState(state, robot, null);
      }
    }

    let healing = 0;
    for (let i = robot.buffs.length - 1; i >= 0; i--) {
      const buff = robot.buffs[i];
      if (buff.kind === RefereeBuffKind.Healing) {
        const interval = buff.isSustainedActive ? dt : Math.min(dt, buff.remainingSeconds);
        healing = Math.max(healing, buff.value * interval);
      }
      if (buff.isSustainedActive) continue;
      buff.remainingSeconds -= dt;
      if (buff.remainingSeconds <= 1e-8) {
        robot.buffs.splice(i, 1);
      }
    }

    if (
      state.fortressOwner[teamIndex(robot.team)] === robot.id &&
      !robot.buffs.some((b) => isFortressShieldBuff(b))
    ) {
      releaseFortressState(state, robot);
    }

    updateHealingRate(state, robot);
    if (canActivateRobot(robot) && healing > 0 && robot.hp < robot.maxHp) {
      robot.healingAccumulator += healing;
      const amount = Math.floor(robot.healingAccumulator + 0.5 + 1e-8);
      robot.healingAccumulator -= amount;
      robot.hp = Math.min(robot.maxHp, robot.hp + amount);
    } else {
      robot.healingAccumulator = 0;
    }

    advanceDeliveries(state, robot, dt);

    if (!aliveAtStart && robot.isOnline && !robot.ejected && robot.respawnTotal > 0) {
      const accel =
        state.rules.arenaId === 'rmuc2027_7v7' &&
        (robot.atSupply || getTeamState(state, robot.team).baseHp < 4000)
          ? 4
          : 1;
      robot.respawnRemaining = Math.max(0, robot.respawnRemaining - dt * accel);
      if (robot.respawnRemaining < 1e-8) {
        robot.respawnRemaining = 0;
        if (state.rules.arenaId === 'rmul2027_3v3') beginRespawnState(state, robot.id);
      }
    }
  }
}

/** Official 10 Hz launcher barrel cooling & heat-lock release. */
export function advanceHeatState(state: RefereeRuntimeState, dt: number): void {
  state.heatAccumulator += dt;
  const ticks = Math.floor((state.heatAccumulator + 1e-9) * 10);
  if (ticks < 1) return;
  state.heatAccumulator -= ticks / 10;
  for (const robot of state.robots.values()) {
    if (robot.heat <= 0 && !robot.heatLockActive) continue;
    const cooling = effectiveCoolingRate(robot);
    robot.heat = Math.max(0, robot.heat - (ticks * cooling) / 10);
    if (!robot.heatLockActive || robot.heat > 1e-9) continue;
    robot.heat = 0;
    robot.heatLockActive = false;
    robot.heatAtLock = 0;
  }
}
