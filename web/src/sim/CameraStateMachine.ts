import type {
  ArenaId,
  CameraMode,
  DirectControlInput,
  ExtendedDirectControlInput,
  RenderCameraPose,
  Vec3Tuple,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest } from './types';
import {
  addVec3,
  clamp,
  crossVec3,
  DEG_TO_RAD,
  directionFromYawPitch,
  lengthVec3,
  mulQuat,
  normalizeVec3,
  quatFromAxisAngle,
  rotateVec3ByQuat,
  scaleVec3,
  subVec3,
  TWO_PI,
  vec3,
  wrapAngleRad,
} from './math3d';
import { getArenaDimensions } from './referee/RuleSet2027';

/** Default industrial aimbot camera vertical/horizontal FOV matching native `backend/render/core/quality.hpp:64` */
export const DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG = 56.0;

export interface RobotLinkMountsWorld {
  gimbalPivot: Vec3Tuple;
  muzzlePosition: Vec3Tuple;
  muzzleForward: Vec3Tuple;
  barrelLengthM: number;
  fpvCamera: RenderCameraPose;
  industrialCamera?: RenderCameraPose;
}

export interface MenuOrbitOptions {
  radiusScale?: number;
  heightScale?: number;
  fovDeg?: number;
}

export type ArenaPropLocateTarget = 'outpost' | 'base' | 'energy' | 'core' | 'station';

/** Free-Fly (Mode 5) camera movement speed limits & 1 m/s scroll granularity. */
export const FREE_FLY_MIN_SPEED_MPS = 1;
export const FREE_FLY_MAX_SPEED_MPS = 10;
export const FREE_FLY_DEFAULT_SPEED_MPS = 5;
export const FREE_FLY_SPEED_STEP_MPS = 1;

/** Critically-damped TPV follow anchor, smooth zoom, and Free-Fly velocity ramp constants. */
const TPV_ANCHOR_DAMPING_RATE = 26.0;
const TPV_ANCHOR_TELEPORT_SNAP_M = 1.5;
const CAMERA_ZOOM_DAMPING_RATE = 14.0;
const FREE_FLY_VELOCITY_DAMPING_RATE = 16.0;

/** Computes the next discrete Free-Fly speed (`1..10 m/s`, step `1 m/s`) from a mouse-wheel notch delta. */
export function computeNextFreeFlySpeedMps(currentSpeedMps: number, deltaNotches: number): number {
  const safeCurrent = Number.isFinite(currentSpeedMps)
    ? clamp(Math.round(currentSpeedMps), FREE_FLY_MIN_SPEED_MPS, FREE_FLY_MAX_SPEED_MPS)
    : FREE_FLY_DEFAULT_SPEED_MPS;
  if (!Number.isFinite(deltaNotches) || Math.abs(deltaNotches) < 1e-4) return safeCurrent;
  const steps = Math.sign(deltaNotches) * Math.max(1, Math.round(Math.abs(deltaNotches)));
  return clamp(safeCurrent + steps * FREE_FLY_SPEED_STEP_MPS, FREE_FLY_MIN_SPEED_MPS, FREE_FLY_MAX_SPEED_MPS);
}

/**
 * Exact 1:1 native `backend/render/pipeline/scene.cpp:15-26` (`kCameraPresets`, indices 3..7,
 * corresponding to presets 4..8 = Base, Station, Energy, Outpost, Tech Core).
 * Each tuple is `[eyeX, eyeY, eyeZ, targetX, targetY, targetZ, presetFocal]` in render/glTF Y-up meters.
 */
export const PROP_CAMERA_PRESETS_7V7: Readonly<
  Record<ArenaPropLocateTarget, readonly [number, number, number, number, number, number, number]>
> = {
  base: [8.08, 0.92, 0.0, 11.55, 0.57, 0.0, 3.05], // preset 4 (idx 3) — authored at Red Base
  station: [9.3, 2.5, 4.3, 12.6, 1.1, 6.7, 2.04], // preset 5 (idx 4) — authored at Red Station
  energy: [3.3, 2.24, 3.35, 0.05, 2.18, 0.0, 2.04], // preset 6 (idx 5) — authored at Red Energy face
  outpost: [-2.005, 1.36, 5.722, -3.08, 1.02, 3.86, 1.75], // preset 7 (idx 6) — authored at Blue Outpost
  core: [1.8, 1.0, 1.2, 0.35, 0.7, 0.1, 1.75], // preset 8 (idx 7) — authored at Red Tech Core
};

/**
 * Resolves the exact 1:1 Native SimMaster FreeFly camera locate pose (in MuJoCo Z-up meters)
 * for any of the 5 RMUC 7V7 arena props × red/blue team, matching `scene.cpp::presetWithFov`
 * and `hosted_session.cpp:415` (`team != (pIdx == 7)` 180° Y-axis mirroring), plus overview
 * fallback poses from `session_common.cpp::applyArenaOverviewCamera` for non-7V7 arenas.
 */
export function computePropLocateCameraPose(
  arenaId: ArenaId,
  prop: ArenaPropLocateTarget,
  team: 'red' | 'blue',
  fovDeg = 68.0,
): { eye: Vec3Tuple; target: Vec3Tuple; fovDeg: number } {
  const clampedFov = clamp(fovDeg, 35.0, 110.0);

  if (arenaId !== 'rmuc2027_7v7') {
    // Non-7V7 arena overview fallback converted from glTF Y-up (`x, y, z`) to MuJoCo Z-up (`x, -z, y`)
    if (arenaId === 'rmul2027_3v3') {
      return { eye: vec3(9.4, 8.2, 5.4), target: vec3(0, 0, 0.35), fovDeg: clampedFov };
    }
    if (arenaId === 'rmul2027_1v1') {
      return { eye: vec3(4.8, 4.6, 3.6), target: vec3(0, 0, 0.25), fovDeg: clampedFov };
    }
    return { eye: vec3(7.5, 7.5, 4.2), target: vec3(0, 0, 0.3), fovDeg: clampedFov };
  }

  const p = PROP_CAMERA_PRESETS_7V7[prop];
  const focal = 1.0 / Math.tan(clampedFov * 0.5 * DEG_TO_RAD);
  const presetFocal = Math.max(0.25, p[6]);
  const scale = clamp(focal / presetFocal, 0.45, 1.35);

  let eyeGlX = p[3] + (p[0] - p[3]) * scale;
  const eyeGlY = Math.max(0.45, p[4] + (p[1] - p[4]) * scale);
  let eyeGlZ = p[5] + (p[2] - p[5]) * scale;

  let tgtGlX = p[3];
  const tgtGlY = p[4];
  let tgtGlZ = p[5];

  // Exact Native `hosted_session.cpp:415`: `if (pIdx >= 4 && pIdx <= 8 && team != (pIdx == 7))`
  const teamIdx = team === 'blue' ? 1 : 0;
  const isOutpostPreset = prop === 'outpost' ? 1 : 0;
  if (teamIdx !== isOutpostPreset) {
    eyeGlX = -eyeGlX;
    eyeGlZ = -eyeGlZ;
    tgtGlX = -tgtGlX;
    tgtGlZ = -tgtGlZ;
  }

  // Convert glTF/render Y-up -> MuJoCo Z-up: (X_mj = X_gl, Y_mj = -Z_gl, Z_mj = Y_gl)
  return {
    eye: vec3(eyeGlX, -eyeGlZ, eyeGlY),
    target: vec3(tgtGlX, -tgtGlZ, tgtGlY),
    fovDeg: clampedFov,
  };
}

