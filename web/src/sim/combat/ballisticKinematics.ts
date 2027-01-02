import { ARMOR_HIT_AREA } from '@/contracts/Armor';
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

/** Standard sea-level air density (kg/m^3, 15 degC) for quadratic aerodynamic drag. */
export const STANDARD_AIR_DENSITY_KG_M3 = 1.225;

/** Official 17mm UV fluorescent TPU projectile specs (17 mm diameter, ~3.2 g). */
export const PROJECTILE_17MM_DIAMETER_M = 0.017;
export const PROJECTILE_17MM_RADIUS_M = 0.0085;
export const PROJECTILE_17MM_MASS_KG = 0.0032;
export const PROJECTILE_17MM_CD = 0.47;

/**
 * Official RMUL 42mm Heavy (`重装`) dimpled golf-ball TPE projectile specs:
 * - Appearance: crisp white golf-ball dimpled sphere
 * - Diameter: 42.5 ± 0.5 mm (`0.0425 m`, radius `0.02125 m`)
 * - Mass: 41 ± 1 g (`0.041 kg`)
 * - Hardness & Material: Shore 90HA thermoplastic elastomer (`塑胶 TPE`)
 * - Aerodynamic drag: dimpled surface reduces `Cd` from smooth sphere `0.47` to `0.38`
 *   at 15-16.5 m/s (`Re ~ 4.5e4`), combined with 12.8x higher mass for lower deceleration.
 */
export const PROJECTILE_42MM_DIAMETER_M = 0.0425;
export const PROJECTILE_42MM_RADIUS_M = 0.02125;
export const PROJECTILE_42MM_MASS_KG = 0.041;
export const LUMINOUS_42MM_MASS_KG = 0.0445;
export const PROJECTILE_42MM_SHORE_HARDNESS_HA = 90;
export const PROJECTILE_42MM_CD_DIMPLED = 0.38;

/**
 * Specific quadratic aerodynamic drag factor `k = (rho * Cd * pi * r^2) / (2 * m)` [1/m]
 * for `a_drag = -k * |v| * v`.
 */
export function computeQuadraticDragFactor(
  radiusM: number,
  massKg: number,
  dragCoeffCd: number,
  airDensityKgM3 = STANDARD_AIR_DENSITY_KG_M3,
): number {
  const crossSectionAreaM2 = Math.PI * radiusM * radiusM;
  return (airDensityKgM3 * dragCoeffCd * crossSectionAreaM2) / (2 * massKg);
}

/** Precomputed 42.5 mm / 41 g / Cd=0.38 dimpled golf-ball TPE drag factor (~0.008053 1/m). */
export const PROJECTILE_42MM_DRAG_FACTOR = computeQuadraticDragFactor(
  PROJECTILE_42MM_RADIUS_M,
  PROJECTILE_42MM_MASS_KG,
  PROJECTILE_42MM_CD_DIMPLED,
);

export interface BallisticsSettings {
  gravityMps2: number;
  /** 17mm quadratic drag factor `k = (rho * Cd * A) / (2 * m)` [1/m]. */
  dragCoefficient: number;
  /** 42mm dimpled golf-ball TPE quadratic drag factor `k` [1/m] (~0.008053). */
  dragCoefficient42mm: number;
  /** 42mm projectile mass in kg (RMUL 41 g, RMUC 44.5 g). */
  mass42mmKg: number;
  /** 42mm dimpled sphere dimensionless drag coefficient `Cd` (`0.38` vs smooth `0.47`). */
  aerodynamicCd42mm: number;
  collisionRadius17mmM: number;
  /** Official 42.5 ± 0.5 mm diameter -> `0.02125 m` radius. */
  collisionRadius42mmM: number;
  minimumArmorIntervalSec: number;
  restSpeedMps: number;
  maximumBounces: number;
  groundRestitution: number;
  wallRestitution: number;
  hullRestitution: number;
  armorRestitution: number;
  tangentialFriction: number;
  /** Shore 90HA TPE restitution & friction for 42mm heavy projectiles (crisper rebound & lower rolling loss). */
  groundRestitution42mm: number;
  wallRestitution42mm: number;
  hullRestitution42mm: number;
  armorRestitution42mm: number;
  tangentialFriction42mm: number;
  /** Rolling resistance coefficient (`a_roll = mu_roll * g`) during 42mm TPE floor roll-out. */
  rollingFriction42mm: number;
  maxFlightSeconds: number;
  maxPostImpactSeconds: number;
  maxRestingSeconds: number;
}

export const DEFAULT_BALLISTICS_SETTINGS: BallisticsSettings = {
  gravityMps2: 9.7833,
  dragCoefficient: 0.0204,
  dragCoefficient42mm: PROJECTILE_42MM_DRAG_FACTOR,
  mass42mmKg: PROJECTILE_42MM_MASS_KG,
  aerodynamicCd42mm: PROJECTILE_42MM_CD_DIMPLED,
  collisionRadius17mmM: 0.0084,
  collisionRadius42mmM: PROJECTILE_42MM_RADIUS_M,
  minimumArmorIntervalSec: 0.05,
  restSpeedMps: 0.18,
  maximumBounces: 8,
  groundRestitution: 0.46,
  wallRestitution: 0.32,
  hullRestitution: 0.2,
  armorRestitution: 0.38,
  tangentialFriction: 0.16,
  groundRestitution42mm: 0.58,
  wallRestitution42mm: 0.46,
  hullRestitution42mm: 0.3,
  armorRestitution42mm: 0.5,
  tangentialFriction42mm: 0.09,
  rollingFriction42mm: 0.45,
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
  chamferM?: number;
  /** Bottom of the full screen still hidden by the moving base shield. */
  coveredHeightM?: number;
}

