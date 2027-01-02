import { RMUC_7V7_STRUCTURES } from '@/contracts/RmucField';
import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import mounts from './armorMounts.json';
import type { QuatTuple, Vec3Tuple } from '@/contracts';
import type { RuneMotionState } from '../types';
import { runeMotionAngleAt } from '../types';
import { POWER_RUNE_TARGET_RADIUS_M } from '../referee/RuleSet2027';
import {
  addVec3,
  clamp,
  crossVec3,
  DEG_TO_RAD,
  lengthSqVec3,
  lengthVec3,
  mulQuat,
  normalizeVec3,
  quatFromAxisAngle,
  rotateVec3ByQuat,
  scaleVec3,
  subVec3,
  TWO_PI,
  vec3,
} from '../math3d';
import type { ArmorPlateDef, CombatTarget } from './ballisticKinematics';

export const RUNE_AXIS = normalizeVec3({ x: -1, y: 1, z: 0 });

export interface PlateWorldFrame {
  center: Vec3Tuple;
  normal: Vec3Tuple;
  right: Vec3Tuple;
  up: Vec3Tuple;
}

export function predictArmorPlateFrame(
  target: CombatTarget,
  plate: ArmorPlateDef,
  dt: number,
): PlateWorldFrame {
  const rot = predictTargetRotation(target, dt);
  const posAtT = addVec3(target.position, scaleVec3(target.linearVelocity, dt));
  const orientedOffset = rotateVec3ByQuat(plate.localCenterM, target.orientation);
  const center = addVec3(posAtT, rotateVec3ByQuat(orientedOffset, rot));

  const orientedNormal = rotateVec3ByQuat(plate.localNormal, target.orientation);
  const normal = normalizeVec3(rotateVec3ByQuat(orientedNormal, rot));

  let localRight = crossVec3(vec3(0, 0, 1), plate.localNormal);
  if (lengthSqVec3(localRight) < 1e-8) localRight = vec3(1, 0, 0);
  const orientedRight = rotateVec3ByQuat(normalizeVec3(localRight), target.orientation);
  const right = normalizeVec3(rotateVec3ByQuat(orientedRight, rot));
  const up = normalizeVec3(crossVec3(normal, right));
  return { center, normal, right, up };
}

/** Auto-aim follows the visible region. Ballistics and 0x0206 keep the full face origin. */
export function predictAimFrame(target: CombatTarget, plate: ArmorPlateDef, dt: number): PlateWorldFrame {
  const frame = predictArmorPlateFrame(target, plate, dt);
  if (plate.coveredHeightM) {
    frame.center = addVec3(frame.center, scaleVec3(frame.up, plate.coveredHeightM * 0.5));
  }
  return frame;
}

/** Build official 2027 Power Rune CombatTarget. */
export function buildPowerRuneTarget(
  team: 'red' | 'blue',
  motion: RuneMotionState,
  litMask: number,
  hitDeadlineSec = Number.POSITIVE_INFINITY,
  runeBlanking = false,
): CombatTarget {
  const isRed = team === 'red';
  const normal = isRed ? RUNE_AXIS : scaleVec3(RUNE_AXIS, -1);
  const pivot = addVec3(vec3(14, 7.5, 2.597), scaleVec3(normal, isRed ? 0.3206 : 0.3204));
  const tangent = normalizeVec3(crossVec3(vec3(0, 0, 1), RUNE_AXIS));
  const plates: ArmorPlateDef[] = [];

  for (let i = 0; i < 5; i++) {
    const phase = (TWO_PI * i) / 5;
    const radial = addVec3(scaleVec3(tangent, Math.sin(phase)), vec3(0, 0, Math.cos(phase)));
    plates.push({
      armorId: i,
      localCenterM: scaleVec3(radial, 0.698),
      localNormal: normal,
      widthM: 2 * POWER_RUNE_TARGET_RADIUS_M,
      heightM: 2 * POWER_RUNE_TARGET_RADIUS_M,
    });
  }

  return {
    targetId: isRed ? 12 : 112,
    kind: 'power-rune-blade',
    team,
    position: pivot,
    orientation: quatFromAxisAngle(RUNE_AXIS, motion.angle),
    linearVelocity: vec3(0, 0, 0),
    angularVelocity: vec3(0, 0, 0),
    hullRadiusM: 0,
    hullHeightM: 0,
    armorPlates: plates,
    isAlive: true,
    isEnemy: false,
    runeMotion: motion,
    litMask,
    hitDeadlineSec,
    runeBlanking,
  };
}

