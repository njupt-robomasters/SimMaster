import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { useMemo, useSyncExternalStore } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import type { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import type { RobotManifest } from '@/sim/types';
import type {
  QuatLike,
  RobotMarkerItem,
  RobotMarkerMountFrame,
  RobotMarkerPose6Dof,
  Vec3Like,
} from './oscilloscopeTypes';

/**
 * Sentinel ID stored inside `selectedMarkerIds` for the dedicated robot center origin triad (`base_link`).
 * Storing it in `selectedMarkerIds` guarantees `ArenaViewport`'s `selected3dMarkers.size > 0` gate
 * automatically activates `Robot3dMarkerOverlay` even when ONLY `机器人原点` is enabled.
 */
export const ROBOT_ORIGIN_MARKER_ID = '__robot_origin__';

const STORAGE_KEY = 'simmaster.oscilloscope.3dMarkers.v1';
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

function readPersistedSelection(): ReadonlySet<string> {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return new Set<string>();
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set<string>();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set<string>();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
  } catch {
    return new Set<string>();
  }
}

function persistSelection(ids: ReadonlySet<string>): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    if (ids.size === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(ids)));
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

let selectedMarkerIds: ReadonlySet<string> = readPersistedSelection();
const listeners = new Set<() => void>();

function notify(): void {
  persistSelection(selectedMarkerIds);
  for (const listener of listeners) {
    listener();
  }
}

export function getSelectedMarkerIds(): ReadonlySet<string> {
  return selectedMarkerIds;
}

export function getShowRobotOrigin(): boolean {
  return selectedMarkerIds.has(ROBOT_ORIGIN_MARKER_ID);
}

export function setShowRobotOrigin(show: boolean): void {
  setMarkerSelected(ROBOT_ORIGIN_MARKER_ID, show);
}

export function toggleRobotOrigin(): void {
  toggleMarker(ROBOT_ORIGIN_MARKER_ID);
}

