import type { Vec3Tuple } from '@/contracts';
import {
  getZonesForArena,
  hasZoneKind,
  readRfidCards2027,
  RefereeBuffKind,
  RefereeBuffSource,
  ZoneKind,
  zoneContainsPoint,
  type ArenaZone2027,
} from './RuleSet2027';
import {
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
  isEnemyFortressBuff,
  updateFortressesState,
  updateHighGroundState,
  updateSupply,
  type ZoneFieldCallbacks,
} from './refereeTerritoriesAndFortress';

export function collectSentryAmmo(state: RefereeRuntimeState, robot: RobotInternalState): void {
  if (
    state.stage !== MATCH_STAGE.InProgress ||
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !isSentryId(robot.id) ||
    !robot.atSupply ||
    !robot.isOnline ||
    !isRobotAlive(robot)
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

export function terrainWindowOpen(first: ZoneKind, elapsed: number): boolean {
  if (first === ZoneKind.HighlandLow) return elapsed >= 0 && elapsed <= 5 + 1e-8;
  return (first === ZoneKind.RoadLow || first === ZoneKind.TunnelA || first === ZoneKind.TunnelB)
    && elapsed >= 0 && elapsed <= 3 + 1e-8;
}

function updateTerrain(
  state: RefereeRuntimeState,
  r: RobotInternalState,
  zones: readonly ArenaZone2027[],
  pos: Vec3Tuple,
  seven: boolean,
  callbacks: ZoneFieldCallbacks,
): void {
  const localX = r.team === 'red' ? pos.x : -pos.x;
  const localY = r.team === 'red' ? pos.y : -pos.y;
  let card: ArenaZone2027 | null = null;
  let side = 1;
  const signs = seven ? [1, -1] : [1];
  for (const sign of signs) {
    const found = zones.find(
      (z) => z.route !== 0 && zoneContainsPoint(z, localX * sign, localY * sign, pos.z),
    );
    if (found) {
      card = found;
      side = sign;
      break;
    }
  }
  if (card === null && r.rfidMask !== 0n) state.crossings.delete(r.id);
  const prev = state.lastCard.get(r.id);
  if (prev && prev.side === side && prev.card === card) return;
  state.lastCard.set(r.id, { side, card });
  if (!card) return;

  const existing = state.crossings.get(r.id);
  if (
    existing &&
    existing.route === card.route &&
    existing.side === side &&
    terrainWindowOpen(existing.first, state.fieldClockSeconds - existing.time)
  ) {
    if (card.kind === ZoneKind.TunnelMiddle) {
      existing.middle = true;
      return;
    }
    let source: string | null = null;
    if (
      existing.first === ZoneKind.RoadLow &&
      card.kind === ZoneKind.RoadHigh &&
      (state.roadCooldown.get(r.id) ?? 0) <= state.fieldClockSeconds + 1e-8
    ) {
      source = 'terrain.RoadCrossing';
    } else if (existing.first === ZoneKind.HighlandLow && card.kind === ZoneKind.HighGround) {
      source = 'terrain.HighGroundCrossing';
    } else if (
      (existing.first === ZoneKind.TunnelA && card.kind === ZoneKind.TunnelB) ||
      (existing.first === ZoneKind.TunnelB && card.kind === ZoneKind.TunnelA)
    ) {
      // Official 2027 rulebooks:
      // - RMUL 2027 3V3 §3.3.5.2 & Fig. 3-9: each half has ONLY 2 own-side tunnel RFID cards (no internal
      //   card under the 350mm lintel); detecting both within 3s without other cards grants 1.5x cooling (60s)
      //   with NO 25% defense leap variant, NO 50% double-crossing, and NO 300 XP.
      // - RMUC 2027 7V7 §5.6.4.5 Table 5-27: each tunnel has 3 cards (end / middle / end); skipping the
      //   middle card (jumping over) grants 25% defense (30s) while passing through middle grants 1.5x cooling (120s).
      source = existing.middle || !seven ? 'terrain.TunnelPassage' : 'terrain.TunnelCrossing';
    }

    if (source !== null) {
      const duration =
        source === 'terrain.RoadCrossing'
          ? 5
          : source === 'terrain.TunnelPassage'
            ? seven
              ? 120
              : 60
            : 30;
      let otherMax = 0;
      for (const b of r.buffs) {
        if (
          b.source !== source &&
          (b.source === 'terrain.RoadCrossing' ||
            b.source === 'terrain.HighGroundCrossing' ||
            b.source === 'terrain.TunnelPassage' ||
            b.source === 'terrain.TunnelCrossing')
        ) {
          otherMax = Math.max(otherMax, b.remainingSeconds);
        }
      }
      if (source === 'terrain.RoadCrossing') {
        state.roadCooldown.set(r.id, state.fieldClockSeconds + 15);
      }
      if (source === 'terrain.TunnelPassage') {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.CoolingMultiplier,
          value: 1.5,
          remainingSeconds: duration,
          source,
          sourceCode: RefereeBuffSource.TerrainLeap,
          isSustainedActive: false,
        });
      } else {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.25,
          remainingSeconds: duration,
          source,
          sourceCode: RefereeBuffSource.TerrainLeap,
          isSustainedActive: false,
        });
      }
      if (seven && otherMax > 0) {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.5,
          remainingSeconds: Math.max(duration, otherMax),
          source: 'terrain.DoubleCrossing',
          sourceCode: RefereeBuffSource.TerrainLeap,
          isSustainedActive: false,
        });
      }
      const category =
        source === 'terrain.TunnelPassage' || source === 'terrain.TunnelCrossing'
          ? 'terrain.Tunnel'
          : source;
      const awardKey = `${r.id}:${category}`;
      if (seven && !state.terrainAwards.has(awardKey)) {
        state.terrainAwards.add(awardKey);
        callbacks.addExperience(r, 300);
        const terrainLabelZh =
          source === 'terrain.RoadCrossing'
            ? '跨越公路'
            : source === 'terrain.HighGroundCrossing'
              ? '跨越高地'
              : source === 'terrain.TunnelPassage'
                ? '穿越隧道'
                : '跨越隧道';
        emitRefereeEvent(
          state,
          'terrain_leap_first',
          `[#${r.id}] 首次${terrainLabelZh}成功，获得 300 经验`,
          'success',
          r.team === 'red' ? 1 : 2,
        );
      }
    }
  }

  if (
    card.kind === ZoneKind.RoadLow ||
    card.kind === ZoneKind.HighlandLow ||
    card.kind === ZoneKind.TunnelA ||
    card.kind === ZoneKind.TunnelB
  ) {
    state.crossings.set(r.id, {
      side,
      route: card.route,
      first: card.kind,
      time: state.fieldClockSeconds,
      middle: false,
    });
  } else {
    state.crossings.delete(r.id);
  }
}

