import type { ArenaId, MatchRobotSnapshot, MatchSnapshot, RenderCameraPose } from '@/contracts';
import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import type { ArenaPropController } from '../ArenaPropController';
import {
  WEB_AUTO_AIM_17MM_SPEED_MPS, WEB_AUTO_AIM_42MM_SPEED_MPS, WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
  type WebAutoAimUpdateParams,
} from '../autoaim/WebSimpleAutoAim';
import type { RobotLinkMountsWorld } from '../CameraStateMachine';
import {
  buildBaseTarget, buildOutpostTarget, buildPowerRuneTarget,
  type ArmorHitEvent0x0206, type ArmorPlateDef, type CombatTarget,
} from '../combat/BallisticsEngine';
import { resolveWeaponAmmoType } from '../launcherSettings';
import { DEG_TO_RAD, normalizeVec3, vec3 } from '../math3d';
import { getRegisteredArenaBallisticsCollider, type IArenaBallisticsCollider } from '../physics/ArenaBallisticsCollider';
import { sampleArenaFloorZ } from '../physics/KinematicFallbackWorld';
import type { RefereeEngine2027 } from '../referee/RefereeEngine2027';
import type { RuneSideState } from '../referee/refereeInternalTypes';
import { runeSecondWindow } from '../referee/refereePowerRune';
import { getArenaDimensions, HERO_42MM_RAW_DAMAGE, INFANTRY_17MM_RAW_DAMAGE, RuneStage } from '../referee/RuleSet2027';
import type { RobotManifestRegistry } from '../RobotManifestRegistry';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from '../types';
import { OUTPOST_ANGULAR_SPEED_RAD_S, type ArenaPropAnimState } from './arenaProps';

function armorTarget(
  rSnap: MatchRobotSnapshot, phys: PhysicsRobotState, manifest: RobotManifest,
): CombatTarget {
  const armorPlates: ArmorPlateDef[] = manifest.mounts.armor.map((a) => ({
    armorId: a.id,
    localCenterM: vec3(a.localPosMj[0], a.localPosMj[1], a.localPosMj[2]),
    localNormal: normalizeVec3(vec3(a.outwardNormalMj[0], a.outwardNormalMj[1], a.outwardNormalMj[2])),
    ...ARMOR_HIT_AREA,
  }));
  return {
    targetId: rSnap.robotId,
    kind: 'robot-armor',
    team: rSnap.team,
    position: phys.position,
    orientation: phys.orientation,
    linearVelocity: phys.linearVelocity,
    angularVelocity: phys.angularVelocity,
    hullRadiusM: manifest.standingPose.collisionRadiusM,
    hullHeightM: manifest.standingPose.collisionHeightM,
    armorPlates,
    isAlive: rSnap.isAlive,
  };
}

/** The second window can blank a blade even after its blanking timer has expired. */
function runeTarget(
  team: 'red' | 'blue', side: RuneSideState, motion: ReturnType<RefereeEngine2027['getRuneMotion']>,
): CombatTarget {
  const secondWindow = runeSecondWindow(side);
  let deadline =
    side.noTimeout && (side.inStepMode || !secondWindow)
      ? Number.POSITIVE_INFINITY
      : side.armTime;
  if (!side.noTimeout) deadline = Math.min(deadline, side.remaining);
  const runeBlanking =
    side.stage === RuneStage.Activating &&
    side.lit === 0 &&
    (side.blanking > 0 || secondWindow);
  return buildPowerRuneTarget(team, motion, side.lit, deadline, runeBlanking);
}

