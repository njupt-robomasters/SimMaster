import loadMujoco, { type MainModule, type MjData, type MjModel } from 'mujoco-js';
import type {
  ArenaId,
  LegStance,
  QuatTuple,
  RenderPropState,
  SpinDirection,
  Vec3Tuple,
} from '@/contracts';
import type { RobotFoldKinematicsJson, RobotManifest } from '../types';
import { clamp, DEG_TO_RAD, mujocoQuatToTuple, TWO_PI, wrapAngleRad } from '../math3d';
import {
  getArenaPlayableBounds,
  needsLowProfileTunnel,
  type ArenaPlayableBounds,
} from '../referee/RuleSet2027';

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
  spinDirection?: SpinDirection;
  jump: boolean;
  jumpJustPressed?: boolean;
  legStance?: LegStance;
  wantFold?: boolean;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  driveCutActive: boolean;
  jumpHeightM?: number;
  wheelFriction?: number;
  maxSpeedMps?: number;
  spinRateRadS?: number;
  moveAccelMps2?: number;
  spinAccelRadS2?: number;
  props?: RenderPropState;
}

export interface WorkerResetPoseRequest {
  type: 'set-pose';
  position: Vec3Tuple;
  yawRad: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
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
  isGrounded: boolean;
  isFolded: boolean;
  legHeightM: number;
  pitchPivotWorld?: Vec3Tuple;
  stepDurationMs: number;
  simTimeSec: number;
  circuitBreakerTrips: number;
}

export type MujocoWorkerOutbound = WorkerSceneLoadedResponse | WorkerStateResponse;

// MuJoCo 3.x mjtObj enum values (matches mujoco_wasm.d.ts)
const MJ_OBJ_BODY = 1;
const MJ_OBJ_JOINT = 3;
const MJ_OBJ_TENDON = 18;
const MJ_OBJ_ACTUATOR = 19;

// Native SimMaster constants (MujocoArenaPhysicsWorld.cs)
export const MUJOCO_SUBSTEP_SEC = 0.0025; // 400 Hz
export const MAX_DEPENETRATION_SPEED_MPS = 1.8;
export const MAX_LINEAR_SPEED_MPS = 12.0;
export const MAX_ANGULAR_SPEED_RAD_S = 30.0;
const DEFAULT_WHEEL_FRICTION = 1.0;

interface JointMapping {
  name: string;
  jntId: number;
  qposAdr: number;
  dofAdr: number;
  actuatorId: number;
}

interface LegBinding {
  hipQposAdr: number;
  hipDofAdr: number;
  hipActId: number;
  kneeQposAdr: number;
  kneeDofAdr: number;
  kneeActId: number;
  tendonId: number;
}

interface WheelBinding {
  actId: number;
  dofAdr: number;
  bodyId: number;
  x: number;
  y: number;
  rotation: number;
}

interface FoldBinding {
  geometry: RobotFoldKinematicsJson;
  smallYawQpos: number;
  foldPitchQpos: number;
  followerQpos: number;
  foldDofs: number[];
}

interface GimbalFoldState {
  yawRad: number;
  pitchRad: number;
  folded: boolean;
}

type PropChannel = 'energy' | 'outpost' | 'door' | 'base' | 'crown' | 'static';

interface PropJointBinding {
  name: string;
  qposAdr: number;
  dofAdr: number;
  channel: PropChannel;
  side: 0 | 1;
  offset: number;
  scale: number;
  target: number;
}

interface RobotJointSlice {
  qposAdr: number;
  qposLen: number;
  dofAdr: number;
  dofLen: number;
}

function ieeeRemainder(x: number, y: number): number {
  const n = Math.round(x / y);
  return x - n * y;
}

function moveToward(value: number, target: number, maxDelta: number): number {
  return value + clamp(target - value, -maxDelta, maxDelta);
}

/** 1:1 port of native `DualYawFoldDriver` (`SimMaster.Physics/DirectDrivers.cs`). */
export function stepDualYawFoldDriver(
  state: GimbalFoldState,
  geometry: RobotFoldKinematicsJson,
  fold: boolean,
  dt: number,
): GimbalFoldState {
  let yaw = state.yawRad;
  let pitch = state.pitchRad;
  if (fold) {
    yaw = moveToward(yaw, geometry.yawSafeRad, geometry.yawRateRadS * dt);
    if (Math.abs(yaw - geometry.yawSafeRad) < 0.001) {
      pitch = moveToward(pitch, geometry.pitchFoldRad, geometry.pitchRateRadS * dt);
    }
  } else {
    pitch = moveToward(pitch, geometry.pitchStandingRad, geometry.pitchRateRadS * dt);
    if (Math.abs(pitch - geometry.pitchStandingRad) < 0.001) {
      yaw = moveToward(yaw, geometry.yawStandingRad, geometry.yawRateRadS * dt);
    }
  }
  const folded =
    Math.abs(pitch - geometry.pitchFoldRad) < 0.001 &&
    Math.abs(yaw - geometry.yawSafeRad) < 0.001;
  return { yawRad: yaw, pitchRad: pitch, folded };
}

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

function removeDirRecursive(fs: MainModule['FS'], dirPath: string): void {
  try {
    const info = fs.analyzePath(dirPath, false);
    if (!info.exists) return;
    const entries: string[] = fs.readdir(dirPath);
    for (const entry of entries) {
      if (entry === '.' || entry === '..') continue;
      const child = `${dirPath}/${entry}`;
      try {
        const stat = fs.stat(child, false);
        if (fs.isDir(stat.mode)) {
          removeDirRecursive(fs, child);
        } else {
          fs.unlink(child);
        }
      } catch {
        // ignore single-entry cleanup errors
      }
    }
    fs.rmdir(dirPath);
  } catch {
    // ignore cleanup error
  }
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

function prefixRobotMeshPaths(robotAssetInner: string, sceneDir: string): string {
  return robotAssetInner.replace(/file="([^"]+)"/g, (_m, relPath: string) => {
    const clean = relPath.replace(/^\/+/, '');
    return `file="${sceneDir}/robot/${clean}"`;
  });
}

