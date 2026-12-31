import type { ArenaId } from '@/contracts';
import { recordedShotSpeed } from '@/sim/launcherSettings';
import { lengthVec3 } from '@/sim/math3d';
import type { ArmorHitEvent0x0206, ProjectileInstance } from '@/sim/combat/BallisticsEngine';
import type { ShotPolicy } from '@/sim/WebLocalSession';
import { AmmoType, HitTargetType, type FireShotMsg, type HitReportMsg } from '../ProtoCodec';
import { isValidRobotSeatForArena } from './ArenaMapCodec';

export function fireMessage(shot: ProjectileInstance, shotId: number, policy: ShotPolicy, nowMs: number): FireShotMsg {
  return {
    shotId,
    shooterId: shot.shooterId,
    delayMs: 0,
    muzzlePos: { x: shot.position.x, y: shot.position.y, z: shot.position.z },
    muzzleVel: { x: shot.velocity.x, y: shot.velocity.y, z: shot.velocity.z },
    ammoType: shot.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
    serverTimeMs: nowMs,
    protectHeat: policy.protectHeat,
    measuredSpeedMps: policy.measuredSpeedMps,
  };
}

export function hitMessage(hit: ArmorHitEvent0x0206, canonicalShotId: number): HitReportMsg {
  return {
    shotId: canonicalShotId,
    attackerId: hit.shooterId,
    targetType:
      hit.surfaceKind === 'power-rune-blade'
        ? HitTargetType.HIT_TARGET_RUNE
        : HitTargetType.HIT_TARGET_ARMOR,
    victimId: hit.targetId,
    armorId: hit.armorId,
    impactSpeed: hit.impactNormalSpeedMps,
    hitPosXMm: hit.hitPosXMm,
    hitPosYMm: hit.hitPosYMm,
    hitWorldPos: {
      x: hit.worldPosition.x,
      y: hit.worldPosition.y,
      z: hit.worldPosition.z,
    },
    flightTimeS: hit.flightTimeSeconds,
    ammoType: hit.ammoType === '42mm' ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
  };
}

export function readShot(shot: FireShotMsg) {
  if (!shot.muzzlePos || !shot.muzzleVel) return;
  const pos = {
    x: shot.muzzlePos.x ?? 0,
    y: shot.muzzlePos.y ?? 0,
    z: shot.muzzlePos.z ?? 0,
  };
  const vel = {
    x: shot.muzzleVel.x ?? 0,
    y: shot.muzzleVel.y ?? 0,
    z: shot.muzzleVel.z ?? 0,
  };
  if (
    !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z) ||
    !Number.isFinite(vel.x) || !Number.isFinite(vel.y) || !Number.isFinite(vel.z)
  ) {
    return;
  }

  const speedMps = recordedShotSpeed(lengthVec3(vel), shot.measuredSpeedMps);
  if (!Number.isFinite(speedMps) || speedMps <= 0.1) return;
  return { pos, vel, speedMps };
}

export function readHit(hit: HitReportMsg, attackerId: number, localArenaId: ArenaId) {
  const impactSpeed = hit.impactSpeed ?? 20;
  const hitPosXMm = hit.hitPosXMm ?? 0;
  const hitPosYMm = hit.hitPosYMm ?? 0;
  if (
    !Number.isFinite(impactSpeed) ||
    !Number.isFinite(hitPosXMm) ||
    !Number.isFinite(hitPosYMm)
  ) {
    return;
  }

  const victimId = hit.victimId ?? 0;
  const targetType = hit.targetType ?? HitTargetType.HIT_TARGET_ARMOR;
  if (targetType === HitTargetType.HIT_TARGET_RUNE && localArenaId !== 'rmuc2027_7v7') return;
  if (targetType === HitTargetType.HIT_TARGET_ARMOR && victimId > 0) {
    const slot = victimId % 100;
    const isStructure = slot === 10 || slot === 11 || slot === 12;
    if (isStructure && localArenaId !== 'rmuc2027_7v7') return;
    if (!isStructure && !isValidRobotSeatForArena(localArenaId, victimId)) return;
  }
  return {
    attackerId,
    victimId,
    armorId: hit.armorId ?? 0,
    targetType,
    impactSpeedMps: impactSpeed,
    hitPosXMm,
    hitPosYMm,
    ammoType: hit.ammoType === AmmoType.AMMO_42MM ? '42mm' : '17mm',
  } as const;
}
