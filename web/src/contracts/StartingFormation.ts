import type { ArenaId } from './ISimulationSession';
import type { Vec3Tuple } from './IRenderBackend';

export type FormationTeam = 'red' | 'blue';
export type FormationSlotKey = 'frontLeft' | 'rearLeft' | 'frontRight' | 'rearRight';

export interface TeamStartingFormation {
  frontLeft: number;
  rearLeft: number;
  frontRight: number;
  rearRight: number;
}

export interface MatchStartingFormations {
  red: TeamStartingFormation;
  blue: TeamStartingFormation;
}

export interface FormationSlotPose {
  slot: FormationSlotKey;
  position: Vec3Tuple;
  yawRad: number;
}

export interface FormationSlotMeta {
  key: FormationSlotKey;
  labelZh: string;
  row: 'front' | 'rear';
  side: 'left' | 'right';
}

/** 2x2 tactical grid order: top row (左前 / 右前), bottom row (左后 / 右后). */
export const FORMATION_SLOT_KEYS: readonly FormationSlotKey[] = [
  'frontLeft',
  'frontRight',
  'rearLeft',
  'rearRight',
] as const;

export const FORMATION_SLOT_META: Readonly<Record<FormationSlotKey, FormationSlotMeta>> = {
  frontLeft: { key: 'frontLeft', labelZh: '左前', row: 'front', side: 'left' },
  frontRight: { key: 'frontRight', labelZh: '右前', row: 'front', side: 'right' },
  rearLeft: { key: 'rearLeft', labelZh: '左后', row: 'rear', side: 'left' },
  rearRight: { key: 'rearRight', labelZh: '右后', row: 'rear', side: 'right' },
};

/** Official 4-slot default starting formation for Red team: 左前=3, 左后=4, 右前=7, 右后=1. */
export const DEFAULT_RED_FORMATION: Readonly<TeamStartingFormation> = {
  frontLeft: 3,
  rearLeft: 4,
  frontRight: 7,
  rearRight: 1,
};

/** Official 4-slot default starting formation for Blue team: 左前=103, 左后=104, 右前=107, 右后=101. */
export const DEFAULT_BLUE_FORMATION: Readonly<TeamStartingFormation> = {
  frontLeft: 103,
  rearLeft: 104,
  frontRight: 107,
  rearRight: 101,
};

const TEAM_FORMATION_ROBOT_IDS: Readonly<Record<FormationTeam, readonly number[]>> = {
  red: [3, 4, 7, 1],
  blue: [103, 104, 107, 101],
};

/**
 * Red-side 4-slot start-zone XY coordinates in MuJoCo right-handed Z-up meters.
 * Red stands on +X facing -X (yaw = PI): smaller X is forward, -Y is left, +Y is right.
 * Blue uses exact 180-degree rotational symmetry (-x, -y) facing +X (yaw = 0): +Y is left, -Y is right.
 */
const RED_ARENA_FORMATION_XY: Readonly<
  Record<ArenaId, Readonly<Record<FormationSlotKey, readonly [number, number]>>>
> = {
  rmuc2027_7v7: {
    frontLeft: [5.95, -2.2],
    frontRight: [5.95, 2.2],
    rearLeft: [11.92, -1.31],
    rearRight: [11.92, 1.31],
  },
  rmul2027_3v3: {
    frontLeft: [4.35, -2.2],
    frontRight: [4.35, -1.35],
    rearLeft: [5.15, -2.65],
    rearRight: [5.15, -1.35],
  },
  rmul2027_1v1: {
    frontLeft: [1.55, -1.55],
    frontRight: [1.35, -0.65],
    rearLeft: [2.1, -2.05],
    rearRight: [2.1, -0.65],
  },
  lab_flat: {
    frontLeft: [2.0, -0.9],
    frontRight: [2.0, 0.9],
    rearLeft: [3.4, -0.9],
    rearRight: [3.4, 0.9],
  },
};

export function getTeamFormationRobotIds(team: FormationTeam): readonly number[] {
  return TEAM_FORMATION_ROBOT_IDS[team];
}

