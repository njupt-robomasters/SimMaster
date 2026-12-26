import loadMujoco, { type MainModule, type MjData, type MjModel } from 'mujoco-js';
import type { ArenaId, Vec3Tuple } from '@/contracts';
import type { RobotManifest } from '../types';
import { clamp, DEG_TO_RAD, mujocoQuatToTuple, wrapAngleRad } from '../math3d';
import { getArenaPlayableBounds, type ArenaPlayableBounds } from '../referee/RuleSet2027';
import { ChassisEnergy2027, type ChassisEnergySnapshot } from '../referee/ChassisEnergy2027';
import {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_DEPENETRATION_SPEED_MPS,
  MAX_LINEAR_SPEED_MPS,
  MJ_OBJ_JOINT,
  MUJOCO_SUBSTEP_SEC,
  createEmptyModelBindings,
  createInitialContactGuardState,
  createInitialDirectControllerState,
  type ContactGuardState,
  type DirectControllerState,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
  type RobotModelBindings,
  type WorkerDisposeRequest,
  type WorkerLoadSceneRequest,
  type WorkerResetPoseRequest,
  type WorkerSceneLoadedResponse,
  type WorkerStateResponse,
  type WorkerStepRequest,
} from './mujocoWorkerTypes';
import {
  bindRobotModelMetadata,
  composeCombinedSceneXml,
  removeDirRecursive,
  restorePropJoints,
  updatePropTargets,
  writeSceneToMemfs,
} from './mujocoSceneComposer';
import {
  analyzeContactsAndClampDepenetration,
  captureSafeSnapshot,
  enforceCircuitBreaker,
  queryGroundZ,
} from './mujocoContactGuard';
import { applyDirectController, stepDualYawFoldDriver } from './mujocoDirectController';
import {
  extractArenaColliderFromMujoco,
  packDynamicPropTransforms,
  type SerializedArenaColliderSnapshot,
} from './ArenaBallisticsCollider';

