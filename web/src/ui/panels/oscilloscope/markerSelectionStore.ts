import { useSyncExternalStore } from 'react';
import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import type { RobotManifest } from '@/sim/types';
import type { RobotMarkerItem } from './oscilloscopeTypes';

const defaultRegistry = new RobotManifestRegistry();

let selectedMarkerIds: ReadonlySet<string> = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getSelectedMarkerIds(): ReadonlySet<string> {
  return selectedMarkerIds;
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

/** Reactive React hook subscribing to checked 3D position marker IDs. */
export function useSelected3dMarkers(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeSelectedMarkers,
    getSelectedMarkerIds,
    getSelectedMarkerIds,
  );
}

function add3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): [number, number, number] {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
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

  let label = `底盘轮电机 (${jointName})`;
  if (isFront && isLeft) label = '底盘左前轮电机';
  else if (isFront && isRight) label = '底盘右前轮电机';
  else if (isRear && isLeft) label = '底盘左后轮电机';
  else if (isRear && isRight) label = '底盘右后轮电机';
  else if (isLeft) label = '底盘左轮电机';
  else if (isRight) label = '底盘右轮电机';

  return { label, xyz: [x, y, wheelZ] };
}

/**
 * Pure manifest-driven resolver enumerating all inspectable 3D mounts & joints
 * (camera, lidar, UWB, IMU, chassis wheel motors, yaw/pitch gimbal, barrel/muzzle).
 */
export function resolveManifestMarkers(
  profileId: string,
  registry: RobotManifestRegistry = defaultRegistry,
): RobotMarkerItem[] {
  const manifest = registry.getSync(profileId);
  const linkOffsets = buildLinkOffsets(manifest);
  const resolveLink = (link: string): [number, number, number] =>
    linkOffsets.get(link) ?? [0, 0, 0];

  const items: RobotMarkerItem[] = [];

  // 1. IMU on base_link
  items.push({
    id: 'imu_base',
    category: 'sensor',
    label: '主控 IMU 惯导中心',
    subtitle: 'IMU · base_link',
    link: 'base_link',
    localXyz: [0, 0, 0.02],
    color: '#38BDF8',
  });

  // 2. FPV & Industrial Cameras
  items.push({
    id: 'sensor_fpv',
    category: 'sensor',
    label: 'FPV 图传相机',
    subtitle: `FPV ${manifest.mounts.fpv.fovDeg.toFixed(0)}°`,
    link: manifest.mounts.fpv.mountLink,
    localXyz: add3(resolveLink(manifest.mounts.fpv.mountLink), manifest.mounts.fpv.localPose.xyz),
    color: '#00D4FF',
  });

  for (const cam of manifest.mounts.industrialCameras ?? []) {
    items.push({
      id: `sensor_cam_${cam.id}`,
      category: 'sensor',
      label: `工业自瞄相机 (${cam.id})`,
      subtitle: `Camera · ${cam.mountLink}`,
      link: cam.mountLink,
      localXyz: add3(resolveLink(cam.mountLink), cam.localPose.xyz),
      color: '#22D3EE',
    });
  }

  // 3. Lidars
  for (const lidar of manifest.mounts.lidars ?? []) {
    items.push({
      id: `sensor_lidar_${lidar.id}`,
      category: 'sensor',
      label: `激光雷达 (${lidar.id})`,
      subtitle: `LiDAR · ${lidar.mountLink}`,
      link: lidar.mountLink,
      localXyz: add3(resolveLink(lidar.mountLink), lidar.localPose.xyz),
      color: '#67E8F9',
    });
  }

  // 4. UWB Localization Module (from fold followerJoint or rear mount metadata)
  const uwbLink = manifest.mounts.rearLed?.mountLink ?? 'base_link';
  const uwbLocal: [number, number, number] = manifest.mounts.rearLed
    ? add3(resolveLink(uwbLink), [
        manifest.mounts.rearLed.localPosMm[0] / 1000,
        manifest.mounts.rearLed.localPosMm[1] / 1000,
        manifest.mounts.rearLed.localPosMm[2] / 1000 + 0.04,
      ])
    : [-manifest.standingPose.collisionRadiusM * 0.6, 0, manifest.standingPose.bodyHeightM * 0.35];
  items.push({
    id: 'sensor_uwb',
    category: 'sensor',
    label: 'UWB 定位模块',
    subtitle: manifest.kinematics.fold?.followerJoint ?? `UWB · ${uwbLink}`,
    link: uwbLink,
    localXyz: uwbLocal,
    color: '#A78BFA',
  });

  // 5. Gimbal Yaw & Pitch Motors
  const yawDesc = manifest.joints.gimbalYaw;
  items.push({
    id: `joint_${yawDesc.joint}`,
    category: 'gimbal',
    label: '云台 Yaw 电机',
    subtitle: yawDesc.joint,
    link: yawDesc.link,
    localXyz: resolveLink(yawDesc.link),
    color: '#34D399',
  });

  const pitchDesc = manifest.joints.gimbalPitch;
  items.push({
    id: `joint_${pitchDesc.joint}`,
    category: 'gimbal',
    label: '云台 Pitch 电机',
    subtitle: pitchDesc.joint,
    link: pitchDesc.link,
    localXyz: resolveLink(pitchDesc.link),
    color: '#4ADE80',
  });

  // 6. Barrel / Muzzle
  items.push({
    id: 'weapon_muzzle',
    category: 'weapon',
    label: '发射机构枪口',
    subtitle: `Muzzle · ${manifest.mounts.muzzle.mountLink}`,
    link: manifest.mounts.muzzle.mountLink,
    localXyz: add3(
      resolveLink(manifest.mounts.muzzle.mountLink),
      manifest.mounts.muzzle.localPose.xyz,
    ),
    color: '#FB7185',
  });

  // 7. Chassis Wheel Motors (purely from manifest.kinematics.wheelJoints)
  for (const wheelJoint of manifest.kinematics.wheelJoints) {
    const matchedDesc = Object.values(manifest.joints).find((j) => j.joint === wheelJoint);
    const derived = deriveWheelLocalPosition(wheelJoint, manifest);
    items.push({
      id: `motor_${wheelJoint}`,
      category: 'motor',
      label: derived.label,
      subtitle: wheelJoint,
      link: matchedDesc?.link ?? 'base_link',
      localXyz: matchedDesc?.offsetMj ? [...matchedDesc.offsetMj] : derived.xyz,
      color: '#60A5FA',
    });
  }

  return items;
}
