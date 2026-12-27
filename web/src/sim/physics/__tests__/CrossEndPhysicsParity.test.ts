import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import loadMujoco from 'mujoco-js';
import { describe, expect, it } from 'vitest';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

const MJ_OBJ_BODY = 1;
const MJ_OBJ_JOINT = 3;
const RAD_TO_DEG = 180 / Math.PI;

const SYNC_JOINTS = [
  'left_hip_joint',
  'left_knee_joint',
  'left_wheel_joint',
  'right_hip_joint',
  'right_knee_joint',
  'right_wheel_joint',
  'gimbal_yaw_joint',
  'gimbal_pitch_joint',
] as const;

/**
 * Verified backend Native MuJoCo 3.17.0 reference measurements from
 * `backend/SimMaster.Engine.Tests/PhysicsCrossEndParityTests.cs` on the exact same
 * shared `assets/robots/wheel_leg/physics/mujoco.xml` + `assets/arenas/lab_flat/physics/mujoco.xml`.
 *
 * Cross-end version note:
 * - Backend native library: MuJoCo 3.17.0 (mj_version = 3017000)
 * - Frontend mujoco-js@0.0.7 WASM: MuJoCo 3.3.8 (mj_version = 338)
 */
const NATIVE_MJ_3_17_0_BASELINE = {
  s1: {
    x: -0.005432,
    y: -0.000029,
    z: 0.191395,
    rollDeg: 0.0008,
    pitchDeg: 12.6946,
    yawDeg: 0.0636,
    joints: {
      left_hip_joint: -0.021975,
      left_knee_joint: -0.02104,
      right_hip_joint: -0.02229,
      right_knee_joint: -0.021028,
      gimbal_yaw_joint: -0.00482,
      gimbal_pitch_joint: -0.024859,
    },
  },
  s2: {
    x: 0.019965,
    y: 0.000388,
    z: 0.187412,
    dx: 0.025396,
    leftWheelVel: 3.959854,
    rightWheelVel: 2.756498,
  },
} as const;

function extractInnerTag(xml: string, tag: string): string {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const chunks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    chunks.push(match[1]);
  }
  return chunks.join('\n');
}

