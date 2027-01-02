import type { ArenaId } from './ISimulationSession';
import type { Vec3Tuple } from './IRenderBackend';

export type FormationTeam = 'red' | 'blue';
export type FormationSlotKey = 'frontLeft' | 'rearLeft' | 'frontRight' | 'rearRight';
export type Formation3v3SlotKey = 'left' | 'center' | 'right';
export type AnyFormationSlotKey = FormationSlotKey | Formation3v3SlotKey;
export type ArenaFormationMode = 'grid-2x2' | 'row-3v3' | 'none';

export interface TeamStartingFormation {
  frontLeft: number;
  rearLeft: number;
  frontRight: number;
  rearRight: number;
}

export interface Team3v3StartingFormation {
  left: number;
  center: number;
  right: number;
}

export interface MatchStartingFormations {
  red: TeamStartingFormation;
  blue: TeamStartingFormation;
  /** Optional 3V3 3-slot row formation (`左 / 中 / 右`). Omitted when matching official defaults. */
  red3v3?: Team3v3StartingFormation;
  blue3v3?: Team3v3StartingFormation;
}

export interface FormationSlotPose {
  slot: AnyFormationSlotKey;
  position: Vec3Tuple;
  yawRad: number;
}

export interface Formation3v3SlotPose {
  slot: Formation3v3SlotKey;
  position: Vec3Tuple;
  yawRad: number;
}

export interface FormationSlotMeta {
  key: FormationSlotKey;
  labelZh: string;
  labelEn: string;
  row: 'front' | 'rear';
  side: 'left' | 'right';
}

export interface Formation3v3SlotMeta {
  key: Formation3v3SlotKey;
  labelZh: string;
  labelEn: string;
  positionZh: string;
  positionEn: string;
}

/** 2x2 tactical grid order: top row (左前 / 右前), bottom row (左后 / 右后). */
export const FORMATION_SLOT_KEYS: readonly FormationSlotKey[] = [
  'frontLeft',
  'frontRight',
  'rearLeft',
  'rearRight',
] as const;

export const FORMATION_SLOT_META: Readonly<Record<FormationSlotKey, FormationSlotMeta>> = {
  frontLeft: { key: 'frontLeft', labelZh: '左前', labelEn: 'Front Left', row: 'front', side: 'left' },
  frontRight: { key: 'frontRight', labelZh: '右前', labelEn: 'Front Right', row: 'front', side: 'right' },
  rearLeft: { key: 'rearLeft', labelZh: '左后', labelEn: 'Rear Left', row: 'rear', side: 'left' },
  rearRight: { key: 'rearRight', labelZh: '右后', labelEn: 'Rear Right', row: 'rear', side: 'right' },
};

/** 3V3 1x3 horizontal row order along the start-zone long edge: 左 / 中 / 右. */
export const FORMATION_3V3_SLOT_KEYS: readonly Formation3v3SlotKey[] = [
  'left',
  'center',
  'right',
] as const;

export const FORMATION_3V3_SLOT_META: Readonly<Record<Formation3v3SlotKey, Formation3v3SlotMeta>> = {
  left: { key: 'left', labelZh: '左', labelEn: 'Left', positionZh: '左侧', positionEn: 'Left' },
  center: { key: 'center', labelZh: '中', labelEn: 'Center', positionZh: '中间', positionEn: 'Center' },
  right: { key: 'right', labelZh: '右', labelEn: 'Right', positionZh: '右侧', positionEn: 'Right' },
};

/** Official 4-slot default starting formation for Red team (7V7 / LAB): 左前=7(哨兵), 左后=1(重装), 右前=3(步兵), 右后=4(步兵). */
export const DEFAULT_RED_FORMATION: Readonly<TeamStartingFormation> = {
  frontLeft: 7,
  rearLeft: 1,
  frontRight: 3,
  rearRight: 4,
};

/** Official 4-slot default starting formation for Blue team (7V7 / LAB): 左前=107(哨兵), 左后=101(重装), 右前=103(步兵), 右后=104(步兵). */
export const DEFAULT_BLUE_FORMATION: Readonly<TeamStartingFormation> = {
  frontLeft: 107,
  rearLeft: 101,
  frontRight: 103,
  rearRight: 104,
};

/** Official 3-slot default starting formation for Red team (3V3): 左=7 号哨兵, 中=3 号步兵, 右=1 号重装. */
export const DEFAULT_RED_3V3_FORMATION: Readonly<Team3v3StartingFormation> = {
  left: 7,
  center: 3,
  right: 1,
};

/** Official 3-slot default starting formation for Blue team (3V3): 左=107 号哨兵, 中=103 号步兵, 右=101 号重装. */
export const DEFAULT_BLUE_3V3_FORMATION: Readonly<Team3v3StartingFormation> = {
  left: 107,
  center: 103,
  right: 101,
};

