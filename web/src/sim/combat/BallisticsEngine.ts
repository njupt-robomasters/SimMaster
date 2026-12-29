import type { ArenaId, RenderProjectileState, Vec3Tuple } from '@/contracts';
import type { RobotParameters } from '../types';
import {
  addVec3,
  clamp,
  crossVec3,
  distanceSqVec3,
  dotVec3,
  lengthSqVec3,
  lengthVec3,
  lerpVec3,
  normalizeVec3,
  scaleVec3,
  subVec3,
  vec3,
} from '../math3d';
import {
  getRegisteredArenaBallisticsCollider,
  type IArenaBallisticsCollider,
} from '../physics/ArenaBallisticsCollider';
import {
  computeQuadraticDragFactor,
  DEFAULT_BALLISTICS_SETTINGS,
  dragFactorForAmmo,
  FIXED_BALLISTIC_STEP_SEC,
  intersectRaySphere,
  PROJECTILE_17MM_CD,
  PROJECTILE_17MM_DIAMETER_M,
  PROJECTILE_17MM_MASS_KG,
  PROJECTILE_17MM_RADIUS_M,
  PROJECTILE_42MM_CD_DIMPLED,
  PROJECTILE_42MM_DIAMETER_M,
  PROJECTILE_42MM_DRAG_FACTOR,
  LUMINOUS_42MM_MASS_KG,
  PROJECTILE_42MM_MASS_KG,
  PROJECTILE_42MM_RADIUS_M,
  PROJECTILE_42MM_SHORE_HARDNESS_HA,
  reflectBallisticVelocity,
  restitutionForMaterial,
  sampleDispersedVelocity,
  STANDARD_AIR_DENSITY_KG_M3,
  stepBallisticKinematics,
  tangentialFrictionForAmmo,
  type ArenaBounds,
  type ArmorHitEvent0x0206,
  type ArmorPlateDef,
  type BallisticMaterial,
  type BallisticsSettings,
  type BallisticSurfaceKind,
  type CombatTarget,
  type ProjectileAmmoType,
  type ProjectileInstance,
} from './ballisticKinematics';
import {
  RUNE_AXIS,
  buildBaseTarget,
  buildOutpostTarget,
  buildPowerRuneTarget,
  predictArmorPlateFrame,
} from './combatTargetBuilders';
import {
  DEFAULT_AUTO_AIM_FOV_DEG,
  DEFAULT_AUTO_AIM_HALF_FOV_RAD,
  computeAutoAimSolution,
  hasClearParabolicPath,
  type AutoAimRequest,
  type AutoAimSolution,
} from './AutoAimSolver';

