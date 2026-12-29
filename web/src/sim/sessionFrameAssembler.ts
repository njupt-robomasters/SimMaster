import {
  resolveRobotFormationPose,
  resolveRobotPowerRails,
  type ArenaId, type CameraMode, type DirectControlInput, type ExtendedDirectControlInput,
  type MatchRobotSnapshot, type MatchSnapshot, type MatchStartingFormations,
  type RenderCameraPose, type RenderFrameState, type RenderPropState, type RenderQualityConfig,
  type RenderRobotState, type RobotLedState, type Vec3Tuple, type VenueId,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from './types';
import { clamp, DEG_TO_RAD, normalizeVec3, TWO_PI, vec3 } from './math3d';
import type { RobotManifestRegistry } from './RobotManifestRegistry';
import {
  getArenaDimensions, getArenaPlayableBounds,
  HERO_42MM_RAW_DAMAGE, INFANTRY_17MM_RAW_DAMAGE, RefereeBuffKind, RuneStage,
} from './referee/RuleSet2027';
import { MATCH_STAGE, type RefereeEngine2027 } from './referee/RefereeEngine2027';
import { runeSecondWindow } from './referee/refereePowerRune';
import type { RuneSideState } from './referee/refereeInternalTypes';
import {
  buildBaseTarget, buildOutpostTarget, buildPowerRuneTarget,
  type ArmorHitEvent0x0206, type ArmorPlateDef, type CombatTarget,
} from './combat/BallisticsEngine';
import { getDefaultSpawnPose, sampleArenaFloorZ, type RobotSpawnPose } from './physics/KinematicFallbackWorld';
import {
  getRegisteredArenaBallisticsCollider,
  type IArenaBallisticsCollider,
} from './physics/ArenaBallisticsCollider';
import type { LocalChassisEnergySnapshot } from './physics/PhysicsBridge';
import type { RobotLinkMountsWorld } from './CameraStateMachine';
import type { ArenaPropController } from './ArenaPropController';
import {
  WEB_AUTO_AIM_17MM_SPEED_MPS, WEB_AUTO_AIM_42MM_SPEED_MPS, WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
  type WebAutoAimTelemetry, type WebAutoAimUpdateParams,
} from './autoaim/WebSimpleAutoAim';

/** Runtime-safe RobotLedState values matching `@/contracts/IRenderBackend`. */
const LED_STATE = {
  Normal: 0 as RobotLedState, Buff: 1 as RobotLedState, Invulnerable: 2 as RobotLedState,
  CriticalOffline: 3 as RobotLedState, Off: 4 as RobotLedState, Warning: 5 as RobotLedState,
  Healing: 6 as RobotLedState, Respawning: 7 as RobotLedState, Penalty: 8 as RobotLedState,
} as const;

export const OUTPOST_ANGULAR_SPEED_RAD_S = 0.8 * Math.PI;

export const EMPTY_DIRECT_INPUT: ExtendedDirectControlInput = {
  moveForward: 0, moveRight: 0, gimbalYawDeltaRad: 0, gimbalPitchDeltaRad: 0,
  firePrimary: false, fireSecondary: false, spinTop: false, spinDirection: 0,
  jump: false, jumpJustPressed: false, crouchOrFold: false, wantFold: false,
  legStance: 'low', boostCap: false, cameraMode: 1,
  freeFlyUp: 0, freeFlyFast: false, wheelDelta: 0,
};

export type LocalChassisEnergyTelemetry = LocalChassisEnergySnapshot & { robotId: number };

/** MatchSnapshot enriched with live Web Simple Auto-Aim & local chassis energy telemetry (backward-compatible). */
export type WebMatchSnapshot = MatchSnapshot & {
  autoAimTelemetry?: WebAutoAimTelemetry;
  localChassisEnergy?: LocalChassisEnergyTelemetry;
};

export interface ArenaPropAnimState {
  redOutpostAngleRad: number;
  blueOutpostAngleRad: number;
  redBaseOpening: number;
  blueBaseOpening: number;
}

export function createInitialPropAnimState(): ArenaPropAnimState {
  return { redOutpostAngleRad: 0, blueOutpostAngleRad: 0, redBaseOpening: 0, blueBaseOpening: 0 };
}

/** Maps a robot's 2027 referee status to the 10-state LED visual indicator (matches ArenaRobotLifecycleManager.cs). */
export function resolveRobotLedState(r?: MatchRobotSnapshot): RobotLedState {
  if (!r) return LED_STATE.Normal;
  if (r.isRedCardEjected) return LED_STATE.Penalty;
  if (!r.isAlive) return r.respawnTotalSeconds > 0 ? LED_STATE.Respawning : LED_STATE.Off;
  if (!r.isOnline) return LED_STATE.CriticalOffline;
  if (
    (r.yellowWindowSeconds ?? 0) > 0 ||
    (r.screenBlockSeconds ?? 0) > 0 ||
    r.chassisCutSeconds > 0 ||
    Boolean(r.isMatchFireLocked) ||
    r.fireLockRemainingSeconds > 0
  ) {
    return LED_STATE.Penalty;
  }
  if (r.isHeatLocked || r.weaknessRemainingSeconds > 0) {
    return LED_STATE.Warning;
  }

  let boosted = false;
  let defense = 0;
  let vulnerability = 0;
  for (const buff of r.buffs) {
    if (!buff.isSustainedActive && buff.remainingSeconds <= 0) continue;
    switch (buff.kind) {
      case RefereeBuffKind.Healing:
        if (buff.value > 0) return LED_STATE.Healing;
        break;
      case RefereeBuffKind.CoolingBonus:
        if (buff.value > 0) boosted = true;
        break;
      case RefereeBuffKind.CoolingMultiplier:
      case RefereeBuffKind.Attack:
        if (buff.value > 1) boosted = true;
        break;
      case RefereeBuffKind.Defense:
        if (buff.value > defense) defense = buff.value;
        break;
      case RefereeBuffKind.Vulnerability:
        if (buff.value > vulnerability) vulnerability = buff.value;
        break;
      default:
        break;
    }
  }
  if (r.invulnerableSeconds > 0) return LED_STATE.Invulnerable;
  return boosted || defense > vulnerability ? LED_STATE.Buff : LED_STATE.Normal;
}

/** Advances 7V7 rotating outpost angles and base armor petals at authoritative 1.0x world dt. */
export function stepArenaPropAnimation(
  arenaId: ArenaId,
  anim: ArenaPropAnimState,
  worldDtSec: number,
  referee: RefereeEngine2027,
): ArenaPropAnimState {
  if (arenaId !== 'rmuc2027_7v7') return anim;
  const maxPetalDelta = worldDtSec * 0.5;
  const redTargetOpen = (referee.openBaseBitmask & 1) !== 0 ? 1 : 0;
  const blueTargetOpen = (referee.openBaseBitmask & 2) !== 0 ? 1 : 0;
  return {
    redOutpostAngleRad: referee.isOutpostRotationStopped('red')
      ? anim.redOutpostAngleRad
      : (anim.redOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI,
    blueOutpostAngleRad: referee.isOutpostRotationStopped('blue')
      ? anim.blueOutpostAngleRad
      : (anim.blueOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI,
    redBaseOpening: anim.redBaseOpening + clamp(redTargetOpen - anim.redBaseOpening, -maxPetalDelta, maxPetalDelta),
    blueBaseOpening: anim.blueBaseOpening + clamp(blueTargetOpen - anim.blueBaseOpening, -maxPetalDelta, maxPetalDelta),
  };
}

/** Assembles render-ready arena prop state from referee snapshot, animated angles, and overrides. */
export function assembleRenderPropState(
  matchSnap: MatchSnapshot,
  anim: ArenaPropAnimState,
  referee: RefereeEngine2027,
  propOverride: Partial<RenderPropState>,
): RenderPropState {
  const [redRune, blueRune] = referee.getRuneSides();
  const activeRuneTeam: 'none' | 'red' | 'blue' =
    redRune.stage !== RuneStage.Idle ? 'red' : blueRune.stage !== RuneStage.Idle ? 'blue' : 'none';
  const redBlanking = redRune.blanking > 0;
  const blueBlanking = blueRune.blanking > 0;
  return {
    redBaseOpening: anim.redBaseOpening,
    blueBaseOpening: anim.blueBaseOpening,
    redBaseHp: matchSnap.redBaseHp,
    blueBaseHp: matchSnap.blueBaseHp,
    redOutpostAngleRad: anim.redOutpostAngleRad,
    blueOutpostAngleRad: anim.blueOutpostAngleRad,
    redOutpostHp: matchSnap.redOutpostHp,
    blueOutpostHp: matchSnap.blueOutpostHp,
    redOutpostOwner: referee.getOutpostOwner('red'),
    blueOutpostOwner: referee.getOutpostOwner('blue'),
    powerRuneAngleRad: matchSnap.rune.angleRad,
    powerRuneLitMask: activeRuneTeam === 'blue' ? (blueBlanking ? 0 : blueRune.lit) : (redBlanking ? 0 : redRune.lit),
    powerRuneLockedMask: activeRuneTeam === 'blue' ? (blueBlanking ? 0 : blueRune.locked) : (redBlanking ? 0 : redRune.locked),
    powerRuneTeam: activeRuneTeam,
    powerRuneLargeMode: activeRuneTeam === 'blue' ? blueRune.large : redRune.large,
    powerRuneProgress: activeRuneTeam === 'blue' ? blueRune.groups : redRune.groups,
    redPowerRuneStage: redBlanking ? 0 : redRune.stage,
    redPowerRuneLitMask: redBlanking ? 0 : redRune.lit,
    redPowerRuneLockedMask: redBlanking ? 0 : redRune.locked,
    redPowerRuneLargeMode: redRune.large,
    redPowerRuneProgress: redRune.groups,
    bluePowerRuneStage: blueBlanking ? 0 : blueRune.stage,
    bluePowerRuneLitMask: blueBlanking ? 0 : blueRune.lit,
    bluePowerRuneLockedMask: blueBlanking ? 0 : blueRune.locked,
    bluePowerRuneLargeMode: blueRune.large,
    bluePowerRuneProgress: blueRune.groups,
    stationDoorOpenRed: 0,
    stationDoorOpenBlue: 0,
    ...propOverride,
  };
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
    const armorPlates: ArmorPlateDef[] = manifest.mounts.armor.map((a) => ({
      armorId: a.id,
      localCenterM: vec3(a.localPosMj[0], a.localPosMj[1], a.localPosMj[2]),
      localNormal: normalizeVec3(vec3(a.outwardNormalMj[0], a.outwardNormalMj[1], a.outwardNormalMj[2])),
      widthM: a.widthM ?? 0.14,
      heightM: a.heightM ?? 0.125,
    }));
    targets.push({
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
    });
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
    const buildRuneTargetForSide = (team: 'red' | 'blue', side: RuneSideState) => {
      // Exact 1:1 Native CombatTargets.PowerRune deadline & blanking window (CombatTargets.cs:39-45)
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
    };
    if (redRune.stage === RuneStage.Activating) {
      targets.push(buildRuneTargetForSide('red', redRune));
    }
    if (blueRune.stage === RuneStage.Activating) {
      targets.push(buildRuneTargetForSide('blue', blueRune));
    }
  }
  return targets;
}

/** Converts online physics robot states + referee snapshots into `RenderRobotState[]`. */
export function assembleRenderRobots(
  physicsRobots: readonly PhysicsRobotState[],
  matchSnap: MatchSnapshot,
  localRobotId: number,
  isSpectator: boolean,
): RenderRobotState[] {
  const refMap = new Map<number, MatchRobotSnapshot>();
  for (const r of matchSnap.robots) refMap.set(r.robotId, r);

  return physicsRobots
    .filter((phys) => Boolean(refMap.get(phys.robotId)?.isOnline))
    .map((phys) => {
      const rSnap = refMap.get(phys.robotId);
      const hp = rSnap?.hp ?? 200;
      const maxHp = Math.max(1, rSnap?.maxHp ?? 200);
      const isAlive = rSnap?.isAlive ?? true;
      const respawnProgress =
        rSnap && !isAlive && rSnap.respawnTotalSeconds > 0
          ? clamp(1 - rSnap.respawnRemainingSeconds / rSnap.respawnTotalSeconds, 0, 1)
          : 0;
      return {
        robotId: phys.robotId,
        team: phys.team,
        profileId: phys.profileId,
        stickerNumber: phys.robotId % 100,
        position: { ...phys.position },
        orientation: { ...phys.orientation },
        joints: { ...phys.joints },
        gimbalYawRad: phys.gimbalWorldYawRad,
        gimbalPitchRad: phys.gimbalPitchRad,
        hp,
        maxHp,
        hpRatio: clamp(hp / maxHp, 0, 1),
        respawnProgress,
        ledState: resolveRobotLedState(rSnap),
        isLocalPlayer: !isSpectator && phys.robotId === localRobotId,
        isAlive,
      };
    });
}

/** Assembles a complete `RenderFrameState` for the active render backend. */
export function assembleRenderFrameState(
  timestampMs: number,
  arenaId: ArenaId,
  venueId: VenueId,
  cameraMode: CameraMode,
  mainCamera: RenderFrameState['mainCamera'],
  industrialCamera: RenderFrameState['industrialCamera'],
  physicsRobots: readonly PhysicsRobotState[],
  matchSnap: MatchSnapshot,
  localRobotId: number,
  isSpectator: boolean,
  projectiles: RenderFrameState['projectiles'],
  props: RenderPropState,
  quality: RenderQualityConfig,
): RenderFrameState {
  return {
    timestampMs,
    arenaId,
    venueId,
    cameraMode,
    mainCamera,
    industrialCamera,
    robots: assembleRenderRobots(physicsRobots, matchSnap, localRobotId, isSpectator),
    projectiles,
    props,
    quality,
  };
}

/** Enriches a referee `MatchSnapshot` with live Web Auto-Aim and local chassis energy telemetry. */
export function assembleWebMatchSnapshot(
  snap: MatchSnapshot,
  autoAimTelemetry: WebAutoAimTelemetry,
  localRobotId: number,
  localEnergy: LocalChassisEnergySnapshot | null,
): WebMatchSnapshot {
  return {
    ...snap,
    autoAimTelemetry,
    ...(localEnergy ? { localChassisEnergy: { robotId: localRobotId, ...localEnergy } } : {}),
  };
}

/** Accumulates mouse/wheel/edge-triggered direct control input into the pending frame buffer. */
export function mergeDirectControlInput(
  pending: ExtendedDirectControlInput,
  input: DirectControlInput,
): ExtendedDirectControlInput {
  const ext = input as ExtendedDirectControlInput;
  const prevPan = pending.topDownPanDeltaPx;
  const nextPan = ext.topDownPanDeltaPx
    ? { x: (prevPan?.x ?? 0) + ext.topDownPanDeltaPx.x, y: (prevPan?.y ?? 0) + ext.topDownPanDeltaPx.y }
    : prevPan;
  return {
    ...ext,
    gimbalYawDeltaRad: pending.gimbalYawDeltaRad + input.gimbalYawDeltaRad,
    gimbalPitchDeltaRad: pending.gimbalPitchDeltaRad + input.gimbalPitchDeltaRad,
    wheelDelta: (pending.wheelDelta ?? 0) + (ext.wheelDelta ?? 0),
    jumpJustPressed: Boolean(pending.jumpJustPressed || ext.jumpJustPressed),
    firePrimary: Boolean(pending.firePrimary || input.firePrimary),
    topDownPanDeltaPx: nextPan,
  };
}

/** Snapshots pending input for the current step and clears per-frame deltas & edge flags. */
export function consumePendingDirectInput(pending: ExtendedDirectControlInput): ExtendedDirectControlInput {
  const rawInput: ExtendedDirectControlInput = { ...pending };
  pending.gimbalYawDeltaRad = 0;
  pending.gimbalPitchDeltaRad = 0;
  pending.wheelDelta = 0;
  pending.jumpJustPressed = false;
  pending.firePrimary = false;
  pending.topDownPanDeltaPx = undefined;
  return rawInput;
}

/** Enforces the Driving Mode Gate: neutralizes driving, firing, and gimbal turning outside Modes 1/2 player control. */
export function applyDrivingModeGate(
  rawInput: ExtendedDirectControlInput,
  canDriveRobot: boolean,
): ExtendedDirectControlInput {
  if (canDriveRobot) return rawInput;
  return {
    ...EMPTY_DIRECT_INPUT,
    cameraMode: rawInput.cameraMode,
    wantFold: rawInput.wantFold,
    crouchOrFold: Boolean(rawInput.wantFold),
    legStance: rawInput.legStance ?? 'low',
  };
}

/**
 * Resolves the launcher caliber (`'42mm' | '17mm'`) from weapon capability slots
 * (`Launcher42mm` / `42mm`) or 2027 Heavy robot seat rules (slot #1 = 42mm launcher).
 */
export function resolveWeaponAmmoType(
  robotId: number,
  manifest?: Pick<RobotManifest, 'capabilitySlots'> | null,
): '17mm' | '42mm' {
  const slots = manifest?.capabilitySlots;
  if (Array.isArray(slots) && slots.some((s) => /launcher42mm|\b42mm\b/i.test(s))) {
    return '42mm';
  }
  return robotId > 0 && robotId % 100 === 1 ? '42mm' : '17mm';
}

/** Heavy 42mm launchers fire semi-auto (1 shot per LMB press); 17mm launchers remain full-auto. */
export function isSemiAutoLauncher(ammoType: '17mm' | '42mm'): boolean {
  return ammoType === '42mm';
}

export function resolveMuzzleSpeedMps(isHeavy42mm: boolean, parameters: RobotParameters): number {
  if (isHeavy42mm) return Math.min(parameters.projectileMuzzleSpeedMps, WEB_AUTO_AIM_42MM_SPEED_MPS);
  return parameters.projectileMuzzleSpeedMps > 0 ? parameters.projectileMuzzleSpeedMps : WEB_AUTO_AIM_17MM_SPEED_MPS;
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

/** Resolves a robot's configured starting formation pose, falling back to default arena spawn. */
export function resolveSessionSpawnPose(
  arenaId: ArenaId,
  robotId: number,
  formations: MatchStartingFormations,
): RobotSpawnPose {
  const slotPose = resolveRobotFormationPose(arenaId, robotId, formations);
  return slotPose ? { position: { ...slotPose.position }, yawRad: slotPose.yawRad } : getDefaultSpawnPose(arenaId, robotId);
}

/** Nudges a spawn pose within playable bounds if another online robot occupies the exact slot. */
export function resolveNonOverlappingSpawnPose(
  arenaId: ArenaId,
  robotId: number,
  baseSpawn: RobotSpawnPose,
  avoidOverlap: boolean,
  physicsRobots: readonly PhysicsRobotState[],
  referee: RefereeEngine2027,
): RobotSpawnPose {
  if (!avoidOverlap) return baseSpawn;
  const bounds = getArenaPlayableBounds(arenaId);
  const others = physicsRobots.filter((r) => {
    if (r.robotId === robotId) return false;
    const ref = referee.getRobotInternal(r.robotId);
    return Boolean(ref && ref.isOnline && ref.hp > 0 && !ref.ejected);
  });
  const isClear = (x: number, y: number) => others.every((o) => Math.hypot(o.position.x - x, o.position.y - y) >= 0.75);
  if (isClear(baseSpawn.position.x, baseSpawn.position.y)) return baseSpawn;
  const sign = robotId < 100 ? 1 : -1;
  for (const [dx, dy] of [[0, 0.9], [0, -0.9], [-0.9 * sign, 0], [0.9 * sign, 0]] as const) {
    const cx = clamp(baseSpawn.position.x + dx, bounds.minX + 0.35, bounds.maxX - 0.35);
    const cy = clamp(baseSpawn.position.y + dy, bounds.minY + 0.35, bounds.maxY - 0.35);
    if (isClear(cx, cy)) return { position: vec3(cx, cy, 0), yawRad: baseSpawn.yawRad };
  }
  return baseSpawn;
}

export function collectOnlineRobotPositions(
  physicsRobots: readonly PhysicsRobotState[],
  referee: RefereeEngine2027,
): Map<number, Vec3Tuple> {
  const map = new Map<number, Vec3Tuple>();
  for (const s of physicsRobots) {
    if (referee.getRobotInternal(s.robotId)?.isOnline) map.set(s.robotId, s.position);
  }
  return map;
}

/** Resolves native `ArenaMcu.cs`-parity 3-rail power policy, chassis limit and overpower-trip flags. */
export function resolveLocalChassisPowerPolicy(
  arenaId: ArenaId,
  stage: RefereeEngine2027['currentStage'],
  localRef: MatchRobotSnapshot | undefined,
  localManifest: RobotManifest,
  parameters: RobotParameters,
  pausedFromStage?: RefereeEngine2027['currentStage'],
) {
  const resolvedPowerLimitW =
    localRef && localRef.chassisPowerLimitWatts > 0 && stage !== MATCH_STAGE.Settlement
      ? localRef.chassisPowerLimitWatts
      : (localManifest.directDrive.powerLimit?.maxPowerW ?? 80);
  const rails = localRef
    ? resolveRobotPowerRails(localRef, { arenaId, stage, pausedFromStage })
    : {
        chassisPowerOn: stage !== MATCH_STAGE.Settlement,
        gimbalPowerOn: stage !== MATCH_STAGE.Settlement,
        shooterPowerOn: stage !== MATCH_STAGE.Settlement,
      };
  const drivePowered = rails.chassisPowerOn;
  const gimbalPowered = rails.gimbalPowerOn;
  const shooterPowered = rails.shooterPowerOn;
  const powerLimitEnabled = !parameters.chassisUnlimitedPower;
  const effectiveStage = stage === MATCH_STAGE.Paused && pausedFromStage !== undefined ? pausedFromStage : stage;
  const powerTripEnabled =
    powerLimitEnabled &&
    arenaId !== 'lab_flat' &&
    (effectiveStage === MATCH_STAGE.Preparation || effectiveStage === MATCH_STAGE.InProgress);
  return {
    resolvedPowerLimitW,
    cutSeconds: localRef?.chassisCutSeconds ?? 0,
    drivePowered,
    gimbalPowered,
    shooterPowered,
    powerLimitEnabled,
    powerTripEnabled,
  };
}