/**
 * Computes the live elliptical `OrbitMenu` background camera pose matching native
 * Camera axes converted from glTF Y-up into MuJoCo Z-up
 * (`X_mj = X_gltf, Y_mj = -Z_gltf, Z_mj = Y_gltf`).
 */
export function computeMenuOrbitPose(
  arenaId: ArenaId,
  timeSec: number,
  options: MenuOrbitOptions = {},
): RenderCameraPose {
  const { widthX, depthY } = getArenaDimensions(arenaId);
  const span = arenaId === 'lab_flat' ? 14.0 : Math.max(widthX, depthY);
  const radiusScale = clamp(options.radiusScale ?? 1.0, 0.55, 1.45);
  const heightScale = clamp(options.heightScale ?? 1.0, 0.55, 1.55);
  const radius = clamp(span * 0.72 * radiusScale, 4.2, 24.0);
  const height = clamp(span * 0.34 * heightScale, 2.8, 12.5);
  const safeTime = Number.isFinite(timeSec) ? timeSec : 0;
  const angle = (-0.64 + safeTime * 0.08) % TWO_PI;

  return {
    position: vec3(
      Math.cos(angle) * radius,
      -Math.sin(angle) * radius * 0.78,
      height,
    ),
    target: vec3(arenaId === 'rmuc2027_7v7' ? 0.5 : 0.0, 0.0, 0.35),
    up: vec3(0, 0, 1),
    fovDeg: options.fovDeg ?? 68.0,
    nearM: 0.08,
    farM: 220.0,
  };
}

/**
 * Computes world-space Z-up gimbal pivot, muzzle pose, FPV camera, and industrial camera
 * strictly from `RobotManifest` (`robot.json`) mount descriptions — zero hardcoded vehicle IDs.
 *
 * When `pitchPivotWorldOverride` is supplied (from live MuJoCo WASM `data.xpos[pitchBodyId]`),
 * it is used directly so suspension height, chassis roll/pitch, and folding linkages match
 * the physics engine 1:1.
 */
export function computeRobotMountPosesWorld(
  robot: PhysicsRobotState,
  manifest: RobotManifest,
  pitchPivotWorldOverride?: Vec3Tuple,
): RobotLinkMountsWorld {
  let gimbalPivot: Vec3Tuple;
  if (
    pitchPivotWorldOverride &&
    Number.isFinite(pitchPivotWorldOverride.x) &&
    Number.isFinite(pitchPivotWorldOverride.y) &&
    Number.isFinite(pitchPivotWorldOverride.z)
  ) {
    gimbalPivot = { ...pitchPivotWorldOverride };
  } else {
    const yawOffset = manifest.joints.gimbalYaw.offsetMj ?? [0, 0, 0.06];
    const pitchOffset = manifest.joints.gimbalPitch.offsetMj ?? [0, 0, 0.14];

    // Compose chassis orientation into base -> yaw base offset
    const baseToYaw = rotateVec3ByQuat(
      vec3(yawOffset[0], yawOffset[1], yawOffset[2]),
      robot.orientation,
    );

    // Apply manifest-driven fold vertical drop if the robot has a folding linkage
    let foldDropZ = 0;
    const fold = manifest.kinematics.fold;
    if (fold) {
      const pitchVal = robot.joints[fold.pitchJoint];
      let foldAlpha = robot.isFolded ? 1 : 0;
      if (pitchVal !== undefined && Number.isFinite(pitchVal)) {
        const span = fold.pitchStandingRad - fold.pitchFoldRad;
        if (Math.abs(span) > 1e-4) {
          foldAlpha = clamp((fold.pitchStandingRad - pitchVal) / span, 0, 1);
        }
      }
      foldDropZ = foldAlpha * Math.max(0, fold.standingHeightM - fold.foldedHeightM);
    }

    const yawQuat = quatFromAxisAngle(vec3(0, 0, 1), robot.gimbalWorldYawRad);
    const yawToPitch = rotateVec3ByQuat(
      vec3(pitchOffset[0], pitchOffset[1], pitchOffset[2] - foldDropZ),
      yawQuat,
    );
    gimbalPivot = addVec3(addVec3(robot.position, baseToYaw), yawToPitch);
  }

  const yawQuat = quatFromAxisAngle(vec3(0, 0, 1), robot.gimbalWorldYawRad);
  const sightQuat = mulQuat(
    yawQuat,
    quatFromAxisAngle(vec3(0, 1, 0), -robot.gimbalPitchRad),
  );
  const sightForward = directionFromYawPitch(robot.gimbalWorldYawRad, robot.gimbalPitchRad);
  const sightUp = normalizeVec3(rotateVec3ByQuat(vec3(0, 0, 1), sightQuat), vec3(0, 0, 1));

  // Muzzle pose along sight forward using barrel length from robot.json mounts.muzzle
  const muzzleXyz = manifest.mounts.muzzle.localPose.xyz;
  const barrelLengthM = Math.max(0.05, lengthVec3(vec3(muzzleXyz[0], muzzleXyz[1], muzzleXyz[2])));
  const muzzlePosition = addVec3(gimbalPivot, scaleVec3(sightForward, barrelLengthM));

  // Transform a pitch-link sensor mount into Z-up world coordinates
  const transformSensorMount = (
    localXyz: [number, number, number],
    rpyDeg: [number, number, number] | undefined,
    fovDeg: number,
    nearM: number,
  ): RenderCameraPose => {
    const yawAlignRad = -(rpyDeg?.[2] ?? 0) * DEG_TO_RAD;
    const alignedLocal = rotateVec3ByQuat(
      vec3(localXyz[0], localXyz[1], localXyz[2]),
      quatFromAxisAngle(vec3(0, 0, 1), yawAlignRad),
    );
    const worldOffset = rotateVec3ByQuat(alignedLocal, sightQuat);
    const eyePos = addVec3(gimbalPivot, worldOffset);

    const pitchTrimRad = (rpyDeg?.[1] ?? 0) * DEG_TO_RAD;
    const camDir =
      Math.abs(pitchTrimRad) > 1e-5
        ? directionFromYawPitch(robot.gimbalWorldYawRad, robot.gimbalPitchRad - pitchTrimRad)
        : sightForward;

    return {
      position: eyePos,
      target: addVec3(eyePos, scaleVec3(camDir, 10.0)),
      up: sightUp,
      fovDeg,
      nearM,
      farM: 140.0,
    };
  };

  const fpvMount = manifest.mounts.fpv;
  const fpvCamera = transformSensorMount(
    fpvMount.localPose.xyz,
    fpvMount.localPose.rpyDeg,
    fpvMount.fovDeg,
    fpvMount.nearPlaneM ?? 0.04,
  );

  let industrialCamera: RenderCameraPose | undefined;
  const primaryInd = manifest.mounts.industrialCameras?.[0];
  if (primaryInd) {
    industrialCamera = transformSensorMount(
      primaryInd.localPose.xyz,
      primaryInd.localPose.rpyDeg,
      primaryInd.fovDeg ?? DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG,
      primaryInd.nearPlaneM ?? 0.04,
    );
  }

  return {
    gimbalPivot,
    muzzlePosition,
    muzzleForward: sightForward,
    barrelLengthM,
    fpvCamera,
    industrialCamera,
  };
}

