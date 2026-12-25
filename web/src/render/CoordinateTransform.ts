import * as THREE from 'three';
import type { QuatTuple, RenderCameraPose, Vec3Tuple } from '@/contracts';

/**
 * Single authoritative coordinate transform boundary between:
 *  - Logic / Physics / Network: MuJoCo right-handed Z-up (+X forward/east, +Y left/north, +Z up)
 *  - Three.js / glTF Rendering: Right-handed Y-up (+X forward/east, +Y up, -Z left/north)
 *
 * Change-of-basis matrix M = Rx(-pi/2):
 *   [ 1   0   0 ]   [ x ]   [  x ]
 *   [ 0   0   1 ] * [ y ] = [  z ]
 *   [ 0  -1   0 ]   [ z ]   [ -y ]
 *
 * Properties: M^T * M = I (orthogonal), det(M) = +1 (proper right-handed rotation).
 */

export const MUJOCO_TO_THREE_BASIS = new THREE.Matrix3().set(
  1, 0, 0,
  0, 0, 1,
  0, -1, 0,
);

export const THREE_TO_MUJOCO_BASIS = new THREE.Matrix3().set(
  1, 0, 0,
  0, 0, -1,
  0, 1, 0,
);

const _tmpVecA = new THREE.Vector3();
const _tmpVecB = new THREE.Vector3();
const _tmpVecC = new THREE.Vector3();
const _tmpQuatYaw = new THREE.Quaternion();
const _tmpQuatPitch = new THREE.Quaternion();
const _tmpMatA = new THREE.Matrix3();
const _tmpScale = new THREE.Vector3(1, 1, 1);

const _axisThreeY = new THREE.Vector3(0, 1, 0);
const _axisThreeNegZ = new THREE.Vector3(0, 0, -1);

/** Convert a world position from MuJoCo Z-up meters to Three.js Y-up meters. */
export function mujocoPosToThree(pos: Vec3Tuple, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(pos.x, pos.z, -pos.y);
}

/** Convert a world position from Three.js Y-up meters back to MuJoCo Z-up meters. */
export function threePosToMujoco(pos: THREE.Vector3): Vec3Tuple {
  return { x: pos.x, y: -pos.z, z: pos.y };
}

/** Convert a direction/axis/velocity vector from MuJoCo Z-up to Three.js Y-up. */
export function mujocoDirToThree(dir: Vec3Tuple, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(dir.x, dir.z, -dir.y);
}

/** Convert a direction/axis/velocity vector from Three.js Y-up back to MuJoCo Z-up. */
export function threeDirToMujoco(dir: THREE.Vector3): Vec3Tuple {
  return { x: dir.x, y: -dir.z, z: dir.y };
}

/**
 * Convert an orientation quaternion (x, y, z, w) from MuJoCo Z-up to Three.js Y-up.
 * Because both world and local model frames undergo basis rotation M = Rx(-pi/2),
 * similarity conjugation transforms the rotation axis by M while preserving angle:
 *   q_three = (qx, qz, -qy, qw).
 */
export function mujocoQuatToThree(
  quat: QuatTuple,
  out = new THREE.Quaternion(),
): THREE.Quaternion {
  out.set(quat.x, quat.z, -quat.y, quat.w);
  const lenSq = out.lengthSq();
  if (lenSq > 1e-12) {
    out.normalize();
  } else {
    out.identity();
  }
  return out;
}

/** Convert an orientation quaternion from Three.js Y-up back to MuJoCo Z-up (x, y, z, w). */
export function threeQuatToMujoco(quat: THREE.Quaternion): QuatTuple {
  const len = Math.hypot(quat.x, quat.y, quat.z, quat.w);
  if (len <= 1e-12) {
    return { x: 0, y: 0, z: 0, w: 1 };
  }
  const inv = 1 / len;
  return {
    x: quat.x * inv,
    y: -quat.z * inv,
    z: quat.y * inv,
    w: quat.w * inv,
  };
}

/**
 * Convert a MuJoCo MJCF quaternion specified in (w, x, y, z) order to Three.js Y-up Quaternion.
 */
