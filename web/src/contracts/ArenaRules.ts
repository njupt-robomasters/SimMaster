import type { ArenaId } from './ISimulationSession';
import type { LobbyRules } from './NetworkTypes';
import { isRobotProfileId } from './RobotAssetPaths';

/** Official 2027 RoboMaster Entity IDs */
export const ENTITY_IDS_2027 = {
  RED_HERO: 1,
  RED_INFANTRY_3: 3,
  RED_INFANTRY_4: 4,
  RED_AERIAL: 6,
  RED_SENTRY: 7,
  RED_DART: 8,
  RED_RADAR: 9,
  RED_BASE: 10,
  RED_OUTPOST: 11,
  RED_POWER_RUNE: 12,
  BLUE_HERO: 101,
  BLUE_INFANTRY_3: 103,
  BLUE_INFANTRY_4: 104,
  BLUE_AERIAL: 106,
  BLUE_SENTRY: 107,
  BLUE_DART: 108,
  BLUE_RADAR: 109,
  BLUE_BASE: 110,
  BLUE_OUTPOST: 111,
  BLUE_POWER_RUNE: 112,
} as const;

/** Aerial slots stay on the scoreboard while ground vehicles use the other slots. */
export function isReservedAerialSeat(robotId: number): boolean {
  return robotId % 100 === 6;
}

export function isSentryId(id: number): boolean {
  return id % 100 === 7;
}

export function isLivingGroundCompetitor(
  robotId: number, participated: boolean, online: boolean, alive: boolean,
): boolean {
  return participated && online && alive && !isReservedAerialSeat(robotId);
}

export function getRosterForArena(arenaId: ArenaId): Array<{ robotId: number; team: 'red' | 'blue' }> {
  if (arenaId === 'rmul2027_1v1') {
    return [
      { robotId: ENTITY_IDS_2027.RED_INFANTRY_3, team: 'red' },
      { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_3, team: 'blue' },
    ];
  }
  if (arenaId === 'rmul2027_3v3') {
    return [
      { robotId: ENTITY_IDS_2027.RED_HERO, team: 'red' },
      { robotId: ENTITY_IDS_2027.RED_INFANTRY_3, team: 'red' },
      { robotId: ENTITY_IDS_2027.RED_SENTRY, team: 'red' },
      { robotId: ENTITY_IDS_2027.BLUE_HERO, team: 'blue' },
      { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_3, team: 'blue' },
      { robotId: ENTITY_IDS_2027.BLUE_SENTRY, team: 'blue' },
    ];
  }
  return [
    { robotId: ENTITY_IDS_2027.RED_HERO, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_INFANTRY_3, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_INFANTRY_4, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_AERIAL, team: 'red' },
    { robotId: ENTITY_IDS_2027.RED_SENTRY, team: 'red' },
    { robotId: ENTITY_IDS_2027.BLUE_HERO, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_3, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_INFANTRY_4, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_AERIAL, team: 'blue' },
    { robotId: ENTITY_IDS_2027.BLUE_SENTRY, team: 'blue' },
  ];
}

export function isValidRobotSeatForArena(arenaId: ArenaId, robotId: number): boolean {
  if (!Number.isInteger(robotId) || robotId <= 0) return false;
  return getRosterForArena(arenaId).some((entry) => entry.robotId === robotId);
}

/**
 * Single authoritative check for whether `robotId` is a valid, controllable combat seat in
 * `arenaId` under `rules` (including sentry slot `7`/`107` gating when
 * `rules.allowManualSentryControl === false`).
 */
export function isRobotSeatAvailableInArena(
  arenaId: ArenaId,
  robotId: number,
  rules?: Partial<Pick<LobbyRules, 'allowManualSentryControl'>> | null,
): boolean {
  if (isReservedAerialSeat(robotId) || !isValidRobotSeatForArena(arenaId, robotId)) return false;
  if (rules?.allowManualSentryControl === false && robotId % 100 === 7) return false;
  return true;
}

const ROSTER_SEAT_KEYS = new Set(getRosterForArena('rmuc2027_7v7').map(({ robotId }) => String(robotId)));

export type SeatVehicles = Readonly<Record<string, string>>;

export function readSeatVehicles(value: unknown): Record<string, string> {
  const vehicles: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return vehicles;
  for (const [id, profile] of Object.entries(value)) {
    const name = typeof profile === 'string' ? profile.trim() : '';
    if (ROSTER_SEAT_KEYS.has(id) && isRobotProfileId(name)) vehicles[id] = name;
  }
  return vehicles;
}
