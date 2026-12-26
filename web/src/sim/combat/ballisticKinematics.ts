import type { ArenaId, QuatTuple, Vec3Tuple } from '@/contracts';
import type { RobotParameters, RuneMotionState } from '../types';
import type { IArenaBallisticsCollider } from '../physics/ArenaBallisticsCollider';
import {
  addVec3,
  clamp,
  crossVec3,
  dotVec3,
  lengthVec3,
  normalizeVec3,
  scaleVec3,
  subVec3,
  TWO_PI,
  vec3,
} from '../math3d';

export type ProjectileAmmoType = '17mm' | '42mm';

export type BallisticSurfaceKind =
  | 'arena'
  | 'dynamic-prop'
  | 'robot-hull'
  | 'robot-armor'
  | 'outpost-armor'
  | 'base-armor'
  | 'power-rune-blade';

export type BallisticMaterial = 'ground' | 'wall' | 'hull' | 'armor';

export interface BallisticsSettings {
  gravityMps2: number;
  dragCoefficient: number;
  collisionRadius17mmM: number;
  collisionRadius42mmM: number;
  minimumDamageSpeedMps: number;
  minimumArmorIntervalSec: number;
  restSpeedMps: number;
  maximumBounces: number;
  groundRestitution: number;
  wallRestitution: number;
  hullRestitution: number;
  armorRestitution: number;
  tangentialFriction: number;
  maxFlightSeconds: number;
  maxPostImpactSeconds: number;
  maxRestingSeconds: number;
}

export const DEFAULT_BALLISTICS_SETTINGS: BallisticsSettings = {
  gravityMps2: 9.7833,
  dragCoefficient: 0.0204,
  collisionRadius17mmM: 0.0084,
  collisionRadius42mmM: 0.021,
  minimumDamageSpeedMps: 12.0,
  minimumArmorIntervalSec: 0.05,
  restSpeedMps: 0.18,
  maximumBounces: 8,
  groundRestitution: 0.46,
  wallRestitution: 0.32,
  hullRestitution: 0.2,
  armorRestitution: 0.38,
  tangentialFriction: 0.16,
  maxFlightSeconds: 6.0,
  maxPostImpactSeconds: 3.5,
  maxRestingSeconds: 15.0,
};

export interface ArmorPlateDef {
  armorId: number; // 0..3 for robots, 0..2 for outpost, 0..5 for base, 0..4 for rune
  localCenterM: Vec3Tuple;
  localNormal: Vec3Tuple;
  widthM: number;
  heightM: number;
}

export interface CombatTarget {
  targetId: number;
  kind: 'robot-armor' | 'outpost-armor' | 'base-armor' | 'power-rune-blade';
  team: 'red' | 'blue';
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  hullRadiusM: number;
  hullHeightM: number;
  armorPlates: readonly ArmorPlateDef[];
  isAlive: boolean;
  isEnemy?: boolean;
  runeMotion?: RuneMotionState;
  litMask?: number;
  runeBlanking?: boolean;
  hitDeadlineSec?: number;
}

export interface ArmorHitEvent0x0206 {
  shooterId: number;
  shotId: number;
  targetId: number;
  armorId: number; // 0..3 on robots (2027 0x0206)
  surfaceKind: BallisticSurfaceKind;
  ammoType: ProjectileAmmoType;
  hitPosXMm: number;
  hitPosYMm: number;
  worldPosition: Vec3Tuple;
  impactNormalSpeedMps: number;
  flightTimeSeconds: number;
}

export interface ProjectileInstance {
  id: number;
  shooterId: number;
  ammoType: ProjectileAmmoType;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  ageSeconds: number;
  spawnTimeSeconds: number;
  bounceCount: number;
  hasImpacted: boolean;
  firstImpactTimeSeconds: number;
  isResting: boolean;
  restingAgeSeconds: number;
  substepRemainderSeconds: number;
  isExpired: boolean;
}

export interface ArenaBounds {
  halfWidthX: number;
  halfDepthY: number;
  floorZAt?: (x: number, y: number) => number;
  /** Optional arena ID used to auto-resolve a registered MuJoCo arena collider. */
  arenaId?: ArenaId;
  /** Optional explicit 1:1 MuJoCo arena + props ballistics collider (overrides box fallback). */
  collider?: IArenaBallisticsCollider | null;
}

export const FIXED_BALLISTIC_STEP_SEC = 0.001; // 1 ms sub-stepping

