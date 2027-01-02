import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { createLanguageTranslator, type I18nContextValue } from '@/i18n';
import type { RobotManifest } from '@/sim/types';
import type { RobotMarkerItem, RobotMarkerMountFrame } from './oscilloscopeTypes';
import { add3, createMarkerFrames, normalize3, rpyDegFromOutwardNormal } from './markerPose';

type MarkerFrames = ReturnType<typeof createMarkerFrames>;

const ARMOR_SIDES = ['front', 'left', 'back', 'right'];
const ARMOR_SIDE_KEYS: Readonly<Record<string, string>> = {
  front: 'web.markers.armorFront',
  left: 'web.markers.armorLeft',
  back: 'web.markers.armorBack',
  rear: 'web.markers.armorBack',
  right: 'web.markers.armorRight',
};

function deriveWheelLocalPosition(
  jointName: string,
  manifest: RobotManifest,
  t: I18nContextValue['t'],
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

  let label = t('web.markers.wheelDefault');
  if (isFront && isLeft) label = t('web.markers.wheelFl');
  else if (isFront && isRight) label = t('web.markers.wheelFr');
  else if (isRear && isLeft) label = t('web.markers.wheelRl');
  else if (isRear && isRight) label = t('web.markers.wheelRr');
  else if (isLeft) label = t('web.markers.wheelLeft');
  else if (isRight) label = t('web.markers.wheelRight');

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

function refereeMarkers(frames: MarkerFrames, t: I18nContextValue['t']): RobotMarkerItem[] {
  const { manifest, resolveLink, pitchLinkName, alignLocalVec } = frames;
  const items: RobotMarkerItem[] = [];
  const sideOf = (mount: RobotManifest['mounts']['armor'][number]) =>
    mount.side?.toLowerCase() || ARMOR_SIDES[mount.id] || String(mount.id);
  const sideCounts = new Map<string, number>();
  for (const armor of manifest.mounts.armor) {
    const key = sideOf(armor);
    sideCounts.set(key, (sideCounts.get(key) ?? 0) + 1);
  }
  for (const armor of manifest.mounts.armor) {
    const sideKey = sideOf(armor);
    const baseLabel = ARMOR_SIDE_KEYS[sideKey]
      ? t(ARMOR_SIDE_KEYS[sideKey])
      : t('web.markers.armorGeneric', armor.side || sideKey);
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
    label: t('web.markers.rfid'),
    link: 'rfid_link',
    mountLink: 'base_link',
    mountFrame: 'base',
    localXyz: [0, 0, rfidZ],
    localRpyDeg: [0, 0, 0],
    color: '#F472B6',
  });

  // UWB positioning module (from rearLed / fold followerJoint metadata)
  const rear = manifest.mounts.rearLed;
  const uwbMountLink = rear?.mountLink ?? 'base_link';
  const center = rear?.localPose?.xyz ?? rear?.localPosMm?.map(mm => mm / 1000);
  const uwbLocal: [number, number, number] = center
    ? add3(resolveLink(uwbMountLink), [center[0], center[1], center[2] + 0.04])
    : [-manifest.standingPose.collisionRadiusM * 0.6, 0, manifest.standingPose.bodyHeightM * 0.35];
  items.push({
    id: 'referee_uwb',
    category: 'referee',
    shape: 'module',
    label: t('web.markers.uwb'),
    link: manifest.kinematics.fold?.followerJoint ?? 'uwb_link',
    mountLink: uwbMountLink,
    mountFrame: resolveMountFrameForLink(uwbMountLink, manifest),
    localXyz: uwbLocal,
    localRpyDeg: [0, 0, 0],
    color: '#C084FC',
  });

  // 图传发送端 (16:9 FOV frustum)
  const fpv = manifest.mounts.fpv;
  const fpvRpy: [number, number, number] = [
    fpv.localPose.rpyDeg?.[0] ?? 0,
    fpv.localPose.rpyDeg?.[1] ?? 0,
    fpv.mountLink === pitchLinkName ? 0 : (fpv.localPose.rpyDeg?.[2] ?? 0),
  ];
  items.push({
    id: 'sensor_fpv',
    category: 'referee',
    shape: 'camera-fov',
    label: t('web.markers.fpv'),
    link: 'fpv_cam_link',
    mountLink: fpv.mountLink,
    mountFrame: resolveMountFrameForLink(fpv.mountLink, manifest),
    localXyz: add3(resolveLink(fpv.mountLink), alignLocalVec(fpv.mountLink, fpv.localPose.xyz)),
    localRpyDeg: fpvRpy,
    fovDeg: fpv.fovDeg,
    aspectRatio: 16 / 9,
    color: '#38BDF8',
  });
  return items;
}

