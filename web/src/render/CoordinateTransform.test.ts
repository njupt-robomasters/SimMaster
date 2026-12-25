import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  MUJOCO_TO_THREE_BASIS,
  THREE_TO_MUJOCO_BASIS,
  mjcfWxyzQuatToThree,
  mujocoCameraToThree,
  mujocoDirToThree,
  mujocoGimbalToThreeQuat,
  mujocoMatrix3ToThree,
  mujocoPosToThree,
  mujocoPoseToThreeMatrix4,
  mujocoQuatToThree,
  threeDirToMujoco,
  threeMatrix3ToMujoco,
  threePosToMujoco,
  threeQuatToMujoco,
} from './CoordinateTransform';

describe('CoordinateTransform (MuJoCo Z-up <-> Three.js Y-up)', () => {
  it('basis matrix is orthogonal with determinant +1 (proper right-handed rotation)', () => {
    expect(MUJOCO_TO_THREE_BASIS.determinant()).toBeCloseTo(1, 10);
    expect(THREE_TO_MUJOCO_BASIS.determinant()).toBeCloseTo(1, 10);

    const productA = new THREE.Matrix3().multiplyMatrices(
      THREE_TO_MUJOCO_BASIS,
      MUJOCO_TO_THREE_BASIS,
    );
    const productB = new THREE.Matrix3().multiplyMatrices(
      MUJOCO_TO_THREE_BASIS,
      THREE_TO_MUJOCO_BASIS,
    );
    const identity = new THREE.Matrix3().identity();

    for (let i = 0; i < 9; i++) {
      expect(productA.elements[i]).toBeCloseTo(identity.elements[i], 10);
      expect(productB.elements[i]).toBeCloseTo(identity.elements[i], 10);
    }

    // Preserves right-handed cross product: M(a x b) = M(a) x M(b)
    const aMj = { x: 1.5, y: -2.3, z: 0.7 };
    const bMj = { x: -0.4, y: 0.9, z: 3.1 };
    const crossMj = new THREE.Vector3(aMj.x, aMj.y, aMj.z).cross(
      new THREE.Vector3(bMj.x, bMj.y, bMj.z),
    );
    const mappedCross = mujocoDirToThree({ x: crossMj.x, y: crossMj.y, z: crossMj.z });
    const crossMapped = mujocoDirToThree(aMj).cross(mujocoDirToThree(bMj));

    expect(mappedCross.x).toBeCloseTo(crossMapped.x, 10);
    expect(mappedCross.y).toBeCloseTo(crossMapped.y, 10);
    expect(mappedCross.z).toBeCloseTo(crossMapped.z, 10);
  });

  it('maps canonical axes and round-trips positions and directions accurately', () => {
    // +X_mj (forward) -> +X_three
    expect(mujocoPosToThree({ x: 1, y: 0, z: 0 }).toArray()).toEqual([1, 0, -0]);
    // +Y_mj (left/north) -> -Z_three
    const leftThree = mujocoPosToThree({ x: 0, y: 1, z: 0 });
    expect(leftThree.x).toBeCloseTo(0, 10);
    expect(leftThree.y).toBeCloseTo(0, 10);
    expect(leftThree.z).toBeCloseTo(-1, 10);
    // +Z_mj (up) -> +Y_three
    const upThree = mujocoPosToThree({ x: 0, y: 0, z: 1 });
    expect(upThree.x).toBeCloseTo(0, 10);
    expect(upThree.y).toBeCloseTo(1, 10);
    expect(upThree.z).toBeCloseTo(0, 10);

    const samples = [
      { x: 0, y: 0, z: 0 },
      { x: 11.611, y: -3.864, z: 1.425 },
      { x: -14.0, y: 7.5, z: 0.2 },
    ];
    for (const s of samples) {
      const roundPos = threePosToMujoco(mujocoPosToThree(s));
      expect(roundPos.x).toBeCloseTo(s.x, 10);
      expect(roundPos.y).toBeCloseTo(s.y, 10);
      expect(roundPos.z).toBeCloseTo(s.z, 10);

      const roundDir = threeDirToMujoco(mujocoDirToThree(s));
      expect(roundDir.x).toBeCloseTo(s.x, 10);
      expect(roundDir.y).toBeCloseTo(s.y, 10);
      expect(roundDir.z).toBeCloseTo(s.z, 10);
    }
  });

  it('round-trips quaternions and preserves similarity conjugation q_three * (M v) = M (q_mj * v)', () => {
    const axisMj = new THREE.Vector3(0.4, -0.7, 0.5916).normalize();
    const angle = 1.234;
    const qMjThreeObj = new THREE.Quaternion().setFromAxisAngle(axisMj, angle);
    const qMj = {
      x: qMjThreeObj.x,
      y: qMjThreeObj.y,
      z: qMjThreeObj.z,
      w: qMjThreeObj.w,
    };

    const qThree = mujocoQuatToThree(qMj);
    const qRound = threeQuatToMujoco(qThree);
    expect(qRound.x).toBeCloseTo(qMj.x, 10);
    expect(qRound.y).toBeCloseTo(qMj.y, 10);
    expect(qRound.z).toBeCloseTo(qMj.z, 10);
    expect(qRound.w).toBeCloseTo(qMj.w, 10);

    // Verify q_three * (M * v) === M * (q_mj * v)
    const vMj = new THREE.Vector3(2.1, -1.4, 0.85);
    const rotatedMj = vMj.clone().applyQuaternion(qMjThreeObj);
    const expectedThree = mujocoDirToThree({ x: rotatedMj.x, y: rotatedMj.y, z: rotatedMj.z });

    const actualThree = mujocoDirToThree({ x: vMj.x, y: vMj.y, z: vMj.z }).applyQuaternion(qThree);
    expect(actualThree.x).toBeCloseTo(expectedThree.x, 10);
    expect(actualThree.y).toBeCloseTo(expectedThree.y, 10);
    expect(actualThree.z).toBeCloseTo(expectedThree.z, 10);

    // Verify Matrix3 conversion agrees with quaternion conversion and round-trips
    const rotMj = new THREE.Matrix3().setFromMatrix4(
      new THREE.Matrix4().makeRotationFromQuaternion(qMjThreeObj),
    );
    const rotThreeFromMat = mujocoMatrix3ToThree(rotMj);
    const rotThreeFromQuat = new THREE.Matrix3().setFromMatrix4(
      new THREE.Matrix4().makeRotationFromQuaternion(qThree),
    );
    for (let i = 0; i < 9; i++) {
      expect(rotThreeFromMat.elements[i]).toBeCloseTo(rotThreeFromQuat.elements[i], 10);
    }

    const rotMjRound = threeMatrix3ToMujoco(rotThreeFromMat);
    for (let i = 0; i < 9; i++) {
      expect(rotMjRound.elements[i]).toBeCloseTo(rotMj.elements[i], 10);
    }

    // Verify MJCF (w, x, y, z) helper matches (x, y, z, w)
    const qFromWxyz = mjcfWxyzQuatToThree(qMj.w, qMj.x, qMj.y, qMj.z);
    expect(qFromWxyz.angleTo(qThree)).toBeCloseTo(0, 10);
  });

  it('maps gimbal yaw (+Z_mj) and pitch (+Y_mj) consistently to Three.js Y-up', () => {
    // +90 deg yaw rotates forward (+X) to left (+Y_mj -> -Z_three)
    const yaw90 = mujocoGimbalToThreeQuat(Math.PI * 0.5, 0);
    const fwdAfterYaw = new THREE.Vector3(1, 0, 0).applyQuaternion(yaw90);
    expect(fwdAfterYaw.x).toBeCloseTo(0, 10);
    expect(fwdAfterYaw.y).toBeCloseTo(0, 10);
    expect(fwdAfterYaw.z).toBeCloseTo(-1, 10);

    // +30 deg pitch around +Y_mj tilts forward (+X) nose down toward -Z_mj (-Y_three)
    const pitch30 = mujocoGimbalToThreeQuat(0, Math.PI / 6);
    const fwdAfterPitch = new THREE.Vector3(1, 0, 0).applyQuaternion(pitch30);
    expect(fwdAfterPitch.x).toBeCloseTo(Math.cos(Math.PI / 6), 10);
    expect(fwdAfterPitch.y).toBeCloseTo(-Math.sin(Math.PI / 6), 10);
    expect(fwdAfterPitch.z).toBeCloseTo(0, 10);

    // Combined yaw + pitch matches direct MuJoCo intrinsic yaw * pitch converted via mujocoQuatToThree
    const yaw = 0.72;
    const pitch = -0.35;
    const qYawMj = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), yaw);
    const qPitchMj = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), pitch);
    const qCombinedMj = qYawMj.clone().multiply(qPitchMj);
    const expected = mujocoQuatToThree({
      x: qCombinedMj.x,
      y: qCombinedMj.y,
      z: qCombinedMj.z,
      w: qCombinedMj.w,
    });
    const actual = mujocoGimbalToThreeQuat(yaw, pitch);
    expect(actual.angleTo(expected)).toBeCloseTo(0, 10);
  });

  it('composes rigid pose Matrix4 and converts RenderCameraPose cleanly', () => {
    const posMj = { x: 4.0, y: 2.0, z: 0.5 };
    const qMj = { x: 0, y: 0, z: Math.sin(Math.PI / 4), w: Math.cos(Math.PI / 4) };
    const mat4 = mujocoPoseToThreeMatrix4(posMj, qMj);
    const localPointThree = new THREE.Vector3(1, 0, 0); // +1m forward in robot frame
    const worldPointThree = localPointThree.applyMatrix4(mat4);
    // Robot rotated +90deg yaw at (4, 2, 0.5)_mj => +1m forward points along +Y_mj => (4, 3, 0.5)_mj => (4, 0.5, -3)_three
    expect(worldPointThree.x).toBeCloseTo(4, 10);
    expect(worldPointThree.y).toBeCloseTo(0.5, 10);
    expect(worldPointThree.z).toBeCloseTo(-3, 10);

    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.04, 100);
    mujocoCameraToThree(
      {
        position: { x: 0, y: -3, z: 2 },
        target: { x: 0, y: 0, z: 2 },
        up: { x: 0, y: 0, z: 1 },
        fovDeg: 65,
        nearM: 0.05,
        farM: 180,
      },
      cam,
    );
    expect(cam.position.toArray()).toEqual([0, 2, 3]);
    expect(cam.fov).toBeCloseTo(65, 6);
    expect(cam.near).toBeCloseTo(0.05, 6);
    expect(cam.far).toBeCloseTo(180, 6);
    const lookDir = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
    expect(lookDir.x).toBeCloseTo(0, 6);
    expect(lookDir.y).toBeCloseTo(0, 6);
    expect(lookDir.z).toBeCloseTo(-1, 6);
  });
});
