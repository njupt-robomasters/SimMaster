import type { Vec3Tuple } from '@/contracts';
import { advanceZoneProgress } from './fieldProgress';
import { readFieldCards2027 } from './arenaGeometry2027';
import { isReservedAerialSeat, RefereeBuffKind, RefereeBuffSource } from './RuleSet2027';
import {
  canActivateRobot,
  emitRefereeEvent,
  getTeamState,
  isRobotAlive,
  isSentryId,
  MATCH_STAGE,
  oppositeTeam,
  stopOutpostRotationState,
  teamIndex,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import {
  getActiveZoneMask,
  isEnemyFortressBuff,
  updateFortressesState,
  updateHighGroundState,
  updateSupply,
  type ZoneFieldCallbacks,
} from './refereeTerritoriesAndFortress';
import { grantTerrainExperience, updateTerrain } from './refereeTerrainCrossings';
import {
  clearRobotActivations,
  detectedZones,
  expireZones,
  observeZones,
  removeContinuousEffects,
} from './refereeZoneActivations';

export { clearRobotActivations };

export function collectSentryAmmo(state: RefereeRuntimeState, robot: RobotInternalState): void {
  if (
    state.stage !== MATCH_STAGE.InProgress ||
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !isSentryId(robot.id) ||
    !robot.atSupply ||
    !canActivateRobot(robot)
  ) {
    return;
  }
  const minutes = Math.floor((state.matchElapsed + 1e-8) / 60);
  const amount = (minutes - robot.sentryMinutesCollected) * 100;
  if (amount <= 0) return;
  robot.sentryMinutesCollected = minutes;
  robot.ammoRemaining += amount;
  // Team-private event only (targetTeam = 1 for red, 2 for blue) — never leak to opponent!
  emitRefereeEvent(
    state,
    'sentry_ammo',
    `${robot.id % 100}号机器人已获得 17mm 弹丸补给 ${amount} 发`,
    'info',
    robot.team === 'red' ? 1 : 2,
  );
  state.onSupplyDelivered?.(robot.id, amount, 0);
}

function applyZoneEffects(
  state: RefereeRuntimeState,
  r: RobotInternalState,
  callbacks: ZoneFieldCallbacks,
): void {
  removeContinuousEffects(r);
  updateSupply(state, r, callbacks);
  if (r.weaknessRemaining > 0) {
    clearRobotActivations(r);
    return;
  }
  collectSentryAmmo(state, r);
  if (state.rules.arenaId !== 'rmuc2027_7v7' || !(r.activeZoneMask & (1 << 10))) return;
  callbacks.addBuff(r.id, {
    kind: RefereeBuffKind.Defense,
    value: 0.5,
    remainingSeconds: 2,
    source: 'terrain.SniperPoint',
    sourceCode: RefereeBuffSource.Highland,
    isSustainedActive: true,
  });
  grantTerrainExperience(state, r, callbacks, 'terrain.SniperPoint', '占领制高点');
}

function updateControlZoneActivations(
  state: RefereeRuntimeState,
  callbacks: ZoneFieldCallbacks,
): void {
  for (const zone of state.controlZones) {
    zone.redActive = false;
    zone.blueActive = false;
    const zoneBit = 1 << (11 + zone.id);
    for (const r of state.robots.values()) {
      if (!canActivateRobot(r) || !(r.activeZoneMask & zoneBit)) continue;
      if (r.team === 'red') zone.redActive = true;
      else zone.blueActive = true;
      if (zone.id !== 2) {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.25,
          remainingSeconds: 2,
          source: 'refereeModels.HighGround',
          sourceCode: RefereeBuffSource.Highland,
          isSustainedActive: true,
        });
      }
    }
  }
}

export function refreshOccupants(state: RefereeRuntimeState, callbacks: ZoneFieldCallbacks): void {
  if (state.rules.arenaId === 'rmuc2027_7v7') {
    updateHighGroundState(state, callbacks);
    updateFortressesState(state, callbacks);
  } else if (state.rules.arenaId === 'rmul2027_3v3') {
    updateControlZoneActivations(state, callbacks);
  }
}