/** Builds all online robot, outpost, base, and active power-rune combat targets for ballistics & auto-aim. */
export function assembleCombatTargets(
  arenaId: ArenaId,
  matchSnap: MatchSnapshot,
  physicsRobots: readonly PhysicsRobotState[],
  registry: RobotManifestRegistry,
  animOrController: ArenaPropAnimState | ArenaPropController,
  referee: RefereeEngine2027,
): CombatTarget[] {
  const targets: CombatTarget[] = [];
  const physMap = new Map<number, PhysicsRobotState>();
  for (const ps of physicsRobots) physMap.set(ps.robotId, ps);

  for (const rSnap of matchSnap.robots) {
    if (!rSnap.isOnline) continue;
    const phys = physMap.get(rSnap.robotId);
    if (!phys) continue;
    const manifest = registry.getSync(phys.profileId);
    targets.push(armorTarget(rSnap, phys, manifest));
  }

  if (arenaId === 'rmuc2027_7v7') {
    const isCtrl = 'getOutpostKinematicState' in animOrController;
    const redOutpost = isCtrl
      ? animOrController.getOutpostKinematicState('red')
      : {
          angleRad: animOrController.redOutpostAngleRad,
          angularSpeedRadS: referee.isOutpostRotationStopped('red') ? 0 : OUTPOST_ANGULAR_SPEED_RAD_S,
          hp: matchSnap.redOutpostHp,
          owner: referee.getOutpostOwner('red'),
        };
    const blueOutpost = isCtrl
      ? animOrController.getOutpostKinematicState('blue')
      : {
          angleRad: animOrController.blueOutpostAngleRad,
          angularSpeedRadS: referee.isOutpostRotationStopped('blue') ? 0 : OUTPOST_ANGULAR_SPEED_RAD_S,
          hp: matchSnap.blueOutpostHp,
          owner: referee.getOutpostOwner('blue'),
        };
    const redBase = isCtrl
      ? animOrController.getBaseKinematicState('red')
      : { opening: animOrController.redBaseOpening, hp: matchSnap.redBaseHp };
    const blueBase = isCtrl
      ? animOrController.getBaseKinematicState('blue')
      : { opening: animOrController.blueBaseOpening, hp: matchSnap.blueBaseHp };

    targets.push(
      buildOutpostTarget('red', redOutpost.angleRad, redOutpost.angularSpeedRadS, redOutpost.hp > 0, redOutpost.owner),
      buildOutpostTarget('blue', blueOutpost.angleRad, blueOutpost.angularSpeedRadS, blueOutpost.hp > 0, blueOutpost.owner),
      buildBaseTarget('red', redBase.opening, redBase.hp > 0),
      buildBaseTarget('blue', blueBase.opening, blueBase.hp > 0),
    );
    const [redRune, blueRune] = referee.getRuneSides();
    const motion = referee.getRuneMotion();
    if (redRune.stage === RuneStage.Activating) {
      targets.push(runeTarget('red', redRune, motion));
    }
    if (blueRune.stage === RuneStage.Activating) {
      targets.push(runeTarget('blue', blueRune, motion));
    }
  }
  return targets;
}

/** Heavy 42mm launchers fire semi-auto (1 shot per LMB press); 17mm launchers remain full-auto. */
export function isSemiAutoLauncher(ammoType: '17mm' | '42mm'): boolean {
  return ammoType === '42mm';
}

export function resolveMuzzleSpeedMps(isHeavy42mm: boolean, parameters: RobotParameters): number {
  const speed = isHeavy42mm ? parameters.heavyMuzzleSpeedMps : parameters.projectileMuzzleSpeedMps;
  if (Number.isFinite(speed) && speed > 0) return speed;
  return isHeavy42mm ? WEB_AUTO_AIM_42MM_SPEED_MPS : WEB_AUTO_AIM_17MM_SPEED_MPS;
}

