import loadMujoco, { type MainModule, type MjData, type MjModel } from 'mujoco-js';
import type { ArenaId, Vec3Tuple } from '@/contracts';
import { extractPropKinematics } from './PropColliderKinematics';
import { sampleCollisionDebug, type CollisionDebugRequest } from './collisionDebug';
import type { RobotManifest } from '../types';
import { clamp } from '../math3d';
import { getArenaPlayableBounds, type ArenaPlayableBounds } from '../referee/RuleSet2027';
import { ChassisEnergy2027, type ChassisEnergySnapshot } from '../referee/ChassisEnergy2027';
import {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_DEPENETRATION_SPEED_MPS,
  MAX_LINEAR_SPEED_MPS,
  MUJOCO_MAX_FRAME_DT_SEC,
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
  type WorkerObstaclePush,
  type WorkerResetPoseRequest,
  type WorkerRobotObstacle,
  type WorkerSceneLoadedResponse,
  type WorkerStateResponse,
  type WorkerStepRequest,
} from './mujocoWorkerTypes';
import { composeCombinedSceneXml, removeDirRecursive, writeSceneToMemfs } from './mujocoSceneComposer';
import { MujocoMeshCache } from './mujocoMeshCache';
import { bindRobotModelMetadata } from './mujocoModelBindings';
import { restorePropJoints, updatePropTargets } from './mujocoPropJoints';
import { sameObstacle, syncRemoteRobotProxies } from './mujocoRobotProxies';
import { queryGroundZ, resolveOverlapsSmoothly } from './mujocoContactGuard';
import { captureSafeSnapshot } from './mujocoCircuitBreaker';
import {
  buildControllerCreateContext,
  type DirectControllerContext,
} from './mujocoDirectController';
import { DirectControllerRuntime } from './controllerRuntime';
import { stepDirectFrame } from './mujocoDirectStep';
import { applyPoseAndSeedJoints, MujocoStatePublisher } from './mujocoRobotState';
import { castProjectileRay, extractBoundArenaCollider } from './mujocoArenaSnapshot';
import type { SerializedArenaColliderSnapshot } from './arenaGeometry';