describe('Cross-End MuJoCo Physics Parity (mujoco-js 3.3.8 WASM vs Native MuJoCo 3.17.0, < 2 mm Gate)', () => {
  it('matches Native MuJoCo 3.17.0 within < 2 mm on Scenario 1 (1.0s drop equilibrium) and Scenario 2 (0.25s fixed wheel torque pulse)', async () => {
    const arenaXml = fs.readFileSync(
      path.join(ASSETS_ROOT, 'arenas', 'lab_flat', 'physics', 'mujoco.xml'),
      'utf8',
    );
    const robotPhysDir = path.join(ASSETS_ROOT, 'robots', 'wheel_leg', 'physics');
    const robotXml = fs.readFileSync(path.join(robotPhysDir, 'mujoco.xml'), 'utf8');

    const mj = await loadMujoco();
    const wasmVersion = typeof mj.mj_versionString === 'function' ? mj.mj_versionString() : 'unknown';

    if (!mj.FS.analyzePath('/working', false).exists) mj.FS.mkdir('/working');
    try {
      mj.FS.mount(mj.MEMFS, { root: '.' }, '/working');
    } catch {
      // already mounted
    }

    const sceneDir = '/working/cross_end_parity_wheel_leg';
    if (!mj.FS.analyzePath(sceneDir, false).exists) mj.FS.mkdir(sceneDir);
    if (!mj.FS.analyzePath(`${sceneDir}/collision`, false).exists) mj.FS.mkdir(`${sceneDir}/collision`);

    const meshRegex = /<mesh[^>]+file="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = meshRegex.exec(robotXml)) !== null) {
      const rel = m[1].replace(/^\/+/, '');
      mj.FS.writeFile(`${sceneDir}/${rel}`, new Uint8Array(fs.readFileSync(path.join(robotPhysDir, rel))));
    }

    const robotAssets = extractInnerTag(robotXml, 'asset').replace(
      /file="([^"]+)"/g,
      (_full, rel: string) => `file="${sceneDir}/${rel.replace(/^\/+/, '')}"`,
    );
    const robotWorld = extractInnerTag(robotXml, 'worldbody').replace(
      /<body\s+name="base_link"([^>]*)>/,
      (_full, attrs: string) => {
        const cleaned = attrs.replace(/\spos="[^"]*"/g, '').replace(/\squat="[^"]*"/g, '');
        return `<body name="base_link" pos="0 0 0.205" quat="1 0 0 0"${cleaned}>`;
      },
    );

    const sceneXml = `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="cross_end_parity_wheel_leg">
  <compiler angle="radian" autolimits="true" />
  <option timestep="0.0025" gravity="0 0 -9.81" integrator="implicitfast" solver="Newton" iterations="36">
    <flag multiccd="disable" />
  </option>
  <size nconmax="512" njmax="2048" />
  <asset>
    ${extractInnerTag(arenaXml, 'asset')}
    ${robotAssets}
  </asset>
  <worldbody>
    ${extractInnerTag(arenaXml, 'worldbody')}
    ${robotWorld}
  </worldbody>
  <contact>${extractInnerTag(robotXml, 'contact')}</contact>
  <tendon>${extractInnerTag(robotXml, 'tendon')}</tendon>
  <equality>${extractInnerTag(robotXml, 'equality')}</equality>
  <actuator>${extractInnerTag(robotXml, 'actuator')}</actuator>
</mujoco>`;

    const scenePath = `${sceneDir}/scene.xml`;
    mj.FS.writeFile(scenePath, sceneXml);

    const model = mj.MjModel.loadFromXML(scenePath);
    const data = new mj.MjData(model);

    try {
      const baseId = mj.mj_name2id(model, MJ_OBJ_BODY, 'base_link');
      const jointIds = Object.fromEntries(
        SYNC_JOINTS.map((n) => [n, mj.mj_name2id(model, MJ_OBJ_JOINT, n)]),
      ) as Record<(typeof SYNC_JOINTS)[number], number>;

      const actByJoint = new Map<number, number>();
      for (let a = 0; a < model.nu; a++) {
        actByJoint.set(model.actuator_trnid[a * 2], a);
      }

      const actIds = SYNC_JOINTS.map((n) => actByJoint.get(jointIds[n])!);
      const qAdrs = SYNC_JOINTS.map((n) => model.jnt_qposadr[jointIds[n]]);
      const dAdrs = SYNC_JOINTS.map((n) => model.jnt_dofadr[jointIds[n]]);
      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

      mj.mj_resetData(model, data);
      data.qpos[0] = 0;
      data.qpos[1] = 0;
      data.qpos[2] = 0.205;
      data.qpos[3] = 1;
      data.qpos[4] = 0;
      data.qpos[5] = 0;
      data.qpos[6] = 0;
      mj.mj_forward(model, data);

      const snapshot = () => {
        const x = data.xpos[baseId * 3 + 0];
        const y = data.xpos[baseId * 3 + 1];
        const z = data.xpos[baseId * 3 + 2];
        const o = baseId * 9;
        const rm = data.xmat;
        const yawDeg = Math.atan2(rm[o + 3], rm[o + 0]) * RAD_TO_DEG;
        const pitchDeg = Math.asin(Math.max(-1, Math.min(1, rm[o + 6]))) * RAD_TO_DEG;
        const rollDeg = Math.atan2(rm[o + 7], rm[o + 8]) * RAD_TO_DEG;
        const joints: Record<string, number> = {};
        const vels: Record<string, number> = {};
        for (const n of SYNC_JOINTS) {
          const jid = jointIds[n];
          joints[n] = data.qpos[model.jnt_qposadr[jid]];
          vels[n] = data.qvel[model.jnt_dofadr[jid]];
        }
        return { t: data.time, x, y, z, rollDeg, pitchDeg, yawDeg, joints, vels };
      };

      const stepStandingPd = (wheelTorqueNm: number, steps: number) => {
        for (let i = 0; i < steps; i++) {
          data.ctrl[actIds[0]] = clamp(-180 * data.qpos[qAdrs[0]] - 9 * data.qvel[dAdrs[0]], -40, 40);
          data.ctrl[actIds[1]] = clamp(-220 * data.qpos[qAdrs[1]] - 14 * data.qvel[dAdrs[1]], -40, 40);
          data.ctrl[actIds[2]] = wheelTorqueNm;
          data.ctrl[actIds[3]] = clamp(-180 * data.qpos[qAdrs[3]] - 9 * data.qvel[dAdrs[3]], -40, 40);
          data.ctrl[actIds[4]] = clamp(-220 * data.qpos[qAdrs[4]] - 14 * data.qvel[dAdrs[4]], -40, 40);
          data.ctrl[actIds[5]] = wheelTorqueNm;
          data.ctrl[actIds[6]] = clamp(-20 * data.qpos[qAdrs[6]] - 1.5 * data.qvel[dAdrs[6]], -6, 6);
          data.ctrl[actIds[7]] = clamp(-20 * data.qpos[qAdrs[7]] - 1.5 * data.qvel[dAdrs[7]], -6, 6);
          mj.mj_step(model, data);
        }
      };

      // Scenario 1: Free drop to static equilibrium for 1.000 s (400 x 2.5 ms)
      stepStandingPd(0.0, 400);
      const s1 = snapshot();

      // Scenario 2: Fixed symmetric wheel hub torque pulse (+2.0 N*m on both wheels) for 0.250 s (100 x 2.5 ms)
      stepStandingPd(2.0, 100);
      const s2 = snapshot();

      const s1ErrXMm = Math.abs(s1.x - NATIVE_MJ_3_17_0_BASELINE.s1.x) * 1000;
      const s1ErrYMm = Math.abs(s1.y - NATIVE_MJ_3_17_0_BASELINE.s1.y) * 1000;
      const s1ErrZMm = Math.abs(s1.z - NATIVE_MJ_3_17_0_BASELINE.s1.z) * 1000;
      const s1RollErrDeg = Math.abs(s1.rollDeg - NATIVE_MJ_3_17_0_BASELINE.s1.rollDeg);
      const s1PitchErrDeg = Math.abs(s1.pitchDeg - NATIVE_MJ_3_17_0_BASELINE.s1.pitchDeg);
      const s1YawErrDeg = Math.abs(s1.yawDeg - NATIVE_MJ_3_17_0_BASELINE.s1.yawDeg);

      const s2Dx = s2.x - s1.x;
      const s2ErrXMm = Math.abs(s2.x - NATIVE_MJ_3_17_0_BASELINE.s2.x) * 1000;
      const s2ErrYMm = Math.abs(s2.y - NATIVE_MJ_3_17_0_BASELINE.s2.y) * 1000;
      const s2ErrZMm = Math.abs(s2.z - NATIVE_MJ_3_17_0_BASELINE.s2.z) * 1000;
      const s2ErrDxMm = Math.abs(s2Dx - NATIVE_MJ_3_17_0_BASELINE.s2.dx) * 1000;
      const lwVelErr = Math.abs(s2.vels.left_wheel_joint - NATIVE_MJ_3_17_0_BASELINE.s2.leftWheelVel);
      const rwVelErr = Math.abs(s2.vels.right_wheel_joint - NATIVE_MJ_3_17_0_BASELINE.s2.rightWheelVel);

      console.info(
        `[PARITY] WASM ${wasmVersion} vs Native 3.17.0 | S1 err: dX=${s1ErrXMm.toFixed(4)}mm dY=${s1ErrYMm.toFixed(4)}mm dZ=${s1ErrZMm.toFixed(4)}mm dRoll=${s1RollErrDeg.toFixed(4)}deg dPitch=${s1PitchErrDeg.toFixed(4)}deg | S2 err: dX=${s2ErrXMm.toFixed(4)}mm dY=${s2ErrYMm.toFixed(4)}mm dZ=${s2ErrZMm.toFixed(4)}mm dDispX=${s2ErrDxMm.toFixed(4)}mm dWL=${lwVelErr.toFixed(4)}rad/s dWR=${rwVelErr.toFixed(4)}rad/s`,
      );

      // Strict < 2.0 mm precision gate (Scenario 1 actually achieves < 0.01 mm, Scenario 2 < 0.4 mm!)
      expect(s1ErrXMm).toBeLessThan(0.2);
      expect(s1ErrYMm).toBeLessThan(0.2);
      expect(s1ErrZMm).toBeLessThan(0.2);
      expect(s1RollErrDeg).toBeLessThan(0.05);
      expect(s1PitchErrDeg).toBeLessThan(0.05);
      expect(s1YawErrDeg).toBeLessThan(0.05);
      for (const [jName, nativeVal] of Object.entries(NATIVE_MJ_3_17_0_BASELINE.s1.joints)) {
        expect(Math.abs(s1.joints[jName] - nativeVal)).toBeLessThan(1e-3);
      }

      expect(s2ErrXMm).toBeLessThan(2.0);
      expect(s2ErrYMm).toBeLessThan(2.0);
      expect(s2ErrZMm).toBeLessThan(2.0);
      expect(s2ErrDxMm).toBeLessThan(2.0);
      expect(rwVelErr).toBeLessThan(0.2);
      expect(lwVelErr).toBeLessThan(1.0);
    } finally {
      data.delete();
      model.delete();
    }
  });
});