export function buildAutoAimUpdateParams(
  dtSec: number,
  shooterId: number,
  localState: PhysicsRobotState,
  localManifest: RobotManifest,
  mounts: RobotLinkMountsWorld,
  parameters: RobotParameters,
  targets: readonly CombatTarget[],
  arenaId?: ArenaId,
  colliderOverride?: IArenaBallisticsCollider | null,
  activeCameraPose?: RenderCameraPose | null,
  viewportAspect?: number,
  ballisticsSettings?: WebAutoAimUpdateParams['ballisticsSettings'],
): WebAutoAimUpdateParams {
  const isHeavy = resolveWeaponAmmoType(shooterId, localManifest) === '42mm';
  const aimCam = activeCameraPose ?? mounts.industrialCamera ?? mounts.fpvCamera;
  const collider =
    colliderOverride ?? (arenaId ? getRegisteredArenaBallisticsCollider(arenaId) : null);
  const resolvedAspect =
    viewportAspect !== undefined && Number.isFinite(viewportAspect) && viewportAspect > 0.05
      ? viewportAspect
      : activeCameraPose
        ? 16 / 9
        : undefined;
  return {
    dtSec,
    active: true,
    shooterId,
    isHeavy42mm: isHeavy,
    ballisticsSettings,
    projectileSpeedMps: resolveMuzzleSpeedMps(isHeavy, parameters),
    currentYawRad: localState.gimbalWorldYawRad,
    currentPitchRad: localState.gimbalPitchRad,
    muzzlePosition: mounts.muzzlePosition,
    cameraPosition: aimCam.position,
    cameraForward: normalizeVec3({
      x: aimCam.target.x - aimCam.position.x,
      y: aimCam.target.y - aimCam.position.y,
      z: aimCam.target.z - aimCam.position.z,
    }),
    cameraUp: aimCam.up,
    gimbalPivot: mounts.gimbalPivot,
    barrelLengthM: mounts.barrelLengthM,
    minPitchRad: (localManifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD,
    maxPitchRad: (localManifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD,
    fovDeg: parameters.autoAimFovDeg,
    cameraVerticalFovDeg: activeCameraPose ? activeCameraPose.fovDeg : undefined,
    viewportAspect: resolvedAspect,
    maxRangeM: WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
    mode: parameters.autoAimMode,
    targets,
    hasClearLineOfSight: collider
      ? (from, to, targetId) => collider.hasClearLineOfSight(from, to, targetId)
      : undefined,
  };
}

export function computeBallisticsWorldBounds(arenaId: ArenaId) {
  const dims = getArenaDimensions(arenaId);
  return {
    arenaId,
    halfWidthX: arenaId === 'lab_flat' ? 200 : dims.widthX * 0.5,
    halfDepthY: arenaId === 'lab_flat' ? 200 : dims.depthY * 0.5,
    floorZAt: (x: number, y: number) => sampleArenaFloorZ(arenaId, x, y),
    collider: getRegisteredArenaBallisticsCollider(arenaId),
  };
}

/** Routes 2027 0x0206 armor hits from `BallisticsEngine` into `RefereeEngine2027`. */
export function applyArmorHitsToReferee(
  armorHits: readonly ArmorHitEvent0x0206[],
  referee: RefereeEngine2027,
  onArmorHit?: (hit: ArmorHitEvent0x0206) => void,
): void {
  for (const hit of armorHits) {
    onArmorHit?.(hit);
    const rawDmg = hit.ammoType === '42mm' ? HERO_42MM_RAW_DAMAGE : INFANTRY_17MM_RAW_DAMAGE;
    if (hit.surfaceKind === 'robot-armor') {
      referee.applyRobotDamage(hit.shooterId, hit.targetId, rawDmg);
    } else if (hit.surfaceKind === 'outpost-armor') {
      referee.applyOutpostDamage(hit.targetId < 100 ? 'red' : 'blue', rawDmg, hit.shooterId);
    } else if (hit.surfaceKind === 'base-armor') {
      referee.applyBaseDamage(hit.targetId < 100 ? 'red' : 'blue', rawDmg, hit.shooterId);
    } else if (hit.surfaceKind === 'power-rune-blade') {
      referee.hitPowerRune(
        hit.shooterId, hit.targetId, hit.armorId, hit.hitPosXMm,
        hit.hitPosYMm, hit.impactNormalSpeedMps, hit.ammoType === '17mm',
      );
    }
  }
}
