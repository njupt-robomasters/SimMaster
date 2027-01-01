import { SPAWN_MARKER, type FieldCardReading } from './arenaGeometry2027';
import { RefereeBuffKind, RefereeBuffSource, ZoneKind } from './RuleSet2027';
import {
  emitRefereeEvent,
  isInfantryId,
  type FieldRewardCallbacks,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';

export function grantTerrainExperience(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  callbacks: FieldRewardCallbacks,
  category: string,
  label: string,
): void {
  const key = `${robot.id}:${category}`;
  if (!isInfantryId(robot.id) || state.terrainAwards.has(key)) return;
  state.terrainAwards.add(key);
  const earned = callbacks.addExperience(robot, 300);
  if (earned > 0) {
    emitRefereeEvent(
      state,
      'terrain_leap_first',
      `[#${robot.id}] 首次${label}，获得 ${earned} 经验`,
      'success',
      robot.team === 'red' ? 1 : 2,
    );
  }
}

/** Table 5-28. The cooling-only tunnel can trigger the combo, but only
 * the original durations of the two defensive rewards count toward it. */
function doubleCrossingSeconds(robot: RobotInternalState, source: string, duration: number): number {
  let seconds = 0;
  for (const buff of robot.buffs) {
    if (buff.sourceCode !== RefereeBuffSource.TerrainLeap || buff.source === source ||
        buff.source === 'terrain.DoubleCrossing' || buff.remainingSeconds <= 0) continue;
    if (source !== 'terrain.TunnelPassage') seconds = Math.max(seconds, duration);
    if (buff.kind === RefereeBuffKind.Defense) seconds = Math.max(seconds, buff.totalSeconds);
  }
  return seconds;
}

export function terrainWindowOpen(first: ZoneKind, elapsed: number): boolean {
  if (first === ZoneKind.HighlandLow) return elapsed >= 0 && elapsed <= 5 + 1e-8;
  return (first === ZoneKind.RoadLow || first === ZoneKind.TunnelA || first === ZoneKind.TunnelB)
    && elapsed >= 0 && elapsed <= 3 + 1e-8;
}

export function updateTerrain(
  state: RefereeRuntimeState,
  r: RobotInternalState,
  { card, side, mask }: FieldCardReading,
  callbacks: FieldRewardCallbacks,
): void {
  if (!card) {
    state.lastCard.delete(r.id);
    if (mask & ~SPAWN_MARKER) state.crossings.delete(r.id);
    return;
  }
  const prev = state.lastCard.get(r.id);
  if (prev && prev.side === side && prev.card === card) return;
  state.lastCard.set(r.id, { side, card });

  const seven = state.rules.arenaId === 'rmuc2027_7v7';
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
      // RMUL §3.3.5.2 has two end cards only. RMUC Table 5-28 also uses an interior card.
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
      const combo = seven ? doubleCrossingSeconds(r, source, duration) : 0;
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
      if (combo > 0) {
        callbacks.addBuff(r.id, {
          kind: RefereeBuffKind.Defense,
          value: 0.5,
          remainingSeconds: combo,
          source: 'terrain.DoubleCrossing',
          sourceCode: RefereeBuffSource.TerrainLeap,
          isSustainedActive: false,
        });
      }
      const category =
        source === 'terrain.TunnelPassage' || source === 'terrain.TunnelCrossing'
          ? 'terrain.Tunnel'
          : source;
      if (seven) {
        const label = source === 'terrain.RoadCrossing' ? '跨越公路' :
          source === 'terrain.HighGroundCrossing' ? '跨越高地' :
          source === 'terrain.TunnelPassage' ? '穿越隧道' : '跨越隧道';
        grantTerrainExperience(state, r, callbacks, category, label + '成功');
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