// =============================================================================
// SpectatorCameraStateMachine — Spectator camera transitions
// =============================================================================

export interface SpectatorTabResult {
  handled: boolean;
  targetMode: CameraMode;
  targetRobotId: number; // 0 = Spectator (unattached)
  preserveTpvOrbit: boolean;
}

export interface SpectatorModeChangeResult {
  allowed: boolean;
  targetMode: CameraMode;
  targetObservedRobotId: number;
  clearCardSelection: boolean;
  resetTpvOrbit: boolean;
}

export interface ArenaSwitchCameraResult {
  targetMode: CameraMode;
  targetObservedRobotId: number;
  clearCardSelection: boolean;
}

/** Sorts 2027 robot IDs in official Red->Blue, number ascending order. */
export function sortRobotIdsOfficial(robotIds: readonly number[]): number[] {
  return [...robotIds].sort((a, b) => {
    const aBlue = a >= 100 ? 1 : 0;
    const bBlue = b >= 100 ? 1 : 0;
    if (aBlue !== bBlue) return aBlue - bBlue;
    return a - b;
  });
}

/**
 * Authoritative spectator camera & `Tab`-cycling state machine mirroring native `SimMaster`:
 * - Logged-in players NEVER Tab-cycle to other robots.
 * - Spectators in Modes 3/4/5 pressing `Tab` return to last attached robot + last attached mode (1 FPV or 2 TPV);
 *   if no memory or target vanished/dead, attaches to first alive online robot (Red->Blue ascending) in 1 FPV.
 * - Spectators in Modes 1/2 pressing `Tab` keep current person (1 or 2) and cycle alive online robots,
 *   preserving relative TPV orbit pose when in Mode 2.
 */
export class SpectatorCameraStateMachine {
  private lastAttachedRobotId: number | null = null;
  private lastAttachedMode: CameraMode = 1;

  get lastAttached(): { robotId: number | null; mode: CameraMode } {
    return { robotId: this.lastAttachedRobotId, mode: this.lastAttachedMode };
  }

  resetMemory(): void {
    this.lastAttachedRobotId = null;
    this.lastAttachedMode = 1;
  }

  recordAttachment(isPlayer: boolean, robotId: number, mode: CameraMode): void {
    if (isPlayer || robotId <= 0) return;
    if (mode !== 1 && mode !== 2) return;
    this.lastAttachedRobotId = robotId;
    this.lastAttachedMode = mode;
  }

  handleTabPressed(
    isPlayer: boolean,
    currentMode: CameraMode,
    currentObservedRobotId: number,
    aliveOnlineRobotIdsOrdered: readonly number[],
  ): SpectatorTabResult {
    if (isPlayer) {
      return {
        handled: false,
        targetMode: currentMode,
        targetRobotId: currentObservedRobotId,
        preserveTpvOrbit: false,
      };
    }

    if (aliveOnlineRobotIdsOrdered.length === 0) {
      return {
        handled: false,
        targetMode: currentMode,
        targetRobotId: 0,
        preserveTpvOrbit: false,
      };
    }

    if (currentMode === 1 || currentMode === 2) {
      const idx = aliveOnlineRobotIdsOrdered.indexOf(currentObservedRobotId);
      const nextId =
        idx < 0
          ? aliveOnlineRobotIdsOrdered[0]
          : aliveOnlineRobotIdsOrdered[(idx + 1) % aliveOnlineRobotIdsOrdered.length];
      this.lastAttachedRobotId = nextId;
      this.lastAttachedMode = currentMode;
      return {
        handled: true,
        targetMode: currentMode,
        targetRobotId: nextId,
        preserveTpvOrbit: currentMode === 2,
      };
    }

    // Non-attached spectator views (3 Broadcast / 4 TopDown / 5 FreeFly)
    if (
      this.lastAttachedRobotId !== null &&
      aliveOnlineRobotIdsOrdered.includes(this.lastAttachedRobotId)
    ) {
      const restoreMode: CameraMode =
        this.lastAttachedMode === 1 || this.lastAttachedMode === 2 ? this.lastAttachedMode : 1;
      return {
        handled: true,
        targetMode: restoreMode,
        targetRobotId: this.lastAttachedRobotId,
        preserveTpvOrbit: restoreMode === 2,
      };
    }

    const firstId = aliveOnlineRobotIdsOrdered[0];
    this.lastAttachedRobotId = firstId;
    this.lastAttachedMode = 1;
    return {
      handled: true,
      targetMode: 1,
      targetRobotId: firstId,
      preserveTpvOrbit: false,
    };
  }