export function toggleMarker(id: string): void {
  const next = new Set(selectedMarkerIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedMarkerIds = next;
  notify();
}

export function setMarkerSelected(id: string, selected: boolean): void {
  const has = selectedMarkerIds.has(id);
  if (has === selected) return;
  const next = new Set(selectedMarkerIds);
  if (selected) next.add(id);
  else next.delete(id);
  selectedMarkerIds = next;
  notify();
}

export function selectMarkers(ids: Iterable<string>): void {
  selectedMarkerIds = new Set(ids);
  notify();
}

export function clearMarkers(): void {
  if (selectedMarkerIds.size === 0) return;
  selectedMarkerIds = new Set<string>();
  notify();
}

export function subscribeSelectedMarkers(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive React hook subscribing to checked 3D position marker IDs (including robot origin). */
export function useSelected3dMarkers(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeSelectedMarkers,
    getSelectedMarkerIds,
    getSelectedMarkerIds,
  );
}

/** Reactive React hook subscribing to the dedicated `机器人原点 (base_link)` toggle state. */
export function useShowRobotOrigin(): boolean {
  return useSyncExternalStore(
    subscribeSelectedMarkers,
    getShowRobotOrigin,
    getShowRobotOrigin,
  );
}

// =============================================================================
// Pure Right-Handed Z-Up 3D Pose & Quaternion Math (Zero Three.js Dependency)
// =============================================================================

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

function add3(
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

function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-8) return [1, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function rpyDegFromOutwardNormal(n: readonly [number, number, number]): [number, number, number] {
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

/** Creates the dedicated robot center origin marker descriptor (`base_link`). */
export function createRobotOriginMarker(): RobotMarkerItem {
  return {
    id: ROBOT_ORIGIN_MARKER_ID,
    category: 'electronics',
    shape: 'origin',
    label: '机器人原点',
    link: 'base_link',
    mountLink: 'base_link',
    mountFrame: 'base',
    localXyz: [0, 0, 0],
    localRpyDeg: [0, 0, 0],
    color: '#00D4FF',
  };
}

const ARMOR_SIDES = ['front', 'left', 'back', 'right'];
const ARMOR_SIDE_LABELS: Readonly<Record<string, string>> = {
  front: '前装甲板',
  left: '左装甲板',
  back: '后装甲板',
  rear: '后装甲板',
  right: '右装甲板',
};

function deriveWheelLocalPosition(
  jointName: string,
  manifest: RobotManifest,
): { label: string; xyz: [number, number, number] } {
  const lower = jointName.toLowerCase();
  const radius = manifest.standingPose.collisionRadiusM * 0.78;
  const wheelZ = manifest.standingPose.wheelRadiusM - manifest.standingPose.baseHeightM;
  const isFront = lower.includes('_fl_') || lower.includes('_fr_') || lower.includes('front');
  const isRear = lower.includes('_rl_') || lower.includes('_rr_') || lower.includes('rear');
  const isLeft = lower.includes('_fl_') || lower.includes('_rl_') || lower.includes('left');
  const isRight = lower.includes('_fr_') || lower.includes('_rr_') || lower.includes('right');

  const x = isFront ? radius * 0.85 : isRear ? -radius * 0.85 : 0;
  const y = isLeft ? radius : isRight ? -radius : 0;

  let label = '底盘轮电机';
  if (isFront && isLeft) label = '底盘左前轮电机';
  else if (isFront && isRight) label = '底盘右前轮电机';
  else if (isRear && isLeft) label = '底盘左后轮电机';
  else if (isRear && isRight) label = '底盘右后轮电机';
  else if (isLeft) label = '底盘左轮电机';
  else if (isRight) label = '底盘右轮电机';

  return { label, xyz: [x, y, wheelZ] };
}

function resolveMountFrameForLink(
  linkName: string,
  manifest: RobotManifest,
): RobotMarkerMountFrame {
  if (linkName === manifest.joints.gimbalPitch.link) return 'gimbal-pitch';
  if (linkName === manifest.joints.gimbalYaw.link) return 'gimbal-yaw';
  return 'base';
}

/**
 * Pure manifest-driven resolver enumerating all inspectable 3D components across
 * 3 clean categories (`裁判系统` / `电机与机构` / `电控与传感`) — zero hardcoded robot-ID branching.
 */
export function resolveManifestMarkers(
  profileId: string,
  registry?: RobotManifestRegistry,
): RobotMarkerItem[] {
  const manifest = getManifestSync(profileId, registry);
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

  const items: RobotMarkerItem[] = [];

  // =========================================================================
  // 1. 裁判系统 (`referee`): Armor Plates, RFID, UWB, Muzzle Velocity/Heat Detector
  // =========================================================================
  const sideOf = (mount: RobotManifest['mounts']['armor'][number]) =>
    mount.side?.toLowerCase() || ARMOR_SIDES[mount.id] || String(mount.id);
  const sideCounts = new Map<string, number>();
  for (const armor of manifest.mounts.armor) {
    const key = sideOf(armor);
    sideCounts.set(key, (sideCounts.get(key) ?? 0) + 1);
  }
  for (const armor of manifest.mounts.armor) {
    const sideKey = sideOf(armor);
    const baseLabel = ARMOR_SIDE_LABELS[sideKey] ?? `${armor.side || sideKey}装甲板`;
    const dup = (sideCounts.get(sideKey) ?? 0) > 1;
    const normal = normalize3(armor.outwardNormalMj);
    items.push({
      id: `armor_${sideKey}_${armor.id}`,
      category: 'referee',
      shape: 'armor',
      label: dup ? `${baseLabel} #${armor.id}` : baseLabel,
      link: `armor_${sideKey}_link`,
      mountLink: armor.parentLink,
      mountFrame: resolveMountFrameForLink(armor.parentLink, manifest),
      localXyz: add3(resolveLink(armor.parentLink), armor.localPosMj),
      localRpyDeg: rpyDegFromOutwardNormal(normal),
      normalLocal: normal,
      plateSizeM: [ARMOR_HIT_AREA.widthM, ARMOR_HIT_AREA.heightM],
      color: '#FB7185',
    });
  }

  // RFID reader module under chassis base_link
  const rfidZ = Math.max(-manifest.standingPose.baseHeightM + 0.03, -0.045);
  items.push({
    id: 'referee_rfid',
    category: 'referee',
    shape: 'module',
    label: 'RFID 交互模块',
    link: 'rfid_link',
    mountLink: 'base_link',
    mountFrame: 'base',
    localXyz: [0, 0, rfidZ],
    localRpyDeg: [0, 0, 0],
    color: '#F472B6',
  });

  // UWB positioning module (from rearLed / fold followerJoint metadata)
  const uwbMountLink = manifest.mounts.rearLed?.mountLink ?? 'base_link';
  const uwbLocal: [number, number, number] = manifest.mounts.rearLed
    ? add3(resolveLink(uwbMountLink), [
        manifest.mounts.rearLed.localPosMm[0] / 1000,
        manifest.mounts.rearLed.localPosMm[1] / 1000,
        manifest.mounts.rearLed.localPosMm[2] / 1000 + 0.04,
      ])
    : [-manifest.standingPose.collisionRadiusM * 0.6, 0, manifest.standingPose.bodyHeightM * 0.35];
  items.push({
    id: 'referee_uwb',
    category: 'referee',
    shape: 'module',
    label: 'UWB 定位模块',
    link: manifest.kinematics.fold?.followerJoint ?? 'uwb_link',
    mountLink: uwbMountLink,
    mountFrame: resolveMountFrameForLink(uwbMountLink, manifest),
    localXyz: uwbLocal,
    localRpyDeg: [0, 0, 0],
    color: '#C084FC',
  });

  // Muzzle velocity / heat detector from manifest.mounts.muzzle
  const muzzleLink = manifest.mounts.muzzle.mountLink;
  const alignedMuzzle = alignLocalVec(muzzleLink, manifest.mounts.muzzle.localPose.xyz);
  items.push({
    id: 'referee_muzzle_detector',
    category: 'referee',
    shape: 'module',
    label: '测速与热量检测',
    link: 'muzzle_detector_link',
    mountLink: muzzleLink,
    mountFrame: resolveMountFrameForLink(muzzleLink, manifest),
    localXyz: add3(resolveLink(muzzleLink), alignedMuzzle),
    localRpyDeg: [0, 0, 0],
    color: '#F97316',
  });

  // =========================================================================
  // 2. 电机与机构 (`actuators`): Wheels, Leg/Fold Actuators, Gimbal, Launcher
  // =========================================================================
  const emittedJoints = new Set<string>();

  // Chassis wheel motors strictly from manifest.kinematics.wheelJoints
  for (const wheelJoint of manifest.kinematics.wheelJoints) {
    emittedJoints.add(wheelJoint);
    const matchedDesc = Object.values(manifest.joints).find((j) => j.joint === wheelJoint);
    const derived = deriveWheelLocalPosition(wheelJoint, manifest);
    items.push({
      id: `motor_${wheelJoint}`,
      category: 'actuators',
      shape: 'motor',
      label: derived.label,
      link: wheelJoint,
      mountLink: matchedDesc?.link ?? 'base_link',
      mountFrame: 'base',
      localXyz: matchedDesc?.offsetMj ? [...matchedDesc.offsetMj] : derived.xyz,
      localRpyDeg: [0, 0, 0],
      axisLocal: matchedDesc?.axisMj ? [...matchedDesc.axisMj] : [0, 1, 0],
      color: '#60A5FA',
    });
  }

  // Wheel-leg linkage actuators strictly from manifest.transmissions
  if (manifest.transmissions) {
    const legRadius = manifest.standingPose.collisionRadiusM * 0.72;
    const thighLen = manifest.kinematics.thighLengthM ?? 0.2;
    const baseH = manifest.standingPose.baseHeightM;
    for (const [trName, tr] of Object.entries(manifest.transmissions)) {
      const sideSign = tr.mirror < 0 ? 1 : -1; // mirror -1 = left (+Y), mirror +1 = right (-Y)
      const sideZh = trName.toLowerCase().includes('left') || tr.mirror < 0 ? '左腿' : '右腿';
      const sideY = sideSign * legRadius;
      for (const jointName of tr.joints) {
        if (emittedJoints.has(jointName)) continue;
        emittedJoints.add(jointName);
        const lower = jointName.toLowerCase();
        const isHip = lower.includes('hip');
        const isKnee = lower.includes('knee');
        const label = isHip
          ? `${sideZh}髋关节电机`
          : isKnee
            ? `${sideZh}膝关节电机`
            : `${sideZh}连杆电机`;
        const localXyz: [number, number, number] = isHip
          ? [0, sideY, -baseH * 0.12]
          : [-thighLen * 0.45, sideY, -baseH * 0.55];
        items.push({
          id: `actuator_${jointName}`,
          category: 'actuators',
          shape: 'motor',
          label,
          link: jointName,
          mountLink: 'base_link',
          mountFrame: 'base',
          localXyz,
          localRpyDeg: [0, 0, 0],
          axisLocal: [0, 1, 0],
          color: '#818CF8',
        });
      }
    }
  }

  // Folding linkage actuators strictly from manifest.kinematics.fold
  const yawDesc = manifest.joints.gimbalYaw;
  const pitchDesc = manifest.joints.gimbalPitch;
  const yawPos = resolveLink(yawDesc.link);
  const pitchPos = resolveLink(pitchDesc.link);

  if (manifest.kinematics.fold) {
    const fold = manifest.kinematics.fold;
    if (
      fold.pitchJoint &&
      fold.pitchJoint !== yawDesc.joint &&
      fold.pitchJoint !== pitchDesc.joint &&
      !emittedJoints.has(fold.pitchJoint)
    ) {
      emittedJoints.add(fold.pitchJoint);
      items.push({
        id: `actuator_${fold.pitchJoint}`,
        category: 'actuators',
        shape: 'motor',
        label: '折叠俯仰机构',
        link: fold.pitchJoint,
        mountLink: yawDesc.link,
        mountFrame: 'gimbal-yaw',
        localXyz: [
          (yawPos[0] + pitchPos[0]) * 0.5,
          (yawPos[1] + pitchPos[1]) * 0.5,
          yawPos[2] + (pitchPos[2] - yawPos[2]) * 0.42,
        ],
        localRpyDeg: [0, 0, 0],
        axisLocal: [0, 1, 0],
        color: '#818CF8',
      });
    }
    if (
      fold.smallYawJoint &&
      fold.smallYawJoint !== yawDesc.joint &&
      fold.smallYawJoint !== pitchDesc.joint &&
      !emittedJoints.has(fold.smallYawJoint)
    ) {
      emittedJoints.add(fold.smallYawJoint);
      items.push({
        id: `actuator_${fold.smallYawJoint}`,
        category: 'actuators',
        shape: 'motor',
        label: '折叠小云台电机',
        link: fold.smallYawJoint,
        mountLink: yawDesc.link,
        mountFrame: 'gimbal-yaw',
        localXyz: [
          pitchPos[0],
          pitchPos[1],
          yawPos[2] + (pitchPos[2] - yawPos[2]) * 0.78,
        ],
        localRpyDeg: [0, 0, 0],
        axisLocal: [0, 0, 1],
        color: '#A78BFA',
      });
    }
  }

  // Gimbal Yaw & Pitch Motors
  emittedJoints.add(yawDesc.joint);
  items.push({
    id: `joint_${yawDesc.joint}`,
    category: 'actuators',
    shape: 'motor',
    label: '云台 Yaw 电机',
    link: yawDesc.joint,
    mountLink: yawDesc.link,
    mountFrame: 'gimbal-yaw',
    localXyz: yawPos,
    localRpyDeg: [0, 0, 0],
    axisLocal: normalize3(yawDesc.axisMj),
    color: '#34D399',
  });

  emittedJoints.add(pitchDesc.joint);
  items.push({
    id: `joint_${pitchDesc.joint}`,
    category: 'actuators',
    shape: 'motor',
    label: '云台 Pitch 电机',
    link: pitchDesc.joint,
    mountLink: pitchDesc.link,
    mountFrame: 'gimbal-pitch',
    localXyz: pitchPos,
    localRpyDeg: [0, 0, 0],
    axisLocal: normalize3(alignLocalVec(pitchDesc.link, pitchDesc.axisMj)),
    color: '#4ADE80',
  });

  // Launcher / friction wheel actuator
  const hasLauncherCap =
    manifest.capabilitySlots.some((c) => c.toLowerCase().includes('launcher')) ||
    Boolean(manifest.mounts.muzzle);
  if (hasLauncherCap) {
    items.push({
      id: 'actuator_launcher',
      category: 'actuators',
      shape: 'motor',
      label: '摩擦轮发射机构',
      link: 'launcher_motor_joint',
      mountLink: muzzleLink,
      mountFrame: resolveMountFrameForLink(muzzleLink, manifest),
      localXyz: add3(resolveLink(muzzleLink), [
        alignedMuzzle[0] * 0.52,
        alignedMuzzle[1] * 0.52,
        alignedMuzzle[2] * 0.52,
      ]),
      localRpyDeg: [0, 0, 0],
      axisLocal: [0, 0, 1],
      color: '#FB923C',
    });
  }

  // =========================================================================
  // 3. 电控与传感 (`electronics`): MCU Mainboard(s), FPV, Industrial Cam, MID-360, IMU
  // =========================================================================
  const hasDualBoardArch =
    Boolean(manifest.transmissions) && Object.keys(manifest.transmissions ?? {}).length > 0;
  if (hasDualBoardArch) {
    items.push({
      id: 'mcu_board_lower',
      category: 'electronics',
      shape: 'module',
      label: '下主控板 (底盘)',
      link: 'mcu_lower_link',
      mountLink: 'base_link',
      mountFrame: 'base',
      localXyz: [0, 0, 0.015],
      localRpyDeg: [0, 0, 0],
      color: '#A78BFA',
    });
    items.push({
      id: 'mcu_board_upper',
      category: 'electronics',
      shape: 'module',
      label: '上主控板 (云台)',
      link: 'mcu_upper_link',
      mountLink: pitchDesc.link,
      mountFrame: 'gimbal-pitch',
      localXyz: add3(pitchPos, [0, 0, 0.024]),
      localRpyDeg: [0, 0, 0],
      color: '#C4B5FD',
    });
  } else {
    const mainMcuLink = manifest.kinematics.fold ? pitchDesc.link : 'base_link';
    items.push({
      id: 'mcu_board_main',
      category: 'electronics',
      shape: 'module',
      label: '主控板',
      link: 'mcu_main_link',
      mountLink: mainMcuLink,
      mountFrame: resolveMountFrameForLink(mainMcuLink, manifest),
      localXyz: add3(resolveLink(mainMcuLink), [0, 0, 0.02]),
      localRpyDeg: [0, 0, 0],
      color: '#A78BFA',
    });
  }

  // FPV 图传相机 (16:9 FOV frustum)
  const fpv = manifest.mounts.fpv;
  const fpvRpy: [number, number, number] = [
    fpv.localPose.rpyDeg?.[0] ?? 0,
    fpv.localPose.rpyDeg?.[1] ?? 0,
    fpv.mountLink === pitchLinkName ? 0 : (fpv.localPose.rpyDeg?.[2] ?? 0),
  ];
  items.push({
    id: 'sensor_fpv',
    category: 'electronics',
    shape: 'camera-fov',
    label: 'FPV 图传相机',
    link: 'fpv_cam_link',
    mountLink: fpv.mountLink,
    mountFrame: resolveMountFrameForLink(fpv.mountLink, manifest),
    localXyz: add3(resolveLink(fpv.mountLink), alignLocalVec(fpv.mountLink, fpv.localPose.xyz)),
    localRpyDeg: fpvRpy,
    fovDeg: fpv.fovDeg,
    aspectRatio: 16 / 9,
    color: '#38BDF8',
  });

  // 工业相机 (4:3 FOV frustum)
  const indCams = manifest.mounts.industrialCameras ?? [];
  for (const cam of indCams) {
    const camRpy: [number, number, number] = [
      cam.localPose.rpyDeg?.[0] ?? 0,
      cam.localPose.rpyDeg?.[1] ?? 0,
      cam.mountLink === pitchLinkName ? 0 : (cam.localPose.rpyDeg?.[2] ?? 0),
    ];
    items.push({
      id: `sensor_cam_${cam.id}`,
      category: 'electronics',
      shape: 'camera-fov',
      label: indCams.length === 1 ? '工业相机' : `工业相机 (${cam.id})`,
      link: indCams.length === 1 ? 'industrial_cam_link' : `industrial_cam_${cam.id}_link`,
      mountLink: cam.mountLink,
      mountFrame: resolveMountFrameForLink(cam.mountLink, manifest),
      localXyz: add3(resolveLink(cam.mountLink), alignLocalVec(cam.mountLink, cam.localPose.xyz)),
      localRpyDeg: camRpy,
      fovDeg: cam.fovDeg ?? 56,
      aspectRatio: 4 / 3,
      color: '#00E5FF',
    });
  }

  // Livox MID-360 激光雷达 (360° ring + +52°/-7° vertical FOV cone)
  const lidars = manifest.mounts.lidars ?? [];
  for (const lidar of lidars) {
    const lidarRpy: [number, number, number] = lidar.localPose.rpyDeg
      ? [
          lidar.localPose.rpyDeg[0] ?? 0,
          lidar.localPose.rpyDeg[1] ?? 0,
          lidar.mountLink === pitchLinkName ? 0 : (lidar.localPose.rpyDeg[2] ?? 0),
        ]
      : [0, 0, 0];
    items.push({
      id: `sensor_lidar_${lidar.id}`,
      category: 'electronics',
      shape: 'lidar-360',
      label: lidars.length === 1 ? 'Livox MID-360 激光雷达' : `Livox MID-360 (${lidar.id})`,
      link: lidars.length === 1 ? 'mid360_link' : `mid360_${lidar.id}_link`,
      mountLink: lidar.mountLink,
      mountFrame: resolveMountFrameForLink(lidar.mountLink, manifest),
      localXyz: add3(
        resolveLink(lidar.mountLink),
        alignLocalVec(lidar.mountLink, lidar.localPose.xyz),
      ),
      localRpyDeg: lidarRpy,
      lidarElevDeg: [-7, 52],
      color: '#2DD4BF',
    });
  }

  // IMU 惯导传感器
  items.push({
    id: 'imu_base',
    category: 'electronics',
    shape: 'module',
    label: 'IMU 惯导传感器',
    link: 'imu_link',
    mountLink: 'base_link',
    mountFrame: 'base',
    localXyz: [0, 0, 0.02],
    localRpyDeg: [0, 0, 0],
    color: '#FACC15',
  });

  return items;
}

export function getManifestSync(
  profileId: string,
  registry?: RobotManifestRegistry,
): RobotManifest {
  return registry ? registry.getSync(profileId) : simMasterRuntime.session.getRobotManifest(profileId);
}

/** A same-ID ZIP replacement publishes a new catalog entry after installing the new manifest. */
export function useManifestMarkers(profileId: string) {
  const revision = useAppStore(state => state.robotCatalog.find(entry => entry.profileId === profileId));
  return useMemo(() => resolveManifestMarkers(profileId), [profileId, revision]);
}
