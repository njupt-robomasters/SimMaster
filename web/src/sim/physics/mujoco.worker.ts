/// <reference lib="webworker" />

import loadMujoco, { type MainModule, type MjData, type MjModel } from 'mujoco-js';
import type { QuatTuple, Vec3Tuple } from '@/contracts';
import type { RobotManifest } from '../types';
import { clamp, mujocoQuatToTuple, wrapAngleRad } from '../math3d';

export interface WorkerLoadSceneRequest {
  type: 'load-scene';
  requestId: number;
  arenaId: string;
  arenaXml: string;
  propsXml?: string;
  robotXml: string;
  robotManifest: RobotManifest;
  spawnPosition: Vec3Tuple;
  spawnYawRad: number;
  collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }>;
}

export interface WorkerStepRequest {
  type: 'step';
  dtSec: number;
  moveForward: number;
  moveRight: number;
  spinTop: boolean;
  jump: boolean;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  driveCutActive: boolean;
}

export interface WorkerResetPoseRequest {
  type: 'set-pose';
  position: Vec3Tuple;
  yawRad: number;
}

export interface WorkerDisposeRequest {
  type: 'dispose';
}

export type MujocoWorkerInbound =
  | WorkerLoadSceneRequest
  | WorkerStepRequest
  | WorkerResetPoseRequest
  | WorkerDisposeRequest;

export interface WorkerSceneLoadedResponse {
  type: 'scene-loaded';
  requestId: number;
  ok: boolean;
  error?: string;
  mujocoVersion?: string;
}

export interface WorkerStateResponse {
  type: 'state';
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  joints: Record<string, number>;
  stepDurationMs: number;
  simTimeSec: number;
}

export type MujocoWorkerOutbound = WorkerSceneLoadedResponse | WorkerStateResponse;

// MuJoCo mjtObj enum values (MuJoCo 3.x)
const MJ_OBJ_BODY = 1;
const MJ_OBJ_JOINT = 3;
const MJ_OBJ_ACTUATOR = 19;

let mujoco: MainModule | null = null;
let fsMounted = false;
let model: MjModel | null = null;
let data: MjData | null = null;
let activeManifest: RobotManifest | null = null;

interface JointMapping {
  name: string;
  qposAdr: number;
  dofAdr: number;
  actuatorId: number;
}

let baseBodyId = -1;
let rootQposAdr = 0;
let rootDofAdr = 0;
let jointMappings: JointMapping[] = [];

function ensureDir(fs: MainModule['FS'], dirPath: string): void {
  const parts = dirPath.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    const info = fs.analyzePath(cur, false);
    if (!info.exists) {
      fs.mkdir(cur);
    }
  }
}

async function ensureMujocoLoaded(): Promise<MainModule> {
  if (mujoco) return mujoco;
  const mod = await loadMujoco();
  mujoco = mod;
  if (!fsMounted) {
    try {
      const info = mod.FS.analyzePath('/working', false);
      if (!info.exists) mod.FS.mkdir('/working');
      mod.FS.mount(mod.MEMFS, { root: '.' }, '/working');
      fsMounted = true;
    } catch {
      fsMounted = true;
    }
  }
  return mod;
}

function extractInnerTag(xml: string, tag: string): string {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const chunks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    chunks.push(match[1]);
  }
  return chunks.join('\n');
}

function prefixRobotMeshPaths(robotAssetInner: string): string {
  return robotAssetInner.replace(/file="([^"]+)"/g, (_m, relPath: string) => {
    const clean = relPath.replace(/^\/+/, '');
    return `file="/working/robot/${clean}"`;
  });
}

