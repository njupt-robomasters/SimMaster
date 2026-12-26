import { RefereeBuffKind } from './RuleSet2027';
import {
  canActivateRobot,
  effectiveCoolingRate,
  emitRefereeEvent,
  getTeamState,
  isHeavyId,
  isRobotAlive,
  MATCH_STAGE,
  teamIndex,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { computeRemoteHealing, onRobotDeathState } from './refereeCombatAndEconomy';
import {
  isFortressShieldBuff,
  releaseFortressState,
  updateHealingRate,
} from './refereeTerritoriesAndFortress';

function awardAtRemaining(
  state: RefereeRuntimeState,
  prev: number,
  rem: number,
  threshold: number,
  amount: number,
): void {
  if (prev > threshold + 1e-8 && rem <= threshold + 1e-8) {
    state.red.gold += amount;
    state.blue.gold += amount;
    emitRefereeEvent(state, 'periodic_gold', `获得 ${amount} 金币`, 'info', 0);
  }
}

export function advancePeriodicGoldState(
  state: RefereeRuntimeState,
  prevRemaining: number,
  remaining: number,
): void {
  if (state.rules.arenaId === 'rmul2027_3v3') {
    awardAtRemaining(state, prevRemaining, remaining, 239, 200);
    awardAtRemaining(state, prevRemaining, remaining, 179, 200);
    awardAtRemaining(state, prevRemaining, remaining, 119, 300);
    awardAtRemaining(state, prevRemaining, remaining, 59, 300);
  } else if (state.rules.arenaId === 'rmuc2027_7v7') {
    for (const threshold of [359, 299, 239, 179, 119]) {
      awardAtRemaining(state, prevRemaining, remaining, threshold, 100);
    }
    awardAtRemaining(state, prevRemaining, remaining, 59, 300);
  }
}

export function awardDisadvantageCompensationState(state: RefereeRuntimeState): void {
  if (state.rules.arenaId !== 'rmul2027_3v3') return;
  const diff = Math.abs(state.red.control - state.blue.control);
  const thresholds = diff >= 400 ? 2 : diff >= 200 ? 1 : 0;
  const trailing = state.red.control < state.blue.control ? state.red : state.blue;
  while (trailing.compensationSteps < thresholds) {
    const deficit = trailing.compensationSteps === 0 ? 200 : 400;
    trailing.gold += 200;
    trailing.compensationSteps++;
    emitRefereeEvent(
      state,
      'comeback_bonus',
      `${trailing.team === 'red' ? '红方' : '蓝方'}胜利点落后 ${deficit} ，获得 200 金币`,
      'info',
      trailing.team === 'red' ? 1 : 2,
    );
  }
}

/** Advances per-robot cooldowns, card screen-block, offline decay, buff healing, 6s remote deliveries, and respawn timers. */
export function advanceRobotTimersState(state: RefereeRuntimeState, dt: number): void {
  for (const robot of state.robots.values()) {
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
        robot.hp = Math.max(0, robot.hp - offlineDmg);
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
      const rounding = state.rules.arenaId === 'rmuc2027_7v7' ? 0.5 : 0;
      const amount = Math.floor(robot.healingAccumulator + rounding + 1e-8);
      robot.healingAccumulator -= amount;
      robot.hp = Math.min(robot.maxHp, robot.hp + amount);
    } else {
      robot.healingAccumulator = 0;
    }

    if (robot.pendingAmmoDelay > 0) {
      robot.pendingAmmoDelay = Math.max(0, robot.pendingAmmoDelay - dt);
      if (robot.pendingAmmoDelay <= 1e-9) {
        const ammo = robot.pendingAmmo;
        if (isRobotAlive(robot)) {
          robot.ammoRemaining += ammo;
          const caliber = isHeavyId(robot.id) ? '42mm' : '17mm';
          emitRefereeEvent(
            state,
            'remote_ammo_effective',
            `${robot.id % 100}号机器人远程兑换 ${caliber} 弹丸已生效`,
            'success',
            robot.team === 'red' ? 1 : 2,
          );
          state.onSupplyDelivered?.(robot.id, ammo, 0);
        }
        robot.pendingAmmo = 0;
        robot.pendingAmmoDelay = 0;
      }
    }

    if (robot.pendingHealDelay > 0) {
      robot.pendingHealDelay = Math.max(0, robot.pendingHealDelay - dt);
      if (robot.pendingHealDelay <= 1e-9) {
        const before = robot.hp;
        const valid = robot.isOnline && isRobotAlive(robot);
        if (valid) {
          robot.hp = Math.min(robot.maxHp, robot.hp + computeRemoteHealing(state, robot));
        }
        robot.pendingHealDelay = 0;
        robot.pendingHealAmount = 0;
        robot.pendingHealCost = 0;
        const targetTeam: 1 | 2 = robot.team === 'red' ? 1 : 2;
        if (valid) {
          emitRefereeEvent(
            state,
            'remote_heal_effective',
            `${robot.id % 100}号机器人远程兑换 60% 血量已生效`,
            'success',
            targetTeam,
          );
          state.onSupplyDelivered?.(robot.id, 0, robot.hp - before);
        } else {
          emitRefereeEvent(
            state,
            'remote_heal_invalid',
            `${robot.id % 100}号机器人远程兑换 60% 血量无效`,
            'error',
            targetTeam,
          );
        }
      }
    }

    if (robot.isOnline && !robot.ejected && !isRobotAlive(robot) && robot.respawnRemaining > 0) {
      const accel =
        state.rules.arenaId === 'rmuc2027_7v7' &&
        (robot.atSupply || getTeamState(state, robot.team).baseHp < 4000)
          ? 4
          : 1;
      robot.respawnRemaining = Math.max(0, robot.respawnRemaining - dt * accel);
      if (robot.respawnRemaining < 1e-8) robot.respawnRemaining = 0;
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