  /**
   * Resolves a mode switch (`1..5`) for players and spectators:
   * - Switching to Broadcast (3) / TopDown (4) / FreeFly (5) clears active spectator target
   *   selection (`targetObservedRobotId = 0`, `clearCardSelection = true`) while preserving
   *   `lastAttached` memory so `Tab` can return to the previous robot.
   * - Spectators pressing 1/2 when 0 alive online robots exist is a no-op (`allowed: false`).
   */
  resolveModeChange(
    isPlayer: boolean,
    nextMode: CameraMode,
    currentMode: CameraMode,
    currentObservedRobotId: number,
    aliveOnlineRobotIdsOrdered: readonly number[],
  ): SpectatorModeChangeResult {
    if (isPlayer) {
      return {
        allowed: true,
        targetMode: nextMode,
        targetObservedRobotId: currentObservedRobotId,
        clearCardSelection: true,
        resetTpvOrbit: false,
      };
    }

    if (nextMode === 3 || nextMode === 4 || nextMode === 5) {
      return {
        allowed: true,
        targetMode: nextMode,
        targetObservedRobotId: 0,
        clearCardSelection: true,
        resetTpvOrbit: false,
      };
    }

    if (
      currentObservedRobotId <= 0 ||
      !aliveOnlineRobotIdsOrdered.includes(currentObservedRobotId)
    ) {
      return {
        allowed: false,
        targetMode: currentMode,
        targetObservedRobotId: 0,
        clearCardSelection: true,
        resetTpvOrbit: false,
      };
    }

    this.recordAttachment(false, currentObservedRobotId, nextMode);
    return {
      allowed: true,
      targetMode: nextMode,
      targetObservedRobotId: currentObservedRobotId,
      clearCardSelection: false,
      resetTpvOrbit: nextMode === 2,
    };
  }

  resolveAfterArenaSwitch(
    wasPlayer: boolean,
    nextLocalRobotId: number,
    currentMode: CameraMode,
    currentObservedRobotId: number,
    aliveOnlineRobotIdsInNewMap: readonly number[],
  ): ArenaSwitchCameraResult {
    const nextIsPlayer = nextLocalRobotId > 0;
    if (nextIsPlayer) {
      this.resetMemory();
      return {
        targetMode: currentMode,
        targetObservedRobotId: nextLocalRobotId,
        clearCardSelection: true,
      };
    }

    if (wasPlayer) {
      this.resetMemory();
      return {
        targetMode: 3, // Broadcast
        targetObservedRobotId: 0,
        clearCardSelection: true,
      };
    }

    if (
      this.lastAttachedRobotId !== null &&
      !aliveOnlineRobotIdsInNewMap.includes(this.lastAttachedRobotId)
    ) {
      this.lastAttachedRobotId = null;
      this.lastAttachedMode = 1;
    }

    if (currentMode === 1 || currentMode === 2) {
      if (currentObservedRobotId > 0 && aliveOnlineRobotIdsInNewMap.includes(currentObservedRobotId)) {
        this.recordAttachment(false, currentObservedRobotId, currentMode);
        return {
          targetMode: currentMode,
          targetObservedRobotId: currentObservedRobotId,
          clearCardSelection: false,
        };
      }

      this.resetMemory();
      return {
        targetMode: 3, // Broadcast
        targetObservedRobotId: 0,
        clearCardSelection: true,
      };
    }

    const nextObs =
      currentObservedRobotId > 0 && aliveOnlineRobotIdsInNewMap.includes(currentObservedRobotId)
        ? currentObservedRobotId
        : 0;
    return {
      targetMode: currentMode,
      targetObservedRobotId: nextObs,
      clearCardSelection: nextObs === 0,
    };
  }
}

// =============================================================================
// 5-Mode + OrbitMenu Camera State Machine (Exact 1:1 Native SimMaster Numbering)
// =============================================================================

export interface CameraUpdateOptions {
  /** True when camera is attached as spectator (enables 360° TPV orbit around observed robot) */
  isSpectator?: boolean;
  /** Live world-space pitch pivot from MuJoCo WASM for exact folding/suspension mounts */
  pitchPivotWorldOverride?: Vec3Tuple;
}

/**
 * Exact 1:1 Native SimMaster Camera State Machine (MuJoCo Z-up):
 * - Mode 1: **FPV** (First-Person View from `mounts.fpv`, default when controlling a robot)
 * - Mode 2: **TPV** (Third-Person View behind gimbal with mouse-wheel zoom; spectator 360° orbit)
 * - Mode 3: **Broadcast** (Elevated stadium broadcast framing full court, Red +X LEFT / Blue -X RIGHT)
 * - Mode 4: **TopDown** (Overhead tactical camera, Red +X LEFT / Blue -X RIGHT, -Y TOP, WASD/drag pan + wheel zoom)
 * - Mode 5: **FreeFly** (Smoothly inherits eye/direction, WASD + Shift Up / Ctrl Down + Space boost + mouse look + wheel speed)
 * - Plus `OrbitMenu` live background camera (`computeMenuOrbitPose` / `setOrbitMenuActive`).
 */
export class CameraStateMachine {
  private arenaId: ArenaId = 'lab_flat';
  private mode: CameraMode = 1;
  private orbitMenuActive = false;
  private orbitMenuTimeSec = 0;

  // Mode 2: TPV
  private tpvDistanceM: number | null = null;
  private tpvDistanceSmoothM: number | null = null;
  private tpvAnchorPos: Vec3Tuple | null = null;
  private tpvAnchorRobotId: number | null = null;
  private spectatorTpvYawRad = -Math.PI * 0.5;
  private spectatorTpvPitchRad = -0.28;
  private spectatorOrbitInitialized = false;
  private lastSpectatorRobotId: number | null = null;
  private attachedRobotId: number | null = null;

  // Mode 3: Broadcast (eye at +Y_mj looking -Y_mj => Red +X LEFT, Blue -X RIGHT!)
  private broadcastTarget: Vec3Tuple = vec3(0, 0, 0.35);
  private broadcastDistanceM = 20.5;
  private broadcastDistanceSmoothM: number | null = null;
  private broadcastYawRad = -Math.PI * 0.5;
  private broadcastPitchRad = -36 * DEG_TO_RAD;

  // Mode 4: TopDown (looking -Z with up toward -Y_mj => Red +X LEFT, Blue -X RIGHT, -Y TOP!)
  private topTarget: Vec3Tuple = vec3(0, 0, 0);
  private topHeightM = 23.0;
  private topHeightSmoothM: number | null = null;
  private topDownYawRad = -Math.PI * 0.5;
  private topDownPitchRad = -85 * DEG_TO_RAD;

  // Mode 5: FreeFly
  private freePos: Vec3Tuple = vec3(8, 10, 6);
  private freeVelocity: Vec3Tuple = vec3(0, 0, 0);
  private freeYawRad = -Math.PI * 0.75;
  private freePitchRad = -0.35;
  private freeFlyBaseSpeedMps = FREE_FLY_DEFAULT_SPEED_MPS;
  private freeFovDeg = 68.0;
  private mainFovDeg?: number;

  /** The main lens is independent of the physical industrial camera and the aim solver. */
  setFovDeg(fovDeg?: number): void {
    this.mainFovDeg = fovDeg !== undefined && Number.isFinite(fovDeg)
      ? clamp(fovDeg, 45, 105)
      : undefined;
  }

