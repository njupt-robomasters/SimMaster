import {
  getRemoteHealthCost2027,
  HERO_42MM_SUPPLY_STEP,
  HERO_42MM_UNIT_COST,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
  REMOTE_42MM_AMMO_AMOUNT,
  REMOTE_AMMO_AMOUNT,
  REMOTE_AMMO_COST,
  REMOTE_DELAY_SECONDS,
  SUPPLY_AMMO_STEP,
} from './RuleSet2027';
import {
  canActivateRobot,
  emitRefereeEvent,
  getLogisticsLambdaForTeam,
  getTeamState,
  isHeavyId,
  isInfantryId,
  isOutOfCombat,
  isPracticeStage,
  isRobotAlive,
  isSentryId,
  MATCH_STAGE,
  oppositeTeam,
  teamIndex,
  type FieldRewardCallbacks,
  type RefereeActionResult,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';

import { tryInstallLauncher } from './refereeHeavyLauncher';

export function friendlyOutpost(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
): 'red' | 'blue' | null {
  for (const t of state.territories) {
    if (
      t.kind === RefereeTerritoryKind.Outpost &&
      t.temporaryOwner === null &&
      t.fullOwner === robot.team &&
      (robot.activeZoneMask & (1 << (8 + teamIndex(t.team)))) !== 0
    ) {
      return t.team;
    }
  }
  return null;
}

export function computeHealingRate(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
): number {
  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const rate = state.matchElapsed >= 240 - 1e-8 && isOutOfCombat(state, robot) ? 0.25 : 0.1;
    return robot.maxHp * rate * getLogisticsLambdaForTeam(state, robot.team);
  }
  const deficit =
    getTeamState(state, oppositeTeam(robot.team)).control - getTeamState(state, robot.team).control;
  return robot.maxHp * (deficit >= 400 ? 0.5 : deficit >= 200 ? 0.33 : 0.25);
}

export function updateHealingRate(state: RefereeRuntimeState, robot: RobotInternalState): void {
  for (const buff of robot.buffs) {
    if (
      buff.kind !== RefereeBuffKind.Healing ||
      (buff.sourceCode !== RefereeBuffSource.Supply &&
        buff.sourceCode !== RefereeBuffSource.OutpostTerritory)
    ) {
      continue;
    }
    buff.value =
      computeHealingRate(state, robot) *
      (buff.sourceCode === RefereeBuffSource.OutpostTerritory ? 0.5 : 1);
  }
}

function activeHomeBase(state: RefereeRuntimeState, robot: RobotInternalState): boolean {
  return state.rules.arenaId === 'rmuc2027_7v7' &&
    (robot.activeZoneMask & (1 << (2 + teamIndex(robot.team)))) !== 0;
}

export function canBuyAtZone(state: RefereeRuntimeState, robot: RobotInternalState): boolean {
  return canActivateRobot(robot) && (robot.atSupply || activeHomeBase(state, robot) ||
    friendlyOutpost(state, robot) !== null ||
    (state.rules.arenaId === 'rmuc2027_7v7' && (robot.activeZoneMask & (1 << 10)) !== 0));
}

export function updateSupply(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  callbacks: FieldRewardCallbacks,
): void {
  const seven = state.rules.arenaId === 'rmuc2027_7v7';
  const atBase = activeHomeBase(state, robot);
  const post = friendlyOutpost(state, robot);

  if (robot.weaknessRemaining > 0) {
    if (!robot.atSupply && !atBase && post === null) return;
    robot.weaknessRemaining = 0;
    robot.weaknessTotal = 0;
    if (!seven || robot.invulnerableFromReadBarRespawn) {
      const minimum = seven ? 10 : 0;
      robot.invulnerableRemaining = Math.min(
        robot.invulnerableRemaining,
        Math.max(0, minimum - robot.invulnerableElapsed),
      );
      if (robot.invulnerableRemaining <= 1e-8) {
        robot.invulnerableRemaining = 0;
        robot.invulnerableTotal = 0;
        robot.invulnerableFromReadBarRespawn = false;
      } else {
        robot.invulnerableTotal = minimum;
      }
    }
  }

  tryInstallLauncher(state, robot);
  robot.canBuyHere = canBuyAtZone(state, robot);

  if (atBase) {
    callbacks.addBuff(robot.id, {
      kind: RefereeBuffKind.Defense,
      value: 0.5,
      remainingSeconds: 2.0,
      source: 'renderOptionsSchema.Base',
      sourceCode: RefereeBuffSource.BaseTerritory,
      isSustainedActive: true,
    });
  }
  if (robot.atSupply) {
    callbacks.addBuff(robot.id, {
      kind: RefereeBuffKind.Healing,
      value: computeHealingRate(state, robot),
      remainingSeconds: 2.0,
      source: 'refereeModels.SupplyZone',
      sourceCode: RefereeBuffSource.Supply,
      isSustainedActive: true,
    });
  }
  if (post !== null) {
    callbacks.addBuff(robot.id, {
      kind: RefereeBuffKind.Healing,
      value: computeHealingRate(state, robot) / 2,
      remainingSeconds: 2.0,
      source: 'terrain.OutpostPoint',
      sourceCode: RefereeBuffSource.OutpostTerritory,
      isSustainedActive: true,
      outpostSide: post,
    });
  }
}