/** Deterministic 1 ms gravity + quadratic aerodynamic drag integrator (Z-up meters). */
export function stepBallisticKinematics(
  position: Vec3Tuple,
  velocity: Vec3Tuple,
  dt: number,
  settings: BallisticsSettings = DEFAULT_BALLISTICS_SETTINGS,
): { position: Vec3Tuple; velocity: Vec3Tuple } {
  const speed = lengthVec3(velocity);
  const dragFactor = speed > 0 ? -settings.dragCoefficient * speed : 0;
  const nextVel: Vec3Tuple = {
    x: velocity.x + dragFactor * velocity.x * dt,
    y: velocity.y + dragFactor * velocity.y * dt,
    z: velocity.z + (dragFactor * velocity.z - settings.gravityMps2) * dt,
  };
  const nextPos: Vec3Tuple = {
    x: position.x + nextVel.x * dt,
    y: position.y + nextVel.y * dt,
    z: position.z + nextVel.z * dt,
  };
  return { position: nextPos, velocity: nextVel };
}

/**
 * Gaussian muzzle velocity + angular cone dispersion driven by `RobotParameters`.
 * Truncated at 3-sigma to eliminate out-of-envelope outliers without boundary clumping.
 */
export function sampleDispersedVelocity(
  forward: Vec3Tuple,
  nominalSpeedMps: number,
  params: Pick<RobotParameters, 'projectileSpeedRangeMps' | 'dispersionDistanceM'>,
  rng: () => number = Math.random,
): Vec3Tuple {
  const dir = normalizeVec3(forward);
  const clampedRange = Number.isFinite(params.projectileSpeedRangeMps)
    ? clamp(params.projectileSpeedRangeMps, 0, 5.0)
    : 0;
  const speedSigma = clampedRange / 6.0;
  const distanceM = clamp(Math.round(params.dispersionDistanceM), 0, 20);
  const angleSigma = distanceM === 0 ? 0 : Math.atan(0.0675 / distanceM) / 3.0;

  let speed = nominalSpeedMps;
  if (speedSigma > 0) {
    let g = 0;
    for (let i = 0; i < 16; i++) {
      g = gaussianPair(rng)[0];
      if (Math.abs(g) <= 3) break;
    }
    speed = Math.max(1, nominalSpeedMps + speedSigma * clamp(g, -3, 3));
  }

  if (angleSigma <= 0) return scaleVec3(dir, speed);

  let gx = 0;
  let gy = 0;
  let r = 0;
  for (let i = 0; i < 16; i++) {
    [gx, gy] = gaussianPair(rng);
    r = Math.sqrt(gx * gx + gy * gy);
    if (r > 1e-9 && r <= 3) break;
  }
  if (r <= 1e-9 || r > 3) return scaleVec3(dir, speed);

  const refAxis = Math.abs(dir.z) < 0.9999 ? vec3(0, 0, 1) : vec3(0, 1, 0);
  const lateral = normalizeVec3(crossVec3(refAxis, dir));
  const up = crossVec3(dir, lateral);
  const tangent = addVec3(scaleVec3(lateral, gx / r), scaleVec3(up, gy / r));
  const polar = r * angleSigma;
  const dispersedDir = normalizeVec3(
    addVec3(scaleVec3(dir, Math.cos(polar)), scaleVec3(tangent, Math.sin(polar))),
  );
  return scaleVec3(dispersedDir, speed);
}

export function restitutionForMaterial(
  material: BallisticMaterial,
  settings: BallisticsSettings,
): number {
  switch (material) {
    case 'ground':
      return settings.groundRestitution;
    case 'wall':
      return settings.wallRestitution;
    case 'hull':
      return settings.hullRestitution;
    case 'armor':
      return settings.armorRestitution;
  }
}

export function reflectBallisticVelocity(
  velocity: Vec3Tuple,
  normal: Vec3Tuple,
  restitution: number,
  tangentialFriction: number,
): Vec3Tuple {
  const vn = dotVec3(velocity, normal);
  if (vn >= 0) return { ...velocity };
  const tangent = subVec3(velocity, scaleVec3(normal, vn));
  const reflectedNormal = scaleVec3(normal, -vn * restitution);
  return addVec3(scaleVec3(tangent, 1 - tangentialFriction), reflectedNormal);
}

export function intersectRaySphere(
  origin: Vec3Tuple,
  seg: Vec3Tuple,
  center: Vec3Tuple,
  radius: number,
): number | null {
  const a = dotVec3(seg, seg);
  if (a < 1e-12) return null;
  const oc = subVec3(origin, center);
  const b = 2 * dotVec3(oc, seg);
  const c = dotVec3(oc, oc) - radius * radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t1 = (-b - sqrtD) / (2 * a);
  if (t1 >= 0 && t1 <= 1) return t1;
  const t2 = (-b + sqrtD) / (2 * a);
  if (t2 >= 0 && t2 <= 1) return t2;
  return null;
}

function gaussianPair(rng: () => number): [number, number] {
  const u1 = Math.max(1e-12, 1 - rng());
  const u2 = rng();
  const radius = Math.sqrt(-2 * Math.log(u1));
  const theta = TWO_PI * u2;
  return [radius * Math.cos(theta), radius * Math.sin(theta)];
}