  private lastMainPose: RenderCameraPose = computeMenuOrbitPose('lab_flat', 0);

  get currentMode(): CameraMode {
    return this.mode;
  }

  get isOrbitMenuActive(): boolean {
    return this.orbitMenuActive;
  }

  get freeFlySpeedMps(): number {
    return this.freeFlyBaseSpeedMps;
  }

  get currentTpvDistanceM(): number | null {
    return this.tpvDistanceM;
  }

  get currentTopDownHeightM(): number {
    return this.topHeightM;
  }

  get currentBroadcastDistanceM(): number {
    return this.broadcastDistanceM;
  }

  get currentAttachedRobotId(): number | null {
    return this.attachedRobotId;
  }

  attachToRobot(robotId: number): void {
    this.attachedRobotId = robotId > 0 ? robotId : null;
  }

  releaseAttachment(): boolean {
    if (this.attachedRobotId === null) return false;
    this.attachedRobotId = null;
    return true;
  }

  resetSpectatorTpvOrbit(robotYawRad?: number): void {
    this.tpvDistanceM = null;
    this.tpvDistanceSmoothM = null;
    this.spectatorTpvPitchRad = -0.28;
    if (robotYawRad !== undefined && Number.isFinite(robotYawRad)) {
      this.spectatorTpvYawRad = wrapAngleRad(robotYawRad);
      this.spectatorOrbitInitialized = true;
    } else {
      this.spectatorOrbitInitialized = false;
    }
  }

  setOrbitMenuActive(active: boolean, resetTime = false): void {
    this.orbitMenuActive = active;
    if (active) {
      this.attachedRobotId = null;
      this.tpvAnchorPos = null;
      this.tpvAnchorRobotId = null;
      this.freeVelocity = vec3(0, 0, 0);
    }
    if (resetTime) this.orbitMenuTimeSec = 0;
  }

  configureArena(arenaId: ArenaId, initialMode: CameraMode = 1): void {
    this.arenaId = arenaId;
    this.mode = initialMode;
    this.tpvDistanceM = null;
    this.tpvDistanceSmoothM = null;
    this.tpvAnchorPos = null;
    this.tpvAnchorRobotId = null;
    this.spectatorOrbitInitialized = false;
    this.lastSpectatorRobotId = null;
    this.attachedRobotId = null;

    const { widthX, depthY } = getArenaDimensions(arenaId);
    const span = Math.max(widthX, depthY);

    // Broadcast defaults matching native CameraController.cs:204-207
    this.broadcastTarget = vec3(0, 0, 0.35);
    this.broadcastDistanceM = clamp(span * 0.74, 6.0, 34.0);
    this.broadcastDistanceSmoothM = this.broadcastDistanceM;
    this.broadcastYawRad = -Math.PI * 0.5; // +Y looking -Y -> Red (+X) LEFT, Blue (-X) RIGHT
    this.broadcastPitchRad = -36 * DEG_TO_RAD;

    // TopDown defaults matching native CameraController.cs:199-202
    this.topTarget = vec3(0, 0, 0);
    this.topHeightM = clamp(span * 0.84, 5.0, 42.0);
    this.topHeightSmoothM = this.topHeightM;
    this.topDownYawRad = -Math.PI * 0.5; // Red (+X) LEFT, Blue (-X) RIGHT, -Y TOP
    this.topDownPitchRad = -85 * DEG_TO_RAD;

    // FreeFly fallback pose
    this.freePos = vec3(widthX * 0.42, depthY * 0.68, Math.max(5.2, widthX * 0.24));
    this.freeVelocity = vec3(0, 0, 0);
    const toCenter = normalizeVec3(subVec3(vec3(0, 0, 0.55), this.freePos));
    this.freeYawRad = Math.atan2(toCenter.y, toCenter.x);
    this.freePitchRad = clamp(Math.asin(clamp(toCenter.z, -0.99, 0.99)), -1.52, 1.52);

    this.lastMainPose = this.buildBroadcastPose();
  }

  setMode(nextMode: CameraMode): void {
    if (nextMode === this.mode && !this.orbitMenuActive) {
      // Repeating Mode 5 (FreeFly) MUST NOT reset the camera!
      // Re-pressing Mode 2 (TPV) resets spectator orbit & chase distance cleanly (ArenaCameraRig.cs:250).
      if (nextMode === 2) {
        this.tpvDistanceM = null;
        this.tpvDistanceSmoothM = null;
        this.spectatorOrbitInitialized = false;
      } else if (nextMode === 5) {
        this.freeVelocity = vec3(0, 0, 0);
      }
      return;
    }
    const wasOrbitMenu = this.orbitMenuActive;
    this.orbitMenuActive = false;

    // Snap follow anchor, zoom, and Free-Fly momentum cleanly across mode transitions
    this.tpvAnchorPos = null;
    this.tpvAnchorRobotId = null;
    this.tpvDistanceSmoothM = this.tpvDistanceM;
    this.broadcastDistanceSmoothM = this.broadcastDistanceM;
    this.topHeightSmoothM = this.topHeightM;
    this.freeVelocity = vec3(0, 0, 0);

    if (nextMode === 3 || nextMode === 4 || nextMode === 5) {
      this.attachedRobotId = null;
    }

    // Smoothly inherit exact previous rendered camera eye & orientation when entering FreeFly (Mode 5)
    if (nextMode === 5 && !wasOrbitMenu) {
      this.freePos = { ...this.lastMainPose.position };
      const dir = normalizeVec3(subVec3(this.lastMainPose.target, this.lastMainPose.position));
      const horizLen = Math.hypot(dir.x, dir.y);
      this.freeYawRad =
        horizLen > 1e-4
          ? Math.atan2(dir.y, dir.x)
          : Math.atan2(this.lastMainPose.up.y, this.lastMainPose.up.x);
      this.freePitchRad = clamp(Math.asin(clamp(dir.z, -0.9998, 0.9998)), -1.5533, 1.5533);
    }

    this.mode = nextMode;
  }