export {
  DEFAULT_AUTO_AIM_FOV_DEG,
  DEFAULT_AUTO_AIM_HALF_FOV_RAD,
  DEFAULT_BALLISTICS_SETTINGS,
  FIXED_BALLISTIC_STEP_SEC,
  PROJECTILE_17MM_CD,
  PROJECTILE_17MM_DIAMETER_M,
  PROJECTILE_17MM_MASS_KG,
  PROJECTILE_17MM_RADIUS_M,
  PROJECTILE_42MM_CD_DIMPLED,
  PROJECTILE_42MM_DIAMETER_M,
  PROJECTILE_42MM_DRAG_FACTOR,
  PROJECTILE_42MM_MASS_KG,
  PROJECTILE_42MM_RADIUS_M,
  PROJECTILE_42MM_SHORE_HARDNESS_HA,
  RUNE_AXIS,
  STANDARD_AIR_DENSITY_KG_M3,
  buildBaseTarget,
  buildOutpostTarget,
  buildPowerRuneTarget,
  computeAutoAimSolution,
  computeQuadraticDragFactor,
  dragFactorForAmmo,
  hasClearParabolicPath,
  intersectRaySphere,
  predictArmorPlateFrame,
  restitutionForMaterial,
  sampleDispersedVelocity,
  stepBallisticKinematics,
  tangentialFrictionForAmmo,
  type ArenaBounds,
  type ArmorHitEvent0x0206,
  type ArmorPlateDef,
  type AutoAimRequest,
  type AutoAimSolution,
  type BallisticMaterial,
  type BallisticsSettings,
  type BallisticSurfaceKind,
  type CombatTarget,
  type ProjectileAmmoType,
  type ProjectileInstance,
};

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
  private arenaCollider: IArenaBallisticsCollider | null = null;
  private luminous42mm = false;
  private nextShotId = 1;
  private simClockSec = 0;

  constructor(settings: Partial<BallisticsSettings> = {}) {
    this.settings = { ...DEFAULT_BALLISTICS_SETTINGS, ...settings };
  }

  configureArena(arenaId: ArenaId): void {
    this.luminous42mm = arenaId === 'rmuc2027_7v7';
    const settings = this.settings;
    settings.mass42mmKg = this.luminous42mm ? LUMINOUS_42MM_MASS_KG : PROJECTILE_42MM_MASS_KG;
    settings.dragCoefficient42mm = computeQuadraticDragFactor(
      settings.collisionRadius42mmM, settings.mass42mmKg, settings.aerodynamicCd42mm,
    );
  }

  get config(): BallisticsSettings {
    return this.settings;
  }

  get activeProjectiles(): readonly ProjectileInstance[] {
    return this.projectiles;
  }

  setArenaCollider(collider: IArenaBallisticsCollider | null): void {
    this.arenaCollider = collider;
  }

  getArenaCollider(): IArenaBallisticsCollider | null {
    return this.arenaCollider;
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
      hasHitTarget: false,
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
    const clampedDt = Math.min(dt, 0.25);
    const hits: ArmorHitEvent0x0206[] = [];
    this.simClockSec += clampedDt;

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      if (p.isExpired) {
        this.projectiles.splice(i, 1);
        continue;
      }

      if (p.isResting) {
        p.velocity = vec3(0, 0, 0);
        p.ageSeconds += clampedDt;
        p.restingAgeSeconds += clampedDt;
        if (p.restingAgeSeconds >= this.settings.maxRestingSeconds) {
          p.isExpired = true;
          this.projectiles.splice(i, 1);
        }
        continue;
      }

      const accumulated = p.substepRemainderSeconds + clampedDt;
      const stepCount = Math.floor(accumulated / FIXED_BALLISTIC_STEP_SEC);
      p.substepRemainderSeconds = accumulated - stepCount * FIXED_BALLISTIC_STEP_SEC;
      const radius =
        p.ammoType === '42mm'
          ? this.settings.collisionRadius42mmM
          : this.settings.collisionRadius17mmM;

      for (let s = 0; s < stepCount && !p.isResting && !p.isExpired; s++) {
        const postImpactLimit =
          p.ammoType === '42mm'
            ? Math.max(this.settings.maxPostImpactSeconds, 5.0)
            : this.settings.maxPostImpactSeconds;
        const deadline =
          p.hasImpacted && p.firstImpactTimeSeconds >= 0
            ? Math.min(this.settings.maxFlightSeconds, p.firstImpactTimeSeconds + postImpactLimit)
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
          p.ammoType,
        );
        const nextAge = p.ageSeconds + FIXED_BALLISTIC_STEP_SEC;
        const targetOffsetSec = (s - stepCount) * FIXED_BALLISTIC_STEP_SEC;

        const hit = this.sweepSegment(
          start,
          end,
          radius,
          p.shooterId,
          targets,
          bounds,
          targetOffsetSec,
          p.ammoType === '42mm' && p.hasImpacted && Math.abs(nextVel.z) < 0.35,
        );
        if (!hit) {
          p.position = end;
          p.velocity = nextVel;
          p.ageSeconds = nextAge;
          continue;
        }

        const normal = normalizeVec3(hit.normal, vec3(0, 0, 1));
        const normalSpeed = Math.max(0, -dotVec3(nextVel, normal));
        const totalSpeed = lengthVec3(nextVel);

        const isCombatTargetHit =
          hit.kind === 'robot-armor' ||
          hit.kind === 'outpost-armor' ||
          hit.kind === 'base-armor' ||
          hit.kind === 'power-rune-blade' ||
          hit.kind === 'robot-hull';

        if (!p.hasImpacted && !p.hasHitTarget) {
          const damageEvent = this.tryBuildDamageEvent(p, hit, normalSpeed, totalSpeed, nextAge);
          if (damageEvent) hits.push(damageEvent);
        }
        if (isCombatTargetHit) {
          p.hasHitTarget = true;
        }

        const staticGround =
          hit.kind === 'arena' &&
          hit.material === 'ground' &&
          normal.z >= 0.7 &&
          hit.position.z >= -0.5;

        // Shore 90HA 42mm TPE floor roll-out: once vertical hop dies out, roll smoothly along
        // ground tangent with low rolling resistance until horizontal speed decays to rest.
        if (staticGround && p.ammoType === '42mm' && p.hasImpacted && normalSpeed < 0.35) {
          const rollPos = addVec3(hit.position, scaleVec3(normal, 1e-6));
          const vn = dotVec3(nextVel, normal);
          const tangent = subVec3(nextVel, scaleVec3(normal, vn));
          const tanSpeed = lengthVec3(tangent);
          const rollingDecel =
            this.settings.rollingFriction42mm * this.settings.gravityMps2 * FIXED_BALLISTIC_STEP_SEC;
          const nextTanSpeed = Math.max(0, tanSpeed - rollingDecel);
          p.ageSeconds = nextAge;
          p.position = rollPos;
          if (nextTanSpeed <= this.settings.restSpeedMps) {
            p.isResting = true;
            p.velocity = vec3(0, 0, 0);
            p.restingAgeSeconds = 0;
          } else {
            p.velocity = scaleVec3(tangent, nextTanSpeed / tanSpeed);
          }
          continue;
        }

        const contactClearanceM = isCombatTargetHit ? 0.0005 : 0.0001;
        const contactPos = addVec3(
          lerpVec3(start, end, clamp(hit.fraction, 0, 1)),
          scaleVec3(normal, contactClearanceM),
        );
        const restitution = restitutionForMaterial(hit.material, this.settings, p.ammoType);
        const tangentialFriction = tangentialFrictionForAmmo(p.ammoType, this.settings);
        const outgoing = reflectBallisticVelocity(
          nextVel,
          normal,
          restitution,
          tangentialFriction,
        );
        const outgoingSpeed = lengthVec3(outgoing);
        p.bounceCount++;
        p.hasImpacted = true;
        if (p.firstImpactTimeSeconds < 0) p.firstImpactTimeSeconds = nextAge;
        p.ageSeconds = nextAge;
        p.position = contactPos;

        const normalRestThreshold = p.ammoType === '42mm' ? 0.28 : 0.45;
        const outgoingNormalSpeed = Math.abs(dotVec3(outgoing, normal));
        if (
          staticGround &&
          p.ammoType === '42mm' &&
          outgoingNormalSpeed < normalRestThreshold &&
          outgoingSpeed > this.settings.restSpeedMps
        ) {
          // Transition smoothly into rolling contact along the arena floor instead of snapping dead.
          const vnOut = dotVec3(outgoing, normal);
          p.position = addVec3(hit.position, scaleVec3(normal, 1e-6));
          p.velocity = subVec3(outgoing, scaleVec3(normal, vnOut));
          continue;
        }

        const restingOnGround =
          staticGround &&
          (outgoingSpeed <= this.settings.restSpeedMps ||
            outgoingNormalSpeed < normalRestThreshold);
        const settledAfterBounces =
          staticGround &&
          ((p.bounceCount >= Math.min(4, this.settings.maximumBounces) && outgoingSpeed <= 1.25) ||
            p.bounceCount >= this.settings.maximumBounces * 2);

        if (restingOnGround || settledAfterBounces) {
          p.isResting = true;
          p.velocity = vec3(0, 0, 0);
          p.restingAgeSeconds = 0;
        } else {
          // Match Native `ProjectileSimulation.cs:264-274`: prevent pellets resting atop dynamic props/hulls
          let resolvedVel = outgoing;
          if (hit.kind !== 'arena' && normal.z >= 0.7 && outgoingSpeed < 0.6) {
            const rebound = scaleVec3(normal, dotVec3(outgoing, normal));
            let tangent = subVec3(outgoing, rebound);
            if (lengthSqVec3(tangent) < 1e-6) {
              tangent = subVec3(scaleVec3(normal, normal.z), vec3(0, 0, 1));
            }
            if (lengthSqVec3(tangent) < 1e-6) {
              tangent = crossVec3(vec3(0, 1, 0), normal);
            }
            resolvedVel = addVec3(rebound, scaleVec3(normalizeVec3(tangent), 0.8));
          }
          p.velocity = resolvedVel;
        }
      }

      if (p.isExpired) {
        this.projectiles.splice(i, 1);
      }
    }

    return hits;
  }

  getRenderProjectiles(): RenderProjectileState[] {
    return this.projectiles.map((p) => {
      const is42 = p.ammoType === '42mm';
      return {
        id: p.id,
        caliberMm: is42 ? 42 : 17,
        luminous: !is42 || this.luminous42mm,
        position: { ...p.position },
        velocity: { ...p.velocity },
        isResting: p.isResting,
      };
    });
  }

  private sweepSegment(
    start: Vec3Tuple,
    end: Vec3Tuple,
    radius: number,
    shooterId: number,
    targets: readonly CombatTarget[],
    bounds: ArenaBounds,
    targetOffsetSec: number,
    probeRollingGround = false,
  ): SweepHit | null {
    let best: SweepHit | null = null;
    const seg = subVec3(end, start);
    const segLen = lengthVec3(seg);
    const mid = scaleVec3(addVec3(start, end), 0.5);

    for (const target of targets) {
      if (target.targetId === shooterId || !target.isAlive) continue;
      const targetPos = addVec3(target.position, scaleVec3(target.linearVelocity, targetOffsetSec));
      const cullR = Math.max(1.2, target.hullRadiusM + 0.8, target.hullHeightM + 0.35) + segLen;
      if (distanceSqVec3(mid, targetPos) > cullR * cullR) continue;

      let hitFrontPlateOnTarget = false;
      for (const plate of target.armorPlates) {
        const frame = predictArmorPlateFrame(target, plate, targetOffsetSec);
        const d0 = dotVec3(subVec3(start, frame.center), frame.normal);
        const d1 = dotVec3(subVec3(end, frame.center), frame.normal);
        const denom = d0 - d1;
        if (Math.abs(denom) <= 1e-7) continue;

        const frontFace = denom > 0;
        let frac: number;
        if (frontFace) {
          // Only trigger front-face impact when approaching from the front side (`d0 >= -0.002`)
          // into contact (`d1 <= radius`); never grab a projectile already moving away from the back face.
          if (d0 < -0.002 || d1 > radius) continue;
          frac = clamp((d0 - radius) / denom, 0, 1);
        } else {
          // Only trigger back-face hull bounce when approaching from behind (`d0 <= 0.002`);
          // never trap a projectile that just bounced outward from the front face (`d0 >= radius`).
          if (d0 > 0.002 || d1 < -radius) continue;
          frac = clamp((d0 + radius) / denom, 0, 1);
        }
        if (best && frac >= best.fraction) continue;

        const hitPos = lerpVec3(start, end, frac);
        const rel = subVec3(hitPos, frame.center);
        const localX = dotVec3(rel, frame.right);
        const localY = dotVec3(rel, frame.up);
        if (
          target.kind === 'power-rune-blade' &&
          localX * localX + localY * localY > 0.155 * 0.155
        ) {
          continue;
        }
        const halfW = plate.widthM * 0.5 + radius;
        const halfH = plate.heightM * 0.5 + radius;
        if (Math.abs(localX) > halfW || Math.abs(localY) > halfH) continue;

        // 2027 0x0206: bottom-left origin mm for robot/outpost/base armor; center-origin signed mm for Power Rune rings.
        const isRune = target.kind === 'power-rune-blade';
        const localXMm = isRune
          ? Math.round(localX * 1000)
          : clamp(Math.round((localX + plate.widthM * 0.5) * 1000), 0, Math.round(plate.widthM * 1000));
        const localYMm = isRune
          ? Math.round(localY * 1000)
          : clamp(Math.round((localY + plate.heightM * 0.5) * 1000), 0, Math.round(plate.heightM * 1000));

        if (frontFace) hitFrontPlateOnTarget = true;
        best = {
          fraction: frac,
          position: hitPos,
          normal: frontFace ? frame.normal : scaleVec3(frame.normal, -1),
          material: frontFace ? 'armor' : 'hull',
          kind: frontFace ? target.kind : 'robot-hull',
          targetId: target.targetId,
          armorId: plate.armorId,
          localXMm,
          localYMm,
        };
      }

      // Coarse hull sphere catches chassis/pillar shots that miss armor plates, inscribed
      // strictly behind the target's own armor plate support planes so it can NEVER intercept
      // a shot before reaching exterior armor (e.g. tunnel_sentry or open Base lower armor).
      if (target.hullRadiusM > 0 && !hitFrontPlateOnTarget) {
        const hullCenterLocalZ = target.hullHeightM * 0.35;
        let effectiveHullRadius = target.hullRadiusM;
        for (const plate of target.armorPlates) {
          const supportDist =
            plate.localCenterM.x * plate.localNormal.x +
            plate.localCenterM.y * plate.localNormal.y +
            (plate.localCenterM.z - hullCenterLocalZ) * plate.localNormal.z;
          if (supportDist > 0.05 && supportDist - 0.005 < effectiveHullRadius) {
            effectiveHullRadius = supportDist - 0.005;
          }
        }
        const hullCenter = vec3(targetPos.x, targetPos.y, targetPos.z + hullCenterLocalZ);
        const hitFrac = intersectRaySphere(start, seg, hullCenter, effectiveHullRadius + radius);
        if (hitFrac !== null && (!best || hitFrac < best.fraction)) {
          const hitPos = lerpVec3(start, end, hitFrac);
          best = {
            fraction: hitFrac,
            position: hitPos,
            normal: normalizeVec3(subVec3(hitPos, hullCenter), vec3(0, 0, 1)),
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

    const arenaCollider =
      bounds.collider ??
      this.arenaCollider ??
      (bounds.arenaId ? getRegisteredArenaBallisticsCollider(bounds.arenaId) : null);

    if (arenaCollider && arenaCollider.geomCount > 0) {
      const worldHit = arenaCollider.sweepSegment(start, end, radius);
      if (worldHit && (!best || worldHit.fraction < best.fraction)) {
        best = {
          fraction: worldHit.fraction,
          position: worldHit.position,
          normal: worldHit.normal,
          material: worldHit.material,
          kind: worldHit.isDynamicProp ? 'dynamic-prop' : 'arena',
          targetId: 0,
          armorId: 0,
          localXMm: 0,
          localYMm: 0,
        };
      }
      if (!best && probeRollingGround) {
        const support = arenaCollider.raycast(end, vec3(0, 0, -1), radius + 0.0015);
        if (support && !support.inside && !support.isDynamicProp && support.normal.z >= 0.7) {
          best = {
            fraction: 1,
            position: addVec3(support.position, scaleVec3(support.normal, radius)),
            normal: support.normal,
            material: 'ground',
            kind: 'arena',
            targetId: 0,
            armorId: 0,
            localXMm: 0,
            localYMm: 0,
          };
        }
      }
      return best;
    }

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

    const wallPlanes: Array<{ val0: number; val1: number; normal: Vec3Tuple }> = [
      { val0: bounds.halfWidthX - radius - start.x, val1: bounds.halfWidthX - radius - end.x, normal: vec3(-1, 0, 0) },
      { val0: start.x - (-bounds.halfWidthX + radius), val1: end.x - (-bounds.halfWidthX + radius), normal: vec3(1, 0, 0) },
      { val0: bounds.halfDepthY - radius - start.y, val1: bounds.halfDepthY - radius - end.y, normal: vec3(0, -1, 0) },
      { val0: start.y - (-bounds.halfDepthY + radius), val1: end.y - (-bounds.halfDepthY + radius), normal: vec3(0, 1, 0) },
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
      shot.hasImpacted ||
      shot.hasHitTarget ||
      (hit.kind !== 'robot-armor' &&
        hit.kind !== 'outpost-armor' &&
        hit.kind !== 'base-armor' &&
        hit.kind !== 'power-rune-blade')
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
    const key = `${hit.targetId}:${hit.armorId}`;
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
}
