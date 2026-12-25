import type { QuatTuple, RenderProjectileState, Vec3Tuple } from '@/contracts';
import type { RobotParameters, RuneMotionState } from '../types';
import { runeMotionAngleAt } from '../types';
import {
  addVec3,
  clamp,
  crossVec3,
  directionFromYawPitch,
  distanceSqVec3,
  distanceVec3,
  dotVec3,
  lengthSqVec3,
  lengthVec3,
  lerpVec3,
  normalizeVec3,
  quatFromAxisAngle,
  rotateVec3ByQuat,
  scaleVec3,
  subVec3,
  TWO_PI,
  vec3,
  wrapAngleRad,
} from '../math3d';

export type ProjectileAmmoType = '17mm' | '42mm';

export type BallisticSurfaceKind =
  | 'arena'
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
  gravityMps2: 9.81,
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
}

export interface AutoAimRequest {
  shooterId: number;
  muzzlePosition: Vec3Tuple;
  cameraForward: Vec3Tuple;
  cameraPosition?: Vec3Tuple;
  cameraUp?: Vec3Tuple;
  gimbalPivot?: Vec3Tuple;
  barrelLengthM?: number;
  projectileSpeedMps: number;
  halfFovRad: number;
  minPitchRad?: number;
  maxPitchRad?: number;
  targets: readonly CombatTarget[];
  preferredTargetId?: number | null;
  mode?: 'off' | 'enemy' | 'both';
  settings?: BallisticsSettings;
}

export interface AutoAimSolution {
  targetId: number;
  armorId: number;
  kind: CombatTarget['kind'];
  yawRad: number;
  pitchRad: number;
  flightTimeSeconds: number;
  predictedHitPosition: Vec3Tuple;
  missDistanceMm: number;
  screenCenterAngleRad: number;
  firePermitted: boolean;
}

export const RUNE_AXIS = normalizeVec3({ x: 1, y: -1, z: 0 });
export const FIXED_BALLISTIC_STEP_SEC = 0.001; // 1 ms sub-stepping

/** Deterministic 1 ms gravity + quadratic aerodynamic drag integrator (Z-up meters) */
export function stepBallisticKinematics(
  position: Vec3Tuple,
  velocity: Vec3Tuple,
  dt: number,
  settings: BallisticsSettings = DEFAULT_BALLISTICS_SETTINGS,
): { position: Vec3Tuple; velocity: Vec3Tuple } {
  const speed = lengthVec3(velocity);
  const dragFactor = speed > 0 ? -settings.dragCoefficient * speed : 0;
  const ax = dragFactor * velocity.x;
  const ay = dragFactor * velocity.y;
  const az = dragFactor * velocity.z - settings.gravityMps2;
  const nextVel: Vec3Tuple = {
    x: velocity.x + ax * dt,
    y: velocity.y + ay * dt,
    z: velocity.z + az * dt,
  };
  const nextPos: Vec3Tuple = {
    x: position.x + nextVel.x * dt,
    y: position.y + nextVel.y * dt,
    z: position.z + nextVel.z * dt,
  };
  return { position: nextPos, velocity: nextVel };
}