function actuatorMarkers(frames: MarkerFrames, t: I18nContextValue['t']): RobotMarkerItem[] {
  const { manifest, resolveLink, alignLocalVec } = frames;
  const items: RobotMarkerItem[] = [];
  const emittedJoints = new Set<string>();

  // Chassis wheel motors strictly from manifest.kinematics.wheelJoints
  for (const wheelJoint of manifest.kinematics.wheelJoints) {
    emittedJoints.add(wheelJoint);
    const matchedDesc = Object.values(manifest.joints).find((j) => j.joint === wheelJoint);
    const derived = deriveWheelLocalPosition(wheelJoint, manifest, t);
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
      const isLeftLeg = trName.toLowerCase().includes('left') || tr.mirror < 0;
      const sideLabel = isLeftLeg ? t('web.markers.leftLeg') : t('web.markers.rightLeg');
      const sideY = sideSign * legRadius;
      for (const jointName of tr.joints) {
        if (emittedJoints.has(jointName)) continue;
        emittedJoints.add(jointName);
        const lower = jointName.toLowerCase();
        const isHip = lower.includes('hip');
        const isKnee = lower.includes('knee');
        const label = isHip
          ? t('web.markers.legHipMotor', sideLabel)
          : isKnee
            ? t('web.markers.legKneeMotor', sideLabel)
            : t('web.markers.legLinkMotor', sideLabel);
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
        label: t('web.markers.foldPitch'),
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
        label: t('web.markers.foldSmallYaw'),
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
  items.push({
    id: `joint_${yawDesc.joint}`,
    category: 'actuators',
    shape: 'motor',
    label: t('web.markers.gimbalYawMotor'),
    link: yawDesc.joint,
    mountLink: yawDesc.link,
    mountFrame: 'gimbal-yaw',
    localXyz: yawPos,
    localRpyDeg: [0, 0, 0],
    axisLocal: normalize3(yawDesc.axisMj),
    color: '#34D399',
  });

  items.push({
    id: `joint_${pitchDesc.joint}`,
    category: 'actuators',
    shape: 'motor',
    label: t('web.markers.gimbalPitchMotor'),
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
    const muzzleLink = manifest.mounts.muzzle.mountLink;
    const alignedMuzzle = alignLocalVec(muzzleLink, manifest.mounts.muzzle.localPose.xyz);
    items.push({
      id: 'actuator_launcher',
      category: 'actuators',
      shape: 'motor',
      label: t('web.markers.launcher'),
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
  return items;
}

function electronicsMarkers(frames: MarkerFrames, t: I18nContextValue['t']): RobotMarkerItem[] {
  const { manifest, resolveLink, pitchLinkName, alignLocalVec } = frames;
  const items: RobotMarkerItem[] = [];
  const pitchDesc = manifest.joints.gimbalPitch;
  const pitchPos = resolveLink(pitchDesc.link);
  const hasDualBoardArch =
    Boolean(manifest.transmissions) && Object.keys(manifest.transmissions ?? {}).length > 0;
  if (hasDualBoardArch) {
    items.push({
      id: 'mcu_board_lower',
      category: 'electronics',
      shape: 'module',
      label: t('web.markers.lowerMcu'),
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
      label: t('web.markers.upperMcu'),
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
      label: t('roomModels.MainBoard'),
      link: 'mcu_main_link',
      mountLink: mainMcuLink,
      mountFrame: resolveMountFrameForLink(mainMcuLink, manifest),
      localXyz: add3(resolveLink(mainMcuLink), [0, 0, 0.02]),
      localRpyDeg: [0, 0, 0],
      color: '#A78BFA',
    });
  }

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
      label: indCams.length === 1 ? t('web.markers.industrialCamera') : `${t('web.markers.industrialCamera')} (${cam.id})`,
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
      label: lidars.length === 1 ? t('web.markers.livoxMid360') : `Livox MID-360 (${lidar.id})`,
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

  return items;
}

/** Keep the same presentation order across the marker list and 3D projection. */
export function buildManifestMarkers(
  manifest: RobotManifest,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): RobotMarkerItem[] {
  const frames = createMarkerFrames(manifest);
  return [...refereeMarkers(frames, t), ...actuatorMarkers(frames, t), ...electronicsMarkers(frames, t)];
}
