import type {
  ArenaId,
  DirectControlInput,
  ExtendedDirectControlInput,
  RenderPropState,
  SimPerformanceStats,
  Vec3Tuple,
} from '@/contracts';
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
  WorkerResetPoseRequest,
  WorkerStateResponse,
  WorkerStepRequest,
} from './mujoco.worker';
import {
  ArenaBallisticsCollider,
  registerArenaBallisticsCollider,
  unregisterArenaBallisticsCollider,
} from './ArenaBallisticsCollider';
import { buildArenaColliderFromXml } from './ArenaColliderXmlParser';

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
}

export interface PhysicsStepOutput {
  localOverpowerTripped: boolean;
  measuredStepMs: number;
  engineBackend: SimPerformanceStats['engineBackend'];
  physicsError: PhysicsErrorInfo | null;
}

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
 * - Once `wasmReady === true`, WASM is 100% AUTHORITATIVE for the local robot (zero dual-stepping).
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

  private worker: Worker | null = null;
  private wasmReady = false;
  private wasmLoading = false;
  private workerBusy = false;
  private lastWorkerStepMs = 0;
  private latestWorkerState: WorkerStateResponse | null = null;
  private pendingWorkerOverpowerTripped = false;
  private latestProps: RenderPropState | undefined;
  private parameters: RobotParameters = { ...DEFAULT_ROBOT_PARAMETERS };
  private localRobotId = 0;
  private localManifest: RobotManifest | null = null;
  private readonly pendingSpawnPoses = new Map<number, RobotSpawnPose>();
  private localPowerLimitW = 80;
  private localExternalCutSeconds = 0;
  private localDrivePowered = true;
  private lastPowerLimitEnabled = true;
  private requestCounter = 0;
  private activeLoadRequestId = 0;
  private activeArenaId: ArenaId | undefined;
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
  }

  setAssetUrlResolver(resolver?: PhysicsAssetUrlResolver): void {
    this.assetUrlResolver = resolver;
  }

  get engineBackend(): SimPerformanceStats['engineBackend'] {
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

  getArenaCollider(): ArenaBallisticsCollider | null {
    return this.arenaCollider;
  }

  setArenaCollider(collider: ArenaBallisticsCollider | null): void {
    if (this.activeArenaId && this.arenaCollider && this.arenaCollider !== collider) {
      unregisterArenaBallisticsCollider(this.activeArenaId, this.arenaCollider);
    }
    this.arenaCollider = collider;
    if (this.activeArenaId && collider && collider.geomCount > 0) {
      registerArenaBallisticsCollider(this.activeArenaId, collider);
    }
  }

  getLatestPitchPivotWorld(): Vec3Tuple | undefined {
    return this.latestWorkerState?.pitchPivotWorld;
  }

  setPropsState(props: RenderPropState): void {
    this.latestProps = props;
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
  ): void {
    this.fallback.setChassisPowerLimit(robotId, limitW, cutSeconds);
    if (robotId === this.localRobotId || this.localRobotId === 0) {
      this.localPowerLimitW = Math.max(1, limitW);
      this.localExternalCutSeconds = Math.max(0, cutSeconds);
      if (drivePowered !== undefined) {
        this.localDrivePowered = drivePowered;
      }
    }
  }

  getLocalEnergyTelemetry(robotId: number): LocalChassisEnergySnapshot | null {
    if (this.wasmReady && this.latestWorkerState && robotId === this.localRobotId) {
      const ws = this.latestWorkerState;
      const limitEnabled = !this.parameters.chassisUnlimitedPower && this.lastPowerLimitEnabled;
      return {
        powerW: ws.chassisPowerWatts,
        bufferJ: ws.bufferEnergyJ,
        capacitorJ: ws.superCapEnergyJ,
        capacityJ: ws.superCapCapacityJ,
        capacitorRatio: ws.superCapEnergyRatio,
        cutSeconds: Math.max(this.localExternalCutSeconds, ws.chassisCutSeconds),
        capacitorEnabled: this.parameters.superCapEnabled,
        limitEnabled,
        limitW: ws.powerLimitW > 0 ? ws.powerLimitW : this.localPowerLimitW,
      };
    }
    const state = this.fallback.getRobotState(robotId);
    if (!state) return null;
    const capacityJ = ChassisEnergy2027.IDEAL_CAP_CAPACITY_J;
    return {
      powerW: state.chassisPowerWatts,
      bufferJ: state.bufferEnergyJ,
      capacitorJ: state.superCapEnergyRatio * capacityJ,
      capacityJ,
      capacitorRatio: state.superCapEnergyRatio,
      cutSeconds: Math.max(this.localExternalCutSeconds, state.chassisCutSeconds),
      capacitorEnabled: this.parameters.superCapEnabled,
      limitEnabled: this.lastPowerLimitEnabled && !this.parameters.chassisUnlimitedPower,
      limitW: this.localPowerLimitW,
    };
  }

  uprightRobot(robotId: number): void {
    this.fallback.uprightRobot(robotId);
    const s = this.fallback.getRobotState(robotId);
    if (s && this.wasmReady && this.worker) {
      const msg: WorkerResetPoseRequest = {
        type: 'set-pose',
        position: s.position,
        yawRad: yawFromQuat(s.orientation),
        gimbalWorldYawRad: s.gimbalWorldYawRad,
        gimbalPitchRad: s.gimbalPitchRad,
      };
      this.worker.postMessage(msg);
      this.latestWorkerState = null;
    }
  }

  returnToSpawn(robotId: number): void {
    this.fallback.returnToSpawn(robotId);
    const s = this.fallback.getRobotState(robotId);
    if (!s) return;
    if (this.wasmReady && this.worker && robotId === this.localRobotId) {
      this.pendingSpawnPoses.delete(robotId);
      const msg: WorkerResetPoseRequest = {
        type: 'set-pose',
        position: s.position,
        yawRad: yawFromQuat(s.orientation),
        gimbalWorldYawRad: s.gimbalWorldYawRad,
        gimbalPitchRad: 0,
      };
      this.worker.postMessage(msg);
      this.latestWorkerState = null;
    } else if (!this.wasmReady) {
      this.pendingSpawnPoses.set(robotId, {
        position: { ...s.position },
        yawRad: yawFromQuat(s.orientation),
      });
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
    };
    if (robotId === this.localRobotId && this.wasmReady && this.worker) {
      this.pendingSpawnPoses.delete(robotId);
      this.postWorkerSpawnPose(recordedPose);
    } else {
      this.pendingSpawnPoses.set(robotId, recordedPose);
    }
  }

  private postWorkerSpawnPose(pose: RobotSpawnPose): void {
    if (!this.worker) return;
    const msg: WorkerResetPoseRequest = {
      type: 'set-pose',
      position: { ...pose.position },
      yawRad: pose.yawRad,
      gimbalWorldYawRad: pose.yawRad,
      gimbalPitchRad: 0,
    };
    this.worker.postMessage(msg);
    this.latestWorkerState = null;
  }

  async loadArena(
    arenaId: ArenaId,
    localRobotId: number,
    localManifest: RobotManifest,
    additionalRobots: Array<{ robotId: number; manifest: RobotManifest }> = [],
    customPhysicsAssets?: {
      robotXml: string;
      collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }>;
    },
  ): Promise<void> {
    if (this.activeArenaId && this.arenaCollider) {
      unregisterArenaBallisticsCollider(this.activeArenaId, this.arenaCollider);
    }
    this.arenaCollider = null;
    this.activeArenaId = arenaId;
    this.localRobotId = localRobotId;
    this.localManifest = localManifest;
    this.pendingSpawnPoses.clear();
    this.localPowerLimitW = localManifest.directDrive.powerLimit?.maxPowerW ?? 80;
    this.localExternalCutSeconds = 0;
    this.localDrivePowered = true;
    this.lastPowerLimitEnabled = !this.parameters.chassisUnlimitedPower;
    this.wasmReady = false;
    this.wasmLoading = false;
    this.workerBusy = false;
    this.latestWorkerState = null;
    this.pendingWorkerOverpowerTripped = false;
    this.lastError = null;
    this.pendingUpgradePromise = null;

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

    if (this.wasmReady && this.worker) {
      // WASM IS AUTHORITATIVE FOR THE LOCAL ROBOT — NEVER dual-step fallback chassis!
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

      // 2. Update local gimbal aim & stance ONLY (localDtSec=0 skips fake fallback energy!)
      this.fallback.applyLocalGimbalOnly(
        localRobotId,
        0,
        input,
        effectivePowerLimitEnabled,
        tripEnabled,
      );
      localOverpowerTripped = this.pendingWorkerOverpowerTripped;
      this.pendingWorkerOverpowerTripped = false;

      // 3. Step ONLY remote/AI robots in KinematicFallbackWorld at 1.0x world clock
      this.fallback.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);

      // 4. Dispatch next authoritative MuJoCo WASM step with real ChassisEnergy2027 power policy
      if (!this.workerBusy && localDtSec > 0) {
        const localState = this.fallback.getRobotState(localRobotId);
        if (localState) {
          const isDrivingMode = input.cameraMode === 1 || input.cameraMode === 2;
          const workerCutSeconds = this.latestWorkerState?.chassisCutSeconds ?? 0;
          const drivePowered = this.localDrivePowered && this.localExternalCutSeconds <= 0;
          const driveCutActive = !drivePowered || workerCutSeconds > 0;
          this.workerBusy = true;
          const stepMsg: WorkerStepRequest = {
            type: 'step',
            dtSec: localDtSec,
            moveForward: isDrivingMode ? input.moveForward : 0,
            moveRight: isDrivingMode ? input.moveRight : 0,
            spinTop: isDrivingMode ? input.spinTop : false,
            spinDirection: isDrivingMode ? ext.spinDirection : 0,
            jump: isDrivingMode ? input.jump : false,
            jumpJustPressed: isDrivingMode ? ext.jumpJustPressed : false,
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
            props: this.latestProps,
          };
          try {
            this.worker.postMessage(stepMsg);
          } catch (err) {
            this.reportPhysicsError(
              'WORKER_RUNTIME_ERROR',
              err instanceof Error ? err.message : String(err),
              this.activeArenaId,
            );
          }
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
    const measuredStepMs = this.wasmReady ? Math.max(localMs, this.lastWorkerStepMs) : localMs;
    return {
      localOverpowerTripped,
      measuredStepMs,
      engineBackend: this.engineBackend,
      physicsError: this.lastError,
    };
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
    if (!this.wasmReady || !this.latestWorkerState || state.robotId !== this.localRobotId) {
      return state;
    }
    const ws = this.latestWorkerState;
    return {
      ...state,
      chassisPowerWatts: ws.chassisPowerWatts,
      superCapEnergyRatio: ws.superCapEnergyRatio,
      bufferEnergyJ: ws.bufferEnergyJ,
      chassisCutSeconds: Math.max(this.localExternalCutSeconds, ws.chassisCutSeconds),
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
    if (this.activeArenaId && this.arenaCollider) {
      unregisterArenaBallisticsCollider(this.activeArenaId, this.arenaCollider);
    }
    this.arenaCollider = null;
    this.wasmReady = false;
    this.wasmLoading = false;
    this.workerBusy = false;
    this.latestWorkerState = null;
    this.pendingWorkerOverpowerTripped = false;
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
            if (msg.ok) {
              this.wasmReady = true;
              this.lastError = null;
              if (msg.arenaCollider && msg.arenaCollider.geoms.length > 0) {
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
          this.latestWorkerState = msg;
          if (msg.dynamicPropTransforms && this.arenaCollider) {
            this.arenaCollider.updateDynamicPropTransforms(msg.dynamicPropTransforms);
          }
          if (msg.overpowerTripped) {
            this.pendingWorkerOverpowerTripped = true;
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
    arenaId: ArenaId,
    localRobotId: number,
    manifest: RobotManifest,
    fetchImpl: typeof fetch,
    customPhysicsAssets?: {
      robotXml: string;
      collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }>;
    },
  ): Promise<void> {
    const worker = this.ensureWorker(arenaId);
    if (!worker) return;

    try {
      const arenaRelPath = `arenas/${arenaId}/physics/arena.xml`;
      const arenaXmlResp = await this.fetchPhysicsAsset(arenaRelPath, fetchImpl);
      if (!arenaXmlResp.ok) {
        this.reportPhysicsError(
          'ASSET_FETCH_FAILED',
          `赛场物理文件加载失败 (${arenaXmlResp.status} ${this.assetBaseUrl}/${arenaRelPath})`,
          arenaId,
        );
        return;
      }
      const arenaXml = await arenaXmlResp.text();

      let propsXml: string | undefined;
      if (arenaId === 'rmuc2027_7v7') {
        const propsRelPath = `arenas/${arenaId}/physics/props.xml`;
        const propsResp = await this.fetchPhysicsAsset(propsRelPath, fetchImpl);
        if (propsResp.ok) propsXml = await propsResp.text();
      }

      // Build immediate exact XML arena collider before WASM finishes compiling so zero
      // early shots can penetrate interior walls while the MuJoCo scene initializes.
      if (this.activeArenaId === arenaId) {
        try {
          const immediateCollider = buildArenaColliderFromXml(arenaId, arenaXml, propsXml);
          if (immediateCollider.geomCount > 0) {
            this.setArenaCollider(immediateCollider);
          }
        } catch {
          // Malformed mock XML in unit tests falls back cleanly until MuJoCo scene-loaded arrives.
        }
      }

      let robotXml: string;
      const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
      const transferables: Transferable[] = [];

      if (customPhysicsAssets) {
        robotXml = customPhysicsAssets.robotXml;
        for (const m of customPhysicsAssets.collisionMeshes) {
          const copy = m.bytes.slice().buffer;
          collisionMeshes.push({ relativePath: m.relativePath, bytes: copy });
          transferables.push(copy);
        }
      } else {
        const robotRelBase = `robots/${encodeURIComponent(manifest.profileId)}`;
        const cleanPhysicsPath = manifest.physicsPath.replace(/^\/+/, '');
        const robotRelPath = `${robotRelBase}/${cleanPhysicsPath}`;
        const robotXmlResp = await this.fetchPhysicsAsset(robotRelPath, fetchImpl);
        if (!robotXmlResp.ok) {
          this.reportPhysicsError(
            'ASSET_FETCH_FAILED',
            `战车物理文件加载失败 (${robotXmlResp.status} ${this.assetBaseUrl}/${robotRelPath})`,
            arenaId,
          );
          return;
        }
        robotXml = await robotXmlResp.text();

        const meshPaths = new Set<string>();
        const regex = /<mesh[^>]+file="([^"]+)"/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(robotXml)) !== null) {
          meshPaths.add(match[1]);
        }

        const physicsDir = cleanPhysicsPath.includes('/')
          ? cleanPhysicsPath.slice(0, cleanPhysicsPath.lastIndexOf('/'))
          : '';
        for (const rel of meshPaths) {
          const cleanMeshRel = rel.replace(/^\/+/, '');
          const meshRelPath = physicsDir
            ? `${robotRelBase}/${physicsDir}/${cleanMeshRel}`
            : `${robotRelBase}/${cleanMeshRel}`;
          const meshResp = await this.fetchPhysicsAsset(meshRelPath, fetchImpl);
          if (!meshResp.ok) {
            this.reportPhysicsError(
              'ASSET_FETCH_FAILED',
              `碰撞网格加载失败 (${meshResp.status} ${rel})`,
              arenaId,
            );
            return;
          }
          const buf = await meshResp.arrayBuffer();
          collisionMeshes.push({ relativePath: rel, bytes: buf });
          transferables.push(buf);
        }
      }

      // Spawn WASM at the robot's CURRENT pose (preferring any recorded custom formation pose)
      const pendingSpawn = this.pendingSpawnPoses.get(localRobotId);
      const currentRobot = this.fallback.getRobotState(localRobotId);
      const fallbackSpawn = getDefaultSpawnPose(arenaId, localRobotId);
      const spawnX =
        pendingSpawn?.position.x ?? currentRobot?.position.x ?? fallbackSpawn.position.x;
      const spawnY =
        pendingSpawn?.position.y ?? currentRobot?.position.y ?? fallbackSpawn.position.y;
      const floorZ = sampleArenaFloorZ(arenaId, spawnX, spawnY);
      const spawnYawRad =
        pendingSpawn?.yawRad ??
        (currentRobot ? yawFromQuat(currentRobot.orientation) : fallbackSpawn.yawRad);

      const reqId = ++this.requestCounter;
      this.activeLoadRequestId = reqId;
      const loadReq: WorkerLoadSceneRequest = {
        type: 'load-scene',
        requestId: reqId,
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
      };
      worker.postMessage(loadReq, transferables);
    } catch (err) {
      this.reportPhysicsError(
        'WASM_SCENE_LOAD_FAILED',
        err instanceof Error ? err.message : String(err),
        arenaId,
      );
    }
  }
}