function gaussianPair(rng: () => number): [number, number] {
  const u1 = Math.max(1e-12, 1 - rng());
  const u2 = rng();
  const radius = Math.sqrt(-2 * Math.log(u1));
  const theta = TWO_PI * u2;
  return [radius * Math.cos(theta), radius * Math.sin(theta)];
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
  const speedRange = Math.max(0, params.projectileSpeedRangeMps);
  const speedSigma = speedRange / 6.0;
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

  if (angleSigma <= 0) {
    return scaleVec3(dir, speed);
  }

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

interface PlateWorldFrame {
  center: Vec3Tuple;
  normal: Vec3Tuple;
  right: Vec3Tuple;
  up: Vec3Tuple;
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

/** Build official 2027 Power Rune CombatTarget */
export function buildPowerRuneTarget(
  team: 'red' | 'blue',
  motion: RuneMotionState,
  litMask: number,
  hitDeadlineSec = Number.POSITIVE_INFINITY,
): CombatTarget {
  const isRed = team === 'red';
  const normal = isRed ? RUNE_AXIS : scaleVec3(RUNE_AXIS, -1);
  const pivot = addVec3(vec3(0, 0, 2.597), scaleVec3(normal, isRed ? 0.3206 : 0.3204));
  const tangent = normalizeVec3(crossVec3(vec3(0, 0, 1), RUNE_AXIS));
  const plates: ArmorPlateDef[] = [];
  for (let i = 0; i < 5; i++) {
    const phase = (TWO_PI * i) / 5;
    const radial = addVec3(
      scaleVec3(tangent, Math.sin(phase)),
      vec3(0, 0, Math.cos(phase)),
    );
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
  };
}

/** Build official 2027 Outpost CombatTarget (3 spinning armor plates) */
export function buildOutpostTarget(
  team: 'red' | 'blue',
  angleRad: number,
  angularSpeedRadS: number,
  isAlive: boolean,
): CombatTarget {
  const isRed = team === 'red';
  const plates: ArmorPlateDef[] = [
    { armorId: 0, localCenterM: vec3(-0.27431, 0, 1.00557), localNormal: normalizeVec3(vec3(-0.96593, 0, -0.25882)), widthM: 0.115, heightM: 0.1 },
    { armorId: 1, localCenterM: vec3(0.13778, 0.23719, 1.10725), localNormal: normalizeVec3(vec3(0.48296, 0.83652, -0.25882)), widthM: 0.115, heightM: 0.1 },
    { armorId: 2, localCenterM: vec3(0.13781, -0.23724, 1.2097), localNormal: normalizeVec3(vec3(0.48296, -0.83652, -0.25882)), widthM: 0.115, heightM: 0.1 },
  ];
  const baseYaw = isRed ? Math.PI : 0;
  return {
    targetId: isRed ? 11 : 111,
    kind: 'outpost-armor',
    team,
    position: isRed ? vec3(3.10003, 3.86414, 0.35027) : vec3(-3.10002, -3.86445, 0.35027),
    orientation: quatFromAxisAngle(vec3(0, 0, 1), baseYaw + angleRad),
    linearVelocity: vec3(0, 0, 0),
    angularVelocity: vec3(0, 0, angularSpeedRadS),
    hullRadiusM: 0.28,
    hullHeightM: 1.5,
    armorPlates: plates,
    isAlive,
  };
}

/** Build official 2027 Base CombatTarget (6 inclined armor plates) */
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
    const up = normalizeVec3(vec3(-normal.x * normal.z, -normal.y * normal.z, 1 - normal.z * normal.z));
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

interface SweepHit {
  fraction: number;
  position: Vec3Tuple;
  normal: Vec3Tuple;
  material: BallisticMaterial;
  kind: BallisticSurfaceKind;
  targetId: number;
  armorId: number;
  localXMm: number;
  localYMm: number;
}

/**
 * 1 ms sub-stepped Ballistics & Collision Engine with resting floor pellets
 * and 2027 `0x0206` local armor hit reporting.
 */
export class BallisticsEngine {
  private readonly settings: BallisticsSettings;
  private readonly projectiles: ProjectileInstance[] = [];
  private readonly lastArmorHitTime = new Map<string, number>();
  private nextShotId = 1;
  private simClockSec = 0;

  constructor(settings: Partial<BallisticsSettings> = {}) {
    this.settings = { ...DEFAULT_BALLISTICS_SETTINGS, ...settings };
  }

  get config(): BallisticsSettings {
    return this.settings;
  }

  get activeProjectiles(): readonly ProjectileInstance[] {
    return this.projectiles;
  }

  clear(): void {
    this.projectiles.length = 0;
    this.lastArmorHitTime.clear();
  }

  spawnProjectile(
    shooterId: number,
    position: Vec3Tuple,
    forward: Vec3Tuple,
    nominalSpeedMps: number,
    ammoType: ProjectileAmmoType = '17mm',
    dispersion?: Pick<RobotParameters, 'projectileSpeedRangeMps' | 'dispersionDistanceM'>,
    rng: () => number = Math.random,
  ): ProjectileInstance {
    const velocity = dispersion
      ? sampleDispersedVelocity(forward, nominalSpeedMps, dispersion, rng)
      : scaleVec3(normalizeVec3(forward), nominalSpeedMps);
    const shot: ProjectileInstance = {
      id: this.nextShotId++,
      shooterId,
      ammoType,
      position: { ...position },
      velocity,
      ageSeconds: 0,
      spawnTimeSeconds: this.simClockSec,
      bounceCount: 0,
      hasImpacted: false,
      firstImpactTimeSeconds: -1,
      isResting: false,
      restingAgeSeconds: 0,
      substepRemainderSeconds: 0,
      isExpired: false,
    };
    this.projectiles.push(shot);
    return shot;
  }

  step(
    dt: number,
    targets: readonly CombatTarget[],
    bounds: ArenaBounds,
  ): ArmorHitEvent0x0206[] {
    if (dt <= 0 || !Number.isFinite(dt)) return [];
    const hits: ArmorHitEvent0x0206[] = [];
    this.simClockSec += dt;

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      if (p.isExpired) {
        this.projectiles.splice(i, 1);
        continue;
      }

      if (p.isResting) {
        p.velocity = vec3(0, 0, 0);
        p.ageSeconds += dt;
        p.restingAgeSeconds += dt;
        if (p.restingAgeSeconds >= this.settings.maxRestingSeconds) {
          p.isExpired = true;
          this.projectiles.splice(i, 1);
        }
        continue;
      }

      const accumulated = p.substepRemainderSeconds + dt;
      const stepCount = Math.floor(accumulated / FIXED_BALLISTIC_STEP_SEC);
      p.substepRemainderSeconds = accumulated - stepCount * FIXED_BALLISTIC_STEP_SEC;

      const radius =
        p.ammoType === '42mm'
          ? this.settings.collisionRadius42mmM
          : this.settings.collisionRadius17mmM;

      for (let s = 0; s < stepCount && !p.isResting && !p.isExpired; s++) {
        const deadline =
          p.hasImpacted && p.firstImpactTimeSeconds >= 0
            ? Math.min(
                this.settings.maxFlightSeconds,
                p.firstImpactTimeSeconds + this.settings.maxPostImpactSeconds,
              )
            : this.settings.maxFlightSeconds;

        if (p.ageSeconds >= deadline || p.position.z < -0.5) {
          p.isExpired = true;
          break;
        }

        const start = p.position;
        const { position: end, velocity: nextVel } = stepBallisticKinematics(
          start,
          p.velocity,
          FIXED_BALLISTIC_STEP_SEC,
          this.settings,
        );
        const nextAge = p.ageSeconds + FIXED_BALLISTIC_STEP_SEC;
        // Relative offset from current frame targets to substep moment
        const targetOffsetSec = (s - stepCount) * FIXED_BALLISTIC_STEP_SEC;

        const hit = this.sweepSegment(start, end, radius, p.shooterId, targets, bounds, targetOffsetSec);
        if (!hit) {
          p.position = end;
          p.velocity = nextVel;
          p.ageSeconds = nextAge;
          continue;
        }

        const normal = normalizeVec3(hit.normal, vec3(0, 0, 1));
        const contactPos = addVec3(lerpVec3(start, end, clamp(hit.fraction, 0, 1)), scaleVec3(normal, 0.0001));
        const normalSpeed = Math.max(0, -dotVec3(nextVel, normal));
        const totalSpeed = lengthVec3(nextVel);

        if (!p.hasImpacted) {
          const damageEvent = this.tryBuildDamageEvent(p, hit, normalSpeed, totalSpeed, nextAge);
          if (damageEvent) hits.push(damageEvent);
        }

        const outgoing = this.reflectVelocity(nextVel, normal, this.restitutionFor(hit.material));
        const outgoingSpeed = lengthVec3(outgoing);
        p.bounceCount++;
        p.hasImpacted = true;
        if (p.firstImpactTimeSeconds < 0) p.firstImpactTimeSeconds = nextAge;
        p.ageSeconds = nextAge;
        p.position = contactPos;

        const staticGround =
          hit.kind === 'arena' &&
          hit.material === 'ground' &&
          normal.z >= 0.7 &&
          contactPos.z >= -0.5;
        const restingOnGround =
          staticGround &&
          (outgoingSpeed <= this.settings.restSpeedMps ||
            Math.abs(dotVec3(outgoing, normal)) < 0.45);
        const settledAfterBounces =
          staticGround &&
          ((p.bounceCount >= Math.min(4, this.settings.maximumBounces) && outgoingSpeed <= 1.25) ||
            p.bounceCount >= this.settings.maximumBounces * 2);

        if (restingOnGround || settledAfterBounces) {
          p.isResting = true;
          p.velocity = vec3(0, 0, 0);
          p.restingAgeSeconds = 0;
        } else {
          p.velocity = outgoing;
        }
      }

      if (p.isExpired) {
        this.projectiles.splice(i, 1);
      }
    }

    return hits;
  }

  getRenderProjectiles(): RenderProjectileState[] {
    return this.projectiles.map((p) => ({
      id: p.id,
      ammoType: p.ammoType,
      position: { ...p.position },
      velocity: { ...p.velocity },
      isResting: p.isResting,
    }));
  }

  private sweepSegment(
    start: Vec3Tuple,
    end: Vec3Tuple,
    radius: number,
    shooterId: number,
    targets: readonly CombatTarget[],
    bounds: ArenaBounds,
    targetOffsetSec: number,
  ): SweepHit | null {
    let best: SweepHit | null = null;
    const seg = subVec3(end, start);
    const segLen = lengthVec3(seg);
    const mid = scaleVec3(addVec3(start, end), 0.5);

    // 1. Check armor plates (OBB front plane intersection) & robot hulls (sphere/cylinder)
    for (const target of targets) {
      if (target.targetId === shooterId || !target.isAlive) continue;
      const targetPos = addVec3(target.position, scaleVec3(target.linearVelocity, targetOffsetSec));
      const cullR = Math.max(1.2, target.hullRadiusM + 0.8) + segLen;
      if (distanceSqVec3(mid, targetPos) > cullR * cullR) continue;

      // Armor plate OBB sweeps
      for (const plate of target.armorPlates) {
        const frame = predictArmorPlateFrame(target, plate, targetOffsetSec);
        const d0 = dotVec3(subVec3(start, frame.center), frame.normal);
        const d1 = dotVec3(subVec3(end, frame.center), frame.normal);
        // Must approach from front side of plate (within sphere radius)
        if (d0 < -radius - 0.02 || d1 > radius) continue;
        const denom = d0 - d1;
        if (denom <= 1e-7) continue;
        const frac = clamp((d0 - radius) / denom, 0, 1);
        if (best && frac >= best.fraction) continue;

        const hitPos = lerpVec3(start, end, frac);
        const rel = subVec3(hitPos, frame.center);
        const localX = dotVec3(rel, frame.right);
        const localY = dotVec3(rel, frame.up);
        const halfW = plate.widthM * 0.5 + radius;
        const halfH = plate.heightM * 0.5 + radius;
        if (Math.abs(localX) > halfW || Math.abs(localY) > halfH) continue;

        best = {
          fraction: frac,
          position: hitPos,
          normal: frame.normal,
          material: 'armor',
          kind: target.kind,
          targetId: target.targetId,
          armorId: plate.armorId,
          localXMm: Math.round(localX * 1000),
          localYMm: Math.round(localY * 1000),
        };
      }

      // Hull sphere fallback (stops shots from passing through chassis behind armor)
      if (target.hullRadiusM > 0) {
        const hullCenter = vec3(
          targetPos.x,
          targetPos.y,
          targetPos.z + target.hullHeightM * 0.35,
        );
        const hullR = target.hullRadiusM + radius;
        const hitFrac = intersectRaySphere(start, seg, hullCenter, hullR);
        if (hitFrac !== null && (!best || hitFrac < best.fraction)) {
          const hitPos = lerpVec3(start, end, hitFrac);
          const normal = normalizeVec3(subVec3(hitPos, hullCenter), vec3(0, 0, 1));
          best = {
            fraction: hitFrac,
            position: hitPos,
            normal,
            material: 'hull',
            kind: 'robot-hull',
            targetId: target.targetId,
            armorId: 0,
            localXMm: 0,
            localYMm: 0,
          };
        }
      }
    }

    // 2. Floor contact
    const floorZ = bounds.floorZAt ? bounds.floorZAt(end.x, end.y) : 0;
    const z0 = start.z - (floorZ + radius);
    const z1 = end.z - (floorZ + radius);
    if (z1 <= 0 && z0 >= -0.05) {
      const denom = z0 - z1;
      const frac = denom > 1e-7 ? clamp(z0 / denom, 0, 1) : 0;
      if (!best || frac < best.fraction) {
        best = {
          fraction: frac,
          position: lerpVec3(start, end, frac),
          normal: vec3(0, 0, 1),
          material: 'ground',
          kind: 'arena',
          targetId: 0,
          armorId: 0,
          localXMm: 0,
          localYMm: 0,
        };
      }
    }

    // 3. Perimeter walls
    const wallPlanes: Array<{ val0: number; val1: number; limit: number; normal: Vec3Tuple }> = [
      { val0: bounds.halfWidthX - radius - start.x, val1: bounds.halfWidthX - radius - end.x, limit: bounds.halfWidthX, normal: vec3(-1, 0, 0) },
      { val0: start.x - (-bounds.halfWidthX + radius), val1: end.x - (-bounds.halfWidthX + radius), limit: bounds.halfWidthX, normal: vec3(1, 0, 0) },
      { val0: bounds.halfDepthY - radius - start.y, val1: bounds.halfDepthY - radius - end.y, limit: bounds.halfDepthY, normal: vec3(0, -1, 0) },
      { val0: start.y - (-bounds.halfDepthY + radius), val1: end.y - (-bounds.halfDepthY + radius), limit: bounds.halfDepthY, normal: vec3(0, 1, 0) },
    ];
    for (const w of wallPlanes) {
      if (w.val1 <= 0 && w.val0 >= -0.05) {
        const denom = w.val0 - w.val1;
        const frac = denom > 1e-7 ? clamp(w.val0 / denom, 0, 1) : 0;
        if (!best || frac < best.fraction) {
          best = {
            fraction: frac,
            position: lerpVec3(start, end, frac),
            normal: w.normal,
            material: 'wall',
            kind: 'arena',
            targetId: 0,
            armorId: 0,
            localXMm: 0,
            localYMm: 0,
          };
        }
      }
    }

    return best;
  }

  private tryBuildDamageEvent(
    shot: ProjectileInstance,
    hit: SweepHit,
    normalSpeed: number,
    totalSpeed: number,
    ageSeconds: number,
  ): ArmorHitEvent0x0206 | null {
    if (
      hit.kind !== 'robot-armor' &&
      hit.kind !== 'outpost-armor' &&
      hit.kind !== 'base-armor' &&
      hit.kind !== 'power-rune-blade'
    ) {
      return null;
    }

    const qualifies =
      hit.kind === 'base-armor'
        ? normalSpeed > 3.0 && totalSpeed > this.settings.minimumDamageSpeedMps
        : normalSpeed > this.settings.minimumDamageSpeedMps;
    if (!qualifies) return null;

    const reportedSpeed =
      hit.kind === 'base-armor' ? Math.max(normalSpeed, totalSpeed) : normalSpeed;
    const key = `${shot.shooterId}:${hit.targetId}:${hit.armorId}`;
    const absoluteTime = shot.spawnTimeSeconds + ageSeconds;
    const prev = this.lastArmorHitTime.get(key);
    if (prev !== undefined && absoluteTime - prev + 1e-8 < this.settings.minimumArmorIntervalSec) {
      return null;
    }

    this.lastArmorHitTime.set(key, absoluteTime);
    return {
      shooterId: shot.shooterId,
      shotId: shot.id,
      targetId: hit.targetId,
      armorId: hit.armorId,
      surfaceKind: hit.kind,
      ammoType: shot.ammoType,
      hitPosXMm: hit.localXMm,
      hitPosYMm: hit.localYMm,
      worldPosition: hit.position,
      impactNormalSpeedMps: reportedSpeed,
      flightTimeSeconds: ageSeconds,
    };
  }

  private restitutionFor(material: BallisticMaterial): number {
    switch (material) {
      case 'ground':
        return this.settings.groundRestitution;
      case 'wall':
        return this.settings.wallRestitution;
      case 'hull':
        return this.settings.hullRestitution;
      case 'armor':
        return this.settings.armorRestitution;
    }
  }

  private reflectVelocity(velocity: Vec3Tuple, normal: Vec3Tuple, restitution: number): Vec3Tuple {
    const vn = dotVec3(velocity, normal);
    if (vn >= 0) return { ...velocity };
    const tangent = subVec3(velocity, scaleVec3(normal, vn));
    const reflectedNormal = scaleVec3(normal, -vn * restitution);
    return addVec3(scaleVec3(tangent, 1 - this.settings.tangentialFriction), reflectedNormal);
  }
}

function intersectRaySphere(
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

// =============================================================================
// Shooter-Side Ballistic Lead Auto-Aim Solver (Target Velocity + Spinning Armor)
// =============================================================================

const AUTO_AIM_MAX_FLIGHT_SEC = 4.0;
const AUTO_AIM_INTERCEPT_ITERS = 8;
const AUTO_AIM_CONVERGENCE_M = 0.02;
const PITCH_SEARCH_MIN_RAD = -0.6;
const PITCH_SEARCH_MAX_RAD = 1.42;

function tryHeightAtRange(
  pitchRad: number,
  horizontalDist: number,
  launchSpeed: number,
  yawRad: number,
  settings: BallisticsSettings,
): { height: number; time: number; position: Vec3Tuple; velocity: Vec3Tuple } | null {
  const hSpeed = launchSpeed * Math.cos(pitchRad);
  let velocity = vec3(
    hSpeed * Math.cos(yawRad),
    hSpeed * Math.sin(yawRad),
    launchSpeed * Math.sin(pitchRad),
  );
  let prev = vec3(0, 0, 0);
  let elapsed = 0;
  const steps = Math.floor(AUTO_AIM_MAX_FLIGHT_SEC / FIXED_BALLISTIC_STEP_SEC);

  for (let i = 0; i < steps; i++) {
    const stepped = stepBallisticKinematics(prev, velocity, FIXED_BALLISTIC_STEP_SEC, settings);
    elapsed += FIXED_BALLISTIC_STEP_SEC;
    const horiz = Math.hypot(stepped.position.x, stepped.position.y);
    if (horiz >= horizontalDist) {
      const prevHoriz = Math.hypot(prev.x, prev.y);
      const frac = clamp((horizontalDist - prevHoriz) / Math.max(1e-8, horiz - prevHoriz), 0, 1);
      const pos = lerpVec3(prev, stepped.position, frac);
      const vel = lerpVec3(velocity, stepped.velocity, frac);
      return {
        height: pos.z,
        time: elapsed - FIXED_BALLISTIC_STEP_SEC + frac * FIXED_BALLISTIC_STEP_SEC,
        position: pos,
        velocity: vel,
      };
    }
    if (stepped.position.z < -10 || lengthSqVec3(stepped.velocity) < 1e-6) return null;
    prev = stepped.position;
    velocity = stepped.velocity;
  }
  return null;
}

function trySolveBallisticPitch(
  horizontalDist: number,
  verticalDist: number,
  launchSpeed: number,
  yawRad: number,
  settings: BallisticsSettings,
): { pitchRad: number; flightTimeSec: number; impactPos: Vec3Tuple; impactVel: Vec3Tuple } | null {
  const samples = 24;
  let hasPrev = false;
  let prevPitch = PITCH_SEARCH_MIN_RAD;
  let prevErr = 0;

  for (let i = 0; i <= samples; i++) {
    const currentPitch =
      PITCH_SEARCH_MIN_RAD + ((PITCH_SEARCH_MAX_RAD - PITCH_SEARCH_MIN_RAD) * i) / samples;
    const res = tryHeightAtRange(currentPitch, horizontalDist, launchSpeed, yawRad, settings);
    if (!res) continue;

    const err = res.height - verticalDist;
    if (!hasPrev) {
      hasPrev = true;
      prevPitch = currentPitch;
      prevErr = err;
      if (Math.abs(err) < 0.00025) {
        return {
          pitchRad: currentPitch,
          flightTimeSec: res.time,
          impactPos: res.position,
          impactVel: res.velocity,
        };
      }
      continue;
    }

    if (Math.sign(prevErr) === Math.sign(err)) {
      prevPitch = currentPitch;
      prevErr = err;
      continue;
    }

    let low = prevPitch;
    let high = currentPitch;
    let lowErr = prevErr;
    let best = res;

    for (let iter = 0; iter < 18; iter++) {
      const mid = (low + high) * 0.5;
      const midRes = tryHeightAtRange(mid, horizontalDist, launchSpeed, yawRad, settings);
      if (!midRes) {
        high = mid;
        continue;
      }
      best = midRes;
      const midErr = midRes.height - verticalDist;
      if (Math.abs(midErr) < 0.00025) {
        low = high = mid;
        break;
      }
      if (Math.sign(lowErr) === Math.sign(midErr)) {
        low = mid;
        lowErr = midErr;
      } else {
        high = mid;
      }
    }

    return {
      pitchRad: (low + high) * 0.5,
      flightTimeSec: best.time,
      impactPos: best.position,
      impactVel: best.velocity,
    };
  }
  return null;
}

/**
 * Computes shooter-side ballistic lead Auto-Aim solution compensating:
 * - Gravity (`9.81 m/s²`) and aerodynamic drag
 * - Target linear velocity (`linearVelocity`)
 * - Target spinning armor plates (`angularVelocity` & `runeMotion`)
 * - Barrel pivot offset (`gimbalPivot` + `barrelLengthM`)
 */
export function computeAutoAimSolution(request: AutoAimRequest): AutoAimSolution | null {
  const mode = request.mode ?? 'enemy';
  if (
    mode === 'off' ||
    request.projectileSpeedMps <= 0 ||
    !Number.isFinite(request.projectileSpeedMps) ||
    lengthSqVec3(request.cameraForward) < 1e-8
  ) {
    return null;
  }

  const settings = request.settings ?? DEFAULT_BALLISTICS_SETTINGS;
  const camFwd = normalizeVec3(request.cameraForward);
  let camRight = crossVec3(camFwd, request.cameraUp ?? vec3(0, 0, 1));
  if (lengthSqVec3(camRight) < 1e-8) {
    camRight = crossVec3(camFwd, Math.abs(camFwd.z) > 0.9 ? vec3(0, 1, 0) : vec3(0, 0, 1));
  }
  camRight = normalizeVec3(camRight);
  const camUp = crossVec3(camRight, camFwd);
  const fovOrigin = request.cameraPosition ?? request.gimbalPivot ?? request.muzzlePosition;
  const halfHTan = Math.tan(request.halfFovRad);
  const halfVTan = 0.75 * halfHTan;

  const shooterTeamIsRed = request.shooterId < 100;
  const candidates: AutoAimSolution[] = [];

  for (const target of request.targets) {
    if (!target.isAlive || target.targetId === request.shooterId || target.armorPlates.length === 0) {
      continue;
    }
    if (target.kind === 'power-rune-blade') {
      const expectedRuneId = shooterTeamIsRed ? 12 : 112;
      if (!target.litMask || target.targetId !== expectedRuneId) continue;
    } else if (mode === 'enemy') {
      const isEnemy = target.isEnemy ?? (target.team === 'red') !== shooterTeamIsRed;
      if (!isEnemy) continue;
    }

    for (const plate of target.armorPlates) {
      if (
        target.kind === 'power-rune-blade' &&
        ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
      ) {
        continue;
      }

      const frameNow = predictArmorPlateFrame(target, plate, 0);
      const sightLine = subVec3(frameNow.center, fovOrigin);
      const depth = dotVec3(camFwd, sightLine);
      if (
        depth <= 0 ||
        Math.abs(dotVec3(camRight, sightLine)) > depth * halfHTan ||
        Math.abs(dotVec3(camUp, sightLine)) > depth * halfVTan
      ) {
        continue;
      }

      // Iterative ballistic intercept with linear + angular velocity prediction
      let muzzle = request.muzzlePosition;
      let flightTime = distanceVec3(muzzle, frameNow.center) / request.projectileSpeedMps;
      let yaw = 0;
      let pitch = 0;
      let missDistanceM = Number.POSITIVE_INFINITY;
      let impactVel = vec3(0, 0, 0);
      let predictedPos = frameNow.center;
      let converged = false;

      for (let iter = 0; iter < AUTO_AIM_INTERCEPT_ITERS; iter++) {
        converged = false;
        const frameAtT = predictArmorPlateFrame(target, plate, flightTime);
        predictedPos = frameAtT.center;
        const rel = subVec3(predictedPos, muzzle);
        const hDist = Math.hypot(rel.x, rel.y);
        if (hDist < 1e-4) break;

        const toShooter = normalizeVec3(subVec3(muzzle, predictedPos));
        const minFacing =
          target.kind === 'base-armor' ? -0.25 : target.kind === 'outpost-armor' ? 0.25 : 0.2;
        if (dotVec3(frameAtT.normal, toShooter) < minFacing) break;

        const nextYaw = Math.atan2(rel.y, rel.x);
        const pitchSolved = trySolveBallisticPitch(
          hDist,
          rel.z,
          request.projectileSpeedMps,
          nextYaw,
          settings,
        );
        if (!pitchSolved) break;

        if (
          (request.minPitchRad !== undefined && pitchSolved.pitchRad < request.minPitchRad) ||
          (request.maxPitchRad !== undefined && pitchSolved.pitchRad > request.maxPitchRad)
        ) {
          break;
        }

        const nextMuzzle =
          request.gimbalPivot && request.barrelLengthM && request.barrelLengthM > 0
            ? addVec3(
                request.gimbalPivot,
                scaleVec3(directionFromYawPitch(nextYaw, pitchSolved.pitchRad), request.barrelLengthM),
              )
            : request.muzzlePosition;
        const muzzleShift = distanceVec3(nextMuzzle, muzzle);
        const frameNext = predictArmorPlateFrame(target, plate, pitchSolved.flightTimeSec);

        yaw = nextYaw;
        pitch = pitchSolved.pitchRad;
        impactVel = pitchSolved.impactVel;
        missDistanceM = distanceVec3(addVec3(pitchSolved.impactPos, muzzle), frameNext.center);
        converged = true;

        const dtDiff = Math.abs(pitchSolved.flightTimeSec - flightTime);
        flightTime = pitchSolved.flightTimeSec;
        muzzle = nextMuzzle;
        predictedPos = frameNext.center;
        if (dtDiff < 0.0005 && muzzleShift < 0.001) break;
      }

      const deadline = target.hitDeadlineSec ?? Number.POSITIVE_INFINITY;
      if (
        !converged ||
        flightTime >= deadline ||
        missDistanceM >= AUTO_AIM_CONVERGENCE_M ||
        !Number.isFinite(flightTime)
      ) {
        continue;
      }

      const finalFrame = predictArmorPlateFrame(target, plate, flightTime);
      const minNormalDot = target.kind === 'power-rune-blade' ? -12 : -1e-3;
      if (dotVec3(impactVel, finalFrame.normal) >= minNormalDot) continue;

      const aimDir = normalizeVec3(subVec3(predictedPos, fovOrigin));
      const screenAngle = Math.acos(clamp(dotVec3(camFwd, aimDir), -1, 1));
      candidates.push({
        targetId: target.targetId,
        armorId: plate.armorId,
        kind: target.kind,
        yawRad: wrapAngleRad(yaw),
        pitchRad: pitch,
        flightTimeSeconds: flightTime,
        predictedHitPosition: predictedPos,
        missDistanceMm: missDistanceM * 1000,
        screenCenterAngleRad: screenAngle,
        firePermitted: true,
      });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (request.preferredTargetId !== undefined && request.preferredTargetId !== null) {
      const ap = a.targetId === request.preferredTargetId ? 0 : 1;
      const bp = b.targetId === request.preferredTargetId ? 0 : 1;
      if (ap !== bp) return ap - bp;
    }
    if (a.screenCenterAngleRad !== b.screenCenterAngleRad) {
      return a.screenCenterAngleRad - b.screenCenterAngleRad;
    }
    return a.armorId - b.armorId;
  });

  return candidates[0];
}