  /**
   * Switches cleanly into FreeFly (Mode 5) at `eyePosZUp` looking directly at `targetPosZUp`,
   * matching native `ArenaCameraController.SyncFreeFlyFromRenderPose`.
   */
  focusFreeCamera(
    eyePosZUp: Vec3Tuple,
    targetPosZUp: Vec3Tuple,
    fovDeg = 68.0,
  ): RenderCameraPose {
    this.orbitMenuActive = false;
    this.attachedRobotId = null;
    this.tpvAnchorPos = null;
    this.tpvAnchorRobotId = null;
    this.mode = 5;
    this.freeVelocity = vec3(0, 0, 0);
    this.freeFovDeg = clamp(Number.isFinite(fovDeg) ? fovDeg : 68.0, 45.0, 105.0);
    this.freePos = {
      x: Number.isFinite(eyePosZUp.x) ? eyePosZUp.x : 0,
      y: Number.isFinite(eyePosZUp.y) ? eyePosZUp.y : 0,
      z: Number.isFinite(eyePosZUp.z) ? eyePosZUp.z : 1.0,
    };

    const dir = normalizeVec3(subVec3(targetPosZUp, this.freePos), vec3(1, 0, 0));
    const horizLen = Math.hypot(dir.x, dir.y);
    this.freeYawRad = horizLen > 1e-4 ? Math.atan2(dir.y, dir.x) : 0;
    this.freePitchRad = clamp(Math.asin(clamp(dir.z, -0.9998, 0.9998)), -1.5533, 1.5533);

    const fwd = directionFromYawPitch(this.freeYawRad, this.freePitchRad);
    const pose: RenderCameraPose = {
      position: { ...this.freePos },
      target: addVec3(this.freePos, scaleVec3(fwd, 10.0)),
      up: vec3(0, 0, 1),
      fovDeg: this.mainFovDeg ?? this.freeFovDeg,
      nearM: 0.05,
      farM: 220.0,
    };
    this.lastMainPose = pose;
    return pose;
  }

  applyWheelZoom(deltaNotches: number): void {
    if (!Number.isFinite(deltaNotches) || Math.abs(deltaNotches) < 1e-4) return;
    if (this.mode === 2) {
      const cur = this.tpvDistanceM ?? 1.7;
      this.tpvDistanceM = clamp(cur - deltaNotches * 0.35, 1.05, 8.5);
    } else if (this.mode === 3) {
      this.broadcastDistanceM = clamp(this.broadcastDistanceM - deltaNotches * 1.4, 6.0, 36.0);
    } else if (this.mode === 4) {
      this.topHeightM = clamp(this.topHeightM - deltaNotches * 2.2, 5.0, 48.0);
    } else if (this.mode === 5) {
      this.freeFlyBaseSpeedMps = computeNextFreeFlySpeedMps(this.freeFlyBaseSpeedMps, deltaNotches);
    }
  }