function applySpawnToBaseBody(robotWorldInner: string, spawn: Vec3Tuple, yawRad: number): string {
  const halfYaw = yawRad * 0.5;
  const qw = Math.cos(halfYaw).toFixed(6);
  const qz = Math.sin(halfYaw).toFixed(6);
  const posStr = `${spawn.x.toFixed(5)} ${spawn.y.toFixed(5)} ${spawn.z.toFixed(5)}`;
  const quatStr = `${qw} 0 0 ${qz}`;

  return robotWorldInner.replace(
    /<body\s+name="base_link"([^>]*)>/,
    (_m, attrs: string) => {
      const cleaned = attrs
        .replace(/\spos="[^"]*"/g, '')
        .replace(/\squat="[^"]*"/g, '');
      return `<body name="base_link" pos="${posStr}" quat="${quatStr}"${cleaned}>`;
    },
  );
}

function composeCombinedSceneXml(req: WorkerLoadSceneRequest): string {
  const arenaAssets = extractInnerTag(req.arenaXml, 'asset');
  const arenaWorld = extractInnerTag(req.arenaXml, 'worldbody');
  const propsAssets = req.propsXml ? extractInnerTag(req.propsXml, 'asset') : '';
  const propsWorld = req.propsXml ? extractInnerTag(req.propsXml, 'worldbody') : '';
  const robotAssets = prefixRobotMeshPaths(extractInnerTag(req.robotXml, 'asset'));
  const robotWorld = applySpawnToBaseBody(
    extractInnerTag(req.robotXml, 'worldbody'),
    req.spawnPosition,
    req.spawnYawRad,
  );
  const robotTendon = extractInnerTag(req.robotXml, 'tendon');
  const robotEquality = extractInnerTag(req.robotXml, 'equality');
  const robotActuator = extractInnerTag(req.robotXml, 'actuator');
  const robotContact = extractInnerTag(req.robotXml, 'contact');

  return `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="simmaster_web_scene">
  <compiler angle="radian" autolimits="true" />
  <option timestep="0.002" gravity="0 0 -9.81" integrator="implicitfast">
    <flag multiccd="disable" />
  </option>
  <asset>
    ${arenaAssets}
    ${propsAssets}
    ${robotAssets}
  </asset>
  <worldbody>
    ${arenaWorld}
    ${propsWorld}
    ${robotWorld}
  </worldbody>
  ${robotContact ? `<contact>${robotContact}</contact>` : ''}
  ${robotTendon ? `<tendon>${robotTendon}</tendon>` : ''}
  ${robotEquality ? `<equality>${robotEquality}</equality>` : ''}
  ${robotActuator ? `<actuator>${robotActuator}</actuator>` : ''}
</mujoco>`;
}

function disposeModel(): void {
  try {
    data?.delete();
  } catch {
    // ignore cleanup error
  }
  try {
    model?.delete();
  } catch {
    // ignore cleanup error
  }
  data = null;
  model = null;
  jointMappings = [];
  baseBodyId = -1;
}

