import type { ArenaId } from '@/contracts';
import { armorSurface, detectsImpact, isReportedArmorContact } from '@/sim/combat/ArmorDetection';
import { DEFAULT_BALLISTICS_SETTINGS, type ProjectileAmmoType } from '@/sim/combat/ballisticKinematics';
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

function readAmmo(value: number = AmmoType.AMMO_17MM): ProjectileAmmoType | undefined {
  if (value === AmmoType.AMMO_17MM) return '17mm';
  if (value === AmmoType.AMMO_42MM) return '42mm';
}

function readPosition(position: FireShotMsg['muzzlePos']) {
  if (!position) return;
  const { x = 0, y = 0, z = 0 } = position;
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) return { x, y, z };
}

export function readShot(shot: FireShotMsg) {
  const ammoType = readAmmo(shot.ammoType);
  const pos = readPosition(shot.muzzlePos);
  const vel = readPosition(shot.muzzleVel);
  if (!ammoType || !pos || !vel || (shot.shotId ?? 0) <= 0) return;
  const speedMps = recordedShotSpeed(lengthVec3(vel), shot.measuredSpeedMps);
  if (!Number.isFinite(speedMps) || speedMps <= 0.1) return;
  return { pos, vel, speedMps, ammoType };
}

export function readHit(hit: HitReportMsg, attackerId: number, localArenaId: ArenaId) {
  const {
    victimId = 0, armorId = 0, impactSpeed, hitPosXMm = 0, hitPosYMm = 0, flightTimeS = 0,
    targetType = HitTargetType.HIT_TARGET_ARMOR,
  } = hit;
  const ammoType = readAmmo(hit.ammoType);
  const surface = armorSurface(victimId);
  if (victimId === attackerId || !ammoType || impactSpeed === undefined) return;
  if (!detectsImpact(surface, ammoType, impactSpeed)) return;
  if (surface === 'robot-armor' ? !isValidRobotSeatForArena(localArenaId, victimId) : localArenaId !== 'rmuc2027_7v7') return;
  if (!isReportedArmorContact(surface, armorId, hitPosXMm, hitPosYMm)) return;
  const expected = surface === 'power-rune-blade' ? HitTargetType.HIT_TARGET_RUNE : HitTargetType.HIT_TARGET_ARMOR;
  if (targetType !== expected) return;

  const worldPosition = readPosition(hit.hitWorldPos);
  if (hit.hitWorldPos && !worldPosition) return;
  if (!Number.isFinite(flightTimeS) || flightTimeS < 0 || flightTimeS > DEFAULT_BALLISTICS_SETTINGS.maxFlightSeconds) return;
  return {
    attackerId, victimId, armorId, targetType, impactSpeedMps: impactSpeed, hitPosXMm, hitPosYMm, ammoType,
    shotId: hit.shotId, worldPosition, flightTimeSeconds: flightTimeS,
  };
}