export function createDefaultTeamFormation(team: FormationTeam): TeamStartingFormation {
  return team === 'red' ? { ...DEFAULT_RED_FORMATION } : { ...DEFAULT_BLUE_FORMATION };
}

export function createDefaultMatchFormations(): MatchStartingFormations {
  return { red: createDefaultTeamFormation('red'), blue: createDefaultTeamFormation('blue') };
}

export function formatFormationRobotLabel(robotId: number): string {
  const num = robotId % 100;
  if (num === 1) return '1 号重装';
  if (num === 3) return '3 号步兵';
  if (num === 4) return '4 号步兵';
  if (num === 7) return '7 号哨兵';
  return `${num} 号战车`;
}

/** Guarantees a duplicate-free 4-slot formation containing all 4 valid team robot IDs. */
export function normalizeTeamFormation(
  team: FormationTeam,
  candidate?: Partial<TeamStartingFormation> | null,
): TeamStartingFormation {
  const validIds = TEAM_FORMATION_ROBOT_IDS[team];
  const validSet = new Set<number>(validIds);
  const used = new Set<number>();
  const result = createDefaultTeamFormation(team);
  const unassigned: FormationSlotKey[] = [];

  for (const slot of FORMATION_SLOT_KEYS) {
    const val = candidate?.[slot];
    if (typeof val === 'number' && validSet.has(val) && !used.has(val)) {
      result[slot] = val;
      used.add(val);
    } else {
      unassigned.push(slot);
    }
  }

  const remaining = validIds.filter((id) => !used.has(id));
  for (let i = 0; i < unassigned.length; i++) {
    result[unassigned[i]] = remaining[i] ?? validIds[0];
  }
  return result;
}

/**
 * Assigns `robotId` to `targetSlot` while automatically swapping with whichever slot previously
 * held `robotId`, guaranteeing zero duplicate robots across all 4 starting slots.
 */
export function assignFormationSlotWithSwap(
  current: TeamStartingFormation,
  targetSlot: FormationSlotKey,
  robotId: number,
): TeamStartingFormation {
  const team: FormationTeam = current.frontLeft >= 100 ? 'blue' : 'red';
  const normalized = normalizeTeamFormation(team, current);
  if (!TEAM_FORMATION_ROBOT_IDS[team].includes(robotId) || normalized[targetSlot] === robotId) {
    return normalized;
  }

  const next: TeamStartingFormation = { ...normalized };
  const existingSlot = findRobotFormationSlot(normalized, robotId);
  next[targetSlot] = robotId;
  if (existingSlot && existingSlot !== targetSlot) {
    next[existingSlot] = normalized[targetSlot];
  }
  return normalizeTeamFormation(team, next);
}

export function findRobotFormationSlot(
  formation: TeamStartingFormation,
  robotId: number,
): FormationSlotKey | null {
  for (const slot of FORMATION_SLOT_KEYS) {
    if (formation[slot] === robotId) return slot;
  }
  return null;
}

export function getFormationSlotPose(
  arenaId: ArenaId,
  team: FormationTeam,
  slot: FormationSlotKey,
): FormationSlotPose {
  const table = RED_ARENA_FORMATION_XY[arenaId] ?? RED_ARENA_FORMATION_XY.lab_flat;
  const [ox, oy] = table[slot];
  const sign = team === 'red' ? 1 : -1;
  return { slot, position: { x: sign * ox, y: sign * oy, z: 0 }, yawRad: team === 'red' ? Math.PI : 0 };
}

export function resolveRobotFormationPose(
  arenaId: ArenaId,
  robotId: number,
  formations: MatchStartingFormations,
): FormationSlotPose | null {
  const team: FormationTeam = robotId < 100 ? 'red' : 'blue';
  const slot = findRobotFormationSlot(formations[team], robotId);
  return slot ? getFormationSlotPose(arenaId, team, slot) : null;
}

export function formationsEqual(a: TeamStartingFormation, b: TeamStartingFormation): boolean {
  return (
    a.frontLeft === b.frontLeft &&
    a.rearLeft === b.rearLeft &&
    a.frontRight === b.frontRight &&
    a.rearRight === b.rearRight
  );
}
