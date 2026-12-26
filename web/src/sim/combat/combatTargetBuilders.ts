import type { QuatTuple, Vec3Tuple } from '@/contracts';
import type { RuneMotionState } from '../types';
import { runeMotionAngleAt } from '../types';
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

export const RUNE_AXIS = normalizeVec3({ x: 1, y: -1, z: 0 });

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
  const pivot = addVec3(vec3(0, 0, 2.597), scaleVec3(normal, isRed ? 0.3206 : 0.3204));
  const tangent = normalizeVec3(crossVec3(vec3(0, 0, 1), RUNE_AXIS));
  const plates: ArmorPlateDef[] = [];

  for (let i = 0; i < 5; i++) {
    const phase = (TWO_PI * i) / 5;
    const radial = addVec3(scaleVec3(tangent, Math.sin(phase)), vec3(0, 0, Math.cos(phase)));
    plates.push({
      armorId: i,
      localCenterM: scaleVec3(radial, 0.698),
      localNormal: normal,
      widthM: 0.31,
      heightM: 0.31,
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
  const plates: ArmorPlateDef[] = [
    {
      armorId: 0,
      localCenterM: vec3(-0.27431, 0, 1.00557),
      localNormal: normalizeVec3(vec3(-0.96593, 0, -0.25882)),
      widthM: 0.115,
      heightM: 0.1,
    },
    {
      armorId: 1,
      localCenterM: vec3(0.13778, 0.23719, 1.10725),
      localNormal: normalizeVec3(vec3(0.48296, 0.83652, -0.25882)),
      widthM: 0.115,
      heightM: 0.1,
    },
    {
      armorId: 2,
      localCenterM: vec3(0.13781, -0.23724, 1.2097),
      localNormal: normalizeVec3(vec3(0.48296, -0.83652, -0.25882)),
      widthM: 0.115,
      heightM: 0.1,
    },
  ];
  const baseYaw = isRed ? Math.PI : 0;
  // Exact 1:1 native CombatTargets.Outpost mount: yaw(baseYaw) * pitchX(+1.5°)
  const mount = mulQuat(
    quatFromAxisAngle(vec3(0, 0, 1), baseYaw),
    quatFromAxisAngle(vec3(1, 0, 0), 1.5 * DEG_TO_RAD),
  );

  return {
    targetId: isRed ? 11 : 111,
    kind: 'outpost-armor',
    team: ownerTeam,
    position: isRed ? vec3(3.10003, 3.86414, 0.35027) : vec3(-3.10002, -3.86445, 0.35027),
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
  const sign = isRed ? 1 : -1;
  const origin = vec3(sign * 11.611, 0, 0);
  const plates: ArmorPlateDef[] = [];

  const addPlate = (id: number, x: number, y: number, z: number, nx: number, ny: number) => {
    const normal = normalizeVec3(vec3(nx, ny, 0.88701));
    const exposed = id < 3 ? 1 : clamp(opening, 0, 1);
    if (exposed <= 0) return;
    const up = normalizeVec3(
      vec3(-normal.x * normal.z, -normal.y * normal.z, 1 - normal.z * normal.z),
    );
    const center = addVec3(
      addVec3(subVec3(vec3(x, y, z), origin), scaleVec3(normal, 0.0012)),
      scaleVec3(up, 0.053 * (1 - exposed)),
    );
    plates.push({
      armorId: id,
      localCenterM: center,
      localNormal: normal,
      widthM: 0.122,
      heightM: 0.106 * exposed,
    });
  };

  if (isRed) {
    addPlate(0, 11.45524, -0.0002, 1.07729, -0.46175, 0);
    addPlate(1, 11.65067, 0.11271, 1.07729, 0.23087, 0.39989);
    addPlate(2, 11.65074, -0.11299, 1.07729, 0.23087, -0.39989);
    addPlate(3, 11.45372, -0.0002, 0.68251, -0.46175, 0);
    addPlate(4, 11.68947, 0.13631, 0.68251, 0.23087, 0.39989);
    addPlate(5, 11.68981, -0.13611, 0.68251, 0.23087, -0.39989);
  } else {
    addPlate(0, -11.45683, -0.00012, 1.07729, 0.46175, 0);
    addPlate(1, -11.65233, 0.11267, 1.07729, -0.23087, 0.39989);
    addPlate(2, -11.65226, -0.11303, 1.07729, -0.23087, -0.39989);
    addPlate(3, -11.45372, 0.0002, 0.68251, 0.46175, 0);
    addPlate(4, -11.68981, 0.13611, 0.68251, -0.23087, 0.39989);
    addPlate(5, -11.68947, -0.13631, 0.68251, -0.23087, -0.39989);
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
