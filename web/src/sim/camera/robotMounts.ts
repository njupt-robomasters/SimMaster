import type { RenderCameraPose, Vec3Tuple } from '@/contracts';
import type { PhysicsRobotState, RobotManifest } from '../types';
import {
  addVec3, clamp, DEG_TO_RAD, directionFromYawPitch, lengthVec3, mulQuat,
  normalizeVec3, quatFromAxisAngle, quatFromRpyDeg, rotateVec3ByQuat, scaleVec3, vec3,
} from '../math3d';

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

  // Align pitch-link mounts authored in link space to robot-forward (+X) sight space via FPV yaw.
  const fpvYawDeg = manifest.mounts.fpv.localPose.rpyDeg?.[2] ?? 0;
  const pitchAlignQuat = quatFromAxisAngle(vec3(0, 0, 1), -fpvYawDeg * DEG_TO_RAD);

  // Transform a pitch-link sensor mount into Z-up world coordinates preserving full 3D RPY orientation.
  const transformSensorMount = (
    localXyz: [number, number, number],
    rpyDeg: [number, number, number] | undefined,
    fovDeg: number,
    nearM: number,
  ): RenderCameraPose => {
    const alignedLocal = rotateVec3ByQuat(
      vec3(localXyz[0], localXyz[1], localXyz[2]),
      pitchAlignQuat,
    );
    const worldOffset = rotateVec3ByQuat(alignedLocal, sightQuat);
    const eyePos = addVec3(gimbalPivot, worldOffset);

    const relRollDeg = rpyDeg?.[0] ?? 0;
    const relPitchDeg = rpyDeg?.[1] ?? 0;
    const relYawDeg = (rpyDeg?.[2] ?? 0) - fpvYawDeg;
    const hasLocalRotation =
      Math.abs(relRollDeg) > 1e-5 || Math.abs(relPitchDeg) > 1e-5 || Math.abs(relYawDeg) > 1e-5;
    const camQuat = hasLocalRotation
      ? mulQuat(sightQuat, quatFromRpyDeg([relRollDeg, relPitchDeg, relYawDeg]))
      : sightQuat;
    const camDir = hasLocalRotation
      ? normalizeVec3(rotateVec3ByQuat(vec3(1, 0, 0), camQuat), sightForward)
      : sightForward;
    const camUp = hasLocalRotation
      ? normalizeVec3(rotateVec3ByQuat(vec3(0, 0, 1), camQuat), sightUp)
      : sightUp;

    return {
      position: eyePos,
      target: addVec3(eyePos, scaleVec3(camDir, 10.0)),
      up: camUp,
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