function handleLoadScene(req: WorkerLoadSceneRequest): void {
  void (async () => {
    try {
      const mj = await ensureMujocoLoaded();
      disposeModel();

      ensureDir(mj.FS, '/working/arena');
      ensureDir(mj.FS, '/working/robot/collision');

      mj.FS.writeFile('/working/arena/arena.xml', req.arenaXml);
      if (req.propsXml) {
        mj.FS.writeFile('/working/arena/props.xml', req.propsXml);
      }
      mj.FS.writeFile('/working/robot/robot.xml', req.robotXml);

      for (const mesh of req.collisionMeshes) {
        const cleanRel = mesh.relativePath.replace(/^\/+/, '');
        const fullPath = `/working/robot/${cleanRel}`;
        const parentDir = fullPath.slice(0, fullPath.lastIndexOf('/'));
        ensureDir(mj.FS, parentDir);
        mj.FS.writeFile(fullPath, new Uint8Array(mesh.bytes));
      }

      const sceneXml = composeCombinedSceneXml(req);
      mj.FS.writeFile('/working/scene.xml', sceneXml);

      const loadedModel = mj.MjModel.loadFromXML('/working/scene.xml');
      if (!loadedModel) {
        throw new Error('MjModel.loadFromXML returned null.');
      }
      const loadedData = new mj.MjData(loadedModel);

      model = loadedModel;
      data = loadedData;
      activeManifest = req.robotManifest;

      baseBodyId = mj.mj_name2id(loadedModel, MJ_OBJ_BODY, 'base_link');
      const rootJointId = mj.mj_name2id(loadedModel, MJ_OBJ_JOINT, 'root_free');
      rootQposAdr = rootJointId >= 0 ? loadedModel.jnt_qposadr[rootJointId] : 0;
      rootDofAdr = rootJointId >= 0 ? loadedModel.jnt_dofadr[rootJointId] : 0;

      // Map all syncJoints to qpos/dof/actuator indices
      const actByJoint = new Map<number, number>();
      const nu = loadedModel.nu;
      for (let a = 0; a < nu; a++) {
        const jId = loadedModel.actuator_trnid[a * 2];
        if (jId >= 0 && !actByJoint.has(jId)) {
          actByJoint.set(jId, a);
        }
      }

      jointMappings = [];
      for (const jName of req.robotManifest.syncJoints) {
        const jId = mj.mj_name2id(loadedModel, MJ_OBJ_JOINT, jName);
        if (jId < 0) continue;
        const directAct = mj.mj_name2id(loadedModel, MJ_OBJ_ACTUATOR, jName);
        const actId = directAct >= 0 ? directAct : actByJoint.get(jId) ?? -1;
        jointMappings.push({
          name: jName,
          qposAdr: loadedModel.jnt_qposadr[jId],
          dofAdr: loadedModel.jnt_dofadr[jId],
          actuatorId: actId,
        });
      }

      mj.mj_forward(loadedModel, loadedData);

      const resp: WorkerSceneLoadedResponse = {
        type: 'scene-loaded',
        requestId: req.requestId,
        ok: true,
        mujocoVersion: typeof mj.mj_versionString === 'function' ? mj.mj_versionString() : 'wasm',
      };
      self.postMessage(resp);
    } catch (err) {
      disposeModel();
      const resp: WorkerSceneLoadedResponse = {
        type: 'scene-loaded',
        requestId: req.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(resp);
    }
  })();
}

function handleStep(req: WorkerStepRequest): void {
  if (!mujoco || !model || !data || !activeManifest) return;
  const t0 = performance.now();
  const timestep = model.opt?.timestep > 0 ? model.opt.timestep : 0.002;
  const substeps = Math.max(1, Math.min(25, Math.round(req.dtSec / timestep)));

  const qpos = data.qpos;
  const qvel = data.qvel;
  const ctrl = data.ctrl;
  const xfrc = data.xfrc_applied;

  const cfg = activeManifest.directDrive;
  const yawJointName = activeManifest.joints.gimbalYaw.joint;
  const pitchJointName = activeManifest.joints.gimbalPitch.joint;

  for (let s = 0; s < substeps; s++) {
    // Extract current base yaw from MuJoCo quaternion [w, x, y, z]
    const qw = qpos[rootQposAdr + 3];
    const qx = qpos[rootQposAdr + 4];
    const qy = qpos[rootQposAdr + 5];
    const qz = qpos[rootQposAdr + 6];
    const curYaw = Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz));

    // Upright stabilizer & direct drive force on base_link
    if (baseBodyId >= 0) {
      const fOff = baseBodyId * 6;
      const roll = Math.atan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy));
      const pitch = Math.asin(clamp(2 * (qw * qy - qz * qx), -1, 1));
      const wx = qvel[rootDofAdr + 3];
      const wy = qvel[rootDofAdr + 4];
      const wz = qvel[rootDofAdr + 5];

      const maxSpeed = cfg.maxSpeedMps;
      const driveActive = !req.driveCutActive;
      const cosY = Math.cos(req.gimbalWorldYawRad);
      const sinY = Math.sin(req.gimbalWorldYawRad);
      const wishVx = driveActive ? (cosY * req.moveForward + sinY * req.moveRight) * maxSpeed : 0;
      const wishVy = driveActive ? (sinY * req.moveForward - cosY * req.moveRight) * maxSpeed : 0;

      const fx = clamp((wishVx - qvel[rootDofAdr]) * 110, -240, 240);
      const fy = clamp((wishVy - qvel[rootDofAdr + 1]) * 110, -240, 240);
      const fz =
        driveActive && req.jump && activeManifest.kinematics.canJump && Math.abs(qvel[rootDofAdr + 2]) < 0.2
          ? 280
          : 0;

      const targetWz = driveActive
        ? req.spinTop
          ? cfg.spinTopRateRadS
          : clamp(wrapAngleRad(req.gimbalWorldYawRad - curYaw) * cfg.chassisFollowGain, -cfg.chassisFollowMaxRateRadS, cfg.chassisFollowMaxRateRadS)
        : 0;

      xfrc[fOff] = fx;
      xfrc[fOff + 1] = fy;
      xfrc[fOff + 2] = fz;
      xfrc[fOff + 3] = clamp(-260 * roll - 28 * wx, -180, 180);
      xfrc[fOff + 4] = clamp(-260 * pitch - 28 * wy, -180, 180);
      xfrc[fOff + 5] = clamp((targetWz - wz) * 18, -60, 60);
    }

    // PD control on gimbal joints
    const relYaw = wrapAngleRad(req.gimbalWorldYawRad - curYaw);
    for (const jm of jointMappings) {
      if (jm.actuatorId < 0) continue;
      if (jm.name === yawJointName) {
        const err = wrapAngleRad(relYaw - qpos[jm.qposAdr]);
        ctrl[jm.actuatorId] = clamp(22 * err - 1.6 * qvel[jm.dofAdr], -6, 6);
      } else if (jm.name === pitchJointName) {
        const err = -req.gimbalPitchRad - qpos[jm.qposAdr];
        ctrl[jm.actuatorId] = clamp(24 * err - 1.8 * qvel[jm.dofAdr], -6, 6);
      }
    }

    mujoco.mj_step(model, data);
  }

  const joints: Record<string, number> = {};
  for (const jm of jointMappings) {
    joints[jm.name] = qpos[jm.qposAdr] ?? 0;
  }

  const stepDurationMs = performance.now() - t0;
  const resp: WorkerStateResponse = {
    type: 'state',
    position: {
      x: qpos[rootQposAdr] ?? 0,
      y: qpos[rootQposAdr + 1] ?? 0,
      z: qpos[rootQposAdr + 2] ?? 0,
    },
    orientation: mujocoQuatToTuple(qpos, rootQposAdr + 3),
    linearVelocity: {
      x: qvel[rootDofAdr] ?? 0,
      y: qvel[rootDofAdr + 1] ?? 0,
      z: qvel[rootDofAdr + 2] ?? 0,
    },
    angularVelocity: {
      x: qvel[rootDofAdr + 3] ?? 0,
      y: qvel[rootDofAdr + 4] ?? 0,
      z: qvel[rootDofAdr + 5] ?? 0,
    },
    joints,
    stepDurationMs,
    simTimeSec: data.time,
  };
  self.postMessage(resp);
}

function handleSetPose(req: WorkerResetPoseRequest): void {
  if (!mujoco || !model || !data) return;
  const qpos = data.qpos;
  const qvel = data.qvel;
  qpos[rootQposAdr] = req.position.x;
  qpos[rootQposAdr + 1] = req.position.y;
  qpos[rootQposAdr + 2] = req.position.z;
  const half = req.yawRad * 0.5;
  qpos[rootQposAdr + 3] = Math.cos(half);
  qpos[rootQposAdr + 4] = 0;
  qpos[rootQposAdr + 5] = 0;
  qpos[rootQposAdr + 6] = Math.sin(half);
  for (let i = 0; i < 6; i++) qvel[rootDofAdr + i] = 0;
  mujoco.mj_forward(model, data);
}

self.onmessage = (ev: MessageEvent<MujocoWorkerInbound>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'load-scene':
      handleLoadScene(msg);
      break;
    case 'step':
      handleStep(msg);
      break;
    case 'set-pose':
      handleSetPose(msg);
      break;
    case 'dispose':
      disposeModel();
      break;
  }
};
