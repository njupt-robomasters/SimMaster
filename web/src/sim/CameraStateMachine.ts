import type {
  ArenaId,
  CameraMode,
  DirectControlInput,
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
  vec3,
  wrapAngleRad,
} from './math3d';
import { getArenaDimensions } from './referee/RuleSet2027';

export interface RobotLinkMountsWorld {
  gimbalPivot: Vec3Tuple;
  muzzlePosition: Vec3Tuple;
  muzzleForward: Vec3Tuple;
  barrelLengthM: number;
  fpvCamera: RenderCameraPose;
  industrialCamera?: RenderCameraPose;
}

/**
 * Computes world-space Z-up gimbal pivot, muzzle pose, FPV camera, and industrial camera
 * strictly from `RobotManifest` (`robot.json`) mount descriptions — zero hardcoded vehicle IDs.
 */
export function computeRobotMountPosesWorld(
  robot: PhysicsRobotState,
  manifest: RobotManifest,
): RobotLinkMountsWorld {
  const yawOffset = manifest.joints.gimbalYaw.offsetMj ?? [0, 0, 0.06];
  const pitchOffset = manifest.joints.gimbalPitch.offsetMj ?? [0, 0, 0.14];

  const baseToYaw = rotateVec3ByQuat(
    vec3(yawOffset[0], yawOffset[1], yawOffset[2]),
    robot.orientation,
  );
  const yawQuat = quatFromAxisAngle(vec3(0, 0, 1), robot.gimbalWorldYawRad);
  const yawToPitch = rotateVec3ByQuat(
    vec3(pitchOffset[0], pitchOffset[1], pitchOffset[2]),
    yawQuat,
  );
  const gimbalPivot = addVec3(addVec3(robot.position, baseToYaw), yawToPitch);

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

    // Optional pitch/roll trim from rpyDeg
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
      farM: 120.0,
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
      primaryInd.fovDeg ?? fpvMount.fovDeg ?? 60.0,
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

/**
 * 5-mode Z-up Camera State Machine matching `@/contracts/IRenderBackend.ts`:
 * - Mode 1: TPV (Third-Person View following robot `mounts.tpv`)
 * - Mode 2: FPV (First-Person View from robot `mounts.fpv`)
 * - Mode 3: 360° Orbit (orbits around robot / arena focus)
 * - Mode 4: Tactical Top (overhead tactical camera with WASD pan)
 * - Mode 5: FreeFly (WASD + Shift fast + Ctrl/Space vertical + mouse look)
 */
export class CameraStateMachine {
  private arenaId: ArenaId = 'lab_flat';
  private mode: CameraMode = 1;
  private orbitYawRad = -0.65;
  private orbitPitchRad = -0.35;
  private orbitDistanceM = 3.2;

  private topTarget: Vec3Tuple = vec3(0, 0, 0);
  private topHeightM = 20.0;

  private freePos: Vec3Tuple = vec3(8, -8, 6);
  private freeYawRad = Math.PI * 0.75;
  private freePitchRad = -0.35;
  private freeFlyBaseSpeedMps = 8.5;

  private lastMainPose: RenderCameraPose = {
    position: vec3(4, -4, 3),
    target: vec3(0, 0, 0.4),
    up: vec3(0, 0, 1),
    fovDeg: 60,
    nearM: 0.05,
    farM: 150,
  };

  get currentMode(): CameraMode {
    return this.mode;
  }

  configureArena(arenaId: ArenaId, initialMode: CameraMode = 1): void {
    this.arenaId = arenaId;
    this.mode = initialMode;
    const { widthX, depthY } = getArenaDimensions(arenaId);
    const span = Math.max(widthX, depthY);
    this.topTarget = vec3(0, 0, 0);
    this.topHeightM = clamp(span * 0.85, 6.0, 42.0);
    this.orbitDistanceM = clamp(span * 0.25, 2.4, 8.0);
    this.freePos = vec3(widthX * 0.35, -depthY * 0.55, Math.max(4.5, span * 0.24));
    this.freeYawRad = Math.atan2(-this.freePos.y, -this.freePos.x);
    this.freePitchRad = -0.35;
  }

  setMode(nextMode: CameraMode): void {
    if (nextMode === this.mode) return;
    // Inherit last camera eye/orientation smoothly when entering FreeFly (Mode 5)
    if (nextMode === 5) {
      this.freePos = { ...this.lastMainPose.position };
      const dir = normalizeVec3({
        x: this.lastMainPose.target.x - this.lastMainPose.position.x,
        y: this.lastMainPose.target.y - this.lastMainPose.position.y,
        z: this.lastMainPose.target.z - this.lastMainPose.position.z,
      });
      this.freeYawRad = Math.atan2(dir.y, dir.x);
      this.freePitchRad = clamp(Math.asin(clamp(dir.z, -0.99, 0.99)), -1.52, 1.52);
    }
    this.mode = nextMode;
  }

  update(
    dtSec: number,
    input: DirectControlInput,
    robot: PhysicsRobotState | null,
    manifest: RobotManifest | null,
  ): { mainCamera: RenderCameraPose; industrialCamera?: RenderCameraPose; mounts?: RobotLinkMountsWorld } {
    if (input.cameraMode !== this.mode) {
      this.setMode(input.cameraMode);
    }

    const mounts = robot && manifest ? computeRobotMountPosesWorld(robot, manifest) : undefined;
    const dt = clamp(dtSec, 0, 0.1);
    const { widthX, depthY } = getArenaDimensions(this.arenaId);

    let mainCamera: RenderCameraPose;

    if (this.mode === 2 && mounts) {
      // Mode 2: FPV
      mainCamera = mounts.fpvCamera;
    } else if (this.mode === 3) {
      // Mode 3: 360° Orbit
      const focus = robot ? addVec3(robot.position, vec3(0, 0, 0.35)) : vec3(0, 0, 0.4);
      this.orbitYawRad = wrapAngleRad(
        this.orbitYawRad + (Math.abs(input.gimbalYawDeltaRad) > 1e-6 ? -input.gimbalYawDeltaRad : dt * 0.45),
      );
      this.orbitPitchRad = clamp(
        this.orbitPitchRad + input.gimbalPitchDeltaRad,
        -1.25,
        -0.08,
      );
      const dir = directionFromYawPitch(this.orbitYawRad, this.orbitPitchRad);
      const eye = addVec3(focus, scaleVec3(dir, -this.orbitDistanceM));
      if (eye.z < 0.35) eye.z = 0.35;
      mainCamera = {
        position: eye,
        target: focus,
        up: vec3(0, 0, 1),
        fovDeg: 60,
        nearM: 0.05,
        farM: 160,
      };
    } else if (this.mode === 4) {
      // Mode 4: Tactical Top (Z-up bird's-eye looking down along -Z, Red +X right / Blue -X left)
      const panSpeed = 12.0;
      this.topTarget.x = clamp(this.topTarget.x + input.moveRight * panSpeed * dt, -widthX * 0.6, widthX * 0.6);
      this.topTarget.y = clamp(this.topTarget.y + input.moveForward * panSpeed * dt, -depthY * 0.6, depthY * 0.6);
      this.topHeightM = clamp(this.topHeightM + input.freeFlyUp * 9.0 * dt, 5.0, 48.0);
      mainCamera = {
        position: vec3(this.topTarget.x, this.topTarget.y - 0.8, this.topHeightM),
        target: vec3(this.topTarget.x, this.topTarget.y, 0),
        up: vec3(0, 1, 0),
        fovDeg: 54,
        nearM: 0.2,
        farM: 200,
      };
    } else if (this.mode === 5) {
      // Mode 5: FreeFly (WASD + Shift fast + Ctrl/Space vertical)
      this.freeYawRad = wrapAngleRad(this.freeYawRad - input.gimbalYawDeltaRad);
      this.freePitchRad = clamp(this.freePitchRad + input.gimbalPitchDeltaRad, -1.52, 1.52);

      const fwd = directionFromYawPitch(this.freeYawRad, this.freePitchRad);
      const flatFwd = normalizeVec3(vec3(Math.cos(this.freeYawRad), Math.sin(this.freeYawRad), 0));
      const flatRight = normalizeVec3(crossVec3(flatFwd, vec3(0, 0, 1)), vec3(0, -1, 0));

      const speed = this.freeFlyBaseSpeedMps * (input.freeFlyFast ? 2.2 : 1.0);
      const horiz = addVec3(
        scaleVec3(flatFwd, input.moveForward),
        scaleVec3(flatRight, input.moveRight),
      );
      const horizLen = lengthVec3(horiz);
      const normHoriz = horizLen > 1 ? scaleVec3(horiz, 1 / horizLen) : horiz;

      const limitX = widthX * 1.35;
      const limitY = depthY * 1.65;
      this.freePos.x = clamp(this.freePos.x + normHoriz.x * speed * dt, -limitX, limitX);
      this.freePos.y = clamp(this.freePos.y + normHoriz.y * speed * dt, -limitY, limitY);
      this.freePos.z = clamp(this.freePos.z + input.freeFlyUp * speed * 0.78 * dt, 0.25, 30.0);

      mainCamera = {
        position: { ...this.freePos },
        target: addVec3(this.freePos, scaleVec3(fwd, 10.0)),
        up: vec3(0, 0, 1),
        fovDeg: 68,
        nearM: 0.05,
        farM: 200,
      };
    } else if (robot && manifest) {
      // Mode 1: TPV (default)
      const tpv = manifest.mounts.tpv;
      const lookDir = directionFromYawPitch(robot.gimbalWorldYawRad, robot.gimbalPitchRad);
      const target = vec3(
        robot.position.x + lookDir.x * 1.4,
        robot.position.y + lookDir.y * 1.4,
        robot.position.z + tpv.lookAheadHeightM + lookDir.z * 0.8,
      );
      const behindDir = directionFromYawPitch(
        robot.gimbalWorldYawRad,
        clamp(robot.gimbalPitchRad * 0.45, -0.35, 0.35),
      );
      const eye = vec3(
        robot.position.x - behindDir.x * tpv.distanceM,
        robot.position.y - behindDir.y * tpv.distanceM,
        Math.max(0.25, robot.position.z + tpv.heightOffsetM - behindDir.z * tpv.distanceM * 0.45),
      );
      mainCamera = {
        position: eye,
        target,
        up: vec3(0, 0, 1),
        fovDeg: tpv.fovDeg,
        nearM: 0.05,
        farM: 150,
      };
    } else {
      mainCamera = this.lastMainPose;
    }

    this.lastMainPose = mainCamera;
    return {
      mainCamera,
      industrialCamera: mounts?.industrialCamera,
      mounts,
    };
  }
}
