import type { RobotManifest } from '@/sim/types';
import type {
  QuatLike,
  RobotMarkerItem,
  RobotMarkerMountFrame,
  RobotMarkerPose6Dof,
  Vec3Like,
} from './oscilloscopeTypes';

/** Right-handed, Z-up transforms shared by the marker list and viewport projection. */
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export function toVec3(v: Vec3Like): Vec3 {
  if (Array.isArray(v)) {
    return { x: v[0] ?? 0, y: v[1] ?? 0, z: v[2] ?? 0 };
  }
  const obj = v as { x: number; y: number; z: number };
  return { x: obj.x, y: obj.y, z: obj.z };
}

export function normalizeQuat(q: QuatLike): Quat {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (len <= 1e-8) return { x: 0, y: 0, z: 0, w: 1 };
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}

export function quatFromAxisAngle(axis: readonly [number, number, number], angleRad: number): Quat {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (len <= 1e-8) return { x: 0, y: 0, z: 0, w: 1 };
  const half = angleRad * 0.5;
  const s = Math.sin(half) / len;
  return {
    x: axis[0] * s,
    y: axis[1] * s,
    z: axis[2] * s,
    w: Math.cos(half),
  };
}

export function mulQuat(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

export function rotateVec3ByQuat(v: Vec3, q: Quat): Vec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

/** Intrinsic Z-Y'-X'' (extrinsic X-Y-Z) RPY Euler angles in degrees -> unit quaternion. */
export function quatFromRpyDeg(rpyDeg: readonly [number, number, number]): Quat {
  const r = (rpyDeg[0] ?? 0) * DEG_TO_RAD * 0.5;
  const p = (rpyDeg[1] ?? 0) * DEG_TO_RAD * 0.5;
  const y = (rpyDeg[2] ?? 0) * DEG_TO_RAD * 0.5;
  const cr = Math.cos(r);
  const sr = Math.sin(r);
  const cp = Math.cos(p);
  const sp = Math.sin(p);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  return normalizeQuat({
    x: sr * cp * cy - cr * sp * sy,
    y: cr * sp * cy + sr * cp * sy,
    z: cr * cp * sy - sr * sp * cy,
    w: cr * cp * cy + sr * sp * sy,
  });
}

function cleanZero(v: number): number {
  return Math.abs(v) < 1e-6 ? 0 : v;
}

/** Unit quaternion -> intrinsic Z-Y'-X'' Euler angles `[rollDeg, pitchDeg, yawDeg]`. */
export function rpyDegFromQuat(qIn: QuatLike): [number, number, number] {
  const q = normalizeQuat(qIn);
  const sinrCosp = 2 * (q.w * q.x + q.y * q.z);
  const cosrCosp = 1 - 2 * (q.x * q.x + q.y * q.y);
  const roll = Math.atan2(sinrCosp, cosrCosp) * RAD_TO_DEG;

  const sinp = Math.max(-1, Math.min(1, 2 * (q.w * q.y - q.z * q.x)));
  const pitch = Math.asin(sinp) * RAD_TO_DEG;

  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  const yaw = Math.atan2(sinyCosp, cosyCosp) * RAD_TO_DEG;

  return [cleanZero(roll), cleanZero(pitch), cleanZero(yaw)];
}

export interface LiveRobotPoseContext {
  position: Vec3Like;
  yawRad: number;
  orientation?: QuatLike;
  gimbalYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Record<string, number>;
}

export interface ResolvedWorldPose {
  worldPos: Vec3;
  worldQuat: Quat;
  pose6Dof: RobotMarkerPose6Dof;
}

export function add3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): [number, number, number] {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function rotateZ3(
  v: readonly [number, number, number],
  angleRad: number,
): [number, number, number] {
  if (Math.abs(angleRad) < 1e-7) return [v[0], v[1], v[2]];
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]];
}