  update(
    dtSec: number,
    input: DirectControlInput,
    robot: PhysicsRobotState | null,
    manifest: RobotManifest | null,
    options: CameraUpdateOptions = {},
  ): { mainCamera: RenderCameraPose; industrialCamera?: RenderCameraPose; mounts?: RobotLinkMountsWorld } {
    const dt = clamp(dtSec, 0, 0.1);
    const mounts =
      robot && manifest
        ? computeRobotMountPosesWorld(robot, manifest, options.pitchPivotWorldOverride)
        : undefined;

    if (this.orbitMenuActive) {
      this.orbitMenuTimeSec += dt;
      const orbitPose = computeMenuOrbitPose(this.arenaId, this.orbitMenuTimeSec, { fovDeg: this.mainFovDeg });
      this.lastMainPose = orbitPose;
      return {
        mainCamera: orbitPose,
        industrialCamera: mounts?.industrialCamera,
        mounts,
      };
    }

    if (input.cameraMode !== this.mode) {
      this.setMode(input.cameraMode);
    }

    const ext = input as ExtendedDirectControlInput;
    if (ext.wheelDelta && Math.abs(ext.wheelDelta) > 1e-4) {
      this.applyWheelZoom(ext.wheelDelta);
    }

    const { widthX, depthY } = getArenaDimensions(this.arenaId);
    let mainCamera: RenderCameraPose;

    if (this.mode === 1) {
      // Mode 1: FPV (First-Person View from robot mounts.fpv — default when controlling a robot!)
      if (mounts) {
        mainCamera = this.mainFovDeg === undefined || this.mainFovDeg === mounts.fpvCamera.fovDeg
          ? mounts.fpvCamera
          : { ...mounts.fpvCamera, fovDeg: this.mainFovDeg };
      } else {
        mainCamera = this.buildBroadcastPose();
      }
    } else if (this.mode === 2) {
      // Mode 2: TPV (Third-Person View behind gimbal with smooth wheel zoom & damped follow anchor;
      // 360° orbit in spectator mode; yaw/pitch aiming stays 100% instantaneous)
      if (robot && manifest) {
        const tpv = manifest.mounts.tpv;
        const maxDist = options.isSpectator ? 12.0 : 5.5;
        if (this.tpvDistanceM === null) {
          this.tpvDistanceM = tpv.distanceM;
        }
        const targetDist = clamp(this.tpvDistanceM, 1.05, maxDist);
        if (this.tpvDistanceSmoothM === null || dt <= 0) {
          this.tpvDistanceSmoothM = targetDist;
        } else {
          const zoomAlpha = 1 - Math.exp(-CAMERA_ZOOM_DAMPING_RATE * dt);
          this.tpvDistanceSmoothM += (targetDist - this.tpvDistanceSmoothM) * zoomAlpha;
        }
        const dist = clamp(this.tpvDistanceSmoothM, 1.05, maxDist);

        // Driving uses the exact mesh translation, including repeated physics samples.
        // Spectator orbit retains its independent smoothing for remote pose updates.
        const rawPos = robot.position;
        const prevAnchor = this.tpvAnchorPos;
        if (
          !options.isSpectator ||
          prevAnchor === null ||
          this.tpvAnchorRobotId !== robot.robotId ||
          Math.hypot(
            rawPos.x - prevAnchor.x,
            rawPos.y - prevAnchor.y,
            rawPos.z - prevAnchor.z,
          ) > TPV_ANCHOR_TELEPORT_SNAP_M ||
          dt <= 0
        ) {
          this.tpvAnchorPos = { x: rawPos.x, y: rawPos.y, z: rawPos.z };
          this.tpvAnchorRobotId = robot.robotId;
        } else {
          const anchorAlpha = 1 - Math.exp(-TPV_ANCHOR_DAMPING_RATE * dt);
          this.tpvAnchorPos = {
            x: prevAnchor.x + (rawPos.x - prevAnchor.x) * anchorAlpha,
            y: prevAnchor.y + (rawPos.y - prevAnchor.y) * anchorAlpha,
            z: prevAnchor.z + (rawPos.z - prevAnchor.z) * anchorAlpha,
          };
        }
        const anchor = this.tpvAnchorPos;

        if (options.isSpectator) {
          if (!this.spectatorOrbitInitialized || this.lastSpectatorRobotId !== robot.robotId) {
            this.spectatorTpvYawRad = wrapAngleRad(robot.gimbalWorldYawRad);
            this.spectatorTpvPitchRad = -0.28;
            this.spectatorOrbitInitialized = true;
            this.lastSpectatorRobotId = robot.robotId;
          }
          if (Math.abs(input.gimbalYawDeltaRad) > 1e-6 || Math.abs(input.gimbalPitchDeltaRad) > 1e-6) {
            this.spectatorTpvYawRad = wrapAngleRad(this.spectatorTpvYawRad - input.gimbalYawDeltaRad);
            this.spectatorTpvPitchRad = clamp(
              this.spectatorTpvPitchRad + input.gimbalPitchDeltaRad,
              -1.35,
              0.35,
            );
          }
          const orbitDir = directionFromYawPitch(this.spectatorTpvYawRad, this.spectatorTpvPitchRad);
          const focus = vec3(anchor.x, anchor.y, anchor.z + tpv.lookAheadHeightM);
          const eye = subVec3(focus, scaleVec3(orbitDir, dist));
          if (eye.z < 0.35) eye.z = 0.35;
          mainCamera = {
            position: eye,
            target: focus,
            up: vec3(0, 0, 1),
            fovDeg: this.mainFovDeg ?? tpv.fovDeg,
            nearM: 0.05,
            farM: 160.0,
          };
        } else {
          const lookDir = directionFromYawPitch(robot.gimbalWorldYawRad, robot.gimbalPitchRad);
          const target = vec3(
            anchor.x + lookDir.x * 1.4,
            anchor.y + lookDir.y * 1.4,
            anchor.z + tpv.lookAheadHeightM + lookDir.z * 0.8,
          );
          const behindDir = directionFromYawPitch(
            robot.gimbalWorldYawRad,
            clamp(robot.gimbalPitchRad * 0.45, -0.35, 0.35),
          );
          const eye = vec3(
            anchor.x - behindDir.x * dist,
            anchor.y - behindDir.y * dist,
            Math.max(0.25, anchor.z + tpv.heightOffsetM - behindDir.z * dist * 0.45),
          );
          mainCamera = {
            position: eye,
            target,
            up: vec3(0, 0, 1),
            fovDeg: this.mainFovDeg ?? tpv.fovDeg,
            nearM: 0.05,
            farM: 160.0,
          };
        }
      } else {
        this.tpvAnchorPos = null;
        this.tpvAnchorRobotId = null;
        mainCamera = this.buildBroadcastPose();
      }
    } else if (this.mode === 3) {
      // Mode 3: Broadcast (Elevated stadium broadcast framing full court, Red LEFT / Blue RIGHT)
      if (Math.abs(input.gimbalYawDeltaRad) > 1e-6 || Math.abs(input.gimbalPitchDeltaRad) > 1e-6) {
        this.broadcastYawRad = wrapAngleRad(this.broadcastYawRad - input.gimbalYawDeltaRad * 0.7);
        this.broadcastPitchRad = clamp(
          this.broadcastPitchRad + input.gimbalPitchDeltaRad * 0.5,
          -62 * DEG_TO_RAD,
          -14 * DEG_TO_RAD,
        );
      }

      const flatFwd = normalizeVec3(
        vec3(Math.cos(this.broadcastYawRad), Math.sin(this.broadcastYawRad), 0),
        vec3(0, -1, 0),
      );
      const flatRight = normalizeVec3(crossVec3(flatFwd, vec3(0, 0, 1)), vec3(-1, 0, 0));
      const move = addVec3(
        scaleVec3(flatFwd, input.moveForward),
        scaleVec3(flatRight, input.moveRight),
      );
      const moveLen = lengthVec3(move);
      const normMove = moveLen > 1 ? scaleVec3(move, 1 / moveLen) : move;

      this.broadcastTarget.x = clamp(
        this.broadcastTarget.x + normMove.x * 9.0 * dt,
        -widthX * 0.45,
        widthX * 0.45,
      );
      this.broadcastTarget.y = clamp(
        this.broadcastTarget.y + normMove.y * 9.0 * dt,
        -depthY * 0.45,
        depthY * 0.45,
      );
      this.broadcastDistanceM = clamp(
        this.broadcastDistanceM + input.freeFlyUp * 8.0 * dt,
        6.0,
        36.0,
      );
      if (this.broadcastDistanceSmoothM === null || dt <= 0) {
        this.broadcastDistanceSmoothM = this.broadcastDistanceM;
      } else {
        const zoomAlpha = 1 - Math.exp(-CAMERA_ZOOM_DAMPING_RATE * dt);
        this.broadcastDistanceSmoothM +=
          (this.broadcastDistanceM - this.broadcastDistanceSmoothM) * zoomAlpha;
      }
      mainCamera = this.buildBroadcastPose();
    } else if (this.mode === 4) {
      // Mode 4: TopDown (Red +X LEFT, Blue -X RIGHT, -Y TOP matching native Camera 4 & minimap)
      if (Math.abs(input.gimbalYawDeltaRad) > 1e-6 || Math.abs(input.gimbalPitchDeltaRad) > 1e-6) {
        this.topDownYawRad = wrapAngleRad(this.topDownYawRad - input.gimbalYawDeltaRad * 0.6);
        this.topDownPitchRad = clamp(
          this.topDownPitchRad + input.gimbalPitchDeltaRad * 0.4,
          -89 * DEG_TO_RAD,
          -40 * DEG_TO_RAD,
        );
      }

      const flatFwd = normalizeVec3(
        vec3(Math.cos(this.topDownYawRad), Math.sin(this.topDownYawRad), 0),
        vec3(0, -1, 0),
      );
      const flatRight = normalizeVec3(crossVec3(flatFwd, vec3(0, 0, 1)), vec3(-1, 0, 0));

      // WASD pan
      const move = addVec3(
        scaleVec3(flatFwd, input.moveForward),
        scaleVec3(flatRight, input.moveRight),
      );
      const moveLen = lengthVec3(move);
      const normMove = moveLen > 1 ? scaleVec3(move, 1 / moveLen) : move;
      this.topTarget.x += normMove.x * 11.0 * dt;
      this.topTarget.y += normMove.y * 11.0 * dt;

      this.topHeightM = clamp(this.topHeightM + input.freeFlyUp * 9.0 * dt, 5.0, 48.0);
      if (this.topHeightSmoothM === null || dt <= 0) {
        this.topHeightSmoothM = this.topHeightM;
      } else {
        const zoomAlpha = 1 - Math.exp(-CAMERA_ZOOM_DAMPING_RATE * dt);
        this.topHeightSmoothM += (this.topHeightM - this.topHeightSmoothM) * zoomAlpha;
      }

      // Left-drag pan (exact 1:1 with native CameraController.ApplyTopDownPan)
      if (ext.topDownPanDeltaPx) {
        const panScale = (this.topHeightSmoothM ?? this.topHeightM) * 0.0018;
        this.topTarget.x +=
          (-flatRight.x * ext.topDownPanDeltaPx.x + flatFwd.x * ext.topDownPanDeltaPx.y) * panScale;
        this.topTarget.y +=
          (-flatRight.y * ext.topDownPanDeltaPx.x + flatFwd.y * ext.topDownPanDeltaPx.y) * panScale;
      }

      this.topTarget.x = clamp(this.topTarget.x, -widthX * 0.65, widthX * 0.65);
      this.topTarget.y = clamp(this.topTarget.y, -depthY * 0.65, depthY * 0.65);
      mainCamera = this.buildTopDownPose();
    } else {
      // Mode 5: FreeFly (WASD horizontal + Shift Up / Ctrl Down + Space boost + mouse look + wheel speed)
      this.freeYawRad = wrapAngleRad(this.freeYawRad - input.gimbalYawDeltaRad);
      this.freePitchRad = clamp(this.freePitchRad + input.gimbalPitchDeltaRad, -1.5533, 1.5533);

      const fwd = directionFromYawPitch(this.freeYawRad, this.freePitchRad);
      const flatFwd = normalizeVec3(vec3(Math.cos(this.freeYawRad), Math.sin(this.freeYawRad), 0));
      const flatRight = normalizeVec3(crossVec3(flatFwd, vec3(0, 0, 1)), vec3(0, -1, 0));

      const speed = this.freeFlyBaseSpeedMps * (input.freeFlyFast ? 2.0 : 1.0);
      const horiz = addVec3(
        scaleVec3(flatFwd, input.moveForward),
        scaleVec3(flatRight, input.moveRight),
      );
      const horizLen = lengthVec3(horiz);
      const normHoriz = horizLen > 1 ? scaleVec3(horiz, 1 / horizLen) : horiz;

      // Snappy ~60 ms critically-damped velocity ramp for buttery starts & stops
      const targetVel = vec3(
        normHoriz.x * speed,
        normHoriz.y * speed,
        input.freeFlyUp * speed * 0.78,
      );
      if (dt > 0) {
        const velAlpha = 1 - Math.exp(-FREE_FLY_VELOCITY_DAMPING_RATE * dt);
        this.freeVelocity = {
          x: this.freeVelocity.x + (targetVel.x - this.freeVelocity.x) * velAlpha,
          y: this.freeVelocity.y + (targetVel.y - this.freeVelocity.y) * velAlpha,
          z: this.freeVelocity.z + (targetVel.z - this.freeVelocity.z) * velAlpha,
        };
        if (Math.abs(this.freeVelocity.x) < 1e-4 && Math.abs(targetVel.x) < 1e-4) {
          this.freeVelocity.x = 0;
        }
        if (Math.abs(this.freeVelocity.y) < 1e-4 && Math.abs(targetVel.y) < 1e-4) {
          this.freeVelocity.y = 0;
        }
        if (Math.abs(this.freeVelocity.z) < 1e-4 && Math.abs(targetVel.z) < 1e-4) {
          this.freeVelocity.z = 0;
        }
      } else {
        this.freeVelocity = targetVel;
      }

      const limitX = this.arenaId === 'lab_flat' ? 120.0 : widthX * 1.35;
      const limitY = this.arenaId === 'lab_flat' ? 120.0 : depthY * 1.65;
      const moveSoftClamp = (origin: number, delta: number, min: number, max: number) =>
        clamp(origin + delta, Math.min(origin, min), Math.max(origin, max));

      const prevX = this.freePos.x;
      const prevY = this.freePos.y;
      const prevZ = this.freePos.z;
      this.freePos.x = moveSoftClamp(prevX, this.freeVelocity.x * dt, -limitX, limitX);
      this.freePos.y = moveSoftClamp(prevY, this.freeVelocity.y * dt, -limitY, limitY);
      this.freePos.z = moveSoftClamp(prevZ, this.freeVelocity.z * dt, 0.35, 30.0);
      if (Math.abs(this.freePos.x - prevX) < 1e-9 && Math.abs(this.freeVelocity.x * dt) > 1e-6) {
        this.freeVelocity.x = 0;
      }
      if (Math.abs(this.freePos.y - prevY) < 1e-9 && Math.abs(this.freeVelocity.y * dt) > 1e-6) {
        this.freeVelocity.y = 0;
      }
      if (Math.abs(this.freePos.z - prevZ) < 1e-9 && Math.abs(this.freeVelocity.z * dt) > 1e-6) {
        this.freeVelocity.z = 0;
      }

      mainCamera = {
        position: { ...this.freePos },
        target: addVec3(this.freePos, scaleVec3(fwd, 10.0)),
        up: vec3(0, 0, 1),
        fovDeg: this.mainFovDeg ?? this.freeFovDeg,
        nearM: 0.05,
        farM: 220.0,
      };
    }

    this.lastMainPose = mainCamera;
    return {
      mainCamera,
      industrialCamera: mounts?.industrialCamera,
      mounts,
    };
  }