export {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_DEPENETRATION_SPEED_MPS,
  MAX_LINEAR_SPEED_MPS,
  MUJOCO_SUBSTEP_SEC,
  composeCombinedSceneXml,
  stepDualYawFoldDriver,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
  type WorkerDisposeRequest,
  type WorkerLoadSceneRequest,
  type WorkerResetPoseRequest,
  type WorkerSceneLoadedResponse,
  type WorkerStateResponse,
  type WorkerStepRequest,
};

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

  private bindings: RobotModelBindings = createEmptyModelBindings();
  private guard: ContactGuardState = createInitialContactGuardState();
  private controller: DirectControllerState = createInitialDirectControllerState();
  private energy: ChassisEnergy2027 = new ChassisEnergy2027();
  private dynamicPropGeomIds: number[] = [];
  private lastDynamicPropTransforms: Float32Array | null = null;

  async ensureLoaded(): Promise<MainModule> {
    if (this.mujoco) return this.mujoco;
    const mod = await loadMujoco();
    this.mujoco = mod;
    if (!this.fsMounted) {
      try {
        if (!mod.FS.analyzePath('/working', false).exists) mod.FS.mkdir('/working');
        mod.FS.mount(mod.MEMFS, { root: '.' }, '/working');
      } catch {
        // MEMFS already mounted in this module instance
      }
      this.fsMounted = true;
    }
    return mod;
  }

  get isLoaded(): boolean {
    return Boolean(this.mujoco && this.model && this.data && this.activeManifest);
  }

  get propJointCount(): number {
    return this.bindings.propJoints.length;
  }

  getCircuitBreakerTrips(): number {
    return this.guard.circuitBreakerTrips;
  }

  getEnergySnapshot(): ChassisEnergySnapshot {
    return this.energy.snapshot;
  }

  /** Diagnostic accessor for headless stability verification tests. */
  getPropJointStates(): Array<{ name: string; qpos: number; target: number; qvel: number }> {
    if (!this.data) return [];
    const { qpos, qvel } = this.data;
    return this.bindings.propJoints.map((p) => ({
      name: p.name,
      qpos: qpos[p.qposAdr] ?? 0,
      target: p.target,
      qvel: qvel[p.dofAdr] ?? 0,
    }));
  }

  /** Diagnostic readback verifying all non-robot arena prop DOFs remain pinned with zero droop/velocity. */
  public getPropJointDriftStats(): { count: number; maxPosDrift: number; maxAbsVel: number } {
    const data = this.data;
    if (!data) return { count: this.bindings.propJoints.length, maxPosDrift: 0, maxAbsVel: 0 };
    let maxPosDrift = 0;
    let maxAbsVel = 0;
    for (const pj of this.bindings.propJoints) {
      const posDrift = Math.abs((data.qpos[pj.qposAdr] ?? 0) - pj.target);
      const absVel = Math.abs(data.qvel[pj.dofAdr] ?? 0);
      if (posDrift > maxPosDrift) maxPosDrift = posDrift;
      if (absVel > maxAbsVel) maxAbsVel = absVel;
    }
    return { count: this.bindings.propJoints.length, maxPosDrift, maxAbsVel };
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
    this.bindings = createEmptyModelBindings();
    this.dynamicPropGeomIds = [];
    this.lastDynamicPropTransforms = null;
    this.energy.reset();
    this.guard.safeQposSnapshot = [];
    this.guard.hasSafeSnapshot = false;
  }

  private loadQueue: Promise<void> = Promise.resolve();

  loadScene(req: WorkerLoadSceneRequest): Promise<WorkerSceneLoadedResponse> {
    let resolveResp!: (resp: WorkerSceneLoadedResponse) => void;
    const out = new Promise<WorkerSceneLoadedResponse>((resolve) => {
      resolveResp = resolve;
    });
    // Serialize concurrent load-scene requests so overlapping reloads never corrupt WASM heap/MEMFS
    this.loadQueue = this.loadQueue
      .catch(() => {})
      .then(async () => {
        const resp = await this.loadSceneSerial(req);
        resolveResp(resp);
      });
    return out;
  }

  private async loadSceneSerial(req: WorkerLoadSceneRequest): Promise<WorkerSceneLoadedResponse> {
    try {
      const mj = await this.ensureLoaded();
      this.dispose();

      // Unique MEMFS directory per load isolates collision STLs when switching robot models
      const sceneDir = `/working/scene_${req.requestId}`;
      this.activeSceneDir = sceneDir;
      const sceneXmlPath = writeSceneToMemfs(mj.FS, req, sceneDir);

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
      this.guard = createInitialContactGuardState();
      this.controller = createInitialDirectControllerState();
      this.energy = new ChassisEnergy2027();
      this.bindings = bindRobotModelMetadata(mj, loadedModel, req.robotManifest);

      restorePropJoints(this.bindings.propJoints, loadedData.qpos, loadedData.qvel);
      mj.mj_forward(loadedModel, loadedData);

      const groundZ = queryGroundZ(
        mj,
        loadedModel,
        loadedData,
        this.bindings.baseBodyId,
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
      captureSafeSnapshot(loadedData.qpos, this.bindings, this.guard);

      const propJointBodyIds = new Set<number>();
      for (let j = 0; j < loadedModel.njnt; j++) {
        const jBody = loadedModel.jnt_bodyid[j];
        if (!this.bindings.ownedBodyIds.has(jBody)) {
          propJointBodyIds.add(jBody);
        }
      }
      const extracted = extractArenaColliderFromMujoco(
        mj,
        loadedModel,
        loadedData,
        this.activeArenaId,
        this.bindings.ownedBodyIds,
        propJointBodyIds,
      );
      this.dynamicPropGeomIds = extracted.dynamicPropGeomIds;
      this.lastDynamicPropTransforms =
        this.dynamicPropGeomIds.length > 0
          ? packDynamicPropTransforms(loadedData, this.dynamicPropGeomIds)
          : null;

      return {
        type: 'scene-loaded',
        requestId: req.requestId,
        ok: true,
        mujocoVersion: typeof mj.mj_versionString === 'function' ? mj.mj_versionString() : 'wasm',
        arenaCollider: extracted.snapshot,
      };
    } catch (err) {
      const mjAny = this.mujoco as (MainModule & { getExceptionMessage?: (e: unknown) => [string, string] | string }) | null;
      let errMsg: string;
      if (err instanceof Error) {
        errMsg = err.message;
      } else if (typeof err === 'number' && typeof mjAny?.getExceptionMessage === 'function') {
        try {
          const decoded = mjAny.getExceptionMessage(err);
          errMsg = Array.isArray(decoded) ? decoded.join(': ') : String(decoded);
        } catch {
          errMsg = `WASM exception (${err})`;
        }
      } else {
        errMsg = String(err);
      }
      this.dispose();
      return {
        type: 'scene-loaded',
        requestId: req.requestId,
        ok: false,
        error: errMsg,
      };
    }
  }

  setPose(req: WorkerResetPoseRequest): void {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return;
    const groundZ = queryGroundZ(
      this.mujoco,
      this.model,
      this.data,
      this.bindings.baseBodyId,
      req.position.x,
      req.position.y,
      Math.max(req.position.z + 0.75, 1.2),
    );
    const baseHeight = this.activeManifest.standingPose.baseHeightM;
    const targetZ =
      groundZ !== null ? Math.max(req.position.z, groundZ + baseHeight + 0.002) : req.position.z;

    this.applyPoseAndSeedJoints(
      this.mujoco,
      this.model,
      this.data,
      { x: req.position.x, y: req.position.y, z: targetZ },
      req.yawRad,
      req.gimbalPitchRad ?? 0,
      req.gimbalWorldYawRad,
    );
    this.energy.reset();
    restorePropJoints(this.bindings.propJoints, this.data.qpos, this.data.qvel);
    this.mujoco.mj_forward(this.model, this.data);
    captureSafeSnapshot(this.data.qpos, this.bindings, this.guard);
  }

  step(req: WorkerStepRequest): WorkerStateResponse | null {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return null;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const rawDt = Number.isFinite(req.dtSec) ? req.dtSec : 0;
    const clampedDt = clamp(rawDt, 0, 0.1);
    if (clampedDt <= 0) return this.buildStateResponse(0);

    if (req.props) {
      updatePropTargets(this.bindings.propJoints, req.props);
    }

    const substeps = Math.max(1, Math.min(40, Math.round(clampedDt / MUJOCO_SUBSTEP_SEC)));
    const stepDt = clampedDt / substeps;
    const opt = this.model.opt;
    if (opt) {
      opt.timestep = stepDt;
      opt.delete?.();
    }

    const jumpEdge = Boolean(req.jumpJustPressed) || (req.jump && !this.controller.prevJumpHeld);
    this.controller.prevJumpHeld = req.jump;

    let trippedInStep = false;
    for (let s = 0; s < substeps; s++) {
      this.stepSingleSubstep(stepDt, req, s === 0 && jumpEdge);
      if (this.energy.snapshot.trippedNow) trippedInStep = true;
    }

    const durationMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return this.buildStateResponse(durationMs, trippedInStep);
  }

  getCurrentState(): WorkerStateResponse | null {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return null;
    return this.buildStateResponse(0);
  }

  /**
   * Direct MuJoCo `mj_ray` query matching Native `MujocoArenaPhysicsWorld.Scene.cs:126-133`
   * (`projectileQuery: true`: groups 0,1,3,4 enabled; driving hulls 2,5 excluded; shooter excluded).
   * Used for automated headless 1:1 parity tests against `ArenaBallisticsCollider`.
   */
  castAuthoritativeProjectileRay(
    origin: Vec3Tuple,
    direction: Vec3Tuple,
  ): { hit: boolean; distance: number; geomId: number } {
    if (!this.mujoco || !this.model || !this.data || typeof this.mujoco.mj_ray !== 'function') {
      return { hit: false, distance: -1, geomId: -1 };
    }
    const len = Math.hypot(direction.x, direction.y, direction.z);
    if (len < 1e-8) return { hit: false, distance: -1, geomId: -1 };
    const dx = direction.x / len;
    const dy = direction.y / len;
    const dz = direction.z / len;
    const geomIdOut = new Int32Array(1);
    const geomGroup = [1, 1, 0, 1, 1, 0];
    let ox = origin.x;
    let oy = origin.y;
    let oz = origin.z;
    let totalDist = 0;

    for (let attempt = 0; attempt < 8; attempt++) {
      geomIdOut[0] = -1;
      const dist = this.mujoco.mj_ray(
        this.model,
        this.data,
        [ox, oy, oz],
        [dx, dy, dz],
        geomGroup,
        1,
        this.bindings.baseBodyId,
        geomIdOut,
      );
      if (!Number.isFinite(dist) || dist < 0) {
        return { hit: false, distance: -1, geomId: -1 };
      }
      totalDist += dist;
      const gid = geomIdOut[0];
      if (gid >= 0 && this.bindings.ownedBodyIds.has(this.model.geom_bodyid[gid])) {
        totalDist += 0.002;
        ox = origin.x + dx * totalDist;
        oy = origin.y + dy * totalDist;
        oz = origin.z + dz * totalDist;
        continue;
      }
      return { hit: true, distance: totalDist, geomId: gid };
    }
    return { hit: false, distance: -1, geomId: -1 };
  }

  /** Extracts current arena + prop collider snapshot directly from the live MuJoCo model. */
  extractArenaColliderSnapshot(): SerializedArenaColliderSnapshot | null {
    if (!this.mujoco || !this.model || !this.data) return null;
    const propJointBodyIds = new Set<number>();
    for (let j = 0; j < this.model.njnt; j++) {
      const jBody = this.model.jnt_bodyid[j];
      if (!this.bindings.ownedBodyIds.has(jBody)) {
        propJointBodyIds.add(jBody);
      }
    }
    return extractArenaColliderFromMujoco(
      this.mujoco,
      this.model,
      this.data,
      this.activeArenaId,
      this.bindings.ownedBodyIds,
      propJointBodyIds,
    ).snapshot;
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
    const manifest = this.activeManifest;
    if (!manifest) return;
    const { qpos, qvel, ctrl, xfrc_applied: xfrc } = data;
    const b = this.bindings;

    for (const idx of b.robotQposIndices) qpos[idx] = 0;
    for (const idx of b.robotDofIndices) qvel[idx] = 0;
    for (const actId of b.allRobotActIds) ctrl[actId] = 0;
    if (b.baseBodyId >= 0) {
      const off = b.baseBodyId * 6;
      for (let k = 0; k < 6; k++) xfrc[off + k] = 0;
    }

    const cleanYaw = wrapAngleRad(yawRad);
    const half = cleanYaw * 0.5;
    qpos[b.rootQposAdr + 0] = pos.x;
    qpos[b.rootQposAdr + 1] = pos.y;
    qpos[b.rootQposAdr + 2] = pos.z;
    qpos[b.rootQposAdr + 3] = Math.cos(half);
    qpos[b.rootQposAdr + 4] = 0;
    qpos[b.rootQposAdr + 5] = 0;
    qpos[b.rootQposAdr + 6] = Math.sin(half);

    for (const [jName, angle] of Object.entries(manifest.standingPose.jointAnglesRad ?? {})) {
      const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, jName);
      if (jId >= 0 && Number.isFinite(angle)) {
        qpos[model.jnt_qposadr[jId]] = angle;
      }
    }

    this.controller.legLength = manifest.kinematics.lowLengthM ?? 0.14;
    this.controller.legDriveRateMps = 0;
    this.controller.wantFold = false;
    this.controller.isSpinning = false;
    this.controller.spinDirection = 0;
    this.controller.followYawRateRadS = 0;
    this.controller.coyoteTimer = 0.08;
    this.controller.jumpBufferTimer = 0;
    this.controller.prevJumpHeld = false;

    this.guard.isGrounded = true;
    this.guard.groundContactGraceTimer = 0.04;
    this.guard.jumpLockoutTimer = 0;
    this.guard.wallGraceSeconds = 0;

    const minPitch = (manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
    const maxPitch = (manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
    const clampedPitch = clamp(pitchRad, minPitch, maxPitch);

    if (b.foldBinding) {
      const g = b.foldBinding.geometry;
      this.controller.foldState = {
        yawRad: g.yawStandingRad,
        pitchRad: g.pitchStandingRad,
        folded: false,
      };
      qpos[b.foldBinding.smallYawQpos] = g.yawStandingRad;
      qpos[b.foldBinding.foldPitchQpos] = g.pitchStandingRad;
      if (b.foldBinding.followerQpos >= 0) qpos[b.foldBinding.followerQpos] = -g.pitchStandingRad;
      if (b.gimbalPitchQposAdr >= 0) {
        qpos[b.gimbalPitchQposAdr] = -clampedPitch - g.pitchStandingRad;
      }
    } else {
      this.controller.foldState = { yawRad: 0, pitchRad: 0, folded: false };
      if (b.gimbalPitchQposAdr >= 0) qpos[b.gimbalPitchQposAdr] = -clampedPitch;
    }

    if (b.gimbalYawQposAdr >= 0 && gimbalWorldYawRad !== undefined) {
      qpos[b.gimbalYawQposAdr] = wrapAngleRad(gimbalWorldYawRad - cleanYaw);
    }

    mj.mj_forward(model, data);
  }

  private stepSingleSubstep(dt: number, req: WorkerStepRequest, jumpJustPressed: boolean): void {
    const mj = this.mujoco!;
    const model = this.model!;
    const data = this.data!;
    const prevSimTimeSec = Number.isFinite(data.time) ? data.time : 0;

    captureSafeSnapshot(data.qpos, this.bindings, this.guard);
    analyzeContactsAndClampDepenetration(model, data, this.bindings, this.guard, dt);
    applyDirectController(
      {
        mj,
        model,
        data,
        manifest: this.activeManifest!,
        arenaId: this.activeArenaId,
        playableBounds: this.playableBounds,
        bindings: this.bindings,
        guard: this.guard,
        state: this.controller,
        energy: this.energy,
      },
      dt,
      req,
      jumpJustPressed,
    );
    mj.mj_step(model, data);
    restorePropJoints(this.bindings.propJoints, data.qpos, data.qvel);
    analyzeContactsAndClampDepenetration(model, data, this.bindings, this.guard, 0);
    enforceCircuitBreaker(
      mj,
      model,
      data,
      this.bindings,
      this.guard,
      this.playableBounds,
      this.activeManifest,
      {
        prevSimTimeSec,
        controller: this.controller,
        energy: this.energy,
      },
    );
  }

  private buildStateResponse(
    stepDurationMs: number,
    overpowerTripped = false,
  ): WorkerStateResponse {
    const data = this.data!;
    const { qpos, qvel } = data;
    const b = this.bindings;
    this.energy.sanitize();
    const energySnap = this.energy.snapshot;

    const joints: Record<string, number> = {};
    for (const jm of b.jointMappings) {
      joints[jm.name] = qpos[jm.qposAdr] ?? 0;
    }
    if (b.foldBinding && b.foldBinding.followerQpos >= 0) {
      joints[b.foldBinding.geometry.followerJoint] = qpos[b.foldBinding.followerQpos] ?? 0;
    }

    let pitchPivotWorld: Vec3Tuple | undefined;
    if (b.pitchBodyId >= 0 && data.xpos) {
      const pOff = b.pitchBodyId * 3;
      pitchPivotWorld = {
        x: data.xpos[pOff + 0] ?? 0,
        y: data.xpos[pOff + 1] ?? 0,
        z: data.xpos[pOff + 2] ?? 0,
      };
    }

    let dynamicPropTransforms: Float32Array | undefined;
    if (this.dynamicPropGeomIds.length > 0) {
      const current = packDynamicPropTransforms(data, this.dynamicPropGeomIds);
      const prev = this.lastDynamicPropTransforms;
      let changed = !prev || prev.length !== current.length;
      if (!changed && prev) {
        for (let i = 0; i < current.length; i++) {
          if (Math.abs(current[i] - prev[i]) > 1e-5) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        this.lastDynamicPropTransforms = new Float32Array(current);
        dynamicPropTransforms = current;
      }
    }

    return {
      type: 'state',
      position: {
        x: qpos[b.rootQposAdr + 0] ?? 0,
        y: qpos[b.rootQposAdr + 1] ?? 0,
        z: qpos[b.rootQposAdr + 2] ?? 0,
      },
      orientation: mujocoQuatToTuple(qpos, b.rootQposAdr + 3),
      linearVelocity: {
        x: qvel[b.rootDofAdr + 0] ?? 0,
        y: qvel[b.rootDofAdr + 1] ?? 0,
        z: qvel[b.rootDofAdr + 2] ?? 0,
      },
      angularVelocity: {
        x: qvel[b.rootDofAdr + 3] ?? 0,
        y: qvel[b.rootDofAdr + 4] ?? 0,
        z: qvel[b.rootDofAdr + 5] ?? 0,
      },
      joints,
      isGrounded: this.guard.isGrounded,
      isFolded: this.controller.foldState.folded,
      legHeightM: this.controller.legLength,
      pitchPivotWorld,
      dynamicPropTransforms,
      chassisPowerWatts: energySnap.powerW,
      bufferEnergyJ: energySnap.bufferJ,
      superCapEnergyJ: energySnap.capacitorJ,
      superCapCapacityJ: energySnap.capacityJ,
      superCapEnergyRatio: energySnap.capacitorRatio,
      chassisCutSeconds: energySnap.cutSeconds,
      superCapEnabled: energySnap.capacitorEnabled,
      powerLimitEnabled: energySnap.limitEnabled,
      powerLimitW: energySnap.limitW,
      overpowerTripped,
      stepDurationMs,
      simTimeSec: data.time,
      circuitBreakerTrips: this.guard.circuitBreakerTrips,
    };
  }
}