function zeroDirectDriveLegTendonsXml(robotTendonInner: string, manifest: RobotManifest): string {
  const legTendons = new Set<string>();
  for (const t of Object.values(manifest.transmissions ?? {})) {
    if (t.tendon) legTendons.add(t.tendon);
  }
  if (legTendons.size === 0) return robotTendonInner;
  return robotTendonInner.replace(/<spatial\b([^>]*)>/gi, (full, attrs: string) => {
    const nameMatch = /name="([^"]+)"/.exec(attrs);
    if (!nameMatch || !legTendons.has(nameMatch[1])) return full;
    const zeroed = attrs
      .replace(/\bstiffness="[^"]*"/gi, 'stiffness="0"')
      .replace(/\bdamping="[^"]*"/gi, 'damping="0"');
    return `<spatial${zeroed}>`;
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

export function composeCombinedSceneXml(req: WorkerLoadSceneRequest, sceneDir: string): string {
  const arenaAssets = extractInnerTag(req.arenaXml, 'asset');
  const arenaWorld = extractInnerTag(req.arenaXml, 'worldbody');
  const propsAssets = req.propsXml ? extractInnerTag(req.propsXml, 'asset') : '';
  const propsWorld = req.propsXml ? extractInnerTag(req.propsXml, 'worldbody') : '';
  const robotAssets = prefixRobotMeshPaths(extractInnerTag(req.robotXml, 'asset'), sceneDir);
  const robotWorld = applySpawnToBaseBody(
    extractInnerTag(req.robotXml, 'worldbody'),
    req.spawnPosition,
    req.spawnYawRad,
  );
  const rawTendon = extractInnerTag(req.robotXml, 'tendon');
  const robotTendon = rawTendon ? zeroDirectDriveLegTendonsXml(rawTendon, req.robotManifest) : '';
  const robotEquality = extractInnerTag(req.robotXml, 'equality');
  const robotActuator = extractInnerTag(req.robotXml, 'actuator');
  const robotContact = extractInnerTag(req.robotXml, 'contact');

  return `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="simmaster_web_scene">
  <compiler angle="radian" autolimits="true" />
  <option timestep="0.0025" gravity="0 0 -9.81" integrator="implicitfast" solver="Newton" iterations="36">
    <flag multiccd="disable" />
  </option>
  <size nconmax="512" njmax="2048" />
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

/**
 * Authoritative 1:1 WebAssembly MuJoCo physics engine mirroring native `MujocoArenaPhysicsWorld`.
 * Shared verbatim between `mujoco.worker.ts` (browser Web Worker) and headless Node/Vitest soak tests.
 */
export class MujocoDirectEngine {
  private mujoco: MainModule | null = null;
  private fsMounted = false;
  private model: MjModel | null = null;
  private data: MjData | null = null;
  private activeManifest: RobotManifest | null = null;
  private activeArenaId: ArenaId = 'lab_flat';
  private playableBounds: ArenaPlayableBounds = getArenaPlayableBounds('lab_flat');
  private activeSceneDir: string | null = null;

  private baseBodyId = -1;
  private pitchBodyId = -1;
  private rootQposAdr = 0;
  private rootDofAdr = 0;
  private totalMassKg = 18.0;
  private yawInertiaKgM2 = 0.65;

  private ownedBodyIds = new Set<number>();
  private robotJointSlices: RobotJointSlice[] = [];
  private robotQposIndices: number[] = [];
  private robotDofIndices: number[] = [];
  private safeQposSnapshot: number[] = [];
  private hasSafeSnapshot = false;

  private jointMappings: JointMapping[] = [];
  private allRobotActIds: number[] = [];
  private legs: LegBinding[] = [];
  private wheels: WheelBinding[] = [];
  private hasRollerContacts = false;
  private propJoints: PropJointBinding[] = [];

  private gimbalYawQposAdr = -1;
  private gimbalYawDofAdr = -1;
  private gimbalYawActId = -1;
  private gimbalPitchQposAdr = -1;
  private gimbalPitchDofAdr = -1;
  private gimbalPitchActId = -1;
  private foldBinding: FoldBinding | null = null;

  // Dynamic controller state (1:1 with RobotSlotBinding)
  private foldState: GimbalFoldState = { yawRad: 0, pitchRad: 0, folded: false };
  private wantFold = false;
  private legLength = 0.14;
  private legDriveRateMps = 0;
  private isSpinning = false;
  private spinDirection: SpinDirection = 0;
  private isGrounded = true;
  private groundContactGraceTimer = 0.04;
  private coyoteTimer = 0.08;
  private jumpBufferTimer = 0;
  private jumpLockoutTimer = 0;
  private prevJumpHeld = false;
  private wallGraceSeconds = 0;
  private wallNormals: Array<{ x: number; y: number }> = [];
  private separation = { x: 0, y: 0 };
  private circuitBreakerTrips = 0;

  async ensureLoaded(): Promise<MainModule> {
    if (this.mujoco) return this.mujoco;
    const mod = await loadMujoco();
    this.mujoco = mod;
    if (!this.fsMounted) {
      try {
        const info = mod.FS.analyzePath('/working', false);
        if (!info.exists) mod.FS.mkdir('/working');
        mod.FS.mount(mod.MEMFS, { root: '.' }, '/working');
        this.fsMounted = true;
      } catch {
        this.fsMounted = true;
      }
    }
    return mod;
  }

  get isLoaded(): boolean {
    return Boolean(this.mujoco && this.model && this.data && this.activeManifest);
  }

  get propJointCount(): number {
    return this.propJoints.length;
  }

  getCircuitBreakerTrips(): number {
    return this.circuitBreakerTrips;
  }

  /** Diagnostic accessor for headless stability verification tests */
  getPropJointStates(): Array<{ name: string; qpos: number; target: number; qvel: number }> {
    if (!this.data) return [];
    const qpos = this.data.qpos;
    const qvel = this.data.qvel;
    return this.propJoints.map((p) => ({
      name: p.name,
      qpos: qpos[p.qposAdr] ?? 0,
      target: p.target,
      qvel: qvel[p.dofAdr] ?? 0,
    }));
  }

  dispose(): void {
    try {
      this.data?.delete();
    } catch {
      // ignore
    }
    try {
      this.model?.delete();
    } catch {
      // ignore
    }
    if (this.mujoco && this.activeSceneDir) {
      removeDirRecursive(this.mujoco.FS, this.activeSceneDir);
    }
    this.activeSceneDir = null;
    this.data = null;
    this.model = null;
    this.activeManifest = null;
    this.jointMappings = [];
    this.allRobotActIds = [];
    this.legs = [];
    this.wheels = [];
    this.propJoints = [];
    this.ownedBodyIds.clear();
    this.robotJointSlices = [];
    this.robotQposIndices = [];
    this.robotDofIndices = [];
    this.safeQposSnapshot = [];
    this.hasSafeSnapshot = false;
    this.foldBinding = null;
    this.baseBodyId = -1;
    this.pitchBodyId = -1;
  }

  async loadScene(req: WorkerLoadSceneRequest): Promise<WorkerSceneLoadedResponse> {
    try {
      const mj = await this.ensureLoaded();
      this.dispose();

      // Bug 3 Fix: unique MEMFS directory per scene load so switching wheel_leg <-> tunnel_sentry NEVER reuses stale STLs!
      const sceneDir = `/working/scene_${req.requestId}`;
      this.activeSceneDir = sceneDir;

      ensureDir(mj.FS, `${sceneDir}/arena`);
      ensureDir(mj.FS, `${sceneDir}/robot/collision`);

      mj.FS.writeFile(`${sceneDir}/arena/arena.xml`, req.arenaXml);
      if (req.propsXml) {
        mj.FS.writeFile(`${sceneDir}/arena/props.xml`, req.propsXml);
      }
      mj.FS.writeFile(`${sceneDir}/robot/robot.xml`, req.robotXml);

      for (const mesh of req.collisionMeshes) {
        const cleanRel = mesh.relativePath.replace(/^\/+/, '');
        const fullPath = `${sceneDir}/robot/${cleanRel}`;
        const parentDir = fullPath.slice(0, fullPath.lastIndexOf('/'));
        ensureDir(mj.FS, parentDir);
        mj.FS.writeFile(fullPath, new Uint8Array(mesh.bytes));
      }

      const sceneXml = composeCombinedSceneXml(req, sceneDir);
      const sceneXmlPath = `${sceneDir}/scene.xml`;
      mj.FS.writeFile(sceneXmlPath, sceneXml);

      const loadedModel = mj.MjModel.loadFromXML(sceneXmlPath);
      if (!loadedModel) {
        throw new Error('MjModel.loadFromXML returned null.');
      }
      const loadedData = new mj.MjData(loadedModel);

      this.model = loadedModel;
      this.data = loadedData;
      this.activeManifest = req.robotManifest;
      this.activeArenaId = (req.arenaId as ArenaId) || 'lab_flat';
      this.playableBounds = getArenaPlayableBounds(this.activeArenaId);
      this.circuitBreakerTrips = 0;

      this.bindModelMetadata(mj, loadedModel, req.robotManifest);
      this.restorePropJoints(loadedData.qpos, loadedData.qvel);

      // Compute exact floor elevation beneath spawn XY and seed all standingPose joints cleanly
      mj.mj_forward(loadedModel, loadedData);
      const groundZ = this.queryGroundZ(
        mj,
        loadedModel,
        loadedData,
        req.spawnPosition.x,
        req.spawnPosition.y,
        Math.max(req.spawnPosition.z + 0.75, 1.2),
      );
      const spawnZ =
        groundZ !== null
          ? groundZ + req.robotManifest.standingPose.baseHeightM + 0.002
          : req.spawnPosition.z + 0.002;

      this.applyPoseAndSeedJoints(
        mj,
        loadedModel,
        loadedData,
        { x: req.spawnPosition.x, y: req.spawnPosition.y, z: spawnZ },
        req.spawnYawRad,
        0,
      );
      this.captureSafeSnapshot(loadedData.qpos);

      return {
        type: 'scene-loaded',
        requestId: req.requestId,
        ok: true,
        mujocoVersion: typeof mj.mj_versionString === 'function' ? mj.mj_versionString() : 'wasm',
      };
    } catch (err) {
      this.dispose();
      return {
        type: 'scene-loaded',
        requestId: req.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  setPose(req: WorkerResetPoseRequest): void {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return;
    const groundZ = this.queryGroundZ(
      this.mujoco,
      this.model,
      this.data,
      req.position.x,
      req.position.y,
      Math.max(req.position.z + 0.75, 1.2),
    );
    const baseHeight = this.activeManifest.standingPose.baseHeightM;
    const targetZ =
      groundZ !== null
        ? Math.max(req.position.z, groundZ + baseHeight + 0.002)
        : req.position.z;

    this.applyPoseAndSeedJoints(
      this.mujoco,
      this.model,
      this.data,
      { x: req.position.x, y: req.position.y, z: targetZ },
      req.yawRad,
      req.gimbalPitchRad ?? 0,
      req.gimbalWorldYawRad,
    );
    this.restorePropJoints(this.data.qpos, this.data.qvel);
    this.mujoco.mj_forward(this.model, this.data);
    this.captureSafeSnapshot(this.data.qpos);
  }

  step(req: WorkerStepRequest): WorkerStateResponse | null {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return null;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const clampedDt = clamp(req.dtSec, 0, 0.1);
    if (clampedDt <= 0) return this.buildStateResponse(0);

    // Sync scripted 7v7 arena prop targets before stepping
    if (req.props) {
      this.updatePropTargets(req.props);
    }

    const substeps = Math.max(1, Math.min(40, Math.round(clampedDt / MUJOCO_SUBSTEP_SEC)));
    const stepDt = clampedDt / substeps;
    if (this.model.opt) {
      this.model.opt.timestep = stepDt;
    }

    const jumpEdge = Boolean(req.jumpJustPressed) || (req.jump && !this.prevJumpHeld);
    this.prevJumpHeld = req.jump;

    for (let s = 0; s < substeps; s++) {
      this.stepSingleSubstep(stepDt, req, s === 0 && jumpEdge);
    }

    const durationMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return this.buildStateResponse(durationMs);
  }

  getCurrentState(): WorkerStateResponse | null {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return null;
    return this.buildStateResponse(0);
  }

  private bindModelMetadata(mj: MainModule, model: MjModel, manifest: RobotManifest): void {
    this.baseBodyId = mj.mj_name2id(model, MJ_OBJ_BODY, 'base_link');
    const rootJointId = mj.mj_name2id(model, MJ_OBJ_JOINT, 'root_free');
    this.rootQposAdr = rootJointId >= 0 ? model.jnt_qposadr[rootJointId] : 0;
    this.rootDofAdr = rootJointId >= 0 ? model.jnt_dofadr[rootJointId] : 0;

    // Collect owned robot bodies & total mass
    this.ownedBodyIds.clear();
    const bodyRoot = model.body_rootid;
    const bodyMass = model.body_mass;
    let massSum = 0;
    for (let bid = 1; bid < model.nbody; bid++) {
      if (bid === this.baseBodyId || (bodyRoot && bodyRoot[bid] === this.baseBodyId)) {
        this.ownedBodyIds.add(bid);
        if (bodyMass) massSum += bodyMass[bid] ?? 0;
      }
    }
    this.totalMassKg = Math.max(10.0, massSum);
    this.yawInertiaKgM2 = Math.max(0.15, model.dof_M0?.[this.rootDofAdr + 5] || 0.65);

    // Map actuators by joint ID
    const actByJoint = new Map<number, number>();
    this.allRobotActIds = [];
    for (let a = 0; a < model.nu; a++) {
      const jId = model.actuator_trnid[a * 2];
      if (jId >= 0) {
        if (!actByJoint.has(jId)) actByJoint.set(jId, a);
        const jBody = model.jnt_bodyid[jId];
        if (this.ownedBodyIds.has(jBody)) {
          this.allRobotActIds.push(a);
        }
      }
    }

    // Separate robot joints vs arena prop joints
    this.robotJointSlices = [];
    this.robotQposIndices = [];
    this.robotDofIndices = [];
    this.propJoints = [];

    for (let j = 0; j < model.njnt; j++) {
      const jBody = model.jnt_bodyid[j];
      const qAdr = model.jnt_qposadr[j];
      const dAdr = model.jnt_dofadr[j];
      const nextQAdr = j + 1 < model.njnt ? model.jnt_qposadr[j + 1] : model.nq;
      const nextDAdr = j + 1 < model.njnt ? model.jnt_dofadr[j + 1] : model.nv;
      const qLen = Math.max(1, nextQAdr - qAdr);
      const dLen = Math.max(1, nextDAdr - dAdr);

      if (this.ownedBodyIds.has(jBody)) {
        this.robotJointSlices.push({ qposAdr: qAdr, qposLen: qLen, dofAdr: dAdr, dofLen: dLen });
        for (let k = 0; k < qLen; k++) this.robotQposIndices.push(qAdr + k);
        for (let k = 0; k < dLen; k++) this.robotDofIndices.push(dAdr + k);
      } else {
        // Non-robot arena prop joint -> bind for RestorePropJoints every step!
        const name = this.readJointName(model, j);
        const propBinding = this.classifyPropJoint(model, j, name, qAdr, dAdr);
        this.propJoints.push(propBinding);
      }
    }

    // Map syncJoints
    this.jointMappings = [];
    for (const jName of manifest.syncJoints) {
      const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, jName);
      if (jId < 0) continue;
      const directAct = mj.mj_name2id(model, MJ_OBJ_ACTUATOR, jName);
      const actId = directAct >= 0 ? directAct : (actByJoint.get(jId) ?? -1);
      this.jointMappings.push({
        name: jName,
        jntId: jId,
        qposAdr: model.jnt_qposadr[jId],
        dofAdr: model.jnt_dofadr[jId],
        actuatorId: actId,
      });
    }

    // Bind gimbal joints
    const yawJId = mj.mj_name2id(model, MJ_OBJ_JOINT, manifest.joints.gimbalYaw.joint);
    const pitchJId = mj.mj_name2id(model, MJ_OBJ_JOINT, manifest.joints.gimbalPitch.joint);
    this.gimbalYawQposAdr = yawJId >= 0 ? model.jnt_qposadr[yawJId] : -1;
    this.gimbalYawDofAdr = yawJId >= 0 ? model.jnt_dofadr[yawJId] : -1;
    this.gimbalYawActId = yawJId >= 0 ? (actByJoint.get(yawJId) ?? -1) : -1;
    this.gimbalPitchQposAdr = pitchJId >= 0 ? model.jnt_qposadr[pitchJId] : -1;
    this.gimbalPitchDofAdr = pitchJId >= 0 ? model.jnt_dofadr[pitchJId] : -1;
    this.gimbalPitchActId = pitchJId >= 0 ? (actByJoint.get(pitchJId) ?? -1) : -1;
    this.pitchBodyId = pitchJId >= 0 ? model.jnt_bodyid[pitchJId] : -1;

    // Bind symmetric five-bar leg transmissions & zero passive gas-spring tendons in direct-drive mode (Bug 2)
    this.legs = [];
    for (const trans of Object.values(manifest.transmissions ?? {})) {
      if (trans.type !== 'symmetric_five_bar') continue;
      const [hipName, kneeName] = trans.joints;
      const hipJId = mj.mj_name2id(model, MJ_OBJ_JOINT, hipName);
      const kneeJId = mj.mj_name2id(model, MJ_OBJ_JOINT, kneeName);
      let tendonId = -1;
      if (trans.tendon) {
        tendonId = mj.mj_name2id(model, MJ_OBJ_TENDON, trans.tendon);
        if (tendonId >= 0) {
          if (model.tendon_stiffness) model.tendon_stiffness[tendonId] = 0;
          if (model.tendon_damping) model.tendon_damping[tendonId] = 0;
        }
      }
      if (hipJId >= 0 && kneeJId >= 0) {
        this.legs.push({
          hipQposAdr: model.jnt_qposadr[hipJId],
          hipDofAdr: model.jnt_dofadr[hipJId],
          hipActId: actByJoint.get(hipJId) ?? -1,
          kneeQposAdr: model.jnt_qposadr[kneeJId],
          kneeDofAdr: model.jnt_dofadr[kneeJId],
          kneeActId: actByJoint.get(kneeJId) ?? -1,
          tendonId,
        });
      }
    }

    // Bind fold linkage (DualYawFoldDriver) for folding robots (Bug 4)
    this.foldBinding = null;
    if (manifest.kinematics.fold) {
      const f = manifest.kinematics.fold;
      const smallYawId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.smallYawJoint);
      const foldPitchId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.pitchJoint);
      const followerId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.followerJoint);
      if (smallYawId >= 0 && foldPitchId >= 0) {
        const foldDofs: number[] = [
          model.jnt_dofadr[smallYawId],
          model.jnt_dofadr[foldPitchId],
        ];
        if (followerId >= 0) foldDofs.push(model.jnt_dofadr[followerId]);
        if (this.gimbalPitchDofAdr >= 0) foldDofs.push(this.gimbalPitchDofAdr);
        if (this.gimbalYawDofAdr >= 0) foldDofs.push(this.gimbalYawDofAdr);
        this.foldBinding = {
          geometry: f,
          smallYawQpos: model.jnt_qposadr[smallYawId],
          foldPitchQpos: model.jnt_qposadr[foldPitchId],
          followerQpos: followerId >= 0 ? model.jnt_qposadr[followerId] : -1,
          foldDofs,
        };
      }
    }

    // Bind kinematic wheel drives (Bug 2)
    this.wheels = [];
    const wheelBodySet = new Set<number>();
    const bodyParent = model.body_parentid;
    const bodyPos = model.body_pos;
    const jntAxis = model.jnt_axis;

    for (const wName of manifest.kinematics.wheelJoints) {
      const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, wName);
      if (jId < 0) continue;
      const body = model.jnt_bodyid[jId];
      wheelBodySet.add(body);
      let x = 0;
      let y = 0;
      for (let anc = body; anc > this.baseBodyId && anc > 0; anc = bodyParent[anc]) {
        x += bodyPos[3 * anc] ?? 0;
        y += bodyPos[3 * anc + 1] ?? 0;
      }
      const axisX = jntAxis[3 * jId] ?? 0;
      const axisY = jntAxis[3 * jId + 1] ?? 1;
      this.wheels.push({
        actId: actByJoint.get(jId) ?? -1,
        dofAdr: model.jnt_dofadr[jId],
        bodyId: body,
        x: axisY,
        y: -axisX,
        rotation: -y * axisY - x * axisX,
      });
    }

    // Detect omni roller sub-bodies (child bodies parented under wheels)
    this.hasRollerContacts = false;
    for (const bid of this.ownedBodyIds) {
      if (wheelBodySet.has(bodyParent[bid])) {
        this.hasRollerContacts = true;
        break;
      }
    }
  }

  private readJointName(model: MjModel, jntId: number): string {
    try {
      const adr = model.name_jntadr?.[jntId];
      const names = model.names;
      if (adr === undefined || !names) return `jnt_${jntId}`;
      let out = '';
      for (let i = adr; i < names.length; i++) {
        const ch = names[i];
        if (ch === 0) break;
        out += String.fromCharCode(ch);
      }
      return out || `jnt_${jntId}`;
    } catch {
      return `jnt_${jntId}`;
    }
  }

  private classifyPropJoint(
    model: MjModel,
    jntId: number,
    name: string,
    qposAdr: number,
    dofAdr: number,
  ): PropJointBinding {
    const side: 0 | 1 = name.includes('_blue_') ? 1 : 0;
    const rangeLow = model.jnt_range ? (model.jnt_range[2 * jntId] ?? 0) : 0;
    const rangeHigh = model.jnt_range ? (model.jnt_range[2 * jntId + 1] ?? 0) : 0;

    if (name === 'energy_rotor') {
      return { name, qposAdr, dofAdr, channel: 'energy', side: 0, offset: 0, scale: 1, target: 0 };
    }
    if (name === 'outpost_red_rotor' || name === 'outpost_blue_rotor') {
      return { name, qposAdr, dofAdr, channel: 'outpost', side, offset: 0, scale: 1, target: 0 };
    }
    if (name === 'station_red_door' || name === 'station_blue_door') {
      return {
        name,
        qposAdr,
        dofAdr,
        channel: 'door',
        side,
        offset: rangeLow,
        scale: rangeHigh - rangeLow,
        target: rangeLow,
      };
    }
    if (/^base_(red|blue)_(petal|link)_/.test(name)) {
      return {
        name,
        qposAdr,
        dofAdr,
        channel: 'base',
        side,
        offset: rangeLow,
        scale: rangeHigh - rangeLow,
        target: rangeLow,
      };
    }
    if (name === 'base_red_crown' || name === 'base_blue_crown') {
      return { name, qposAdr, dofAdr, channel: 'crown', side, offset: 0, scale: 1, target: 0 };
    }
    const q0 = model.qpos0?.[qposAdr] ?? 0;
    return { name, qposAdr, dofAdr, channel: 'static', side, offset: q0, scale: 0, target: q0 };
  }

  private updatePropTargets(props: RenderPropState): void {
    for (const pj of this.propJoints) {
      let val = 0;
      if (pj.channel === 'energy') {
        val = props.powerRuneAngleRad;
      } else if (pj.channel === 'outpost') {
        val = pj.side === 0 ? props.redOutpostAngleRad : props.blueOutpostAngleRad;
      } else if (pj.channel === 'base') {
        val = clamp(pj.side === 0 ? props.redBaseOpening : props.blueBaseOpening, 0, 1);
      } else if (pj.channel === 'door') {
        val = clamp(pj.side === 0 ? props.stationDoorOpenRed : props.stationDoorOpenBlue, 0, 1);
      } else if (pj.channel === 'crown') {
        val = 0;
      } else {
        continue;
      }
      if (Number.isFinite(val)) {
        pj.target = pj.offset + pj.scale * val;
      }
    }
  }

  private restorePropJoints(qpos: Float64Array, qvel: Float64Array): void {
    for (const pj of this.propJoints) {
      qpos[pj.qposAdr] = pj.target;
      qvel[pj.dofAdr] = 0;
    }
  }

  /** Diagnostic readback verifying all non-robot arena prop DOFs remain pinned with zero droop/velocity. */
  public getPropJointDriftStats(): { count: number; maxPosDrift: number; maxAbsVel: number } {
    const data = this.data;
    if (!data) return { count: this.propJoints.length, maxPosDrift: 0, maxAbsVel: 0 };
    let maxPosDrift = 0;
    let maxAbsVel = 0;
    for (const pj of this.propJoints) {
      const posDrift = Math.abs((data.qpos[pj.qposAdr] ?? 0) - pj.target);
      const absVel = Math.abs(data.qvel[pj.dofAdr] ?? 0);
      if (posDrift > maxPosDrift) maxPosDrift = posDrift;
      if (absVel > maxAbsVel) maxAbsVel = absVel;
    }
    return { count: this.propJoints.length, maxPosDrift, maxAbsVel };
  }

  private queryGroundZ(
    mj: MainModule,
    model: MjModel,
    data: MjData,
    x: number,
    y: number,
    searchFromZ: number,
  ): number | null {
    try {
      if (typeof mj.mj_ray !== 'function') return null;
      const geomIdOut = new Int32Array(1);
      const dist = mj.mj_ray(
        model,
        data,
        [x, y, searchFromZ],
        [0, 0, -1],
        [1, 0, 0, 0, 0, 1],
        1,
        this.baseBodyId,
        geomIdOut,
      );
      if (Number.isFinite(dist) && dist >= 0 && dist < 20) {
        return searchFromZ - dist;
      }
      return null;
    } catch {
      return null;
    }
  }

  private applyPoseAndSeedJoints(
    mj: MainModule,
    model: MjModel,
    data: MjData,
    pos: Vec3Tuple,
    yawRad: number,
    pitchRad: number,
    gimbalWorldYawRad?: number,
  ): void {
    if (!this.activeManifest) return;
    const qpos = data.qpos;
    const qvel = data.qvel;
    const ctrl = data.ctrl;
    const xfrc = data.xfrc_applied;

    // 1. Zero ALL robot child qpos and ALL robot qvel
    for (const idx of this.robotQposIndices) qpos[idx] = 0;
    for (const idx of this.robotDofIndices) qvel[idx] = 0;
    for (const actId of this.allRobotActIds) ctrl[actId] = 0;
    if (this.baseBodyId >= 0) {
      const off = this.baseBodyId * 6;
      for (let k = 0; k < 6; k++) xfrc[off + k] = 0;
    }

    // 2. Write root freejoint position & yaw quaternion [w, x, y, z]
    const cleanYaw = wrapAngleRad(yawRad);
    const half = cleanYaw * 0.5;
    qpos[this.rootQposAdr + 0] = pos.x;
    qpos[this.rootQposAdr + 1] = pos.y;
    qpos[this.rootQposAdr + 2] = pos.z;
    qpos[this.rootQposAdr + 3] = Math.cos(half);
    qpos[this.rootQposAdr + 4] = 0;
    qpos[this.rootQposAdr + 5] = 0;
    qpos[this.rootQposAdr + 6] = Math.sin(half);

    // 3. Seed standingPose.jointAnglesRad (Bug 4 fix!)
    const standing = this.activeManifest.standingPose.jointAnglesRad ?? {};
    for (const [jName, angle] of Object.entries(standing)) {
      const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, jName);
      if (jId >= 0 && Number.isFinite(angle)) {
        qpos[model.jnt_qposadr[jId]] = angle;
      }
    }

    // 4. Seed leg length & fold linkage state matching native ResetJoints
    this.legLength = this.activeManifest.kinematics.lowLengthM ?? 0.14;
    this.legDriveRateMps = 0;
    this.wantFold = false;
    this.isSpinning = false;
    this.spinDirection = 0;
    this.isGrounded = true;
    this.groundContactGraceTimer = 0.04;
    this.coyoteTimer = 0.08;
    this.jumpBufferTimer = 0;
    this.jumpLockoutTimer = 0;
    this.wallGraceSeconds = 0;

    const minPitch = (this.activeManifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
    const maxPitch = (this.activeManifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
    const clampedPitch = clamp(pitchRad, minPitch, maxPitch);

    if (this.foldBinding) {
      const g = this.foldBinding.geometry;
      this.foldState = { yawRad: g.yawStandingRad, pitchRad: g.pitchStandingRad, folded: false };
      qpos[this.foldBinding.smallYawQpos] = g.yawStandingRad;
      qpos[this.foldBinding.foldPitchQpos] = g.pitchStandingRad;
      if (this.foldBinding.followerQpos >= 0) {
        qpos[this.foldBinding.followerQpos] = -g.pitchStandingRad;
      }
      if (this.gimbalPitchQposAdr >= 0) {
        qpos[this.gimbalPitchQposAdr] = -clampedPitch - g.pitchStandingRad;
      }
    } else {
      this.foldState = { yawRad: 0, pitchRad: 0, folded: false };
      if (this.gimbalPitchQposAdr >= 0) {
        qpos[this.gimbalPitchQposAdr] = -clampedPitch;
      }
    }

    if (this.gimbalYawQposAdr >= 0 && gimbalWorldYawRad !== undefined) {
      qpos[this.gimbalYawQposAdr] = wrapAngleRad(gimbalWorldYawRad - cleanYaw);
    }

    mj.mj_forward(model, data);
  }

  private stepSingleSubstep(dt: number, req: WorkerStepRequest, jumpJustPressed: boolean): void {
    const mj = this.mujoco!;
    const model = this.model!;
    const data = this.data!;
    const qpos = data.qpos;
    const qvel = data.qvel;
    const ctrl = data.ctrl;
    const xfrc = data.xfrc_applied;

    // 1. Snapshot safe state before substep (Layer 4)
    this.captureSafeSnapshot(qpos);

    // 2. Contact analysis & Layer 2 depenetration speed clamp
    this.analyzeContactsAndClampDepenetration(model, data, dt);

    // 3. Native direct controller (Bugs 1, 2, 4, 6)
    this.applyDirectController(dt, req, jumpJustPressed, qpos, qvel, ctrl, xfrc, data.xmat);

    // 4. Advance MuJoCo rigid-body + contact solver
    mj.mj_step(model, data);

    // 5. Restore all arena prop DOFs so props NEVER droop or explode (Bug 4)
    this.restorePropJoints(qpos, qvel);

    // 6. Post-step depenetration + static wall separation (Layer 2)
    this.analyzeContactsAndClampDepenetration(model, data, 0);

    // 7. Layer 4 safety circuit breaker (NaN/Inf, speed clamps, bounded arena guard)
    this.enforceCircuitBreaker(mj, model, data);
  }

  private analyzeContactsAndClampDepenetration(
    model: MjModel,
    data: MjData,
    dtDecay: number,
  ): void {
    if (dtDecay > 0) {
      this.groundContactGraceTimer = Math.max(0, this.groundContactGraceTimer - dtDecay);
      this.wallGraceSeconds = Math.max(0, this.wallGraceSeconds - dtDecay);
    }
    this.wallNormals.length = 0;
    this.separation.x = 0;
    this.separation.y = 0;

    const ncon = data.ncon | 0;
    const geomBody = model.geom_bodyid;
    const qvel = data.qvel;

    for (let c = 0; c < ncon; c++) {
      const contact = data.contact.get(c);
      if (!contact) continue;
      let dist = 0;
      let g1 = -1;
      let g2 = -1;
      let f0 = 0;
      let f1 = 0;
      let f2 = 0;
      try {
        dist = contact.dist;
        g1 = contact.geom1;
        g2 = contact.geom2;
        const frame = contact.frame;
        f0 = frame[0] ?? 0;
        f1 = frame[1] ?? 0;
        f2 = frame[2] ?? 0;
      } finally {
        contact.delete();
      }

      const b1 = g1 >= 0 ? geomBody[g1] : 0;
      const b2 = g2 >= 0 ? geomBody[g2] : 0;

      const own1 = this.ownedBodyIds.has(b1);
      const own2 = this.ownedBodyIds.has(b2);
      if (own1 === own2) continue;

      // Normal points geom1 -> geom2; outward normal pushing ON robot:
      const sign = own2 ? 1 : -1;
      const nx = f0 * sign;
      const ny = f1 * sign;
      const nz = f2 * sign;

      if (nz > 0.52 && this.jumpLockoutTimer <= 0) {
        this.groundContactGraceTimer = 0.03;
      } else if (Math.abs(nz) < 0.35) {
        const horizLen = Math.hypot(nx, ny);
        if (horizLen > 1e-5) {
          const wnx = nx / horizLen;
          const wny = ny / horizLen;
          this.wallGraceSeconds = 0.035;
          this.wallNormals.push({ x: wnx, y: wny });
          const otherBody = own1 ? b2 : b1;
          if (otherBody === 0 && dist < -0.006) {
            const pen = -dist;
            if (pen * pen > this.separation.x * this.separation.x + this.separation.y * this.separation.y) {
              this.separation.x = wnx * pen;
              this.separation.y = wny * pen;
            }
          }
        }
      }

      if (dist < -0.005) {
        this.clampOutwardVelocityAlongNormal(qvel, nx, ny, nz, MAX_DEPENETRATION_SPEED_MPS);
      }
    }

    this.isGrounded = this.jumpLockoutTimer <= 0 && this.groundContactGraceTimer > 0;

    if (dtDecay === 0) {
      const sepLen = Math.hypot(this.separation.x, this.separation.y);
      if (sepLen > 0.002) {
        const nx = this.separation.x / sepLen;
        const ny = this.separation.y / sepLen;
        const push = Math.min(0.012, sepLen - 0.002);
        data.qpos[this.rootQposAdr + 0] += push * nx;
        data.qpos[this.rootQposAdr + 1] += push * ny;
        const inward = Math.min(
          0,
          qvel[this.rootDofAdr + 0] * nx + qvel[this.rootDofAdr + 1] * ny,
        );
        qvel[this.rootDofAdr + 0] -= inward * nx;
        qvel[this.rootDofAdr + 1] -= inward * ny;
      }
    }
  }

  private clampOutwardVelocityAlongNormal(
    qvel: Float64Array,
    nx: number,
    ny: number,
    nz: number,
    maxSpeed: number,
  ): void {
    const vx = qvel[this.rootDofAdr + 0];
    const vy = qvel[this.rootDofAdr + 1];
    const vz = qvel[this.rootDofAdr + 2];
    const vn = vx * nx + vy * ny + vz * nz;
    if (vn > maxSpeed) {
      const excess = vn - maxSpeed;
      qvel[this.rootDofAdr + 0] -= excess * nx;
      qvel[this.rootDofAdr + 1] -= excess * ny;
      qvel[this.rootDofAdr + 2] -= excess * nz;
    }
  }

  private applyDirectController(
    dt: number,
    req: WorkerStepRequest,
    jumpJustPressed: boolean,
    qpos: Float64Array,
    qvel: Float64Array,
    ctrl: Float64Array,
    xfrc: Float64Array,
    xmat: Float64Array,
  ): void {
    const manifest = this.activeManifest!;
    const cfg = manifest.directDrive;
    const kin = manifest.kinematics;
    const hasLegs = this.legs.length > 0;
    const followWheels = !kin.canStrafe;

    const jumpHeightM = Math.max(0, req.jumpHeightM ?? 0.45);
    if (this.jumpLockoutTimer > 0) this.jumpLockoutTimer = Math.max(0, this.jumpLockoutTimer - dt);
    if (jumpHeightM <= 0 || req.driveCutActive) this.jumpBufferTimer = 0;
    else if (jumpJustPressed && kin.canJump) this.jumpBufferTimer = 0.09;
    else if (this.jumpBufferTimer > 0) this.jumpBufferTimer = Math.max(0, this.jumpBufferTimer - dt);
    if (this.isGrounded) this.coyoteTimer = 0.08;
    else if (this.coyoteTimer > 0) this.coyoteTimer = Math.max(0, this.coyoteTimer - dt);

    const driveActive = !req.driveCutActive;
    const effectiveSpinRate = req.spinRateRadS ?? cfg.spinTopRateRadS;
    const effectiveMoveSpeed = req.maxSpeedMps ?? cfg.maxSpeedMps;
    const mu = clamp(req.wheelFriction ?? DEFAULT_WHEEL_FRICTION, 0.1, 3.0);

    const wasSpinning = this.isSpinning;
    const requestedDir: SpinDirection = !driveActive
      ? 0
      : req.spinDirection !== undefined
        ? req.spinDirection
        : req.spinTop
          ? 1
          : 0;
    this.isSpinning = effectiveSpinRate > 0 && requestedDir !== 0;
    this.spinDirection = this.isSpinning ? requestedDir : 0;

    let inFwd = driveActive ? clamp(req.moveForward, -1, 1) : 0;
    let inRight = driveActive ? clamp(req.moveRight, -1, 1) : 0;

    // Bug 6: !canStrafe robots steer under the sight rather than magically strafing sideways
    let targetYaw = req.gimbalWorldYawRad;
    if (followWheels && !this.isSpinning && Math.abs(inRight) > 0.01) {
      targetYaw -= Math.sign(inRight) * (Math.PI * 0.5);
      inFwd = Math.abs(inRight);
      inRight = 0;
    }

    const wishLen = Math.hypot(inFwd, inRight);
    const hasMove = effectiveMoveSpeed > 0 && wishLen > 0.01;

    const turn = this.isSpinning
      ? 0
      : this.followAim(qpos, qvel, targetYaw, hasMove && !wasSpinning, mu);

    // Compute fresh body-to-world 3x3 rotation matrix from post-FollowAim root quaternion [w, x, y, z]
    const qw = qpos[this.rootQposAdr + 3];
    const qx = qpos[this.rootQposAdr + 4];
    const qy = qpos[this.rootQposAdr + 5];
    const qz = qpos[this.rootQposAdr + 6];
    const qInv = 1 / Math.max(1e-9, Math.hypot(qw, qx, qy, qz));
    const nw = qw * qInv, nxq = qx * qInv, nyq = qy * qInv, nzq = qz * qInv;
    const xx = nxq * nxq, yy = nyq * nyq, zz = nzq * nzq;
    const xy = nxq * nyq, xz = nxq * nzq, yz = nyq * nzq;
    const wxq = nw * nxq, wyq = nw * nyq, wzq = nw * nzq;
    const rm0 = 1 - 2 * (yy + zz), rm1 = 2 * (xy - wzq), rm2 = 2 * (xz + wyq);
    const rm3 = 2 * (xy + wzq), rm4 = 1 - 2 * (xx + zz), rm5 = 2 * (yz - wxq);
    const rm6 = 2 * (xz - wyq), rm7 = 2 * (yz + wxq), rm8 = 1 - 2 * (xx + yy);
    void xmat;

    // Bug 1: Extract body-frame attitude directly from xmat (matches WheelLeg.cs:57-59)
    const yaw = Math.atan2(rm3, rm0);
    const pitchUp = Math.asin(clamp(rm6, -1.0, 1.0));
    const rollRight = Math.atan2(rm7, rm8);

    const moveRefYaw = followWheels && !this.isSpinning ? yaw : req.gimbalWorldYawRad;
    const fwdX = Math.cos(moveRefYaw);
    const fwdY = Math.sin(moveRefYaw);
    const normDenom = Math.max(1, wishLen);
    const wishX = (fwdX * inFwd + fwdY * inRight) / normDenom;
    const wishY = (fwdY * inFwd - fwdX * inRight) / normDenom;

    // Passive lateral tire constraint / transverse slip brake (WheelLeg.cs:64-78)
    if (!this.isSpinning && this.isGrounded && this.wallGraceSeconds <= 0 && (hasMove || followWheels)) {
      let axisX = fwdX;
      let axisY = fwdY;
      if (hasMove && !followWheels) {
        const norm = Math.hypot(wishX, wishY);
        if (norm > 1e-6) {
          axisX = wishX / norm;
          axisY = wishY / norm;
        }
      }
      const vx = qvel[this.rootDofAdr + 0];
      const vy = qvel[this.rootDofAdr + 1];
      const transverse = vy * axisX - vx * axisY;
      const brake = transverse * (1 - Math.exp((-mu * dt) / 0.004));
      qvel[this.rootDofAdr + 0] = vx + brake * axisY;
      qvel[this.rootDofAdr + 1] = vy - brake * axisX;
    }

    const curVx = qvel[this.rootDofAdr + 0];
    const curVy = qvel[this.rootDofAdr + 1];
    const curVz = qvel[this.rootDofAdr + 2];
    const wxB = qvel[this.rootDofAdr + 3];
    const wyB = qvel[this.rootDofAdr + 4];
    const wzB = qvel[this.rootDofAdr + 5];

    // Bug 2: Manifest-driven 5-bar wheel-leg suspension IK + gravity feedforward
    const liftN = hasLegs ? this.applySuspension(req.legStance ?? 'middle', qpos, qvel, ctrl, dt) : 0;

    // Bug 4: Tunnel clearance + DualYawFoldDriver + tilted-frame sight projection
    if (req.wantFold !== undefined) this.wantFold = req.wantFold;
    const inTunnel =
      this.foldBinding !== null &&
      (this.foldState.folded || this.wantFold) &&
      needsLowProfileTunnel(
        this.activeArenaId,
        qpos[this.rootQposAdr + 0],
        qpos[this.rootQposAdr + 1],
        qpos[this.rootQposAdr + 2],
      );
    const minPitch = (manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
    const maxPitch = (manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
    const targetPitchRad = inTunnel ? 0 : clamp(req.gimbalPitchRad, minPitch, maxPitch);

    const cosYaw = Math.cos(req.gimbalWorldYawRad);
    const sinYaw = Math.sin(req.gimbalWorldYawRad);
    const cosPitch = Math.cos(targetPitchRad);
    const sinPitch = Math.sin(targetPitchRad);
    const sightX = cosYaw * cosPitch;
    const sightY = sinYaw * cosPitch;
    const localX = rm0 * sightX + rm3 * sightY + rm6 * sinPitch;
    const localY = rm1 * sightX + rm4 * sightY + rm7 * sinPitch;
    const localZ = rm2 * sightX + rm5 * sightY + rm8 * sinPitch;
    const gimbalRelYawTarget = Math.atan2(localY, localX);
    const gimbalPitchMjTarget = -Math.asin(clamp(localZ, -1, 1));

    if (this.foldBinding) {
      const fb = this.foldBinding;
      this.foldState = stepDualYawFoldDriver(
        this.foldState,
        fb.geometry,
        this.wantFold || inTunnel,
        dt,
      );
      qpos[fb.smallYawQpos] = this.foldState.yawRad;
      qpos[fb.foldPitchQpos] = this.foldState.pitchRad;
      if (fb.followerQpos >= 0) {
        qpos[fb.followerQpos] = -this.foldState.pitchRad;
      }
      if (this.gimbalYawQposAdr >= 0) {
        const yaw1 = gimbalRelYawTarget + fb.geometry.yawStandingRad - this.foldState.yawRad;
        qpos[this.gimbalYawQposAdr] += ieeeRemainder(yaw1 - qpos[this.gimbalYawQposAdr], TWO_PI);
      }
      if (this.gimbalPitchQposAdr >= 0) {
        qpos[this.gimbalPitchQposAdr] = gimbalPitchMjTarget - this.foldState.pitchRad;
      }
      for (const dof of fb.foldDofs) qvel[dof] = 0;
      for (const actId of this.allRobotActIds) ctrl[actId] = 0;
    } else {
      if (this.gimbalYawQposAdr >= 0 && this.gimbalYawActId >= 0) {
        const yawError = ieeeRemainder(gimbalRelYawTarget - qpos[this.gimbalYawQposAdr], TWO_PI);
        if (!this.isSpinning && (turn !== 0 || Math.abs(wrapAngleRad(targetYaw - yaw)) < 0.001)) {
          qpos[this.gimbalYawQposAdr] += yawError;
          qvel[this.gimbalYawDofAdr] = 0;
          ctrl[this.gimbalYawActId] = 0;
        } else {
          ctrl[this.gimbalYawActId] = clamp(
            22 * yawError - 1.6 * (qvel[this.gimbalYawDofAdr] + wzB),
            -6,
            6,
          );
        }
      }
      if (this.gimbalPitchQposAdr >= 0 && this.gimbalPitchActId >= 0) {
        const pitchError = gimbalPitchMjTarget - qpos[this.gimbalPitchQposAdr];
        const curRelYaw = this.gimbalYawQposAdr >= 0 ? qpos[this.gimbalYawQposAdr] : 0;
        const sinRelYaw = Math.sin(curRelYaw);
        const cosRelYaw = Math.cos(curRelYaw);
        const pitchRate = qvel[this.gimbalPitchDofAdr] + wyB * cosRelYaw - wxB * sinRelYaw;
        ctrl[this.gimbalPitchActId] = clamp(24 * pitchError - 1.8 * pitchRate, -6, 6);
      }
    }

    // --- Bug 1 Fix: Body-frame upright roly-poly PD stabilizer + yaw servo ---
    const kpRp = 320.0;
    const kdRp = 36.0;
    const maxRpTorque = 210.0;
    let tauXBody = clamp(-kpRp * rollRight - kdRp * wxB, -maxRpTorque, maxRpTorque);
    let tauYBody = clamp(+kpRp * pitchUp - kdRp * wyB, -maxRpTorque, maxRpTorque);

    const targetWz = this.spinDirection * effectiveSpinRate;
    const spinAccel = req.spinAccelRadS2 ?? cfg.spinTopAccelRadS2;
    const maxYawTorque = this.yawInertiaKgM2 * spinAccel;
    let tauZBody = clamp(
      (this.yawInertiaKgM2 * (targetWz - wzB)) / 0.012,
      -maxYawTorque,
      maxYawTorque,
    );
    if (this.wallGraceSeconds > 0 && tauZBody * targetWz > 0) {
      tauZBody *= 0.12;
    }

    // Horizontal traction servo (WheelLeg.cs:155-226)
    const mass = this.totalMassKg;
    const speed = Math.hypot(curVx, curVy);
    let fxW = (mass * ((hasMove ? wishX * effectiveMoveSpeed : 0) - curVx)) / 0.012;
    let fyW = (mass * ((hasMove ? wishY * effectiveMoveSpeed : 0) - curVy)) / 0.012;

    for (const n of this.wallNormals) {
      const inward = Math.min(0, fxW * n.x + fyW * n.y);
      fxW -= inward * n.x;
      fyW -= inward * n.y;
    }

    const moveAccel = req.moveAccelMps2 ?? cfg.accelMps2;
    let rate = hasMove ? moveAccel : cfg.stopDecelMps2;
    const opposingSpeed = -(wishX * curVx + wishY * curVy);
    if (hasMove && opposingSpeed > 0) {
      rate = Math.min(cfg.reverseBrakeMps2, Math.max(moveAccel, opposingSpeed / dt));
    }
    if (!this.isGrounded) rate = hasMove ? cfg.airAccelMps2 : 0;

    const maxForce = mass * rate;
    const fMag = Math.hypot(fxW, fyW);
    const commandScale = Math.min(1, maxForce / Math.max(1e-6, fMag));
    fxW *= commandScale;
    fyW *= commandScale;

    const radius = Math.max(0.05, manifest.standingPose.collisionRadiusM * 0.78);
    const normalLoad = this.isGrounded ? mass * 9.81 : 0;
    const moveShare = (fxW * fxW + fyW * fyW) / Math.max(1e-6, maxForce * maxForce);
    const spinShare = (tauZBody * tauZBody) / Math.max(1e-6, maxYawTorque * maxYawTorque);
    const demand = Math.sqrt(Math.max(1e-6, moveShare + spinShare));
    const grip = this.isGrounded ? Math.min(1, mu / DEFAULT_WHEEL_FRICTION / demand) : 1;
    fxW *= grip;
    fyW *= grip;
    tauZBody *= grip;

    const slip = hasMove
      ? ((1 - grip) * Math.max(0, effectiveMoveSpeed - speed) * 0.15) / (mu + 0.15)
      : 0;
    const scrubTorque = normalLoad * radius * (0.012 + 0.012 * mu);
    const rollingCoeff = (this.hasRollerContacts ? 0 : 0.018) + 0.016 * mu;
    const rolling = this.isGrounded ? (normalLoad * rollingCoeff) / Math.max(0.12, speed) + 2.15 : 0;
    const scrub = scrubTorque / Math.max(0.4, Math.abs(wzB)) + 0.19;

    fxW = fxW - rolling * curVx;
    fyW = fyW - rolling * curVy;
    tauZBody = tauZBody - scrub * wzB;

    // Lever-arm compensation + rotate body-frame torque [tauXBody, tauYBody, tauZBody] into WORLD frame!
    const fxBody = rm0 * fxW + rm3 * fyW;
    const fyBody = rm1 * fxW + rm4 * fyW;
    tauYBody -= clamp(fxBody * 0.085, -55.0, 55.0);
    tauXBody += clamp(fyBody * 0.085, -55.0, 55.0);

    const tauXW = rm0 * tauXBody + rm1 * tauYBody + rm2 * tauZBody;
    const tauYW = rm3 * tauXBody + rm4 * tauYBody + rm5 * tauZBody;
    const tauZW = rm6 * tauXBody + rm7 * tauYBody + rm8 * tauZBody;

    // Dead-stop anti-skating damping when grounded & idle & slow
    if (this.isGrounded && !hasMove) {
      if (speed < 0.08 && Math.abs(pitchUp) < 0.12 && Math.abs(rollRight) < 0.12) {
        qvel[this.rootDofAdr + 0] *= 0.65;
        qvel[this.rootDofAdr + 1] *= 0.65;
      }
    }

    // Bug 2: Kinematic wheel velocity sync
    const treadX = curVx + wishX * slip;
    const treadY = curVy + wishY * slip;
    const bodyFwdVel = treadX * rm0 + treadY * rm3;
    const lateral = -treadX * rm3 + treadY * rm0;
    const wheelR = Math.max(0.03, manifest.standingPose.wheelRadiusM);
    for (const wheel of this.wheels) {
      qvel[wheel.dofAdr] = (bodyFwdVel * wheel.x + lateral * wheel.y + wzB * wheel.rotation) / wheelR;
      if (wheel.actId >= 0) ctrl[wheel.actId] = 0;
    }

    // Bug 6: Jump impulse (grounded/coyote + cooldown-gated)
    if (this.jumpBufferTimer > 0 && (this.isGrounded || this.coyoteTimer > 0) && kin.canJump) {
      const jumpVz = Math.sqrt(2 * 9.81 * clamp(jumpHeightM, 0.05, 1.2));
      qvel[this.rootDofAdr + 2] = Math.max(curVz, jumpVz);
      this.isGrounded = false;
      this.groundContactGraceTimer = 0;
      this.coyoteTimer = 0;
      this.jumpBufferTimer = 0;
      this.jumpLockoutTimer = 0.08;
    }

    if (this.baseBodyId >= 0) {
      const off = this.baseBodyId * 6;
      xfrc[off + 0] = fxW;
      xfrc[off + 1] = fyW;
      xfrc[off + 2] = this.isGrounded ? liftN : 0;
      xfrc[off + 3] = tauXW;
      xfrc[off + 4] = tauYW;
      xfrc[off + 5] = tauZW;
    }
  }

  /** 1:1 port of native `FollowAim` (`WheelLeg.cs:270-318`). */
  private followAim(
    qpos: Float64Array,
    qvel: Float64Array,
    targetYaw: number,
    redirect: boolean,
    mu: number,
  ): number {
    const mj = this.mujoco!;
    const model = this.model!;
    const data = this.data!;

    const qOff = this.rootQposAdr + 3;
    const w = qpos[qOff + 0];
    const x = qpos[qOff + 1];
    const y = qpos[qOff + 2];
    const z = qpos[qOff + 3];
    const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    let delta = ieeeRemainder(targetYaw - yaw, TWO_PI);
    qvel[this.rootDofAdr + 5] = 0;
    if (Math.abs(delta) < 1e-9) return 0;

    const rotateQuat = (angle: number) => {
      const s = Math.sin(0.5 * angle);
      const c = Math.cos(0.5 * angle);
      qpos[qOff + 0] = c * w - s * z;
      qpos[qOff + 1] = c * x - s * y;
      qpos[qOff + 2] = c * y + s * x;
      qpos[qOff + 3] = c * z + s * w;
    };

    if (Math.abs(delta) < 0.002) {
      rotateQuat(delta);
      mj.mj_fwdPosition(model, data);
    } else {
      const steps = this.playableBounds.isInfinite ? 1 : Math.ceil(Math.abs(delta) / 0.08);
      for (let i = 1; i <= steps; i++) {
        rotateQuat((delta * i) / steps);
        mj.mj_fwdPosition(model, data);
        if (!this.turnBlocked(model, data)) continue;
        delta = (delta * (i - 1)) / steps;
        rotateQuat(delta);
        mj.mj_fwdPosition(model, data);
        break;
      }
    }

    if (redirect && this.isGrounded && this.wallGraceSeconds <= 0) {
      const s = Math.sin(delta);
      const c = Math.cos(delta);
      const grip = Math.min(1, mu / DEFAULT_WHEEL_FRICTION);
      const vx = qvel[this.rootDofAdr + 0];
      const vy = qvel[this.rootDofAdr + 1];
      qvel[this.rootDofAdr + 0] = vx + grip * (c * vx - s * vy - vx);
      qvel[this.rootDofAdr + 1] = vy + grip * (s * vx + c * vy - vy);
    }
    return delta;
  }

  private turnBlocked(model: MjModel, data: MjData): boolean {
    const ncon = data.ncon | 0;
    const geomBody = model.geom_bodyid;
    for (let i = 0; i < ncon; i++) {
      const contact = data.contact.get(i);
      if (!contact || contact.dist >= -0.003) continue;
      const g1 = contact.geom1;
      const g2 = contact.geom2;
      const own1 = g1 >= 0 && this.ownedBodyIds.has(geomBody[g1]);
      const own2 = g2 >= 0 && this.ownedBodyIds.has(geomBody[g2]);
      if (own1 !== own2) return true;
    }
    return false;
  }

  /** 1:1 port of native `ApplySuspension` (`WheelLeg.cs:356-395`). */
  private applySuspension(
    stance: LegStance,
    qpos: Float64Array,
    qvel: Float64Array,
    ctrl: Float64Array,
    dt: number,
  ): number {
    const motion = this.activeManifest!.kinematics;
    const lowLen = motion.lowLengthM ?? 0.14;
    const midLen = motion.middleLengthM ?? 0.22;
    const highLen = motion.highLengthM ?? 0.33;
    const thigh = motion.thighLengthM ?? 0.21;
    const calf = motion.calfLengthM ?? 0.248;

    const previous = this.legLength;
    const previousRate = this.legDriveRateMps;
    const target = stance === 'high' ? highLen : stance === 'low' ? lowLen : midLen;

    const acceleration = 40.0;
    const dv = acceleration * dt;
    const remaining = target - previous;
    const brakeSpeed = Math.sqrt(2 * acceleration * Math.abs(remaining) + (dv * dv) / 4) - dv / 2;
    const desiredRate = Math.sign(remaining) * Math.min(1.18, Math.max(0, brakeSpeed));
    const rate = clamp(desiredRate, previousRate - dv, previousRate + dv);
    const length = clamp(previous + rate * dt, lowLen, highLen);
    this.legLength = length;
    this.legDriveRateMps = (length - previous) / dt;

    const hipAngleFn = (d: number) =>
      Math.acos(clamp((thigh * thigh + d * d - calf * calf) / (2 * thigh * d), -1, 1));
    const kneeAngleFn = (d: number) =>
      Math.acos(clamp((thigh * thigh + calf * calf - d * d) / (2 * thigh * calf), -1, 1));

    const hipAngle = hipAngleFn(length);
    const hip = hipAngle - hipAngleFn(lowLen);
    const kneeAngle = kneeAngleFn(length);
    const knee = kneeAngle - kneeAngleFn(lowLen);

    const lever = thigh * Math.sin(hipAngle);
    const unsprungMassKg = 1.4;
    const load = this.isGrounded ? 0.5 * (this.totalMassKg - unsprungMassKg) * 9.81 * lever : 0;
    const kneeRate = (kneeAngle - kneeAngleFn(previous)) / dt;
    const hipRate = (hipAngle - hipAngleFn(previous)) / dt;

    for (const leg of this.legs) {
      if (leg.kneeActId >= 0) {
        ctrl[leg.kneeActId] = clamp(
          220 * (knee - qpos[leg.kneeQposAdr]) + 14 * (kneeRate - qvel[leg.kneeDofAdr]) + load,
          -40,
          40,
        );
      }
      if (leg.hipActId >= 0) {
        ctrl[leg.hipActId] = clamp(
          180 * (hip - qpos[leg.hipQposAdr]) + 9 * (hipRate - qvel[leg.hipDofAdr]),
          -40,
          40,
        );
      }
    }

    return ((this.totalMassKg - unsprungMassKg) * (this.legDriveRateMps - previousRate)) / dt;
  }

  private captureSafeSnapshot(qpos: Float64Array): void {
    if (this.safeQposSnapshot.length !== this.robotQposIndices.length) {
      this.safeQposSnapshot = new Array<number>(this.robotQposIndices.length);
    }
    for (let i = 0; i < this.robotQposIndices.length; i++) {
      this.safeQposSnapshot[i] = qpos[this.robotQposIndices[i]];
    }
    this.hasSafeSnapshot = true;
  }

  private restoreSafeSnapshotZeroVel(qpos: Float64Array, qvel: Float64Array): void {
    for (let i = 0; i < this.robotQposIndices.length; i++) {
      qpos[this.robotQposIndices[i]] = this.safeQposSnapshot[i];
    }
    for (const idx of this.robotDofIndices) {
      qvel[idx] = 0;
    }
  }

  private enforceCircuitBreaker(mj: MainModule, model: MjModel, data: MjData): void {
    const qpos = data.qpos;
    const qvel = data.qvel;
    let bad = false;

    for (const idx of this.robotQposIndices) {
      if (!Number.isFinite(qpos[idx])) {
        bad = true;
        break;
      }
    }
    if (!bad) {
      for (const idx of this.robotDofIndices) {
        if (!Number.isFinite(qvel[idx])) {
          bad = true;
          break;
        }
      }
    }
    if (!bad) {
      const z = qpos[this.rootQposAdr + 2];
      if (z < -0.5 || z > 15.0) bad = true;
    }

    if (bad) {
      this.circuitBreakerTrips++;
      if (this.hasSafeSnapshot) {
        this.restoreSafeSnapshotZeroVel(qpos, qvel);
      }
      this.restorePropJoints(qpos, qvel);
      mj.mj_forward(model, data);
      return;
    }

    // Clamp linear speed <= 12 m/s
    const vx = qvel[this.rootDofAdr + 0];
    const vy = qvel[this.rootDofAdr + 1];
    const vz = qvel[this.rootDofAdr + 2];
    const vMag = Math.hypot(vx, vy, vz);
    if (vMag > MAX_LINEAR_SPEED_MPS) {
      const s = MAX_LINEAR_SPEED_MPS / vMag;
      qvel[this.rootDofAdr + 0] = vx * s;
      qvel[this.rootDofAdr + 1] = vy * s;
      qvel[this.rootDofAdr + 2] = vz * s;
    }

    // Clamp angular speed <= 30 rad/s
    const wx = qvel[this.rootDofAdr + 3];
    const wy = qvel[this.rootDofAdr + 4];
    const wz = qvel[this.rootDofAdr + 5];
    const wMag = Math.hypot(wx, wy, wz);
    if (wMag > MAX_ANGULAR_SPEED_RAD_S) {
      const s = MAX_ANGULAR_SPEED_RAD_S / wMag;
      qvel[this.rootDofAdr + 3] = wx * s;
      qvel[this.rootDofAdr + 4] = wy * s;
      qvel[this.rootDofAdr + 5] = wz * s;
    }

    // Hard playable boundary failsafe for bounded arenas (NEVER clamps lab_flat!)
    if (!this.playableBounds.isInfinite && this.activeManifest) {
      const r = this.activeManifest.standingPose.collisionRadiusM * 0.5;
      const minX = this.playableBounds.minX + r;
      const maxX = this.playableBounds.maxX - r;
      const minY = this.playableBounds.minY + r;
      const maxY = this.playableBounds.maxY - r;
      if (qpos[this.rootQposAdr + 0] < minX) {
        qpos[this.rootQposAdr + 0] = minX;
        qvel[this.rootDofAdr + 0] = Math.max(0, qvel[this.rootDofAdr + 0]);
      } else if (qpos[this.rootQposAdr + 0] > maxX) {
        qpos[this.rootQposAdr + 0] = maxX;
        qvel[this.rootDofAdr + 0] = Math.min(0, qvel[this.rootDofAdr + 0]);
      }
      if (qpos[this.rootQposAdr + 1] < minY) {
        qpos[this.rootQposAdr + 1] = minY;
        qvel[this.rootDofAdr + 1] = Math.max(0, qvel[this.rootDofAdr + 1]);
      } else if (qpos[this.rootQposAdr + 1] > maxY) {
        qpos[this.rootQposAdr + 1] = maxY;
        qvel[this.rootDofAdr + 1] = Math.min(0, qvel[this.rootDofAdr + 1]);
      }
    }

    mj.mj_kinematics(model, data);
  }

  private buildStateResponse(stepDurationMs: number): WorkerStateResponse {
    const data = this.data!;
    const qpos = data.qpos;
    const qvel = data.qvel;

    const joints: Record<string, number> = {};
    for (const jm of this.jointMappings) {
      joints[jm.name] = qpos[jm.qposAdr] ?? 0;
    }
    if (this.foldBinding && this.foldBinding.followerQpos >= 0) {
      joints[this.foldBinding.geometry.followerJoint] = qpos[this.foldBinding.followerQpos] ?? 0;
    }

    let pitchPivotWorld: Vec3Tuple | undefined;
    if (this.pitchBodyId >= 0 && data.xpos) {
      const pOff = this.pitchBodyId * 3;
      pitchPivotWorld = {
        x: data.xpos[pOff + 0] ?? 0,
        y: data.xpos[pOff + 1] ?? 0,
        z: data.xpos[pOff + 2] ?? 0,
      };
    }

    return {
      type: 'state',
      position: {
        x: qpos[this.rootQposAdr + 0] ?? 0,
        y: qpos[this.rootQposAdr + 1] ?? 0,
        z: qpos[this.rootQposAdr + 2] ?? 0,
      },
      orientation: mujocoQuatToTuple(qpos, this.rootQposAdr + 3),
      linearVelocity: {
        x: qvel[this.rootDofAdr + 0] ?? 0,
        y: qvel[this.rootDofAdr + 1] ?? 0,
        z: qvel[this.rootDofAdr + 2] ?? 0,
      },
      angularVelocity: {
        x: qvel[this.rootDofAdr + 3] ?? 0,
        y: qvel[this.rootDofAdr + 4] ?? 0,
        z: qvel[this.rootDofAdr + 5] ?? 0,
      },
      joints,
      isGrounded: this.isGrounded,
      isFolded: this.foldState.folded,
      legHeightM: this.legLength,
      pitchPivotWorld,
      stepDurationMs,
      simTimeSec: data.time,
      circuitBreakerTrips: this.circuitBreakerTrips,
    };
  }
}