export {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_DEPENETRATION_SPEED_MPS,
  MAX_LINEAR_SPEED_MPS,
  MUJOCO_SUBSTEP_SEC,
  composeCombinedSceneXml,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
  type WorkerDisposeRequest,
  type WorkerLoadSceneRequest,
  type WorkerObstaclePush,
  type WorkerResetPoseRequest,
  type WorkerRobotObstacle,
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
  private readonly meshCache = new MujocoMeshCache();
  private model: MjModel | null = null;
  private data: MjData | null = null;
  private projectionData: MjData | null = null;
  private activeManifest: RobotManifest | null = null;
  private activeArenaId: ArenaId = 'lab_flat';
  private playableBounds: ArenaPlayableBounds = getArenaPlayableBounds('lab_flat');
  private activeSceneDir: string | null = null;

  private bindings: RobotModelBindings = createEmptyModelBindings();
  private guard: ContactGuardState = createInitialContactGuardState();
  private controller: DirectControllerState = createInitialDirectControllerState();
  private readonly controllerRuntime = new DirectControllerRuntime();
  private energy: ChassisEnergy2027 = new ChassisEnergy2027();
  private readonly publisher = new MujocoStatePublisher();
  private activeRemoteObstacleCount = 0;
  private lastObstacles: WorkerRobotObstacle[] | null = null;

  async ensureLoaded(): Promise<MainModule> {
    if (this.mujoco) return this.mujoco;
    const mod = await loadMujoco();
    if (!mod.FS.analyzePath('/working', false).exists) {
      mod.FS.mkdir('/working');
      mod.FS.mount(mod.MEMFS, { root: '.' }, '/working');
    }
    this.mujoco = mod;
    return mod;
  }

  get isLoaded(): boolean {
    return Boolean(this.mujoco && this.model && this.data && this.activeManifest);
  }

  get propJointCount(): number {
    return this.bindings.propJoints.length;
  }

  getActiveRemoteObstacleCount(): number {
    return this.activeRemoteObstacleCount;
  }

  /** Synchronizes active other-robot cylinder obstacles directly into the live MuJoCo mocap pool. */
  syncRemoteObstacles(obstacles: readonly WorkerRobotObstacle[]): number {
    if (!this.mujoco || !this.model || !this.data) return 0;
    this.activeRemoteObstacleCount = syncRemoteRobotProxies(
      this.model,
      this.data,
      this.bindings,
      obstacles,
    );
    this.mujoco.mj_fwdPosition(this.model, this.data);
    this.guard.hasValidContacts = false;
    // Also support in-process callers reusing and mutating request objects.
    this.lastObstacles = obstacles.map(o => ({ ...o, position: { ...o.position }, orientation: { ...o.orientation } }));
    return this.activeRemoteObstacleCount;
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
    this.controllerRuntime.dispose();
    for (const handle of [this.projectionData, this.data, this.model]) {
      try {
        handle?.delete();
      } catch { /* intentionally ignored: a failed load may leave a partially initialized Embind handle */ }
    }
    if (this.mujoco && this.activeSceneDir) {
      removeDirRecursive(this.mujoco.FS, this.activeSceneDir);
    }
    this.activeSceneDir = null;
    this.data = null;
    this.projectionData = null;
    this.model = null;
    this.activeManifest = null;
    this.bindings = createEmptyModelBindings();
    this.publisher.clear();
    this.lastObstacles = null;
    this.activeRemoteObstacleCount = 0;
    this.energy.reset();
    this.guard.safeQposSnapshot = [];
    this.guard.hasSafeSnapshot = false;
    this.guard.hasValidContacts = false;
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
      // Release handles and MEMFS files through their original module first.
      this.dispose();
      const { sceneDir, replaceModule } = this.meshCache.reserve(req.collisionMeshes);
      if (replaceModule) this.mujoco = null;
      const mj = await this.ensureLoaded();
      this.activeSceneDir = sceneDir;
      const sceneXmlPath = writeSceneToMemfs(mj.FS, req, sceneDir);

      const loadedModel = mj.MjModel.loadFromXML(sceneXmlPath);
      if (!loadedModel) {
        throw new Error('MjModel.loadFromXML returned null.');
      }
      this.model = loadedModel;
      const loadedData = new mj.MjData(loadedModel);

      this.data = loadedData;
      this.projectionData = new mj.MjData(loadedModel);
      this.activeManifest = req.robotManifest;
      this.activeArenaId = (req.arenaId as ArenaId) || 'lab_flat';
      this.playableBounds = getArenaPlayableBounds(this.activeArenaId);
      this.guard = createInitialContactGuardState();
      this.controller = createInitialDirectControllerState();
      this.energy = new ChassisEnergy2027();
      this.bindings = bindRobotModelMetadata(mj, loadedModel, req.robotManifest);

      // Compile & instantiate the sandboxed direct-control script before initial pose seeding
      // so declared guarded joints, passive tendons, and housing contacts are configured up front.
      const createCtx = buildControllerCreateContext(mj, loadedModel, req.robotManifest, this.bindings);
      this.controllerRuntime.load(req.controllerSource, req.sharedControllers, createCtx);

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

      applyPoseAndSeedJoints(
        this.controllerContext(mj, loadedModel, loadedData, req.robotManifest),
        { x: req.spawnPosition.x, y: req.spawnPosition.y, z: spawnZ },
        req.spawnYawRad,
        0,
      );
      this.activeRemoteObstacleCount = syncRemoteRobotProxies(
        loadedModel,
        loadedData,
        this.bindings,
        req.remoteObstacles ?? [],
      );
      if (this.activeRemoteObstacleCount > 0) {
        resolveOverlapsSmoothly(
          mj,
          loadedModel,
          loadedData,
          this.bindings,
          this.playableBounds,
          this.activeManifest,
        );
      }
      mj.mj_forward(loadedModel, loadedData);
      this.guard.hasValidContacts = false;
      captureSafeSnapshot(loadedData.qpos, this.bindings, this.guard);

      const extracted = extractBoundArenaCollider(mj, loadedModel, loadedData, this.activeArenaId, this.bindings);
      extracted.snapshot.propKinematics = extractPropKinematics(
        loadedModel, loadedData, this.bindings.propJoints, extracted.dynamicPropGeomIds,
      );
      this.publisher.initialize(loadedData, extracted.dynamicPropGeomIds);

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

    applyPoseAndSeedJoints(
      this.controllerContext(this.mujoco, this.model, this.data, this.activeManifest),
      { x: req.position.x, y: req.position.y, z: targetZ },
      req.yawRad,
      req.gimbalPitchRad ?? 0,
      req.gimbalWorldYawRad,
    );
    this.energy.reset();
    this.lastObstacles = null;
    if (req.remoteObstacles !== undefined) {
      this.activeRemoteObstacleCount = syncRemoteRobotProxies(
        this.model,
        this.data,
        this.bindings,
        req.remoteObstacles,
      );
    }
    restorePropJoints(this.bindings.propJoints, this.data.qpos, this.data.qvel);
    if (this.activeRemoteObstacleCount > 0) {
      resolveOverlapsSmoothly(
        this.mujoco,
        this.model,
        this.data,
        this.bindings,
        this.playableBounds,
        this.activeManifest,
      );
    }
    this.mujoco.mj_forward(this.model, this.data);
    this.guard.hasValidContacts = false;
    captureSafeSnapshot(this.data.qpos, this.bindings, this.guard);
    // The local collider may have been driven by HIL while this worker was asleep.
    this.publisher.invalidateTransforms();
  }

  private controllerContext(
    mj: MainModule,
    model: MjModel,
    data: MjData,
    manifest: RobotManifest,
  ): DirectControllerContext {
    return {
      mj,
      model,
      data,
      projectionData: this.projectionData!,
      manifest,
      arenaId: this.activeArenaId,
      playableBounds: this.playableBounds,
      bindings: this.bindings,
      guard: this.guard,
      state: this.controller,
      energy: this.energy,
      runtime: this.controllerRuntime,
    };
  }

  step(req: WorkerStepRequest): WorkerStateResponse | null {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return null;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const rawDt = Number.isFinite(req.dtSec) ? req.dtSec : 0;
    const clampedDt = clamp(rawDt, 0, MUJOCO_MAX_FRAME_DT_SEC);
    const ctx = this.controllerContext(this.mujoco, this.model, this.data, this.activeManifest);
    if (clampedDt <= 0) return this.publisher.buildStateResponse(ctx, 0);

    if (req.props && updatePropTargets(this.bindings.propJoints, req.props)) {
      this.publisher.markPropsDirty();
    }
    const previous = this.lastObstacles;
    const obstacles = req.remoteObstacles;
    if (obstacles && (!previous || previous.length !== obstacles.length ||
        obstacles.some((o, i) => !sameObstacle(o, previous[i])))) {
      this.syncRemoteObstacles(obstacles);
    }
    const trips = this.guard.circuitBreakerTrips;

    const { trippedInStep, pushedObstacles } = stepDirectFrame(ctx, req, clampedDt);
    const durationMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    // MuJoCo can reset all mocap poses during a numerical recovery.
    if (this.guard.circuitBreakerTrips !== trips) this.lastObstacles = null;
    return this.publisher.buildStateResponse(ctx, durationMs, trippedInStep, pushedObstacles);
  }

  getCurrentState(): WorkerStateResponse | null {
    if (!this.mujoco || !this.model || !this.data || !this.activeManifest) return null;
    const ctx = this.controllerContext(this.mujoco, this.model, this.data, this.activeManifest);
    return this.publisher.buildStateResponse(ctx, 0);
  }

  collisionDebug(request: CollisionDebugRequest) {
    if (!this.mujoco || !this.model || !this.data || !this.projectionData) return;
    return sampleCollisionDebug(this.mujoco, this.model, this.data, this.projectionData, this.bindings, request);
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
    return castProjectileRay(this.mujoco, this.model, this.data, this.bindings, origin, direction);
  }

  /** Extracts current arena + prop collider snapshot directly from the live MuJoCo model. */
  extractArenaColliderSnapshot(): SerializedArenaColliderSnapshot | null {
    if (!this.mujoco || !this.model || !this.data) return null;
    return extractBoundArenaCollider(this.mujoco, this.model, this.data, this.activeArenaId, this.bindings).snapshot;
  }
}