  private buildBroadcastPose(): RenderCameraPose {
    const forward = directionFromYawPitch(this.broadcastYawRad, this.broadcastPitchRad);
    const effectiveDist = this.broadcastDistanceSmoothM ?? this.broadcastDistanceM;
    const eye = subVec3(this.broadcastTarget, scaleVec3(forward, effectiveDist));
    if (eye.z < 2.2) eye.z = 2.2;
    return {
      position: eye,
      target: { ...this.broadcastTarget },
      up: vec3(0, 0, 1),
      fovDeg: this.mainFovDeg ?? 62.0,
      nearM: 0.1,
      farM: 220.0,
    };
  }

  private buildTopDownPose(): RenderCameraPose {
    const forward = directionFromYawPitch(this.topDownYawRad, this.topDownPitchRad);
    const effectiveHeight = this.topHeightSmoothM ?? this.topHeightM;
    const dist = effectiveHeight / Math.max(0.25, -forward.z);
    const eye = subVec3(this.topTarget, scaleVec3(forward, dist));
    // Non-singular screen-top axis along horizontal yaw direction (-Y_mj at default yaw = -pi/2)
    // Right = forward x up = (-1, 0, 0) => Red (+X) LEFT, Blue (-X) RIGHT, -Y TOP!
    const up = normalizeVec3(
      vec3(Math.cos(this.topDownYawRad), Math.sin(this.topDownYawRad), 0),
      vec3(0, -1, 0),
    );
    return {
      position: eye,
      target: { ...this.topTarget },
      up,
      fovDeg: this.mainFovDeg ?? 54.0,
      nearM: 0.2,
      farM: 240.0,
    };
  }
}