export function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-8) return [1, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

export function rpyDegFromOutwardNormal(n: readonly [number, number, number]): [number, number, number] {
  const [nx, ny, nz] = normalize3(n);
  const yaw = Math.atan2(ny, nx) * RAD_TO_DEG;
  const pitch = -Math.asin(Math.max(-1, Math.min(1, nz))) * RAD_TO_DEG;
  return [0, cleanZero(pitch), cleanZero(yaw)];
}

function buildLinkOffsets(manifest: RobotManifest): Map<string, [number, number, number]> {
  const offsets = new Map<string, [number, number, number]>([['base_link', [0, 0, 0]]]);
  const yaw = manifest.joints.gimbalYaw;
  const yawPos: [number, number, number] = yaw.offsetMj ? [...yaw.offsetMj] : [0, 0, 0.06];
  offsets.set(yaw.link, yawPos);

  const pitch = manifest.joints.gimbalPitch;
  const pitchPos: [number, number, number] = pitch.offsetMj
    ? add3(yawPos, pitch.offsetMj)
    : add3(yawPos, [0, 0, 0.14]);
  offsets.set(pitch.link, pitchPos);

  for (const desc of Object.values(manifest.joints)) {
    if (!offsets.has(desc.link) && desc.offsetMj) {
      offsets.set(desc.link, [...desc.offsetMj]);
    }
  }
  return offsets;
}

export function createMarkerFrames(manifest: RobotManifest) {
  const linkOffsets = buildLinkOffsets(manifest);
  const resolveLink = (link: string): [number, number, number] =>
    linkOffsets.get(link) ?? [0, 0, 0];

  // Align mounts authored in gimbalPitch.link local space to robot-forward (+X) sight space
  const pitchLinkName = manifest.joints.gimbalPitch.link;
  const pitchYawAlignRad = -(manifest.mounts.fpv.localPose.rpyDeg?.[2] ?? 0) * DEG_TO_RAD;
  const alignLocalVec = (
    mountLink: string,
    xyz: readonly [number, number, number],
  ): [number, number, number] =>
    mountLink === pitchLinkName ? rotateZ3(xyz, pitchYawAlignRad) : [xyz[0], xyz[1], xyz[2]];
  return { manifest, resolveLink, pitchLinkName, alignLocalVec };
}

/**
 * Resolves a marker's live world-space 3D position, quaternion, and 6-DOF pose
 * (XYZ in meters, Roll/Pitch/Yaw in degrees) accounting for chassis orientation,
 * gimbal yaw/pitch deflection, and manifest fold drop.
 */
export function resolveMarkerWorldPose(
  marker: RobotMarkerItem,
  manifest: RobotManifest,
  robot: LiveRobotPoseContext,
): ResolvedWorldPose {
  const robotPos = toVec3(robot.position);
  const qBase = robot.orientation
    ? normalizeQuat(robot.orientation)
    : quatFromAxisAngle([0, 0, 1], robot.yawRad);
  const qLocal = quatFromRpyDeg(marker.localRpyDeg ?? [0, 0, 0]);
  const frame: RobotMarkerMountFrame = marker.mountFrame ?? 'base';

  const hasLiveGimbal =
    robot.gimbalYawRad !== undefined || robot.gimbalPitchRad !== undefined;

  let worldPos: Vec3;
  let worldQuat: Quat;

  if (frame === 'gimbal-pitch' && hasLiveGimbal) {
    const gYaw = robot.gimbalYawRad ?? robot.yawRad;
    const gPitch = robot.gimbalPitchRad ?? 0;
    const qYaw = quatFromAxisAngle([0, 0, 1], gYaw);
    const qSight = mulQuat(qYaw, quatFromAxisAngle([0, 1, 0], -gPitch));

    const yawOff = manifest.joints.gimbalYaw.offsetMj ?? [0, 0, 0.06];
    const pitchOff = manifest.joints.gimbalPitch.offsetMj ?? [0, 0, 0.14];
    const standingPitch = add3(yawOff, pitchOff);

    let foldDropZ = 0;
    const fold = manifest.kinematics.fold;
    if (fold && robot.joints) {
      const pVal = robot.joints[fold.pitchJoint];
      if (pVal !== undefined && Number.isFinite(pVal)) {
        const span = fold.pitchStandingRad - fold.pitchFoldRad;
        if (Math.abs(span) > 1e-4) {
          const alpha = Math.max(0, Math.min(1, (fold.pitchStandingRad - pVal) / span));
          foldDropZ = alpha * Math.max(0, fold.standingHeightM - fold.foldedHeightM);
        }
      }
    }

    const baseToYaw = rotateVec3ByQuat({ x: yawOff[0], y: yawOff[1], z: yawOff[2] }, qBase);
    const yawToPitch = rotateVec3ByQuat(
      { x: pitchOff[0], y: pitchOff[1], z: pitchOff[2] - foldDropZ },
      qYaw,
    );
    const pitchPivotWorld: Vec3 = {
      x: robotPos.x + baseToYaw.x + yawToPitch.x,
      y: robotPos.y + baseToYaw.y + yawToPitch.y,
      z: robotPos.z + baseToYaw.z + yawToPitch.z,
    };
    const relFromPitch: Vec3 = {
      x: marker.localXyz[0] - standingPitch[0],
      y: marker.localXyz[1] - standingPitch[1],
      z: marker.localXyz[2] - standingPitch[2],
    };
    const relWorld = rotateVec3ByQuat(relFromPitch, qSight);
    worldPos = {
      x: pitchPivotWorld.x + relWorld.x,
      y: pitchPivotWorld.y + relWorld.y,
      z: pitchPivotWorld.z + relWorld.z,
    };
    worldQuat = normalizeQuat(mulQuat(qSight, qLocal));
  } else if (frame === 'gimbal-yaw' && hasLiveGimbal) {
    const gYaw = robot.gimbalYawRad ?? robot.yawRad;
    const qYaw = quatFromAxisAngle([0, 0, 1], gYaw);
    const yawOff = manifest.joints.gimbalYaw.offsetMj ?? [0, 0, 0.06];
    const baseToYaw = rotateVec3ByQuat({ x: yawOff[0], y: yawOff[1], z: yawOff[2] }, qBase);
    const relFromYaw: Vec3 = {
      x: marker.localXyz[0] - yawOff[0],
      y: marker.localXyz[1] - yawOff[1],
      z: marker.localXyz[2] - yawOff[2],
    };
    const relWorld = rotateVec3ByQuat(relFromYaw, qYaw);
    worldPos = {
      x: robotPos.x + baseToYaw.x + relWorld.x,
      y: robotPos.y + baseToYaw.y + relWorld.y,
      z: robotPos.z + baseToYaw.z + relWorld.z,
    };
    worldQuat = normalizeQuat(mulQuat(qYaw, qLocal));
  } else {
    const localVec: Vec3 = {
      x: marker.localXyz[0],
      y: marker.localXyz[1],
      z: marker.localXyz[2],
    };
    const rotated = rotateVec3ByQuat(localVec, qBase);
    worldPos = {
      x: robotPos.x + rotated.x,
      y: robotPos.y + rotated.y,
      z: robotPos.z + rotated.z,
    };
    worldQuat = normalizeQuat(mulQuat(qBase, qLocal));
  }

  return {
    worldPos,
    worldQuat,
    pose6Dof: {
      xyz: [cleanZero(worldPos.x), cleanZero(worldPos.y), cleanZero(worldPos.z)],
      rpyDeg: rpyDegFromQuat(worldQuat),
    },
  };
}