export function updateFieldState(
  state: RefereeRuntimeState,
  positions: ReadonlyMap<number, Vec3Tuple>,
  callbacks: ZoneFieldCallbacks,
): void {
  if (state.stage === MATCH_STAGE.Paused) return;
  for (const zone of state.controlZones) {
    zone.redActive = false;
    zone.blueActive = false;
  }
  const zones = getZonesForArena(state.rules.arenaId);
  const seven = state.rules.arenaId === 'rmuc2027_7v7';

  for (const r of state.robots.values()) {
    for (const buff of r.buffs) {
      if (buff.isSustainedActive) buff.isSustainedActive = false;
    }
    r.atSupply = false;
    r.canBuyHere = false;
    r.rfidMask = 0n;

    const pos = positions.get(r.id);
    if (!r.isOnline || !pos) {
      state.crossings.delete(r.id);
      state.lastCard.delete(r.id);
      continue;
    }

    const isRed = r.team === 'red';
    const localX = isRed ? pos.x : -pos.x;
    const localY = isRed ? pos.y : -pos.y;
    r.rfidMask = readRfidCards2027(state.rules.arenaId, localX, localY, isRed, pos.z);
    r.atSupply = (r.rfidMask & 1n) !== 0n;

    if (!isRobotAlive(r)) continue;
    updateSupply(state, r, callbacks);
    if (r.weaknessRemaining > 0) continue;

    collectSentryAmmo(state, r);
    if (seven && (r.rfidMask & (1n << 10n)) !== 0n) {
      callbacks.addBuff(r.id, {
        kind: RefereeBuffKind.Defense,
        value: 0.5,
        remainingSeconds: 2.0,
        source: 'terrain.SniperPoint',
        sourceCode: RefereeBuffSource.Highland,
        isSustainedActive: true,
      });
      const key = `${r.id}:terrain.SniperPoint`;
      if (!state.terrainAwards.has(key)) {
        state.terrainAwards.add(key);
        callbacks.addExperience(r, 300);
        emitRefereeEvent(
          state,
          'terrain_leap_first',
          `[#${r.id}] 首次占领制高点，获得 300 经验`,
          'success',
          r.team === 'red' ? 1 : 2,
        );
      }
    }

    if (state.rules.arenaId !== 'rmul2027_1v1' && state.rules.arenaId !== 'lab_flat') {
      updateTerrain(state, r, zones, pos, seven, callbacks);
    }

    for (const z of state.controlZones) {
      const sign = 1 - z.id * 2;
      const inZone =
        z.id === 2
          ? Math.abs(pos.x) <= 1.5 && Math.abs(pos.y) <= 1.5
          : hasZoneKind(zones, ZoneKind.Control, pos.x * sign, pos.y * sign, pos.z);
      if (!inZone) continue;
      if (isRed) z.redActive = true;
      else z.blueActive = true;
      if (z.id !== 2) {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.25,
          remainingSeconds: 2.0,
          source: 'refereeModels.HighGround',
          sourceCode: RefereeBuffSource.Highland,
          isSustainedActive: true,
        });
      }
    }
  }

  if (seven) {
    updateHighGroundState(state, callbacks);
    updateFortressesState(state, callbacks);
  }
}

export function advanceControlZonesState(state: RefereeRuntimeState, dt: number): void {
  for (const z of state.controlZones) {
    if (z.owner !== null) {
      const opp = getTeamState(state, oppositeTeam(z.owner));
      opp.control = Math.max(0, opp.control - dt);
      if (opp.control < 1e-8) opp.control = 0;
    }
    const red = z.redActive;
    const blue = z.blueActive;
    if (red && blue) continue;
    if (red && z.blueProgress === 0) z.redProgress = Math.min(5, z.redProgress + dt);
    else if (red && z.blueProgress > 0) z.blueProgress = Math.max(0, z.blueProgress - dt);
    else if (blue && z.redProgress === 0) z.blueProgress = Math.min(5, z.blueProgress + dt);
    else if (blue && z.redProgress > 0) z.redProgress = Math.max(0, z.redProgress - dt);
    else if (z.redProgress > 0 || z.blueProgress > 0) {
      z.redProgress = Math.max(0, z.redProgress - dt);
      z.blueProgress = Math.max(0, z.blueProgress - dt);
    }
    if (z.redProgress < 1e-6) z.redProgress = 0;
    if (z.blueProgress < 1e-6) z.blueProgress = 0;
    const prevOwner = z.owner;
    if (z.redProgress >= 5 - 1e-8) z.owner = 'red';
    else if (z.blueProgress >= 5 - 1e-8) z.owner = 'blue';
    else if (z.redProgress === 0 && z.blueProgress === 0) z.owner = null;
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
