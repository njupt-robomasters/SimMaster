import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function utf8(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

/** Constructs a valid minimal GLB 2.0 binary buffer containing specified node and material names */
export function buildMinimalValidGlb(nodeNames: string[], materialNames: string[], overrides = {}): Uint8Array {
  const gltfJson = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: 4 }],
    nodes: nodeNames.map((name) => ({ name })),
    materials: materialNames.map((name) => ({ name })),
    ...overrides,
  });
  let jsonBytes = utf8(gltfJson);
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  if (jsonPad > 0) {
    const padded = new Uint8Array(jsonBytes.byteLength + jsonPad);
    padded.set(jsonBytes);
    padded.fill(0x20, jsonBytes.byteLength); // space padding per GLB spec
    jsonBytes = padded;
  }

  const binBytes = new Uint8Array([0, 0, 0, 0]);
  const totalLen = 12 + 8 + jsonBytes.byteLength + 8 + binBytes.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  // Header
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true); // version 2
  view.setUint32(8, totalLen, true);

  // JSON chunk
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true); // "JSON"
  out.set(jsonBytes, 20);

  // BIN chunk
  const binOff = 20 + jsonBytes.byteLength;
  view.setUint32(binOff, binBytes.byteLength, true);
  view.setUint32(binOff + 4, 0x004e4942, true); // "BIN\0"
  out.set(binBytes, binOff + 8);

  return out;
}

export function buildBodyFiles(prefix = ''): Record<string, Uint8Array> {
  const p = (rel: string) => `${prefix}${rel}`;
  const manifest = {
    schemaVersion: 4,
    profileId: 'custom_omni',
    displayNameKey: 'custom.OmniInfantry',
    roles: ['Infantry'],
    capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
    visualPath: 'model/robot.glb',
    materialsPath: 'model/materials.json',
    physicsPath: 'physics/robot.xml',
    coordinateConvention: 'mujoco_z_up',
    standingPose: {
      baseHeightM: 0.12,
      wheelRadiusM: 0.06,
      collisionRadiusM: 0.3,
      collisionHeightM: 0.45,
      bodyHeightM: 0.45,
    },
    joints: {
      gimbalYaw: { link: 'yaw_link', joint: 'yaw_joint', axisMj: [0, 0, 1], offsetMj: [0, 0, 0.08] },
      gimbalPitch: {
        link: 'pitch_link',
        joint: 'pitch_joint',
        axisMj: [0, 1, 0],
        minDeg: -25,
        maxDeg: 35,
        offsetMj: [0, 0, 0.14],
      },
    },
    directDrive: {
      maxSpeedMps: 3.8,
      accelMps2: 24,
      reverseBrakeMps2: 32,
      stopDecelMps2: 20,
      chassisFollowGain: 9,
      chassisFollowMaxRateRadS: 7,
      spinTopRateRadS: 9,
      spinTopAccelRadS2: 100,
      jumpVelocityMps: 0,
      gravityMps2: 9.81,
      maxStepHeightM: 0.1,
      maxSlopeDeg: 30,
    },
    syncJoints: ['wheel_l_joint', 'wheel_r_joint', 'yaw_joint', 'pitch_joint'],
    kinematics: {
      canStrafe: true,
      canJump: false,
      wheelJoints: ['wheel_l_joint', 'wheel_r_joint'],
    },
    mounts: {
      armor: [
        { id: 0, side: 'front', parentLink: 'base_link', localPosMj: [0.25, 0, 0], outwardNormalMj: [1, 0, 0] },
        { id: 1, side: 'left', parentLink: 'base_link', localPosMj: [0, 0.25, 0], outwardNormalMj: [0, 1, 0] },
      ],
      muzzle: { mountLink: 'pitch_link', localPose: { xyz: [0.25, 0, 0] } },
      fpv: { mountLink: 'pitch_link', localPose: { xyz: [0.12, 0, 0.05] }, fovDeg: 64 },
      tpv: { mountLink: 'base_link', distanceM: 1.6, heightOffsetM: 0.5, lookAheadHeightM: 0.3, fovDeg: 60 },
      industrialCameras: [{ id: 'aim', mountLink: 'pitch_link', localPose: { xyz: [0.12, 0, 0.05] } }],
    },
  };

  const materials = {
    schemaVersion: 2,
    profileId: 'custom_omni',
    materials: {
      'base_link.cnc': { partId: 'base_link', materialGroup: 'cnc' },
    },
    links: {
      wheel_l_link: { joint: 'wheel_l_joint', axis: [0, 1, 0] },
      wheel_r_link: { joint: 'wheel_r_joint', axis: [0, 1, 0] },
      yaw_link: { joint: 'yaw_joint', axis: [0, 0, 1] },
      pitch_link: { joint: 'pitch_joint', axis: [0, 1, 0] },
    },
  };

  const robotXml = `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="custom_omni">
  <asset>
    <mesh name="base_col" file="collision/base.stl" />
  </asset>
  <worldbody>
    <body name="base_link" pos="0 0 0.12">
      <freejoint name="root_free" />
      <body name="wheel_l_link"><joint name="wheel_l_joint" type="hinge" axis="0 1 0" /></body>
      <body name="wheel_r_link"><joint name="wheel_r_joint" type="hinge" axis="0 1 0" /></body>
      <body name="yaw_link">
        <joint name="yaw_joint" type="hinge" axis="0 0 1" />
        <body name="pitch_link">
          <joint name="pitch_joint" type="hinge" axis="0 1 0" />
        </body>
      </body>
    </body>
  </worldbody>
  <actuator>
    <motor name="m_wl" joint="wheel_l_joint" />
    <motor name="m_wr" joint="wheel_r_joint" />
    <motor name="m_yaw" joint="yaw_joint" />
    <motor name="m_pitch" joint="pitch_joint" />
  </actuator>
</mujoco>`;

  const glb = buildMinimalValidGlb(
    ['base_link', 'wheel_l_link', 'wheel_r_link', 'yaw_link', 'pitch_link'],
    ['base_link.cnc'],
  );

  return {
    [p('robot.json')]: utf8(JSON.stringify(manifest)),
    [p('model/robot.glb')]: glb,
    [p('model/materials.json')]: utf8(JSON.stringify(materials)),
    [p('physics/robot.xml')]: utf8(robotXml),
    [p('physics/collision/base.stl')]: new Uint8Array([1, 2, 3, 4]),
  };
}

export function buildValidPackageFiles(prefix = ''): Record<string, Uint8Array> {
  const ecu = {
    schemaVersion: 2,
    boards: [
      { boardId: 'main', type: 'C_BOARD', clockMHz: 168, mountLink: 'base_link', firmwarePath: 'local/firmware/main.elf' },
    ],
  };

  return {
    ...buildBodyFiles(prefix),
    [prefix + 'local/ecu.json']: utf8(JSON.stringify(ecu)),
    [prefix + 'local/firmware/main.elf']: new Uint8Array(readFileSync(
      resolve(__dirname, '../../../../../assets/robots/wheel_leg/local/firmware/gimbal.elf'),
    )),
  };
}