/** Test the contact point in full plate coordinates, including the four 45° cut corners. */
export function insideArmorArea(
  plate: Pick<ArmorPlateDef, 'widthM' | 'heightM' | 'chamferM' | 'coveredHeightM'>, x: number, y: number,
): boolean {
  const marginX = plate.widthM * 0.5 - Math.abs(x);
  const marginY = plate.heightM * 0.5 - Math.abs(y);
  // Metres. A small tolerance keeps exact boundaries inclusive after rigid transforms.
  const epsilon = 1e-9;
  return marginX >= -epsilon && marginY >= -epsilon &&
    marginX + marginY >= (plate.chamferM ?? 0) - epsilon &&
    y + plate.heightM * 0.5 >= (plate.coveredHeightM ?? 0) - epsilon;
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
  /** A received report has a wire shot ID and must never be published again. */
  remote?: boolean;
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
  /** True once this projectile has impacted any combat target (armor plate or hull); prevents duplicate damage. */
  hasHitTarget: boolean;
  firstImpactTimeSeconds: number;
  isResting: boolean;
  restingAgeSeconds: number;
  substepRemainderSeconds: number;
  isExpired: boolean;
}

export interface ArenaBounds {
  halfWidthX: number;
  halfDepthY: number;
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
  floorZAt?: (x: number, y: number) => number;
  /** Optional arena ID used to auto-resolve a registered MuJoCo arena collider. */
  arenaId?: ArenaId;
  /** Optional explicit 1:1 MuJoCo arena + props ballistics collider (overrides box fallback). */
  collider?: IArenaBallisticsCollider | null;
}

export const FIXED_BALLISTIC_STEP_SEC = 0.001; // 1 ms sub-stepping

export function dragFactorForAmmo(
  ammoType: ProjectileAmmoType,
  settings: BallisticsSettings = DEFAULT_BALLISTICS_SETTINGS,
): number {
  return ammoType === '42mm' ? settings.dragCoefficient42mm : settings.dragCoefficient;
}

export function tangentialFrictionForAmmo(
  ammoType: ProjectileAmmoType,
  settings: BallisticsSettings = DEFAULT_BALLISTICS_SETTINGS,
): number {
  return ammoType === '42mm' ? settings.tangentialFriction42mm : settings.tangentialFriction;
}

/** Deterministic 1 ms gravity + quadratic aerodynamic drag integrator (Z-up meters).
 * Supply scratch state in substep loops. The default returns independent vectors.
 */
export function stepBallisticKinematics(
  position: Vec3Tuple,
  velocity: Vec3Tuple,
  dt: number,
  settings: BallisticsSettings = DEFAULT_BALLISTICS_SETTINGS,
  ammoType: ProjectileAmmoType = '17mm',
  output = { position: vec3(0, 0, 0), velocity: vec3(0, 0, 0) },
): { position: Vec3Tuple; velocity: Vec3Tuple } {
  const speed = lengthVec3(velocity);
  const k = dragFactorForAmmo(ammoType, settings);
  const dragFactor = speed > 0 ? -k * speed : 0;
  const nextVel = output.velocity;
  const nextPos = output.position;
  nextVel.x = velocity.x + dragFactor * velocity.x * dt;
  nextVel.y = velocity.y + dragFactor * velocity.y * dt;
  nextVel.z = velocity.z + (dragFactor * velocity.z - settings.gravityMps2) * dt;
  nextPos.x = position.x + nextVel.x * dt;
  nextPos.y = position.y + nextVel.y * dt;
  nextPos.z = position.z + nextVel.z * dt;
  return output;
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
  const distanceM = Number.isFinite(params.dispersionDistanceM)
    ? clamp(Math.round(params.dispersionDistanceM), 0, 20)
    : 0;
  const angleSigma = distanceM === 0 ? 0 : Math.atan(ARMOR_HIT_AREA.widthM * 0.5 / distanceM) / 3.0;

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
  ammoType: ProjectileAmmoType = '17mm',
): number {
  const is42 = ammoType === '42mm';
  switch (material) {
    case 'ground':
      return is42 ? settings.groundRestitution42mm : settings.groundRestitution;
    case 'wall':
      return is42 ? settings.wallRestitution42mm : settings.wallRestitution;
    case 'hull':
      return is42 ? settings.hullRestitution42mm : settings.hullRestitution;
    case 'armor':
      return is42 ? settings.armorRestitution42mm : settings.armorRestitution;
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
  // Never snag on sphere exit (`t2`) when a rebounding projectile is moving outward from inside;
  // only report immediate contact (`0`) if starting inside and still moving inward toward center.
  const t2 = (-b + sqrtD) / (2 * a);
  if (t1 < 0 && t2 >= 0 && dotVec3(oc, seg) < 0) return 0;
  return null;
}

function gaussianPair(rng: () => number): [number, number] {
  const u1 = Math.max(1e-12, 1 - rng());
  const u2 = rng();
  const radius = Math.sqrt(-2 * Math.log(u1));
  const theta = TWO_PI * u2;
  return [radius * Math.cos(theta), radius * Math.sin(theta)];
}