const TEAM_FORMATION_ROBOT_IDS: Readonly<Record<FormationTeam, readonly number[]>> = {
  red: [7, 1, 3, 4],
  blue: [107, 101, 103, 104],
};

const TEAM_3V3_FORMATION_ROBOT_IDS: Readonly<Record<FormationTeam, readonly number[]>> = {
  red: [7, 3, 1],
  blue: [107, 103, 101],
};

/**
 * Red-side 4-slot 2x2 start-zone XY coordinates in MuJoCo right-handed Z-up meters (7V7 / LAB).
 * Red stands on +X facing -X (yaw = PI): smaller X is forward, -Y is left, +Y is right.
 * Blue uses exact 180-degree rotational symmetry (-x, -y) facing +X (yaw = 0): +Y is left, -Y is right.
 * RMUC 2027 7V7 coordinates match the official starting zone surrounding Base (10.34, ±0.52 & 11.92, ±1.31).
 */
const RED_2X2_FORMATION_XY: Readonly<
  Record<'rmuc2027_7v7' | 'lab_flat', Readonly<Record<FormationSlotKey, readonly [number, number]>>>
> = {
  rmuc2027_7v7: {
    frontLeft: [10.34, -0.52],
    frontRight: [10.34, 0.52],
    rearLeft: [11.92, -1.31],
    rearRight: [11.92, 1.31],
  },
  lab_flat: {
    frontLeft: [2.0, -0.9],
    frontRight: [2.0, 0.9],
    rearLeft: [3.4, -0.9],
    rearRight: [3.4, 0.9],
  },
};

/**
 * Red-side 3V3 1x3 start-zone XY coordinates in MuJoCo right-handed Z-up meters.
 * Red Start Zone spans X ∈ [3.50, 6.00] (2.5m long edge), Y ∈ [-2.00, -1.00] (1.0m short edge, center Y = -1.50).
 * Red faces +Y (yaw = +PI/2, toward the arena short side): Left = -X (3.97), Center = 4.75, Right = +X (5.53).
 * Blue uses exact 180-degree rotational symmetry (-x, -y) at Y = +1.50 facing -Y (yaw = -PI/2):
 * Left = +X (-3.97), Center = -4.75, Right = -X (-5.53).
 */
const RED_3V3_FORMATION_XY: Readonly<Record<Formation3v3SlotKey, readonly [number, number]>> = {
  left: [3.97, -1.5],
  center: [4.75, -1.5],
  right: [5.53, -1.5],
};

/** Official 1V1 Red single starting pad center (MuJoCo Z-up meters, facing -X; Blue uses (-x, -y) facing +X). */
const RED_1V1_SPAWN_XY: readonly [number, number] = [1.55, -1.55];

export function getArenaFormationMode(arenaId: ArenaId): ArenaFormationMode {
  if (arenaId === 'rmul2027_1v1') return 'none';
  if (arenaId === 'rmul2027_3v3') return 'row-3v3';
  return 'grid-2x2';
}

export function getTeamFormationRobotIds(team: FormationTeam): readonly number[] {
  return TEAM_FORMATION_ROBOT_IDS[team];
}

export function getTeam3v3FormationRobotIds(team: FormationTeam): readonly number[] {
  return TEAM_3V3_FORMATION_ROBOT_IDS[team];
}

export function createDefaultTeamFormation(team: FormationTeam): TeamStartingFormation {
  return team === 'red' ? { ...DEFAULT_RED_FORMATION } : { ...DEFAULT_BLUE_FORMATION };
}

export function createDefaultTeam3v3Formation(team: FormationTeam): Team3v3StartingFormation {
  return team === 'red' ? { ...DEFAULT_RED_3V3_FORMATION } : { ...DEFAULT_BLUE_3V3_FORMATION };
}

export function createDefaultMatchFormations(): MatchStartingFormations {
  return { red: createDefaultTeamFormation('red'), blue: createDefaultTeamFormation('blue') };
}

