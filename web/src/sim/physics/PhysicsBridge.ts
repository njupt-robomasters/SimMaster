import type {
  ArenaId,
  DirectControlInput,
  ExtendedDirectControlInput,
  McuHilPosePayload,
  RenderPropState,
  SimPerformanceStats,
  Vec3Tuple,
} from '@/contracts';
import { bytesToHex, sha256Sync } from '@/identity/cryptoPrimitives';
import type { LoadedRobotZipPackage } from '../RobotZipLoader';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from '../types';
import { DEFAULT_ROBOT_PARAMETERS } from '../types';
import { quatFromAxisAngle, yawFromQuat } from '../math3d';
import { assetManager } from '@/assets';
import { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import {
  getDefaultSpawnPose,
  KinematicFallbackWorld,
  sampleArenaFloorZ,
  type RemoteRobotMotionTarget,
  type RobotSpawnPose,
} from './KinematicFallbackWorld';
import type {
  MujocoWorkerOutbound,
  WorkerLoadSceneRequest,
  WorkerObstaclePush,
  WorkerResetPoseRequest,
  WorkerRobotObstacle,
  WorkerStateResponse,
  WorkerStepRequest,
} from './mujoco.worker';
import {
  ArenaBallisticsCollider,
  registerArenaBallisticsCollider,
  unregisterArenaBallisticsCollider,
  type SerializedArenaColliderSnapshot,
} from './ArenaBallisticsCollider';
import { parseArenaColliderSnapshotFromXml } from './ArenaColliderXmlParser';

/**
 * Module-level cache of parsed / MuJoCo-extracted arena ballistics collider snapshots.
 * Avoids re-running 1,178 QuickHulls on the main thread when reloading or re-entering
 * the same arena (e.g. switching robot profiles or restarting a match).
 */
const cachedArenaColliderSnapshots = new Map<ArenaId, SerializedArenaColliderSnapshot>();

export type PhysicsErrorCode =
  | 'WORKER_UNAVAILABLE'
  | 'WORKER_INIT_FAILED'
  | 'WORKER_RUNTIME_ERROR'
  | 'ASSET_FETCH_FAILED'
  | 'WASM_SCENE_LOAD_FAILED';

export interface PhysicsErrorInfo {
  code: PhysicsErrorCode;
  reason: string;
  userMessage: string;
  arenaId?: ArenaId;
  timestampMs: number;
}

export function formatPhysicsLoadErrorMessage(reason: string): string {
  const clean = reason.trim() || '未知错误';
  return `物理引擎 (MuJoCo WASM) 加载失败：${clean}，请刷新或清空缓存后重试`;
}

export type PhysicsAssetUrlResolver = (relPath: string) => Promise<string>;

export interface PhysicsBridgeOptions {
  assetBaseUrl?: string;
  /** Optional IndexedDB / custom asset URL resolver for offline PWA XML & STL loading. */
  assetUrlResolver?: PhysicsAssetUrlResolver;
  enableWasmWorker?: boolean;
  /**
   * Explicitly authorizes `KinematicFallbackWorld` to step the local robot.
   * Defaults to `true` ONLY when `enableWasmWorker === false` (headless unit tests).
   * In production (`enableWasmWorker !== false`), defaults to `false` so WASM failures
   * are NEVER silently masked by fake kinematics.
   */
  allowKinematicFallback?: boolean;
  /** Optional Worker factory override for deterministic unit testing. */
  workerFactory?: () => Worker;
  /** Optional fetch implementation override for deterministic unit testing. */
  fetchImpl?: typeof fetch;
  /** Invoked whenever MuJoCo WASM initialization, asset fetch, scene compilation, or execution fails. */
  onPhysicsError?: (error: PhysicsErrorInfo) => void;
  onUnfoldBlocked?: () => void;
}

type CustomPhysicsAssets = Pick<LoadedRobotZipPackage, 'robotXml' | 'collisionMeshes'>;

// A same-ID import can replace collision geometry or motor bindings without changing MJCF text.
// Keep a content snapshot rather than retaining a second copy of all the collision buffers.
function physicsRobotKey(manifest: RobotManifest, custom?: CustomPhysicsAssets): string {
  const meshes = custom?.collisionMeshes.map(mesh => [mesh.relativePath, bytesToHex(sha256Sync(mesh.bytes))]);
  return JSON.stringify([manifest, custom?.robotXml, meshes]);
}

export interface PhysicsStepOutput {
  localOverpowerTripped: boolean;
  measuredStepMs: number;
  engineBackend: SimPerformanceStats['engineBackend'];
  physicsError: PhysicsErrorInfo | null;
}

export type ExternalLocalPose = Pick<McuHilPosePayload,
  'robotId' | 'profileId' | 'arenaId' | 'position' | 'orientation' | 'joints' |
  'linearVelocity' | 'angularVelocity' | 'gimbalYawRad' | 'gimbalPitchRad' | 'isGrounded'>;

export interface LocalChassisEnergySnapshot {
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  capacitorRatio: number;
  cutSeconds: number;
  capacitorEnabled: boolean;
  limitEnabled: boolean;
  limitW: number;
}

/**
 * Authoritative MuJoCo WASM Physics Bridge:
 * - Production mode (`enableWasmWorker: true`, `allowKinematicFallback: false`) NEVER silently
 *   falls back to `KinematicFallbackWorld` if `mujoco-js` WASM fails to initialize or crashes;
 *   every failure surfaces explicitly via `onPhysicsError` and `getPhysicsError()`.
 * - Headless logic unit tests (`enableWasmWorker: false` or explicit `allowKinematicFallback: true`)
 *   continue to step smoothly using `KinematicFallbackWorld`.
 * - One local pose source per frame. HIL owns the chassis while connected, WASM owns direct drive.
 */
export class PhysicsBridge {
  private readonly fallback = new KinematicFallbackWorld();
  private readonly assetBaseUrl: string;
  private assetUrlResolver?: PhysicsAssetUrlResolver;
  private readonly enableWasmWorker: boolean;
  private readonly allowKinematicFallback: boolean;
  private readonly workerFactory?: () => Worker;
  private readonly fetchImpl?: typeof fetch;
  private readonly onPhysicsError?: (error: PhysicsErrorInfo) => void;
  private readonly onUnfoldBlocked?: () => void;

  private worker: Worker | null = null;
  private wasmReady = false;
  private wasmLoading = false;
  private workerBusy = false;
  private pendingWorkerDtSec = 0;
  private pendingWorkerJumpEdge = false;
  private lastWorkerStepMs = 0;
  private latestWorkerState: WorkerStateResponse | null = null;
  private externalLocalPose: ExternalLocalPose | null = null;
  private externalDriveActive = false;
  private externalEnergy: LocalChassisEnergySnapshot | null = null;
  private pendingWorkerOverpowerTripped = false;
  private pendingWorkerPushedObstacles: WorkerObstaclePush[] = [];
  private lastAuthoritativeRemoteIds = new Set<number>();
  private latestProps: RenderPropState | undefined;
  private parameters: RobotParameters = { ...DEFAULT_ROBOT_PARAMETERS };
  private localRobotId = 0;
  private localManifest: RobotManifest | null = null;
  private readonly pendingSpawnPoses = new Map<number, RobotSpawnPose>();
  private localPowerLimitW = 80;
  private localExternalCutSeconds = 0;
  private localDrivePowered = true;
  private localGimbalPowered = true;
  private lastPowerLimitEnabled = true;
  private requestCounter = 0;
  private activeLoadRequestId = 0;
  private activeArenaId: ArenaId | undefined;
  private loadedArenaId: ArenaId | null = null;
  private loadedRobotKey: string | null = null;
  private discardInFlightState = false;
  private lastError: PhysicsErrorInfo | null = null;
  private pendingUpgradePromise: Promise<void> | null = null;
  private arenaCollider: ArenaBallisticsCollider | null = null;

  constructor(options: PhysicsBridgeOptions = {}) {
    this.assetBaseUrl = (options.assetBaseUrl ?? './assets').replace(/\/+$/, '');
    this.assetUrlResolver = options.assetUrlResolver;
    this.enableWasmWorker = options.enableWasmWorker ?? true;
    this.allowKinematicFallback = options.allowKinematicFallback ?? !this.enableWasmWorker;
    this.workerFactory = options.workerFactory;
    this.fetchImpl = options.fetchImpl;
    this.onPhysicsError = options.onPhysicsError;
    this.onUnfoldBlocked = options.onUnfoldBlocked;
  }

  setAssetUrlResolver(resolver?: PhysicsAssetUrlResolver): void {
    this.assetUrlResolver = resolver;
  }

  get engineBackend(): SimPerformanceStats['engineBackend'] {
    if (this.externalDriveActive) return 'local-dotnet-mujoco';
    if (this.wasmReady) return 'mujoco-wasm';
    if (this.allowKinematicFallback) return 'fallback-kinematic';
    return 'mujoco-wasm';
  }

  isWasmReady(): boolean {
    return this.wasmReady;
  }

  isWasmLoading(): boolean {
    return this.wasmLoading;
  }

  /**
   * Returns true when the active physics world (live WASM worker, in-flight WASM compilation,
   * or headless fallback) already matches the requested arena + robot profile without error,
   * allowing seat changes to reuse the compiled scene via `activateLocalRobot()` with zero reload.
   */
  matchesLoadedScene(
    arenaId: ArenaId,
    manifest: RobotManifest,
    custom?: CustomPhysicsAssets,
  ): boolean {
    if (this.lastError !== null || this.loadedArenaId !== arenaId) return false;
    if (this.loadedRobotKey !== physicsRobotKey(manifest, custom)) return false;
    if (this.enableWasmWorker) {
      return this.worker !== null && (this.wasmReady || this.wasmLoading);
    }
    return true;
  }

  getPhysicsError(): PhysicsErrorInfo | null {
    return this.lastError;
  }

  async waitForPendingLoad(): Promise<void> {
    if (this.pendingUpgradePromise) {
      await this.pendingUpgradePromise;
    }
  }

  getFallbackWorld(): KinematicFallbackWorld {
    return this.fallback;
  }

  /** Synchronizes alive/on-field collidable robot IDs across both fallback and MuJoCo WASM worlds. */
  setCollidableRobotIds(ids: ReadonlySet<number> | null): void {
    this.fallback.setCollidableRobotIds(ids);
  }

  /** Returns the manifest-derived cylinder obstacle descriptor for a robot (or null if absent/dead). */
  buildRobotObstacle(robotId: number, pushable = false): WorkerRobotObstacle | null {
    return this.fallback.getRobotObstacleDescriptor(robotId, pushable);
  }

  getArenaCollider(): ArenaBallisticsCollider | null {
    return this.arenaCollider;
  }

  setArenaCollider(collider: ArenaBallisticsCollider | null): void {
    if (this.activeArenaId && this.arenaCollider && this.arenaCollider !== collider) {
      unregisterArenaBallisticsCollider(this.activeArenaId, this.arenaCollider);
    }
    this.arenaCollider = collider;
    if (this.externalDriveActive) collider?.setExternalProps(this.latestProps);
    if (this.activeArenaId && collider && collider.geomCount > 0) {
      registerArenaBallisticsCollider(this.activeArenaId, collider);
    }
  }

  getLatestPitchPivotWorld(): Vec3Tuple | undefined {
    return this.latestWorkerState?.pitchPivotWorld;
  }

  setExternalLocalPose(pose: ExternalLocalPose | null, enabled = pose !== null): void {
    this.externalLocalPose = pose;
    if (enabled === this.externalDriveActive) return;
    this.externalDriveActive = enabled;
    this.arenaCollider?.setExternalProps(enabled ? this.latestProps : undefined);
    if (!enabled) this.externalEnergy = null;
    this.latestWorkerState = null;
    this.pendingWorkerDtSec = 0;
    this.pendingWorkerJumpEdge = false;
    this.pendingWorkerOverpowerTripped = false;
    this.pendingWorkerPushedObstacles = [];
    this.discardInFlightState = this.workerBusy;
    const previous = !enabled && this.enableWasmWorker ? this.fallback.getRobotState(this.localRobotId) : null;
    if (previous) {
      // Hand direct control back at the final HIL pose, even while the scene is compiling.
      const resume = {
        position: previous.position, yawRad: yawFromQuat(previous.orientation),
        gimbalWorldYawRad: previous.gimbalWorldYawRad, gimbalPitchRad: previous.gimbalPitchRad,
      };
      if (this.wasmReady) this.postWorkerSpawnPose(resume);
      else this.pendingSpawnPoses.set(previous.robotId, resume);
    }
  }

  setPropsState(props: RenderPropState): void {
    this.latestProps = props;
    if (this.externalDriveActive) this.arenaCollider?.setExternalProps(props);
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    this.parameters = { ...this.parameters, ...params };
    this.lastPowerLimitEnabled = !this.parameters.chassisUnlimitedPower;
    this.fallback.setRobotParameters(params);
  }

  setChassisPowerLimit(
    robotId: number,
    limitW: number,
    cutSeconds = 0,
    drivePowered?: boolean,
    gimbalPowered?: boolean,
  ): void {
    const safeLimitW = Number.isFinite(limitW) ? Math.max(1, limitW) : 80;
    const safeCutSec = Number.isFinite(cutSeconds) ? Math.max(0, cutSeconds) : 0;
    this.fallback.setChassisPowerLimit(robotId, safeLimitW, safeCutSec, drivePowered, gimbalPowered);
    if (robotId === this.localRobotId || this.localRobotId === 0) {
      this.localPowerLimitW = safeLimitW;
      this.localExternalCutSeconds = safeCutSec;
      if (drivePowered !== undefined) {
        this.localDrivePowered = drivePowered;
      }
      if (gimbalPowered !== undefined) {
        this.localGimbalPowered = gimbalPowered;
      }
    }
  }

  setExternalEnergy(energy: LocalChassisEnergySnapshot | null): boolean {
    const last = this.externalEnergy;
    if (last === energy || (last && energy && last.powerW === energy.powerW && last.bufferJ === energy.bufferJ &&
        last.capacitorJ === energy.capacitorJ && last.capacityJ === energy.capacityJ &&
        last.capacitorRatio === energy.capacitorRatio && last.cutSeconds === energy.cutSeconds &&
        last.capacitorEnabled === energy.capacitorEnabled && last.limitEnabled === energy.limitEnabled &&
        last.limitW === energy.limitW)) return false;
    this.externalEnergy = energy ? { ...energy } : null;
    return true;
  }

  getLocalEnergyTelemetry(robotId: number): LocalChassisEnergySnapshot | null {
    if (this.externalDriveActive && robotId === this.localRobotId) {
      return this.externalEnergy ? { ...this.externalEnergy } : null;
    }
    const finiteOr = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
    if (this.wasmReady && this.latestWorkerState && robotId === this.localRobotId) {
      const ws = this.latestWorkerState;
      const limitEnabled = !this.parameters.chassisUnlimitedPower && this.lastPowerLimitEnabled;
      const capacityJ = Math.max(0, finiteOr(ws.superCapCapacityJ, ChassisEnergy2027.IDEAL_CAP_CAPACITY_J));
      const capacitorJ = Math.max(0, Math.min(capacityJ, finiteOr(ws.superCapEnergyJ, capacityJ)));
      const capacitorRatio =
        capacityJ > 0
          ? Math.max(0, Math.min(1, finiteOr(ws.superCapEnergyRatio, capacitorJ / capacityJ)))
          : 1;
      const limitW =
        Number.isFinite(ws.powerLimitW) && ws.powerLimitW > 0
          ? ws.powerLimitW
          : this.localPowerLimitW;
      return {
        powerW: Math.max(0, finiteOr(ws.chassisPowerWatts, 0)),
        bufferJ: Math.max(
          0,
          Math.min(
            ChassisEnergy2027.BUFFER_CAPACITY_J,
            finiteOr(ws.bufferEnergyJ, ChassisEnergy2027.BUFFER_CAPACITY_J),
          ),
        ),
        capacitorJ,
        capacityJ,
        capacitorRatio,
        cutSeconds: Math.max(this.localExternalCutSeconds, Math.max(0, finiteOr(ws.chassisCutSeconds, 0))),
        capacitorEnabled: this.parameters.superCapEnabled,
        limitEnabled,
        limitW: Math.max(1, finiteOr(limitW, 80)),
      };
    }
    const state = this.fallback.getRobotState(robotId);
    if (!state) return null;
    const capacityJ = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
    const capacitorRatio = Math.max(0, Math.min(1, finiteOr(state.superCapEnergyRatio, 1)));
    return {
      powerW: Math.max(0, finiteOr(state.chassisPowerWatts, 0)),
      bufferJ: Math.max(
        0,
        Math.min(
          ChassisEnergy2027.BUFFER_CAPACITY_J,
          finiteOr(state.bufferEnergyJ, ChassisEnergy2027.BUFFER_CAPACITY_J),
        ),
      ),
      capacitorJ: capacitorRatio * capacityJ,
      capacityJ,
      capacitorRatio,
      cutSeconds: Math.max(this.localExternalCutSeconds, Math.max(0, finiteOr(state.chassisCutSeconds, 0))),
      capacitorEnabled: this.parameters.superCapEnabled,
      limitEnabled: this.lastPowerLimitEnabled && !this.parameters.chassisUnlimitedPower,
      limitW: Math.max(1, finiteOr(this.localPowerLimitW, 80)),
    };
  }

  uprightRobot(robotId: number): void {
    this.fallback.uprightRobot(robotId);
    const s = this.fallback.getRobotState(robotId);
    if (s && this.wasmReady && this.worker && robotId === this.localRobotId) {
      const msg: WorkerResetPoseRequest = {
        type: 'set-pose',
        position: s.position,
        yawRad: yawFromQuat(s.orientation),
        gimbalWorldYawRad: s.gimbalWorldYawRad,
        gimbalPitchRad: s.gimbalPitchRad,
        remoteObstacles: this.fallback.getAllActiveObstacles(
          robotId,
          this.lastAuthoritativeRemoteIds,
        ),
      };
      this.pendingWorkerPushedObstacles = [];
      this.discardInFlightState = this.workerBusy;
      this.worker.postMessage(msg);
      this.latestWorkerState = null;
    }
  }

  setAssignedSpawnPose(robotId: number, pose: RobotSpawnPose): void {
    this.fallback.setAssignedSpawnPose(robotId, pose);
  }

  returnToSpawn(robotId: number, customSpawn?: RobotSpawnPose): void {
    this.fallback.returnToSpawn(robotId, customSpawn);
    const s = this.fallback.getRobotState(robotId);
    if (!s) return;
    const targetPose: RobotSpawnPose = {
      position: { ...s.position },
      yawRad: yawFromQuat(s.orientation),
    };
    if (this.wasmReady && this.worker && robotId === this.localRobotId) {
      this.pendingSpawnPoses.delete(robotId);
      this.postWorkerSpawnPose(targetPose);
    } else if (!this.wasmReady) {
      this.pendingSpawnPoses.set(robotId, targetPose);
    }
  }

  setGimbalAngles(robotId: number, worldYawRad: number, pitchRad: number): void {
    this.fallback.setGimbalAngles(robotId, worldYawRad, pitchRad);
  }

  /**
   * Places a robot at an explicit spawn pose (e.g. custom `StartingFormations`) and preserves
   * it across an in-flight async WASM worker upgrade so default spawns never overwrite it.
   */
  placeRobotAtSpawn(robotId: number, pose: RobotSpawnPose): void {
    const floorZ = this.activeArenaId
      ? sampleArenaFloorZ(this.activeArenaId, pose.position.x, pose.position.y)
      : 0;
    const baseHeight = this.localManifest?.standingPose.baseHeightM ?? 0.2;
    const worldZ = pose.position.z > 0 ? pose.position.z : floorZ + baseHeight;
    const recordedPose: RobotSpawnPose = {
      position: { x: pose.position.x, y: pose.position.y, z: worldZ },
      yawRad: pose.yawRad,
    };

    if (this.fallback.hasRobot(robotId)) {
      this.fallback.setAssignedSpawnPose(robotId, recordedPose);
      this.fallback.setRobotPoseDirect(
        robotId,
        recordedPose.position,
        quatFromAxisAngle({ x: 0, y: 0, z: 1 }, recordedPose.yawRad),
        undefined,
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { resetJoints: true, isGrounded: true },
      );
      this.fallback.setGimbalAngles(robotId, recordedPose.yawRad, 0);
    }

    if (robotId === this.localRobotId && this.wasmReady && this.worker) {
      this.pendingSpawnPoses.delete(robotId);
      this.postWorkerSpawnPose(recordedPose);
    } else {
      this.pendingSpawnPoses.set(robotId, recordedPose);
    }
  }

  spawnRobot(robotId: number, manifest: RobotManifest, spawn?: RobotSpawnPose): void {
    if (robotId === this.localRobotId) {
      this.localManifest = manifest;
    }
    this.fallback.spawnRobot(robotId, manifest, spawn);
    if (!spawn) return;
    const s = this.fallback.getRobotState(robotId);
    const recordedPose: RobotSpawnPose = {
      position: s ? { ...s.position } : { ...spawn.position },
      yawRad: spawn.yawRad,
      ...(spawn.gimbalWorldYawRad !== undefined
        ? { gimbalWorldYawRad: spawn.gimbalWorldYawRad }
        : s
          ? { gimbalWorldYawRad: s.gimbalWorldYawRad }
          : {}),
      ...(spawn.gimbalPitchRad !== undefined
        ? { gimbalPitchRad: spawn.gimbalPitchRad }
        : s
          ? { gimbalPitchRad: s.gimbalPitchRad }
          : {}),
    };
    if (robotId === this.localRobotId && this.wasmReady && this.worker) {
      this.pendingSpawnPoses.delete(robotId);
      this.postWorkerSpawnPose(recordedPose);
    } else {
      this.pendingSpawnPoses.set(robotId, recordedPose);
    }
  }

  /**
   * Activates or switches the local robot seat on an already-loaded arena + profile scene
   * without tearing down or recompiling the MuJoCo WASM world.
   */
  activateLocalRobot(
    robotId: number,
    manifest: RobotManifest,
    spawn: RobotSpawnPose,
  ): void {
    if (this.localRobotId > 0 && this.localRobotId !== robotId) {
      this.pendingSpawnPoses.delete(this.localRobotId);
    }
    this.localRobotId = robotId;
    this.externalLocalPose = null;
    this.externalDriveActive = false;
    this.arenaCollider?.setExternalProps(undefined);
    this.externalEnergy = null;
    this.localManifest = manifest;
    this.localPowerLimitW = manifest.directDrive.powerLimit?.maxPowerW ?? 80;
    this.localExternalCutSeconds = 0;
    this.localDrivePowered = true;
    this.localGimbalPowered = true;
    this.lastPowerLimitEnabled = !this.parameters.chassisUnlimitedPower;
    this.pendingWorkerDtSec = 0;
    this.pendingWorkerJumpEdge = false;
    this.pendingWorkerOverpowerTripped = false;
    this.pendingWorkerPushedObstacles = [];
    this.latestWorkerState = null;

    this.spawnRobot(robotId, manifest, spawn);
  }

  private postWorkerSpawnPose(pose: RobotSpawnPose): void {
    if (!this.worker) return;
    const msg: WorkerResetPoseRequest = {
      type: 'set-pose',
      position: { ...pose.position },
      yawRad: pose.yawRad,
      gimbalWorldYawRad: pose.gimbalWorldYawRad ?? pose.yawRad,
      gimbalPitchRad: pose.gimbalPitchRad ?? 0,
      remoteObstacles: this.fallback.getAllActiveObstacles(
        this.localRobotId,
        this.lastAuthoritativeRemoteIds,
      ),
    };
    this.pendingWorkerDtSec = 0;
    this.pendingWorkerJumpEdge = false;
    this.pendingWorkerOverpowerTripped = false;
    this.pendingWorkerPushedObstacles = [];
    this.discardInFlightState = this.workerBusy;
    this.worker.postMessage(msg);
    this.latestWorkerState = null;
  }

  async loadArena(
    arenaId: ArenaId,
    localRobotId: number,
    localManifest: RobotManifest,
    additionalRobots: Array<{ robotId: number; manifest: RobotManifest }> = [],
    customPhysicsAssets?: CustomPhysicsAssets,
  ): Promise<void> {
    if (this.activeArenaId && this.arenaCollider) {
      unregisterArenaBallisticsCollider(this.activeArenaId, this.arenaCollider);
    }
    this.arenaCollider = null;
    this.activeArenaId = arenaId;
    this.latestProps = undefined;
    this.externalLocalPose = null;
    this.externalDriveActive = false;
    this.externalEnergy = null;
    this.loadedArenaId = arenaId;
    this.loadedRobotKey = physicsRobotKey(localManifest, customPhysicsAssets);
    this.discardInFlightState = false;
    this.localRobotId = localRobotId;
    this.localManifest = localManifest;
    this.pendingSpawnPoses.clear();
    this.localPowerLimitW = localManifest.directDrive.powerLimit?.maxPowerW ?? 80;
    this.localExternalCutSeconds = 0;
    this.localDrivePowered = true;
    this.localGimbalPowered = true;
    this.lastPowerLimitEnabled = !this.parameters.chassisUnlimitedPower;
    this.wasmReady = false;
    this.wasmLoading = false;
    this.workerBusy = false;
    this.pendingWorkerDtSec = 0;
    this.pendingWorkerJumpEdge = false;
    this.latestWorkerState = null;
    this.pendingWorkerOverpowerTripped = false;
    this.pendingWorkerPushedObstacles = [];
    this.lastAuthoritativeRemoteIds.clear();
    this.lastError = null;
    this.pendingUpgradePromise = null;
    // Claim monotonic load epoch synchronously BEFORE any async fetch so superseded loads can never
    // race, overwrite activeLoadRequestId, or surface stale compilation errors.
    const loadEpoch = ++this.requestCounter;
    this.activeLoadRequestId = loadEpoch;

    // Seed static spawn poses for rendering/camera orientation before WASM scene finishes loading
    this.fallback.setArena(arenaId);
    this.fallback.spawnRobot(localRobotId, localManifest);
    for (const r of additionalRobots) {
      if (r.robotId !== localRobotId) {
        this.fallback.spawnRobot(r.robotId, r.manifest);
      }
    }

    if (!this.enableWasmWorker) {
      return;
    }

    // Reuse cached arena collider snapshot immediately if already parsed/extracted for this arena.
    const cachedSnapshot = cachedArenaColliderSnapshots.get(arenaId);
    if (cachedSnapshot && cachedSnapshot.geoms.length > 0) {
      this.setArenaCollider(ArenaBallisticsCollider.fromSnapshot(cachedSnapshot));
    }

    const hasWorker = Boolean(this.workerFactory) || typeof Worker !== 'undefined';
    if (!hasWorker) {
      this.reportPhysicsError('WORKER_UNAVAILABLE', '当前浏览器环境不支持 Web Worker', arenaId);
      return;
    }

    const activeFetch = this.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
    if (!activeFetch) {
      this.reportPhysicsError('ASSET_FETCH_FAILED', '当前运行环境不支持 fetch 加载物理资产', arenaId);
      return;
    }

    this.wasmLoading = true;
    const upgradePromise = this.tryUpgradeToMujocoWorker(
      loadEpoch,
      arenaId,
      localRobotId,
      localManifest,
      activeFetch,
      customPhysicsAssets,
    );
    this.pendingUpgradePromise = upgradePromise;
    void upgradePromise;
  }

  step(
    localRobotId: number,
    localDtSec: number,
    worldDtSec: number,
    input: DirectControlInput,
    powerLimitEnabled: boolean,
    tripEnabled: boolean,
    remoteMotion?: readonly RemoteRobotMotionTarget[],
  ): PhysicsStepOutput {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const ext = input as ExtendedDirectControlInput;
    let localOverpowerTripped = false;
    if (localRobotId > 0) this.localRobotId = localRobotId;
    const effectivePowerLimitEnabled =
      powerLimitEnabled && !this.parameters.chassisUnlimitedPower;
    this.lastPowerLimitEnabled = effectivePowerLimitEnabled;
    const authoritativeRemoteIds = new Set<number>();
    if (remoteMotion) {
      for (const r of remoteMotion) authoritativeRemoteIds.add(r.robotId);
    }
    this.lastAuthoritativeRemoteIds = authoritativeRemoteIds;

    const external = this.externalLocalPose;
    if (this.externalDriveActive) {
      if (external && external.robotId === localRobotId) {
        this.fallback.setGimbalAngles(localRobotId, external.gimbalYawRad, external.gimbalPitchRad);
        this.fallback.setRobotPoseDirect(
          localRobotId, external.position, external.orientation, external.joints,
          external.linearVelocity, external.angularVelocity, { isGrounded: external.isGrounded },
        );
      }
      this.fallback.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);
    } else if (this.wasmReady && this.worker) {
      // 1. Apply latest authoritative WASM pose/velocities/joints cleanly
      if (this.latestWorkerState) {
        const ws = this.latestWorkerState;
        if (
          Number.isFinite(ws.position.x) &&
          Number.isFinite(ws.position.y) &&
          Number.isFinite(ws.position.z) &&
          ws.position.z > -1.0 &&
          ws.position.z < 15.0
        ) {
          this.fallback.setRobotPoseDirect(
            localRobotId,
            ws.position,
            ws.orientation,
            ws.joints,
            ws.linearVelocity,
            ws.angularVelocity,
            {
              isGrounded: ws.isGrounded,
              isFolded: ws.isFolded,
              legHeightM: ws.legHeightM,
            },
          );
        }
      }

      // 2. Apply any contact pushes from WASM onto locally simulated standing robots before stepping them
      if (this.pendingWorkerPushedObstacles.length > 0) {
        const pushes = this.pendingWorkerPushedObstacles;
        this.pendingWorkerPushedObstacles = [];
        this.fallback.applyObstaclePushes(pushes, worldDtSec, authoritativeRemoteIds);
      }

      // 3. Update local gimbal aim & stance ONLY (localDtSec=0 skips fake fallback energy!)
      this.fallback.applyLocalGimbalOnly(
        localRobotId,
        0,
        input,
        effectivePowerLimitEnabled,
        tripEnabled,
      );
      localOverpowerTripped = this.pendingWorkerOverpowerTripped;
      this.pendingWorkerOverpowerTripped = false;

      // 4. Step ONLY remote/idle robots in KinematicFallbackWorld at 1.0x world clock
      this.fallback.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);

      // 5. Dispatch next authoritative MuJoCo WASM step with real ChassisEnergy2027 power policy
      //    and live collidable obstacle descriptors for all other alive/on-field robots.
      // Accumulate dt and edge-triggered Space jump whenever the worker is busy so high-Hz
      // displays never drop jumps or lose physics time.
      const isDrivingMode = input.cameraMode === 1 || input.cameraMode === 2;
      if (localDtSec > 0) {
        this.pendingWorkerDtSec = Math.min(0.05, this.pendingWorkerDtSec + localDtSec);
      }
      if (isDrivingMode && ext.jumpJustPressed) {
        this.pendingWorkerJumpEdge = true;
      }

      if (!this.workerBusy && this.pendingWorkerDtSec > 0) {
        const localState = this.fallback.getRobotState(localRobotId);
        if (localState) {
          const dispatchDtSec = this.pendingWorkerDtSec;
          const dispatchJumpJustPressed = this.pendingWorkerJumpEdge;
          this.pendingWorkerDtSec = 0;
          this.pendingWorkerJumpEdge = false;
          const workerCutSeconds = this.latestWorkerState?.chassisCutSeconds ?? 0;
          const drivePowered = this.localDrivePowered && this.localExternalCutSeconds <= 0;
          const driveCutActive = !drivePowered || workerCutSeconds > 0;
          const remoteObstacles = this.fallback.getAllActiveObstacles(
            localRobotId,
            authoritativeRemoteIds,
          );
          const stepMsg: WorkerStepRequest = {
            type: 'step',
            dtSec: dispatchDtSec,
            moveForward: isDrivingMode ? input.moveForward : 0,
            moveRight: isDrivingMode ? input.moveRight : 0,
            spinTop: isDrivingMode ? input.spinTop : false,
            spinDirection: isDrivingMode ? ext.spinDirection : 0,
            jump: isDrivingMode ? input.jump : false,
            jumpJustPressed: isDrivingMode ? dispatchJumpJustPressed : false,
            legStance: ext.legStance,
            wantFold: ext.wantFold,
            gimbalWorldYawRad: localState.gimbalWorldYawRad,
            gimbalPitchRad: localState.gimbalPitchRad,
            driveCutActive,
            jumpHeightM: this.parameters.jumpHeightM,
            wheelFriction: this.parameters.wheelFriction,
            maxSpeedMps: this.parameters.directControlMoveSpeedMps,
            spinRateRadS: this.parameters.directControlSpinRateRadS,
            moveAccelMps2: this.parameters.directControlMoveAccelMps2,
            spinAccelRadS2: this.parameters.directControlSpinAccelRadS2,
            powerLimitEnabled: effectivePowerLimitEnabled,
            powerLimitW: this.localPowerLimitW,
            superCapEnabled: this.parameters.superCapEnabled,
            powerTripEnabled: tripEnabled && effectivePowerLimitEnabled,
            drivePowered,
            gimbalPowered: this.localGimbalPowered,
            props: this.latestProps,
            remoteObstacles,
          };
          this.dispatchWorkerStep(stepMsg);
        }
      }
    } else if (this.allowKinematicFallback) {
      // Explicit headless unit-test fallback mode ONLY (`enableWasmWorker: false` or `allowKinematicFallback: true`)
      const res = this.fallback.step(
        localRobotId,
        localDtSec,
        worldDtSec,
        input,
        powerLimitEnabled,
        tripEnabled,
        remoteMotion,
      );
      localOverpowerTripped = res.localOverpowerTripped;
    } else {
      // Production strict mode while WASM is loading or has failed:
      // NEVER silently drive the local robot with KinematicFallbackWorld!
      // Only update remote network robots so multiplayer snapshots remain synchronized.
      if (remoteMotion && remoteMotion.length > 0) {
        this.fallback.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);
      }
    }

    const localMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const measuredStepMs = this.wasmReady && !this.externalDriveActive ? Math.max(localMs, this.lastWorkerStepMs) : localMs;
    return {
      localOverpowerTripped,
      measuredStepMs,
      engineBackend: this.engineBackend,
      physicsError: this.lastError,
    };
  }

  private dispatchWorkerStep(message: WorkerStepRequest): void {
    if (!this.worker) return;
    this.workerBusy = true;
    try {
      this.worker.postMessage(message);
    } catch (err) {
      this.reportPhysicsError('WORKER_RUNTIME_ERROR', err instanceof Error ? err.message : String(err), this.activeArenaId);
    }
  }

  getRobotState(robotId: number): PhysicsRobotState | null {
    const state = this.fallback.getRobotState(robotId);
    if (!state) return null;
    return this.applyAuthoritativeEnergyOverlay(state);
  }

  getAllRobotStates(): PhysicsRobotState[] {
    return this.fallback
      .getAllRobotStates()
      .map((s) => this.applyAuthoritativeEnergyOverlay(s));
  }

  private applyAuthoritativeEnergyOverlay(state: PhysicsRobotState): PhysicsRobotState {
    const energy = this.externalEnergy;
    if (this.externalDriveActive && energy && state.robotId === this.localRobotId) {
      return {
        ...state,
        chassisPowerWatts: energy.powerW, superCapEnergyRatio: energy.capacitorRatio,
        bufferEnergyJ: energy.bufferJ, chassisCutSeconds: Math.max(this.localExternalCutSeconds, energy.cutSeconds),
      };
    }
    if (!this.wasmReady || !this.latestWorkerState || state.robotId !== this.localRobotId) {
      return state;
    }
    const ws = this.latestWorkerState;
    const finiteOr = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
    return {
      ...state,
      chassisPowerWatts: Math.max(0, finiteOr(ws.chassisPowerWatts, 0)),
      superCapEnergyRatio: Math.max(0, Math.min(1, finiteOr(ws.superCapEnergyRatio, 1))),
      bufferEnergyJ: Math.max(
        0,
        Math.min(
          ChassisEnergy2027.BUFFER_CAPACITY_J,
          finiteOr(ws.bufferEnergyJ, ChassisEnergy2027.BUFFER_CAPACITY_J),
        ),
      ),
      chassisCutSeconds: Math.max(
        this.localExternalCutSeconds,
        Math.max(0, finiteOr(ws.chassisCutSeconds, 0)),
      ),
    };
  }

  getRobotPositionsMap(): Map<number, Vec3Tuple> {
    const map = new Map<number, Vec3Tuple>();
    for (const s of this.fallback.getAllRobotStates()) {
      map.set(s.robotId, s.position);
    }
    return map;
  }

  dispose(): void {
    this.activeLoadRequestId = ++this.requestCounter;
    if (this.activeArenaId && this.arenaCollider) {
      unregisterArenaBallisticsCollider(this.activeArenaId, this.arenaCollider);
    }
    this.arenaCollider = null;
    this.activeArenaId = undefined;
    this.latestProps = undefined;
    this.externalLocalPose = null;
    this.externalDriveActive = false;
    this.externalEnergy = null;
    this.loadedArenaId = null;
    this.loadedRobotKey = null;
    this.discardInFlightState = false;
    this.wasmReady = false;
    this.wasmLoading = false;
    this.workerBusy = false;
    this.pendingWorkerDtSec = 0;
    this.pendingWorkerJumpEdge = false;
    this.latestWorkerState = null;
    this.pendingWorkerOverpowerTripped = false;
    this.pendingWorkerPushedObstacles = [];
    this.lastAuthoritativeRemoteIds.clear();
    this.pendingUpgradePromise = null;
    this.pendingSpawnPoses.clear();
    this.localManifest = null;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose' });
        this.worker.terminate();
      } catch {
        // ignore termination error
      }
      this.worker = null;
    }
  }

  private reportPhysicsError(code: PhysicsErrorCode, reason: string, arenaId?: ArenaId): void {
    this.wasmReady = false;
    this.wasmLoading = false;
    this.workerBusy = false;
    const cleanReason = reason.trim() || '未知错误';
    const info: PhysicsErrorInfo = {
      code,
      reason: cleanReason,
      userMessage: formatPhysicsLoadErrorMessage(cleanReason),
      arenaId,
      timestampMs: Date.now(),
    };
    this.lastError = info;
    try {
      this.onPhysicsError?.(info);
    } catch {
      // Isolate callback exceptions
    }
  }

  private ensureWorker(arenaId: ArenaId): Worker | null {
    if (this.worker) return this.worker;
    try {
      const worker = this.workerFactory
        ? this.workerFactory()
        : new Worker(new URL('./mujoco.worker.ts', import.meta.url), {
            type: 'module',
          });
      worker.onmessage = (ev: MessageEvent<MujocoWorkerOutbound>) => {
        const msg = ev.data;
        if (msg.type === 'scene-loaded') {
          if (msg.requestId === this.activeLoadRequestId) {
            this.wasmLoading = false;
            this.workerBusy = false;
            this.discardInFlightState = false;
            if (msg.ok) {
              this.wasmReady = true;
              this.lastError = null;
              if (msg.arenaCollider && msg.arenaCollider.geoms.length > 0) {
                if (this.activeArenaId) {
                  cachedArenaColliderSnapshots.set(this.activeArenaId, msg.arenaCollider);
                }
                const collider = ArenaBallisticsCollider.fromSnapshot(msg.arenaCollider);
                this.setArenaCollider(collider);
              }
              const pendingSpawn = this.pendingSpawnPoses.get(this.localRobotId);
              if (pendingSpawn) {
                this.pendingSpawnPoses.delete(this.localRobotId);
                this.postWorkerSpawnPose(pendingSpawn);
              }
            } else {
              this.reportPhysicsError(
                'WASM_SCENE_LOAD_FAILED',
                msg.error || 'MuJoCo WASM 场景编译失败',
                this.activeArenaId,
              );
            }
          }
        } else if (msg.type === 'state') {
          this.workerBusy = false;
          this.lastWorkerStepMs = msg.stepDurationMs;
          if (this.discardInFlightState || this.externalDriveActive) {
            this.discardInFlightState = false;
          } else {
            if (msg.dynamicPropTransforms) this.arenaCollider?.updateDynamicPropTransforms(msg.dynamicPropTransforms);
            if (msg.unfoldBlocked && !this.latestWorkerState?.unfoldBlocked) this.onUnfoldBlocked?.();
            this.latestWorkerState = msg;
            if (msg.overpowerTripped) {
              this.pendingWorkerOverpowerTripped = true;
            }
            if (msg.pushedObstacles && msg.pushedObstacles.length > 0) {
              this.pendingWorkerPushedObstacles = msg.pushedObstacles;
            }
          }
        }
      };
      worker.onerror = (ev: ErrorEvent) => {
        const detail =
          (typeof ev?.message === 'string' && ev.message.trim()) ||
          (ev?.error instanceof Error && ev.error.message.trim()) ||
          'MuJoCo WASM Worker 运行时崩溃';
        this.reportPhysicsError('WORKER_RUNTIME_ERROR', detail, this.activeArenaId);
      };
      worker.onmessageerror = () => {
        this.reportPhysicsError(
          'WORKER_RUNTIME_ERROR',
          'MuJoCo WASM Worker 消息反序列化失败',
          this.activeArenaId,
        );
      };
      this.worker = worker;
      return worker;
    } catch (err) {
      this.reportPhysicsError(
        'WORKER_INIT_FAILED',
        err instanceof Error ? err.message : String(err),
        arenaId,
      );
      return null;
    }
  }

  private async fetchPhysicsAsset(
    relPath: string,
    fetchImpl: typeof fetch,
  ): Promise<Response> {
    const cleanRel = relPath.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
    const fallbackUrl = `${this.assetBaseUrl}/${cleanRel}`;

    if (this.assetUrlResolver) {
      let resolvedUrl: string | null = null;
      try {
        resolvedUrl = await this.assetUrlResolver(cleanRel);
      } catch {
        resolvedUrl = null;
      }
      if (resolvedUrl) {
        try {
          const resp = await fetchImpl(resolvedUrl);
          if (resp.ok || resolvedUrl === fallbackUrl) {
            return resp;
          }
        } catch {
          if (resolvedUrl === fallbackUrl) {
            throw new Error(`Failed to fetch physics asset ${resolvedUrl}`);
          }
        }
      }
    } else if (!this.fetchImpl) {
      // Offline PWA launch without explicit resolver/mocked fetch: consult IndexedDB AssetManager first
      try {
        const cachedBlob = await assetManager.getBlob(cleanRel);
        if (cachedBlob) {
          return new Response(cachedBlob, { status: 200 });
        }
      } catch {
        // Gracefully fall back to direct fetchImpl below
      }
    }

    return fetchImpl(fallbackUrl);
  }

  private async tryUpgradeToMujocoWorker(
    loadEpoch: number,
    arenaId: ArenaId,
    localRobotId: number,
    manifest: RobotManifest,
    fetchImpl: typeof fetch,
    customPhysicsAssets?: CustomPhysicsAssets,
  ): Promise<void> {
    const isStale = () => loadEpoch !== this.activeLoadRequestId;
    const worker = this.ensureWorker(arenaId);
    if (!worker || isStale()) return;

    try {
      const arenaRelPath = `arenas/${arenaId}/physics/mujoco.xml`;
      const propsRelPath = arenaId === 'rmuc2027_7v7' ? `arenas/${arenaId}/physics/props.xml` : null;
      const robotRelBase = customPhysicsAssets
        ? ''
        : `robots/${encodeURIComponent(manifest.profileId)}`;
      const cleanPhysicsPath = customPhysicsAssets ? '' : manifest.physicsPath.replace(/^\/+/, '');
      const robotRelPath = customPhysicsAssets ? null : `${robotRelBase}/${cleanPhysicsPath}`;

      // Fetch the arena and robot MJCF files alongside the optional props include.
      const [arenaXmlResp, propsResp, robotXmlResp] = await Promise.all([
        this.fetchPhysicsAsset(arenaRelPath, fetchImpl),
        propsRelPath ? this.fetchPhysicsAsset(propsRelPath, fetchImpl) : Promise.resolve(null),
        robotRelPath ? this.fetchPhysicsAsset(robotRelPath, fetchImpl) : Promise.resolve(null),
      ]);
      if (isStale()) return;

      if (!arenaXmlResp.ok) {
        this.reportPhysicsError(
          'ASSET_FETCH_FAILED',
          `赛场物理文件加载失败 (${arenaXmlResp.status} ${this.assetBaseUrl}/${arenaRelPath})`,
          arenaId,
        );
        return;
      }

      if (!customPhysicsAssets && (!robotXmlResp || !robotXmlResp.ok)) {
        this.reportPhysicsError(
          'ASSET_FETCH_FAILED',
          `战车物理文件加载失败 (${robotXmlResp?.status ?? 0} ${this.assetBaseUrl}/${robotRelPath})`,
          arenaId,
        );
        return;
      }

      const [arenaXml, propsXml, fetchedRobotXml] = await Promise.all([
        arenaXmlResp.text(),
        propsResp && propsResp.ok ? propsResp.text() : Promise.resolve(undefined),
        customPhysicsAssets
          ? Promise.resolve(customPhysicsAssets.robotXml)
          : robotXmlResp!.text(),
      ]);
      if (isStale()) return;

      const robotXml = fetchedRobotXml;
      const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
      const transferables: Transferable[] = [];

      if (customPhysicsAssets) {
        for (const m of customPhysicsAssets.collisionMeshes) {
          const copy = m.bytes.slice().buffer;
          collisionMeshes.push({ relativePath: m.relativePath, bytes: copy });
          transferables.push(copy);
        }
      } else {
        const meshPaths: string[] = [];
        const seenMeshes = new Set<string>();
        const regex = /<mesh[^>]+file="([^"]+)"/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(robotXml)) !== null) {
          if (!seenMeshes.has(match[1])) {
            seenMeshes.add(match[1]);
            meshPaths.push(match[1]);
          }
        }

        const physicsDir = cleanPhysicsPath.includes('/')
          ? cleanPhysicsPath.slice(0, cleanPhysicsPath.lastIndexOf('/'))
          : '';

        // Fetch and decode all collision .stl meshes concurrently.
        const meshResults = await Promise.all(
          meshPaths.map(async (rel) => {
            const cleanMeshRel = rel.replace(/^\/+/, '');
            const meshRelPath = physicsDir
              ? `${robotRelBase}/${physicsDir}/${cleanMeshRel}`
              : `${robotRelBase}/${cleanMeshRel}`;
            const meshResp = await this.fetchPhysicsAsset(meshRelPath, fetchImpl);
            if (!meshResp.ok) {
              return { ok: false as const, rel, status: meshResp.status };
            }
            const buf = await meshResp.arrayBuffer();
            return { ok: true as const, rel, buf };
          }),
        );

        for (const res of meshResults) {
          if (isStale()) return;
          if (!res.ok) {
            this.reportPhysicsError(
              'ASSET_FETCH_FAILED',
              `碰撞网格加载失败 (${res.status} ${res.rel})`,
              arenaId,
            );
            return;
          }
          collisionMeshes.push({ relativePath: res.rel, bytes: res.buf });
          transferables.push(res.buf);
        }
      }

      if (isStale()) return;

      // Spawn WASM at the robot's CURRENT pose (preferring any recorded custom formation pose
      // or a seat switch activated while WASM assets were fetching).
      const activeRobotId = this.localRobotId > 0 ? this.localRobotId : localRobotId;
      const pendingSpawn = this.pendingSpawnPoses.get(activeRobotId);
      const currentRobot = this.fallback.getRobotState(activeRobotId);
      const fallbackSpawn = getDefaultSpawnPose(arenaId, activeRobotId);
      const spawnX =
        pendingSpawn?.position.x ?? currentRobot?.position.x ?? fallbackSpawn.position.x;
      const spawnY =
        pendingSpawn?.position.y ?? currentRobot?.position.y ?? fallbackSpawn.position.y;
      const floorZ = sampleArenaFloorZ(arenaId, spawnX, spawnY);
      const spawnYawRad =
        pendingSpawn?.yawRad ??
        (currentRobot ? yawFromQuat(currentRobot.orientation) : fallbackSpawn.yawRad);

      const loadReq: WorkerLoadSceneRequest = {
        type: 'load-scene',
        requestId: loadEpoch,
        arenaId,
        arenaXml,
        propsXml,
        robotXml,
        robotManifest: manifest,
        spawnPosition: {
          x: spawnX,
          y: spawnY,
          z: floorZ + manifest.standingPose.baseHeightM,
        },
        spawnYawRad,
        collisionMeshes,
        remoteObstacles: this.fallback.getAllActiveObstacles(
          activeRobotId,
          this.lastAuthoritativeRemoteIds,
        ),
      };
      // Dispatch `load-scene` BEFORE any uncached XML collider parse so WASM compilation
      // starts immediately on the worker thread in parallel.
      worker.postMessage(loadReq, transferables);

      // Build immediate exact XML arena collider only on the very first uncached load of an
      // arena while waiting for the worker's authoritative `msg.arenaCollider` snapshot.
      if (this.activeArenaId === arenaId && !this.wasmReady) {
        const cachedSnapshot = cachedArenaColliderSnapshots.get(arenaId);
        if (cachedSnapshot && cachedSnapshot.geoms.length > 0) {
          if (!this.arenaCollider || this.arenaCollider.arenaId !== arenaId) {
            this.setArenaCollider(ArenaBallisticsCollider.fromSnapshot(cachedSnapshot));
          }
        } else if (!this.arenaCollider) {
          try {
            const snapshot = parseArenaColliderSnapshotFromXml(arenaId, arenaXml, propsXml);
            if (snapshot.geoms.length > 0) {
              cachedArenaColliderSnapshots.set(arenaId, snapshot);
              this.setArenaCollider(ArenaBallisticsCollider.fromSnapshot(snapshot));
            }
          } catch {
            // Malformed mock XML in unit tests falls back cleanly until MuJoCo scene-loaded arrives.
          }
        }
      }
    } catch (err) {
      if (isStale()) return;
      this.reportPhysicsError(
        'WASM_SCENE_LOAD_FAILED',
        err instanceof Error ? err.message : String(err),
        arenaId,
      );
    }
  }
}
