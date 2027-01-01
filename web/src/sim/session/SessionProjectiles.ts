import type { Vec3Tuple } from '@/contracts';
import { armorSurface } from '../combat/ArmorDetection';
import {
  BallisticsEngine, type ArmorHitEvent0x0206, type ProjectileAmmoType, type ProjectileInstance,
} from '../combat/BallisticsEngine';
import { recordedShotSpeed } from '../launcherSettings';
import { lengthVec3 } from '../math3d';
import type { RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { applyArmorHitsToReferee } from '../sessionFrameAssembler';
import { SessionSignal } from './SessionSignal';

export interface ShotPolicy {
  readonly protectHeat: boolean;
  readonly measuredSpeedMps?: number;
}

export interface RestingShot {
  shooterId: number;
  position: Vec3Tuple;
  ammoType: ProjectileAmmoType;
}

export interface RemoteShot extends RestingShot {
  velocity: Vec3Tuple;
  measuredSpeedMps?: number;
}

export interface RemoteHit {
  shotId?: number;
  worldPosition?: Vec3Tuple;
  flightTimeSeconds?: number;
  spawnTimeSeconds?: number;
  alreadyNotified?: boolean;
  confirmedByHost?: boolean;
  attackerId: number;
  victimId: number;
  armorId: number;
  targetType: number;
  impactSpeedMps: number;
  hitPosXMm: number;
  hitPosYMm: number;
  ammoType: ProjectileAmmoType;
}

export type HitFilter = (hit: ArmorHitEvent0x0206) => boolean | 'notify';

/** Local launches notify room observers. Mirrored projectiles must never echo a second launch. */
export class SessionProjectiles {
  readonly engine = new BallisticsEngine();
  readonly fired = new SessionSignal<[ProjectileInstance, ShotPolicy]>();
  readonly hit = new SessionSignal<[ArmorHitEvent0x0206]>();
  private readonly recorded = new Map<number, number>();
  private hits: ArmorHitEvent0x0206[] = [];
  private filter: HitFilter | null = null;

  constructor(private readonly onHit: (hit: ArmorHitEvent0x0206) => void) {}

  get speeds(): ReadonlyMap<number, number> { return this.recorded; }
  get lastHits(): readonly ArmorHitEvent0x0206[] { return this.hits; }

  clear(): void {
    this.engine.clear();
    this.recorded.clear();
    this.clearHits();
  }

  clearHits(): void { this.hits = []; }

  forgetSpeed(id: number): void {
    this.recorded.delete(id);
  }

  clearSpeeds(referee: RefereeEngine2027): void {
    this.recorded.clear();
    referee.clearRecordedShotSpeeds();
  }

  setFilter(filter: HitFilter | null): void {
    this.filter = filter;
  }

  private readonly notify = (hit: ArmorHitEvent0x0206): void => {
    this.onHit(hit);
    this.hit.emit(hit);
  };

  applyHits(raw: ArmorHitEvent0x0206[], referee: RefereeEngine2027, suspended: boolean): void {
    this.hits = suspended ? [] : raw;
    if (!this.hits.length) return;
    if (!this.filter) {
      applyArmorHitsToReferee(raw, referee, this.notify);
      return;
    }
    this.hits = [];
    for (const hit of raw) {
      const decision = this.filter(hit);
      if (!decision) continue;
      this.hits.push(hit);
      // A guest can detect the impact locally before the host settles it.
      if (decision === 'notify') this.notify(hit);
      else applyArmorHitsToReferee([hit], referee, this.notify);
    }
  }

  publish(
    id: number, position: Vec3Tuple, velocity: Vec3Tuple, speed: number, ammo: ProjectileAmmoType, policy: ShotPolicy,
  ): ProjectileInstance {
    this.recorded.set(id, speed);
    const forward = policy.measuredSpeedMps !== undefined
      ? { x: velocity.x / speed, y: velocity.y / speed, z: velocity.z / speed }
      : velocity;
    const shot = this.engine.spawnProjectile(id, position, forward, speed, ammo);
    shot.velocity = { ...velocity };
    this.fired.emit(shot, policy);
    return shot;
  }

  discharge(
    referee: RefereeEngine2027, id: number, origin: Vec3Tuple, velocity: Vec3Tuple,
    measuredSpeedMps: number, ammo: ProjectileAmmoType,
  ): ProjectileInstance | null {
    if (!(measuredSpeedMps > 0)) return null;
    const speed = recordedShotSpeed(lengthVec3(velocity), measuredSpeedMps);
    if (!Number.isFinite(speed) || speed <= 0.1) return null;
    const permission = referee.tryFire(id, speed, {
      heavy: ammo === '42mm', protectHeat: false, measuredDischarge: true,
    });
    return permission.allowed
      ? this.publish(id, { ...origin }, velocity, speed, ammo, { protectHeat: false, measuredSpeedMps: speed })
      : null;
  }

  spawnRemote({ shooterId, position, velocity, ammoType, measuredSpeedMps }: RemoteShot): ProjectileInstance {
    const speed = lengthVec3(velocity);
    if (shooterId > 0 && Number.isFinite(speed) && speed > 0.1) {
      this.recorded.set(shooterId, recordedShotSpeed(speed, measuredSpeedMps));
    }
    const forward = speed > 1e-6
      ? { x: velocity.x / speed, y: velocity.y / speed, z: velocity.z / speed }
      : { x: 1, y: 0, z: 0 };
    const shot = this.engine.spawnProjectile(shooterId, position, forward, speed, ammoType);
    shot.velocity = { ...velocity };
    return shot;
  }

  restRemote({ shooterId, position, ammoType }: RestingShot, existing?: ProjectileInstance): ProjectileInstance {
    const shot = existing ?? this.engine.spawnProjectile(shooterId, position, { x: 1, y: 0, z: 0 }, 0, ammoType);
    this.engine.setProjectileResting(shot, position);
    return shot;
  }

  applyRemoteHit(referee: RefereeEngine2027, hit: RemoteHit): boolean {
    const { victimId, attackerId, ammoType, armorId, hitPosXMm, hitPosYMm, impactSpeedMps, targetType } = hit;
    const surfaceKind = armorSurface(victimId);
    if (victimId <= 0 || targetType !== (surfaceKind === 'power-rune-blade' ? 1 : 0)) return false;
    const event: ArmorHitEvent0x0206 = {
      remote: true, shooterId: attackerId, shotId: hit.shotId ?? 0, targetId: victimId,
      surfaceKind, armorId, ammoType, hitPosXMm, hitPosYMm, impactNormalSpeedMps: impactSpeedMps,
      flightTimeSeconds: hit.flightTimeSeconds ?? 0, worldPosition: hit.worldPosition ?? { x: 0, y: 0, z: 0 },
    };
    const confirmed = hit.confirmedByHost || hit.alreadyNotified;
    if (!this.engine.detectRemoteImpact(event, hit.spawnTimeSeconds, confirmed)) return false;
    applyArmorHitsToReferee([event], referee, hit.alreadyNotified ? undefined : this.notify);
    return true;
  }
}
