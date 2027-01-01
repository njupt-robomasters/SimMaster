import type { RobotMatchStatusMsg, TerrainSyncState } from '@/net/ProtoCodec';
import { getZonesForArena, RefereeBuffSource, ZoneKind, type ArenaZone2027 } from './RuleSet2027';
import { teamIndex, type RefereeRuntimeState, type RobotInternalState } from './refereeInternalTypes';
import { terrainWindowOpen } from './refereeTerrainCrossings';
import { captureZoneGrace, hydrateZones } from './refereeZoneActivations';

// Stable wire IDs. Several distinct terrain and fortress effects share a sourceCode.
const BUFF_SOURCES: readonly string[] = [
  '', 'terrain.RoadCrossing', 'terrain.HighGroundCrossing', 'terrain.TunnelPassage',
  'terrain.TunnelCrossing', 'terrain.DoubleCrossing', 'terrain.SniperPoint',
  'terrain.CentralHighGround', 'refereeModels.HighGround', 'renderOptionsSchema.Base',
  'refereeModels.SupplyZone', 'terrain.OutpostPoint', 'refereeModels.Fortress',
  'terrain.EnemyFortress', 'PowerRune',
];

export function buffSourceId(source: string): number | undefined {
  const id = BUFF_SOURCES.indexOf(source);
  return id > 0 ? id : undefined;
}

export function buffSourceName(code: number, sourceId?: number, customSource?: string): string {
  if (sourceId && BUFF_SOURCES[sourceId]) return BUFF_SOURCES[sourceId];
  if (!sourceId && customSource) return customSource.slice(0, 64);
  switch (code) {
    case RefereeBuffSource.Supply: return 'refereeModels.SupplyZone';
    case RefereeBuffSource.OutpostTerritory: return 'terrain.OutpostPoint';
    case RefereeBuffSource.BaseTerritory: return 'renderOptionsSchema.Base';
    case RefereeBuffSource.PowerRune: return 'PowerRune';
    default: return 'sync';
  }
}

// Both tunnel variants grant the same once-per-round reward.
const AWARDS = ['terrain.RoadCrossing', 'terrain.HighGroundCrossing', 'terrain.Tunnel', 'terrain.SniperPoint'];

// A signed route and four-bit ZoneKind distinguish both halves even on symmetric maps.
function cardId(side: number, route: number, kind: number): number {
  return side * (route * 16 + kind);
}

function resolveCard(zones: readonly ArenaZone2027[], id: number): ArenaZone2027 | undefined {
  if (!id) return undefined;
  return zones.find(z => z.route > 0 && cardId(1, z.route, z.kind) === Math.abs(id));
}

export function captureTerrain(state: RefereeRuntimeState, robotId: number): TerrainSyncState | undefined {
  const robot = state.robots.get(robotId);
  if (!robot) return undefined;
  const zoneGrace = captureZoneGrace(robot, state.fieldClockSeconds);
  const fortressOrder = state.fortressQueue.indexOf(robot) + 1;
  let awards = 0;
  if (state.terrainAwards.size) {
    AWARDS.forEach((name, bit) => {
      if (state.terrainAwards.has(robotId + ':' + name)) awards |= 1 << bit;
    });
  }
  const last = state.lastCard.get(robotId);
  const start = state.crossings.get(robotId);
  const elapsed = start ? state.fieldClockSeconds - start.time : 0;
  const active = start && terrainWindowOpen(start.first, elapsed);
  const roadCooldown = (state.roadCooldown.get(robotId) ?? 0) - state.fieldClockSeconds;
  if (!zoneGrace && !fortressOrder && !awards && !last?.card && !active && roadCooldown <= 0) return undefined;
  return {
    ...(zoneGrace ? { zoneGrace } : {}),
    ...(fortressOrder ? { fortressOrder } : {}),
    ...(awards ? { awards } : {}),
    ...(last?.card ? { lastCard: cardId(last.side, last.card.route, last.card.kind) } : {}),
    ...(active ? {
      startCard: cardId(start.side, start.route, start.first),
      elapsed,
      middle: start.middle,
    } : {}),
    ...(roadCooldown > 0 ? { roadCooldown } : {}),
  };
}

/** Rebase relative times on the receiver's clock. An empty entry clears previous-round state. */
export function hydrateTerrain(state: RefereeRuntimeState, robotId: number, terrain?: TerrainSyncState): void {
  const robot = state.robots.get(robotId);
  if (robot) hydrateZones(robot, state.fieldClockSeconds, terrain?.zoneGrace);
  const awards = terrain?.awards ?? 0;
  if (awards || state.terrainAwards.size) {
    AWARDS.forEach((name, bit) => {
      const key = robotId + ':' + name;
      if (awards & (1 << bit)) state.terrainAwards.add(key);
      else state.terrainAwards.delete(key);
    });
  }
  state.lastCard.delete(robotId);
  state.crossings.delete(robotId);
  state.roadCooldown.delete(robotId);
  if (!terrain) return;

  const zones = getZonesForArena(state.rules.arenaId);
  const { lastCard = 0, startCard = 0, elapsed = 0, roadCooldown = 0 } = terrain;
  // updateTerrain tests object identity to detect a new card, so reuse the arena's own zone.
  const last = resolveCard(zones, lastCard);
  if (last) state.lastCard.set(robotId, { side: Math.sign(lastCard), card: last });
  const start = resolveCard(zones, startCard);
  if (start && terrainWindowOpen(start.kind, elapsed)) {
    state.crossings.set(robotId, {
      side: Math.sign(startCard),
      route: start.route,
      first: start.kind,
      time: state.fieldClockSeconds - elapsed,
      middle: (start.kind === ZoneKind.TunnelA || start.kind === ZoneKind.TunnelB) && Boolean(terrain.middle),
    });
  }
  if (Number.isFinite(roadCooldown) && roadCooldown > 0) {
    state.roadCooldown.set(robotId, state.fieldClockSeconds + Math.min(15, roadCooldown));
  }
}

/** Seat order in a packet may differ from arrival order at a fortress. */
export function hydrateFortressQueue(state: RefereeRuntimeState, robots: readonly RobotMatchStatusMsg[]): void {
  const queued: { order: number; robot: RobotInternalState }[] = [];
  for (const entry of robots) {
    const order = entry.terrain?.fortressOrder ?? 0;
    if (order <= 0) continue;
    const robot = state.robots.get(entry.robotId ?? 0);
    if (robot && (robot.activeZoneMask & (1 << (4 + teamIndex(robot.team))))) {
      queued.push({ order, robot });
    }
  }
  queued.sort((a, b) => a.order - b.order);
  state.fortressQueue.length = 0;
  for (const entry of queued) state.fortressQueue.push(entry.robot);
}