/** Build official 2027 Outpost CombatTarget (3 spinning armor plates). */
export function buildOutpostTarget(
  team: 'red' | 'blue',
  angleRad: number,
  angularSpeedRadS: number,
  isAlive: boolean,
  ownerTeam: 'red' | 'blue' = team,
): CombatTarget {
  const isRed = team === 'red';
  // CAD and ballistics share the same Z-up, zero-angle rotor coordinates.
  const plates: ArmorPlateDef[] = mounts.outpost.map(({ center, normal }, armorId) => ({
    armorId,
    localCenterM: vec3(...center),
    localNormal: normalizeVec3(vec3(...normal)),
    ...ARMOR_HIT_AREA,
  }));
  const baseYaw = isRed ? 0 : Math.PI;
  // Exact 1:1 native CombatTargets.Outpost mount: yaw(baseYaw) * pitchX(+1.5°)
  const mount = mulQuat(
    quatFromAxisAngle(vec3(0, 0, 1), baseYaw),
    quatFromAxisAngle(vec3(1, 0, 0), 1.5 * DEG_TO_RAD),
  );

  return {
    targetId: isRed ? 11 : 111,
    kind: 'outpost-armor',
    team: ownerTeam,
    position: { ...(isRed ? RMUC_7V7_STRUCTURES.redOutpost : RMUC_7V7_STRUCTURES.blueOutpost) },
    orientation: mulQuat(mount, quatFromAxisAngle(vec3(0, 0, 1), angleRad)),
    linearVelocity: vec3(0, 0, 0),
    angularVelocity: rotateVec3ByQuat(vec3(0, 0, angularSpeedRadS), mount),
    hullRadiusM: 0.28,
    hullHeightM: 1.5,
    armorPlates: plates,
    isAlive,
  };
}

/** Build official 2027 Base CombatTarget (6 inclined armor plates). */
export function buildBaseTarget(
  team: 'red' | 'blue',
  opening: number,
  isAlive: boolean,
): CombatTarget {
  const isRed = team === 'red';
  const origin = { ...(isRed ? RMUC_7V7_STRUCTURES.redBase : RMUC_7V7_STRUCTURES.blueBase) };
  const plates: ArmorPlateDef[] = [];

  for (const [armorId, { center, normal }] of mounts.base[team].entries()) {
    const exposed = armorId < 3 ? 1 : clamp(opening, 0, 1);
    if (exposed <= 0) continue;
    plates.push({
      armorId,
      localCenterM: subVec3(vec3(...center), origin),
      localNormal: normalizeVec3(vec3(...normal)),
      ...ARMOR_HIT_AREA,
      coveredHeightM: ARMOR_HIT_AREA.heightM * (1 - exposed),
    });
  }

  return {
    targetId: isRed ? 10 : 110,
    kind: 'base-armor',
    team,
    position: origin,
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: vec3(0, 0, 0),
    angularVelocity: vec3(0, 0, 0),
    hullRadiusM: 0.45,
    hullHeightM: 1.2,
    armorPlates: plates,
    isAlive,
  };
}

function predictTargetRotation(target: CombatTarget, dt: number): QuatTuple {
  if (target.runeMotion) {
    const delta = runeMotionAngleAt(target.runeMotion, dt) - target.runeMotion.angle;
    return quatFromAxisAngle(RUNE_AXIS, delta);
  }
  const omega = lengthVec3(target.angularVelocity);
  if (omega > 1e-4) {
    return quatFromAxisAngle(scaleVec3(target.angularVelocity, 1 / omega), omega * dt);
  }
  return { x: 0, y: 0, z: 0, w: 1 };
}
