import type { ArenaId, RenderProjectileState, Vec3Tuple } from '@/contracts';
import type { RobotParameters } from '../types';
import {
  addVec3,
  clamp,
  crossVec3,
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
import { ProjectileRenderList } from './ProjectileRenderList';
import { ProjectileSweep } from './ProjectileSweep';
import { ArmorDetection, armorSurface, isReportedArmorContact, normalSpeedAtContact } from './ArmorDetection';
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

/**
 * 1 ms sub-stepped Ballistics & Collision Engine with resting floor pellets
 * and 2027 `0x0206` local armor hit reporting.
 */
export class BallisticsEngine {
  private readonly settings: BallisticsSettings;
  private readonly projectiles: ProjectileInstance[] = [];
  private readonly armor: ArmorDetection;
  private arenaId?: ArenaId;
  private arenaCollider: IArenaBallisticsCollider | null = null;
  private readonly renderList = new ProjectileRenderList();
  private nextShotId = 1;
  private simClockSec = 0;

  constructor(settings: Partial<BallisticsSettings> = {}) {
    this.settings = { ...DEFAULT_BALLISTICS_SETTINGS, ...settings };
    this.armor = new ArmorDetection(this.settings);
  }

  configureArena(arenaId: ArenaId): void {
    if (this.arenaId !== arenaId) this.armor.clear();
    this.arenaId = arenaId;
    const luminous42mm = arenaId === 'rmuc2027_7v7';
    this.renderList.configure(luminous42mm);
    const settings = this.settings;
    settings.mass42mmKg = luminous42mm ? LUMINOUS_42MM_MASS_KG : PROJECTILE_42MM_MASS_KG;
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

  get hasFlyingProjectiles(): boolean {
    return this.renderList.flying.size !== 0;
  }

  setArenaCollider(collider: IArenaBallisticsCollider | null): void {
    this.arenaCollider = collider;
  }

  getArenaCollider(): IArenaBallisticsCollider | null {
    return this.arenaCollider;
  }

  clear(): void {
    for (const shot of this.projectiles) shot.isExpired = true;
    this.projectiles.length = 0;
    this.renderList.clear();
    this.armor.clear();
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
    this.renderList.flying.add(shot);
    return shot;
  }

  setProjectileResting(shot: ProjectileInstance, position?: Vec3Tuple): void {
    if (position) shot.position = { ...position };
    shot.isResting = true;
    shot.hasImpacted = true;
    shot.velocity = vec3(0, 0, 0);
    shot.restingAgeSeconds = 0;
    this.renderList.settle(shot);
  }

  step(
    dt: number,
    targets: readonly CombatTarget[],
    bounds: ArenaBounds,
  ): ArmorHitEvent0x0206[] {
    if (dt <= 0 || !Number.isFinite(dt)) return [];
    const clampedDt = Math.min(dt, 0.25);
    const contacts: { timeSec: number; event: ArmorHitEvent0x0206 }[] = [];
    this.simClockSec += clampedDt;
    let sweep: ProjectileSweep | undefined;
    let expired = false;

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      if (p.isExpired) {
        expired = true;
        continue;
      }

      if (p.isResting) {
        p.ageSeconds += clampedDt;
        p.restingAgeSeconds += clampedDt;
        if (p.restingAgeSeconds >= this.settings.maxRestingSeconds) {
          p.isExpired = true;
          expired = true;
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

      if (!stepCount) continue;
      sweep ??= new ProjectileSweep(
        targets, clampedDt + FIXED_BALLISTIC_STEP_SEC, bounds,
        bounds.collider ?? this.arenaCollider ??
          (bounds.arenaId ? getRegisteredArenaBallisticsCollider(bounds.arenaId) : null),
      );
      const postImpactLimit = p.ammoType === '42mm'
        ? Math.max(this.settings.maxPostImpactSeconds, 5.0)
        : this.settings.maxPostImpactSeconds;
      let newTrajectory = true;
      for (let s = 0; s < stepCount && !p.isResting && !p.isExpired; s++) {
        const deadline =
          p.hasImpacted && p.firstImpactTimeSeconds >= 0
            ? Math.min(this.settings.maxFlightSeconds, p.firstImpactTimeSeconds + postImpactLimit)
            : this.settings.maxFlightSeconds;

        if (p.ageSeconds >= deadline || p.position.z < -0.5) {
          p.isExpired = true;
          break;
        }

        const remaining = stepCount - s;
        if (newTrajectory) {
          sweep.beginTrajectory(p, remaining, radius, this.settings);
          newTrajectory = false;
        }
        const start = p.position;
        const { position: end, velocity: nextVel } = stepBallisticKinematics(
          start, p.velocity, FIXED_BALLISTIC_STEP_SEC, this.settings, p.ammoType, sweep.outputs[s & 1],
        );
        const nextAge = p.ageSeconds + FIXED_BALLISTIC_STEP_SEC;
        const hit = sweep.sweepSegment(
          start, end, radius, remaining,
          p.ammoType === '42mm' && p.hasImpacted && Math.abs(nextVel.z) < 0.35,
        );
        if (!hit) {
          p.position = end;
          p.velocity = nextVel;
          p.ageSeconds = nextAge;
          continue;
        }

        // A rebound or ground roll invalidates the previous straight-flight envelope.
        newTrajectory = true;
        const normal = normalizeVec3(hit.normal, vec3(0, 0, 1));
        const normalSpeed = Math.max(0, -dotVec3(nextVel, normal));

        const isCombatTargetHit =
          hit.kind === 'robot-armor' ||
          hit.kind === 'outpost-armor' ||
          hit.kind === 'base-armor' ||
          hit.kind === 'power-rune-blade' ||
          hit.kind === 'robot-hull';

        if (isCombatTargetHit && hit.kind !== 'robot-hull' && !p.hasImpacted && !p.hasHitTarget) {
          const flightTimeSeconds = p.ageSeconds + hit.fraction * FIXED_BALLISTIC_STEP_SEC;
          contacts.push({
            timeSec: p.spawnTimeSeconds + flightTimeSeconds,
            event: {
              shooterId: p.shooterId, shotId: p.id, targetId: hit.targetId, armorId: hit.armorId,
              surfaceKind: hit.kind, ammoType: p.ammoType, hitPosXMm: hit.localXMm, hitPosYMm: hit.localYMm,
              worldPosition: hit.position, flightTimeSeconds,
              impactNormalSpeedMps: normalSpeedAtContact(p.velocity, nextVel, normal, hit.fraction),
            },
          });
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
            this.setProjectileResting(p);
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
          this.setProjectileResting(p);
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

      // Publish independent state before the next shot reuses both 1 ms buffers.
      if (p.position === sweep.outputs[0].position || p.position === sweep.outputs[1].position) {
        p.position = { ...p.position };
        p.velocity = { ...p.velocity };
      }
      if (p.isExpired) expired = true;
    }

    if (expired) {
      // Preserve projectile order and the array identity held by room observers.
      let live = 0;
      for (const p of this.projectiles) {
        if (p.isExpired) this.renderList.expire(p);
        else this.projectiles[live++] = p;
      }
      this.projectiles.length = live;
    }
    if (!contacts.length) return [];
    // Reverse projectile iteration and launch order do not imply contact order.
    contacts.sort((a, b) => a.timeSec - b.timeSec || a.event.shotId - b.event.shotId);
    const hits: ArmorHitEvent0x0206[] = [];
    for (const { event, timeSec } of contacts) {
      if (this.armor.accept(event, timeSec, bounds.arenaId ?? this.arenaId)) hits.push(event);
    }
    return hits;
  }

  getRenderProjectiles(): readonly RenderProjectileState[] {
    return this.renderList.frame();
  }

  /** Wire reports use the corresponding mirrored launch clock when available. */
  detectRemoteImpact(event: ArmorHitEvent0x0206, spawnTimeSeconds?: number, confirmed = false): boolean {
    const surface = armorSurface(event.targetId);
    if (surface !== event.surfaceKind || !isReportedArmorContact(surface, event.armorId, event.hitPosXMm, event.hitPosYMm)) return false;
    const timeSec = spawnTimeSeconds === undefined ? this.simClockSec : spawnTimeSeconds + event.flightTimeSeconds;
    return this.armor.accept(event, timeSec, this.arenaId, confirmed);
  }
}