export function updateFieldState(
  state: RefereeRuntimeState,
  positions: ReadonlyMap<number, Vec3Tuple>,
  callbacks: ZoneFieldCallbacks,
): void {
  if (state.stage === MATCH_STAGE.Paused || state.stage === MATCH_STAGE.Settlement) return;
  for (const r of state.robots.values()) {
    const pos = r.isOnline ? positions.get(r.id) : undefined;
    const isRed = r.team === 'red';
    const sign = isRed ? 1 : -1;
    const reading = pos
      ? readFieldCards2027(state.rules.arenaId, pos.x * sign, pos.y * sign, isRed, pos.z)
      : null;
    r.rfidMask = reading?.mask ?? 0n;
    observeZones(r, state.fieldClockSeconds, getActiveZoneMask(state, r));
    if (r.isOnline && isRobotAlive(r)) applyZoneEffects(state, r, callbacks);
    if (!reading || !canActivateRobot(r) || isReservedAerialSeat(r.id)) {
      state.crossings.delete(r.id);
      state.lastCard.delete(r.id);
    } else {
      updateTerrain(state, r, reading, callbacks);
    }
  }
  refreshOccupants(state, callbacks);
}

/** Called at the end of a referee substep, even when no new position was received. */
export function expireFieldActivations(state: RefereeRuntimeState, callbacks: ZoneFieldCallbacks): void {
  let changed = false;
  for (const r of state.robots.values()) {
    if (!r.isOnline || !isRobotAlive(r)) continue;
    // A respawn can complete while a supply card is still in the reader.
    const newDetection = (detectedZones(r) & ~r.activeZoneMask) !== 0;
    if (!expireZones(r, state.fieldClockSeconds) && !newDetection) continue;
    if (newDetection) observeZones(r, state.fieldClockSeconds, getActiveZoneMask(state, r));
    applyZoneEffects(state, r, callbacks);
    changed = true;
  }
  if (changed) refreshOccupants(state, callbacks);
}

export function advanceControlZonesState(state: RefereeRuntimeState, dt: number): void {
  for (const z of state.controlZones) {
    if (z.owner !== null) {
      const opp = getTeamState(state, oppositeTeam(z.owner));
      opp.control = Math.max(0, opp.control - dt);
      if (opp.control < 1e-8) opp.control = 0;
    }
    const prevOwner = z.owner;
    advanceZoneProgress(z, dt);
    if (z.owner !== null && z.owner !== prevOwner) {
      const zoneName =
        z.id === 0 ? '红方高地控制区' : z.id === 1 ? '蓝方高地控制区' : '中央控制区';
      const ownerZh = z.owner === 'red' ? '红方' : '蓝方';
      emitRefereeEvent(state, 'control_zone_captured', `${ownerZh}已占领${zoneName}`, 'info', 0);
    }
  }
}

export function advanceFieldState(state: RefereeRuntimeState, dt: number): void {
  advanceControlZonesState(state, dt);
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  if (state.red.dartWindowSeconds !== null) {
    state.red.dartWindowSeconds = Math.max(0, state.red.dartWindowSeconds - dt);
  }
  if (state.blue.dartWindowSeconds !== null) {
    state.blue.dartWindowSeconds = Math.max(0, state.blue.dartWindowSeconds - dt);
  }

  for (let i = 0; i < 2; i++) {
    if ((state.openBaseMask & (1 << i)) !== 0) continue;
    state.enemyVisit[i] = 0;
    for (const robot of state.robots.values()) {
      if (teamIndex(robot.team) === i) continue;
      const holdingEnemyFortress =
        isRobotAlive(robot) &&
        robot.buffs.some((b) => isEnemyFortressBuff(b) && b.isSustainedActive);
      if (holdingEnemyFortress) {
        robot.captureSeconds += dt;
        robot.captureHoldSeconds = 3.0;
      } else if (robot.captureSeconds > 0) {
        robot.captureHoldSeconds -= dt;
        if (robot.captureHoldSeconds <= 1e-8) {
          robot.captureSeconds = 0;
          robot.captureHoldSeconds = 0;
        }
      }
      state.enemyVisit[i] = Math.max(state.enemyVisit[i], robot.captureSeconds);
    }

    if (state.enemyVisit[i] >= 10 - 1e-8) {
      state.enemyVisit[i] = 10;
      state.openBaseMask |= 1 << i;
      stopOutpostRotationState(state, i === 0 ? 'blue' : 'red');
      const defenderZh = i === 0 ? '红方' : '蓝方';
      const capturerZh = i === 0 ? '蓝方' : '红方';
      emitRefereeEvent(
        state,
        'fortress_captured',
        `${defenderZh}堡垒区已被${capturerZh}占领完成，基地护甲展开`,
        'warn',
        0,
      );
      for (const robot of state.robots.values()) {
        if (teamIndex(robot.team) === i) continue;
        robot.buffs = robot.buffs.filter((b) => !isEnemyFortressBuff(b));
        robot.captureSeconds = 0;
        robot.captureHoldSeconds = 0;
      }
    }
  }
}
