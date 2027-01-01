import {
  createDefaultMatchFormations,
  get1v1SpawnPose,
  get3v3FormationSlotPose,
  getFormationSlotPose,
  resolveRobotFormationPose,
  type ArenaId,
  type Vec3Tuple,
} from '@/contracts';
import { clamp, vec3 } from '../math3d';

export interface RobotSpawnPose {
  position: Vec3Tuple;
  yawRad: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
}

const DEFAULT_FALLBACK_FORMATIONS = createDefaultMatchFormations();

/**
 * Pure data-driven default spawn poses in MuJoCo right-handed Z-up meters derived from
 * `StartingFormation` as the single source of truth:
 * - `rmuc2027_7v7`: Red 2x2 around Base (`10.34, ±0.52` / `11.92, ±1.31`, yaw `PI`) / Blue `(-x, -y)` yaw `0`
 * - `rmul2027_3v3`: Red 1x3 row along long edge (`3.97/4.75/5.53, -1.50`, yaw `+PI/2`) / Blue `(-x, -y)` yaw `-PI/2`
 * - `rmul2027_1v1`: Red `(1.55, -1.55)` yaw `PI` / Blue `(-1.55, +1.55)` yaw `0`
 * - `lab_flat`:     Red 2x2 (`2.0/3.4, ±0.9`, yaw `PI`) / Blue `(-x, -y)` yaw `0`
 */
export function getDefaultSpawnPose(arenaId: ArenaId, robotId: number): RobotSpawnPose {
  const team = robotId < 100 ? 'red' : 'blue';
  const num = robotId % 100;
  const sign = team === 'red' ? 1 : -1;
  const yawRad = team === 'red' ? Math.PI : 0;

  if (arenaId === 'rmul2027_1v1') {
    const pose = get1v1SpawnPose(team);
    return { position: vec3(pose.position.x, pose.position.y, 0), yawRad: pose.yawRad };
  }
  if (arenaId === 'rmuc2027_7v7' && num === 6) {
    return { position: vec3(sign * 12.68, sign * -0.76, 0), yawRad };
  }
  const slotPose = resolveRobotFormationPose(arenaId, robotId, DEFAULT_FALLBACK_FORMATIONS);
  if (slotPose) {
    return {
      position: vec3(slotPose.position.x, slotPose.position.y, 0),
      yawRad: slotPose.yawRad,
    };
  }
  if (arenaId === 'rmul2027_3v3') {
    const center = get3v3FormationSlotPose(team, 'center');
    return { position: vec3(center.position.x, center.position.y, 0), yawRad: center.yawRad };
  }
  const fallbackSlot = getFormationSlotPose(arenaId, team, 'frontLeft');
  return {
    position: vec3(fallbackSlot.position.x, fallbackSlot.position.y, 0),
    yawRad: fallbackSlot.yawRad,
  };
}

/**
 * Approximate Z-up arena floor elevation (meters) including RMUC 7V7 ramps/highlands
 * and 3V3 raised center zones for smooth kinematic fallback traversal.
 */
export function sampleArenaFloorZ(arenaId: ArenaId, x: number, y: number): number {
  if (arenaId === 'rmuc2027_7v7') {
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    if (ax >= 1.38 && ax <= 3.67 && ay <= 2.91) {
      if (ax > 2.6) {
        return clamp(((3.67 - ax) / (3.67 - 2.6)) * 0.35, 0, 0.35);
      }
      return 0.35;
    }
    if (ay >= 5.4 && ay <= 7.5 && ax <= 1.5) {
      return 0.05;
    }
    return 0;
  }
  if (arenaId === 'rmul2027_3v3') {
    const d = Math.max(Math.abs(x), Math.abs(y));
    if (d <= 1.5) return 0.12;
    if (d <= 2.0) return ((2.0 - d) / 0.5) * 0.12;
    return 0;
  }
  return 0;
}
