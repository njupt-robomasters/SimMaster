import type { Vec3Tuple } from '@/contracts';
import {
  BallisticsEngine, type ArmorHitEvent0x0206, type ProjectileAmmoType, type ProjectileInstance,
} from '../combat/BallisticsEngine';
import { recordedShotSpeed } from '../launcherSettings';
import { lengthVec3 } from '../math3d';
import type { RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { HERO_42MM_RAW_DAMAGE, INFANTRY_17MM_RAW_DAMAGE } from '../referee/RuleSet2027';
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
  attackerId: number;
  victimId: number;
  armorId: number;
  targetType: number;
  impactSpeedMps: number;
  hitPosXMm: number;
  hitPosYMm: number;
  ammoType: ProjectileAmmoType;
}

export type HitFilter = (hit: ArmorHitEvent0x0206) => boolean;

/** Local launches notify room observers. Mirrored projectiles must never echo a second launch. */
export class SessionProjectiles {
  readonly engine = new BallisticsEngine();
  readonly fired = new SessionSignal<[ProjectileInstance, ShotPolicy]>();
  readonly hit = new SessionSignal<[ArmorHitEvent0x0206]>();
  private readonly recorded = new Map<number, number>();
  private hits: ArmorHitEvent0x0206[] = [];
  private filter: HitFilter | null = null;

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

  applyHits(
    raw: ArmorHitEvent0x0206[], referee: RefereeEngine2027, suspended: boolean,
    onHit: (hit: ArmorHitEvent0x0206) => void,
  ): void {
    const filter = this.filter;
    this.hits = suspended ? [] : filter ? raw.filter(hit => filter(hit)) : raw;
    applyArmorHitsToReferee(this.hits, referee, hit => {
      onHit(hit);
      this.hit.emit(hit);
    });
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

  applyRemoteHit(referee: RefereeEngine2027, hit: RemoteHit): void {
    const { victimId, attackerId, ammoType, armorId, hitPosXMm, hitPosYMm, impactSpeedMps, targetType } = hit;
    const damage = ammoType === '42mm' ? HERO_42MM_RAW_DAMAGE : INFANTRY_17MM_RAW_DAMAGE;
    const slot = victimId > 0 ? victimId % 100 : 0;
    if (targetType === 1 || slot === 12) {
      referee.hitPowerRune(attackerId, victimId, armorId, hitPosXMm, hitPosYMm, impactSpeedMps, ammoType === '17mm');
    } else if (victimId > 0) {
      const team = victimId < 100 ? 'red' : 'blue';
      if (slot === 11) referee.applyOutpostDamage(team, damage, attackerId);
      else if (slot === 10) referee.applyBaseDamage(team, damage, attackerId);
      else referee.applyRobotDamage(attackerId, victimId, damage);
    }
  }
}