export function computeRemoteHealing(state: RefereeRuntimeState, robot: RobotInternalState): number {
  return Math.round(robot.maxHp * 0.6 * getLogisticsLambdaForTeam(state, robot.team));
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
  sentryOrder = false,
): boolean {
  const robot = state.robots.get(robotId);
  const heavy = isHeavyId(robotId);
  if (
    !robot ||
    !state.rules.allowsRespawn ||
    !isRobotAlive(robot) ||
    !robot.isOnline ||
    (!isInfantryId(robotId) && !heavy &&
      !(sentryOrder && isSentryId(robotId) && state.rules.arenaId === 'rmuc2027_7v7')) ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Countdown5s ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return false;
  }

  const practice = isPracticeStage(state);
  const remote = options.remote ?? false;
  const step = heavy ? HERO_42MM_SUPPLY_STEP : SUPPLY_AMMO_STEP;
  const remoteAmount = heavy ? REMOTE_42MM_AMMO_AMOUNT : REMOTE_AMMO_AMOUNT;
  const unitCost = heavy ? HERO_42MM_UNIT_COST : 1;
  const quota = heavy ? state.rules.teamAmmo42Quota : state.rules.teamAmmoQuota;
  const purchased = heavy ? 'ammo42Purchased' : 'ammoPurchased';
  const amount =
    options.amount && options.amount !== 0
      ? options.amount
      : remote
        ? remoteAmount
        : step;

  if (remote && amount !== remoteAmount) return false;
  if (amount <= 0 || !Number.isInteger(amount) || amount % step !== 0) return false;

  const cost = remote ? REMOTE_AMMO_COST : amount * unitCost;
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
  if (!practice && (team.gold < cost || team[purchased] + amount > quota)) {
    return false;
  }

  const actualCost = practice ? 0 : cost;
  const slot = robot.id % 100;
  const caliber = heavy ? '42mm' : '17mm';
  const targetTeam: 1 | 2 = robot.team === 'red' ? 1 : 2;
  if (!practice) {
    team.gold -= cost;
    team[purchased] += amount;
  }
  if (remote) {
    robot.pendingAmmo += amount;
    robot.pendingAmmoDelay = REMOTE_DELAY_SECONDS;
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
  sentryOrder = false,
): RefereeActionResult {
  const robot = state.robots.get(robotId);
  if (
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !robot ||
    !isRobotAlive(robot) ||
    (!isInfantryId(robotId) && !isHeavyId(robotId) && !(sentryOrder && isSentryId(robotId))) ||
    !robot.isOnline ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Countdown5s ||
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
  robot.pendingHealDelay = REMOTE_DELAY_SECONDS;
  const healPct = Math.round(60 * getLogisticsLambdaForTeam(state, robot.team));
  emitRefereeEvent(
    state,
    'remote_heal_start',
    `${robot.id % 100}号机器人远程兑换 ${healPct}% 血量，消耗${actualCost}金币`,
    'info',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return { accepted: true, reason: '', amount: robot.pendingHealAmount, delaySeconds: REMOTE_DELAY_SECONDS };
}

function reportInvalidHealing(state: RefereeRuntimeState, robot: RobotInternalState): void {
  const healPct = Math.round(60 * getLogisticsLambdaForTeam(state, robot.team));
  emitRefereeEvent(
    state,
    'remote_heal_invalid',
    `${robot.id % 100}号机器人远程兑换 ${healPct}% 血量无效`,
    'error',
    robot.team === 'red' ? 1 : 2,
  );
}

export function clearPendingSupplies(robot: RobotInternalState): void {
  robot.pendingAmmo = 0;
  robot.pendingHealAmount = 0;
  robot.pendingHealCost = 0;
  robot.pendingAmmoDelay = 0;
  robot.pendingHealDelay = 0;
}

/** Death and ejection cancel both queues. Only a failed health delivery is announced. */
export function cancelPendingSupplies(state: RefereeRuntimeState, robot: RobotInternalState): void {
  if (robot.pendingHealDelay > 0) reportInvalidHealing(state, robot);
  clearPendingSupplies(robot);
}

export function advanceDeliveries(state: RefereeRuntimeState, robot: RobotInternalState, dt: number): void {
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
        const healPct = Math.round(60 * getLogisticsLambdaForTeam(state, robot.team));
        emitRefereeEvent(
          state,
          'remote_heal_effective',
          `${robot.id % 100}号机器人远程兑换 ${healPct}% 血量已生效`,
          'success',
          targetTeam,
        );
        state.onSupplyDelivered?.(robot.id, 0, robot.hp - before);
      } else {
        reportInvalidHealing(state, robot);
      }
    }
  }
}