export function mjcfWxyzQuatToThree(
  w: number,
  x: number,
  y: number,
  z: number,
  out = new THREE.Quaternion(),
): THREE.Quaternion {
  return mujocoQuatToThree({ x, y, z, w }, out);
}

/** Convert a 3x3 rotation matrix from MuJoCo Z-up to Three.js Y-up: R_three = M * R_mj * M^T. */
export function mujocoMatrix3ToThree(
  rotMj: THREE.Matrix3,
  out = new THREE.Matrix3(),
): THREE.Matrix3 {
  _tmpMatA.multiplyMatrices(MUJOCO_TO_THREE_BASIS, rotMj);
  return out.multiplyMatrices(_tmpMatA, THREE_TO_MUJOCO_BASIS);
}

/** Convert a 3x3 rotation matrix from Three.js Y-up back to MuJoCo Z-up: R_mj = M^T * R_three * M. */
export function threeMatrix3ToMujoco(
  rotThree: THREE.Matrix3,
  out = new THREE.Matrix3(),
): THREE.Matrix3 {
  _tmpMatA.multiplyMatrices(THREE_TO_MUJOCO_BASIS, rotThree);
  return out.multiplyMatrices(_tmpMatA, MUJOCO_TO_THREE_BASIS);
}

/** Compose a Three.js 4x4 rigid transform matrix directly from a MuJoCo pose. */
export function mujocoPoseToThreeMatrix4(
  pos: Vec3Tuple,
  quat: QuatTuple,
  out = new THREE.Matrix4(),
): THREE.Matrix4 {
  mujocoPosToThree(pos, _tmpVecA);
  mujocoQuatToThree(quat, _tmpQuatYaw);
  return out.compose(_tmpVecA, _tmpQuatYaw, _tmpScale);
}

/**
 * Compute a Three.js Y-up quaternion for MuJoCo intrinsic gimbal yaw (+Z_mj) then pitch (+Y_mj).
 * Positive yaw rotates +X toward +Y_mj (-Z_three, left).
 * Positive pitch rotates +X nose down toward -Z_mj (-Y_three, right-hand rule around +Y_mj).
 */
export function mujocoGimbalToThreeQuat(
  yawRad: number,
  pitchRad: number,
  out = new THREE.Quaternion(),
): THREE.Quaternion {
  _tmpQuatYaw.setFromAxisAngle(_axisThreeY, yawRad);
  _tmpQuatPitch.setFromAxisAngle(_axisThreeNegZ, pitchRad);
  return out.multiplyQuaternions(_tmpQuatYaw, _tmpQuatPitch).normalize();
}

/** Apply a MuJoCo Z-up RenderCameraPose onto a Three.js Y-up PerspectiveCamera. */
export function mujocoCameraToThree(
  pose: RenderCameraPose,
  camera: THREE.PerspectiveCamera,
): void {
  mujocoPosToThree(pose.position, _tmpVecA);
  mujocoPosToThree(pose.target, _tmpVecB);
  mujocoDirToThree(pose.up, _tmpVecC);

  if (_tmpVecC.lengthSq() < 1e-8) {
    _tmpVecC.set(0, 1, 0);
  } else {
    _tmpVecC.normalize();
  }

  camera.position.copy(_tmpVecA);
  camera.up.copy(_tmpVecC);
  camera.lookAt(_tmpVecB);

  const fov = Number.isFinite(pose.fovDeg) && pose.fovDeg > 1 && pose.fovDeg < 175 ? pose.fovDeg : 60;
  const near = Number.isFinite(pose.nearM) && pose.nearM > 0 ? pose.nearM : 0.04;
  const far = Number.isFinite(pose.farM) && pose.farM > near ? pose.farM : 200;

  if (
    Math.abs(camera.fov - fov) > 1e-4 ||
    Math.abs(camera.near - near) > 1e-6 ||
    Math.abs(camera.far - far) > 1e-3
  ) {
    camera.fov = fov;
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
  }
}