export function formatFormationRobotLabel(robotId: number, language?: 'zh-CN' | 'en-US'): string {
  const num = robotId % 100;
  if (language === 'en-US') {
    if (num === 1) return '#1 Heavy';
    if (num === 3) return '#3 Infantry';
    if (num === 4) return '#4 Infantry';
    if (num === 7) return '#7 Sentry';
    return `#${num} Robot`;
  }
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

/** Guarantees a duplicate-free 3-slot 3V3 formation containing all 3 valid team robot IDs (`7, 3, 1` / `107, 103, 101`). */
export function normalizeTeam3v3Formation(
  team: FormationTeam,
  candidate?: Partial<Team3v3StartingFormation> | null,
): Team3v3StartingFormation {
  const validIds = TEAM_3V3_FORMATION_ROBOT_IDS[team];
  const validSet = new Set<number>(validIds);
  const used = new Set<number>();
  const result = createDefaultTeam3v3Formation(team);
  const unassigned: Formation3v3SlotKey[] = [];

  for (const slot of FORMATION_3V3_SLOT_KEYS) {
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

/**
 * Assigns `robotId` to 3V3 `targetSlot` (`left | center | right`) while automatically swapping
 * with whichever slot previously held `robotId`, guaranteeing zero duplicate robots.
 */
export function assign3v3FormationSlotWithSwap(
  current: Team3v3StartingFormation,
  targetSlot: Formation3v3SlotKey,
  robotId: number,
): Team3v3StartingFormation {
  const team: FormationTeam = current.center >= 100 ? 'blue' : 'red';
  const normalized = normalizeTeam3v3Formation(team, current);
  if (!TEAM_3V3_FORMATION_ROBOT_IDS[team].includes(robotId) || normalized[targetSlot] === robotId) {
    return normalized;
  }

  const next: Team3v3StartingFormation = { ...normalized };
  const existingSlot = findRobot3v3FormationSlot(normalized, robotId);
  next[targetSlot] = robotId;
  if (existingSlot && existingSlot !== targetSlot) {
    next[existingSlot] = normalized[targetSlot];
  }
  return normalizeTeam3v3Formation(team, next);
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

export function findRobot3v3FormationSlot(
  formation: Team3v3StartingFormation,
  robotId: number,
): Formation3v3SlotKey | null {
  for (const slot of FORMATION_3V3_SLOT_KEYS) {
    if (formation[slot] === robotId) return slot;
  }
  return null;
}

export function resolveTeam3v3Formation(
  formations: MatchStartingFormations,
  team: FormationTeam,
): Team3v3StartingFormation {
  return normalizeTeam3v3Formation(team, team === 'red' ? formations.red3v3 : formations.blue3v3);
}

export function get3v3FormationSlotPose(
  team: FormationTeam,
  slot: Formation3v3SlotKey,
): Formation3v3SlotPose {
  const [ox, oy] = RED_3V3_FORMATION_XY[slot];
  const sign = team === 'red' ? 1 : -1;
  return {
    slot,
    position: { x: sign * ox, y: sign * oy, z: 0 },
    yawRad: team === 'red' ? Math.PI * 0.5 : -Math.PI * 0.5,
  };
}

export function get1v1SpawnPose(team: FormationTeam): { position: Vec3Tuple; yawRad: number } {
  const [ox, oy] = RED_1V1_SPAWN_XY;
  const sign = team === 'red' ? 1 : -1;
  return {
    position: { x: sign * ox, y: sign * oy, z: 0 },
    yawRad: team === 'red' ? Math.PI : 0,
  };
}

export function getFormationSlotPose(
  arenaId: ArenaId,
  team: FormationTeam,
  slot: FormationSlotKey,
): FormationSlotPose {
  if (arenaId === 'rmul2027_3v3') {
    const mapped: Formation3v3SlotKey =
      slot === 'frontLeft' ? 'left' : slot === 'frontRight' ? 'center' : 'right';
    return get3v3FormationSlotPose(team, mapped);
  }
  if (arenaId === 'rmul2027_1v1') {
    const base = get1v1SpawnPose(team);
    return { slot, position: base.position, yawRad: base.yawRad };
  }
  const table = RED_2X2_FORMATION_XY[arenaId] ?? RED_2X2_FORMATION_XY.lab_flat;
  const [ox, oy] = table[slot];
  const sign = team === 'red' ? 1 : -1;
  return { slot, position: { x: sign * ox, y: sign * oy, z: 0 }, yawRad: team === 'red' ? Math.PI : 0 };
}

export function resolveRobotFormationPose(
  arenaId: ArenaId,
  robotId: number,
  formations: MatchStartingFormations,
): FormationSlotPose | null {
  if (arenaId === 'rmul2027_1v1') return null;
  const team: FormationTeam = robotId < 100 ? 'red' : 'blue';
  if (arenaId === 'rmul2027_3v3') {
    const team3v3 = resolveTeam3v3Formation(formations, team);
    const slot3v3 = findRobot3v3FormationSlot(team3v3, robotId);
    return slot3v3 ? get3v3FormationSlotPose(team, slot3v3) : null;
  }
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

export function formations3v3Equal(
  a: Team3v3StartingFormation,
  b: Team3v3StartingFormation,
): boolean {
  return a.left === b.left && a.center === b.center && a.right === b.right;
}
