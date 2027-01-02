import type { ArenaId, RenderPropState } from '@/contracts';
import { offlineLogger } from '@/logging';
import type { RobotManifest } from '../types';
import type { CollisionDebugFrame, CollisionDebugRequest } from './collisionDebug';
import type {
  MujocoWorkerOutbound,
  WorkerLoadSceneRequest,
  WorkerResetPoseRequest,
  WorkerSceneLoadedResponse,
  WorkerStateResponse,
  WorkerStepRequest,
} from './mujocoWorkerTypes';
import {
  ArenaBallisticsCollider,
  registerArenaBallisticsCollider,
  unregisterArenaBallisticsCollider,
  type SerializedArenaColliderSnapshot,
} from './ArenaBallisticsCollider';
import { parseArenaColliderSnapshotFromXml } from './ArenaColliderXmlParser';
import {
  PhysicsSceneAssets,
  physicsRobotKey,
  type CustomPhysicsAssets,
  type PhysicsAssetUrlResolver,
} from './PhysicsSceneAssets';
import type { ScenePlacement } from './physicsPlacement';
import { PhysicsWorkerFrames, type DirectDriveFrame } from './PhysicsWorkerFrames';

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
  /** Maximum milliseconds a single Worker `step` may stay in-flight before watchdog termination (default 1500 ms). */
  stepWatchdogMs?: number;
  /** Maximum milliseconds a Worker `load-scene` (WASM compile + controller init) may run before watchdog termination (default max(stepWatchdogMs, 15000) ms). */
  loadWatchdogMs?: number;
  /** Invoked whenever MuJoCo WASM initialization, asset fetch, scene compilation, or execution fails. */
  onPhysicsError?: (error: PhysicsErrorInfo) => void;
  onUnfoldBlocked?: () => void;
}

interface SceneHooks {
  placement(arenaId: ArenaId, initialRobotId: number, manifest: RobotManifest): ScenePlacement;
  onReady(): void;
}

/** Owns the Worker, the currently loading scene and its registered projectile collider. */
export class PhysicsWorkerSession {
  private readonly assets: PhysicsSceneAssets;
  private readonly frames: PhysicsWorkerFrames;
  private readonly workerFactory?: () => Worker;
  private readonly stepWatchdogMs: number;
  private readonly loadWatchdogMs: number;
  private readonly onPhysicsError?: (error: PhysicsErrorInfo) => void;
  readonly enabled: boolean;

  private worker: Worker | null = null;
  private stepWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private wasmReady = false;
  private wasmLoading = false;
  private externalDriveActive = false;
  private latestProps: RenderPropState | undefined;
  private activeLoadRequestId = 0;
  private activeArenaId: ArenaId | undefined;
  private loadedRobotKey: string | null = null;
  private lastError: PhysicsErrorInfo | null = null;
  private pendingUpgradePromise: Promise<void> | null = null;
  private arenaCollider: ArenaBallisticsCollider | null = null;
  private debugReceiver?: (frame: CollisionDebugFrame) => void;
  private debugRequest = 0;

  constructor(options: PhysicsBridgeOptions, private readonly hooks: SceneHooks) {
    this.assets = new PhysicsSceneAssets(options.assetBaseUrl, options.assetUrlResolver, options.fetchImpl);
    this.frames = new PhysicsWorkerFrames((message) => this.dispatchWorkerStep(message), options.onUnfoldBlocked);
    this.enabled = options.enableWasmWorker ?? true;
    this.workerFactory = options.workerFactory;
    this.stepWatchdogMs =
      typeof options.stepWatchdogMs === 'number' && Number.isFinite(options.stepWatchdogMs)
        ? Math.max(0, options.stepWatchdogMs)
        : 1500;
    this.loadWatchdogMs =
      typeof options.loadWatchdogMs === 'number' && Number.isFinite(options.loadWatchdogMs)
        ? Math.max(0, options.loadWatchdogMs)
        : this.stepWatchdogMs > 0
          ? Math.max(this.stepWatchdogMs, 15000)
          : 0;
    this.onPhysicsError = options.onPhysicsError;
  }

  setAssetUrlResolver(resolver?: PhysicsAssetUrlResolver): void {
    this.assets.setAssetUrlResolver(resolver);
  }

  get arenaId(): ArenaId | undefined {
    return this.activeArenaId;
  }

  get ready(): boolean {
    return this.wasmReady;
  }

  get loading(): boolean {
    return this.wasmLoading;
  }

  get error(): PhysicsErrorInfo | null {
    return this.lastError;
  }

  get externalDrive(): boolean {
    return this.externalDriveActive;
  }

  get latestState(): WorkerStateResponse | null {
    return this.frames.latest;
  }

  get lastStepMs(): number {
    return this.frames.lastStepMs;
  }

  matchesLoadedScene(
    arenaId: ArenaId,
    manifest: RobotManifest,
    custom?: CustomPhysicsAssets,
  ): boolean {
    if (this.lastError !== null || this.activeArenaId !== arenaId) return false;
    if (this.loadedRobotKey !== physicsRobotKey(manifest, custom)) return false;
    if (this.enabled) {
      return this.worker !== null && (this.wasmReady || this.wasmLoading);
    }
    return true;
  }

  async waitForPendingLoad(): Promise<void> {
    if (this.pendingUpgradePromise) {
      await this.pendingUpgradePromise;
    }
  }

  getArenaCollider(): ArenaBallisticsCollider | null {
    return this.arenaCollider;
  }

  requestCollisionDebug(sceneId: number | undefined, pose: CollisionDebugRequest['pose'],
    receive: (frame: CollisionDebugFrame) => void): void {
    if (!this.wasmReady || !this.worker || this.debugReceiver) return;
    this.debugReceiver = receive;
    this.worker.postMessage({
      type: 'collision-debug', requestId: ++this.debugRequest, sceneId: this.activeLoadRequestId,
      includeGeometry: sceneId !== this.activeLoadRequestId, pose, props: this.latestProps,
    } satisfies CollisionDebugRequest);
  }

  stopCollisionDebug(): void {
    this.debugReceiver = undefined;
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

  setExternalDrive(enabled: boolean): void {
    this.externalDriveActive = enabled;
    this.arenaCollider?.setExternalProps(enabled ? this.latestProps : undefined);
    this.frames.handoff();
  }

  activateSeat(): void {
    this.externalDriveActive = false;
    this.arenaCollider?.setExternalProps(undefined);
    this.frames.clearSeat();
  }

  setPropsState(props: RenderPropState): void {
    this.latestProps = props;
    if (this.externalDriveActive) this.arenaCollider?.setExternalProps(props);
  }

  setPose(message: WorkerResetPoseRequest, kind: 'spawn' | 'upright'): void {
    const worker = this.worker;
    if (worker) this.frames.resetPose(kind, () => worker.postMessage(message));
  }

  step(frame: DirectDriveFrame): boolean {
    return this.frames.step(frame, this.latestProps);
  }

  private clearStepWatchdog(): void {
    if (this.stepWatchdogTimer !== null) {
      clearTimeout(this.stepWatchdogTimer);
      this.stepWatchdogTimer = null;
    }
  }

  private startWatchdog(timeoutMs: number, message: string): void {
    this.clearStepWatchdog();
    if (timeoutMs <= 0) return;
    const expectedWorker = this.worker;
    const expectedEpoch = this.activeLoadRequestId;
    this.stepWatchdogTimer = setTimeout(() => {
      this.stepWatchdogTimer = null;
      if (!expectedWorker || this.worker !== expectedWorker || this.activeLoadRequestId !== expectedEpoch) {
        return;
      }
      this.terminateWorker();
      this.reportPhysicsError('WORKER_RUNTIME_ERROR', message, this.activeArenaId);
    }, timeoutMs);
  }

  private startStepWatchdog(): void {
    this.startWatchdog(
      this.stepWatchdogMs,
      `直控脚本单帧执行超时 (${this.stepWatchdogMs} ms)，看门狗已终止并回收物理 Worker`,
    );
  }

  private startLoadWatchdog(): void {
    this.startWatchdog(
      this.loadWatchdogMs,
      `直控脚本加载或初始化超时 (${this.loadWatchdogMs} ms)，看门狗已终止并回收物理 Worker`,
    );
  }

  private terminateWorker(): void {
    this.clearStepWatchdog();
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    try {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    } catch { /* intentionally ignored: termination error */ }
  }

  private dispatchWorkerStep(message: WorkerStepRequest): void {
    if (!this.worker) return;
    try {
      this.startStepWatchdog();
      this.worker.postMessage(message);
    } catch (err) {
      this.clearStepWatchdog();
      this.reportPhysicsError('WORKER_RUNTIME_ERROR', err instanceof Error ? err.message : String(err), this.activeArenaId);
    }
  }

  loadScene(
    arenaId: ArenaId,
    localRobotId: number,
    localManifest: RobotManifest,
    customPhysicsAssets: CustomPhysicsAssets | undefined,
    seedWorld: () => void,
  ): void {
    this.setArenaCollider(null);
    this.activeArenaId = arenaId;
    this.stopCollisionDebug();
    this.latestProps = undefined;
    this.externalDriveActive = false;
    this.loadedRobotKey = physicsRobotKey(localManifest, customPhysicsAssets);
    this.wasmReady = false;
    this.wasmLoading = false;
    this.clearStepWatchdog();
    this.frames.resetScene();
    this.lastError = null;
    this.pendingUpgradePromise = null;
    // Claim the epoch before seeding the world or awaiting any asset.
    const loadEpoch = ++this.activeLoadRequestId;
    seedWorld();
    if (!this.enabled) return;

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

    const activeFetch = this.assets.activeFetch;
    if (!activeFetch) {
      this.reportPhysicsError('ASSET_FETCH_FAILED', '当前运行环境不支持 fetch 加载物理资产', arenaId);
      return;
    }

    this.wasmLoading = true;
    this.pendingUpgradePromise = this.tryUpgradeToMujocoWorker(
      loadEpoch,
      arenaId,
      localRobotId,
      localManifest,
      activeFetch,
      customPhysicsAssets,
    );
  }

  dispose(): void {
    ++this.activeLoadRequestId;
    this.stopCollisionDebug();
    this.setArenaCollider(null);
    this.activeArenaId = undefined;
    this.latestProps = undefined;
    this.externalDriveActive = false;
    this.loadedRobotKey = null;
    this.wasmReady = false;
    this.wasmLoading = false;
    this.clearStepWatchdog();
    this.frames.resetScene();
    this.pendingUpgradePromise = null;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose' });
      } catch { /* intentionally ignored: dispose post error */ }
      this.terminateWorker();
    }
  }

  private reportPhysicsError(code: PhysicsErrorCode, reason: string, arenaId?: ArenaId): void {
    this.clearStepWatchdog();
    this.wasmReady = false;
    this.wasmLoading = false;
    this.frames.fail();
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
    } catch (err) {
      offlineLogger.warn('sim.physics', 'onPhysicsError callback threw', {
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private onSceneLoaded(msg: WorkerSceneLoadedResponse): void {
    if (msg.requestId !== this.activeLoadRequestId) return;
    this.wasmLoading = false;
    this.frames.sceneLoaded();
    if (!msg.ok) {
      this.reportPhysicsError(
        'WASM_SCENE_LOAD_FAILED',
        msg.error || 'MuJoCo WASM 场景编译失败',
        this.activeArenaId,
      );
      return;
    }
    this.wasmReady = true;
    this.lastError = null;
    if (msg.arenaCollider && msg.arenaCollider.geoms.length > 0) {
      if (this.activeArenaId) cachedArenaColliderSnapshots.set(this.activeArenaId, msg.arenaCollider);
      this.setArenaCollider(ArenaBallisticsCollider.fromSnapshot(msg.arenaCollider));
    }
    this.hooks.onReady();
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
        if (msg.type === 'collision-debug') {
          if (msg.sceneId !== this.activeLoadRequestId || msg.requestId !== this.debugRequest) return;
          const receive = this.debugReceiver;
          this.debugReceiver = undefined;
          receive?.(msg);
        } else if (msg.type === 'scene-loaded') {
          this.clearStepWatchdog();
          this.onSceneLoaded(msg);
        } else if (msg.type === 'state' && this.wasmReady) {
          this.clearStepWatchdog();
          // One Worker posts synchronous step replies in FIFO order. Until it acknowledges
          // the current load, any queued state (including the camera pivot) is from the old scene.
          this.frames.receive(msg, this.externalDriveActive, this.arenaCollider);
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
      const result = await this.assets.load(arenaId, manifest, fetchImpl, isStale, customPhysicsAssets);
      if (!result || isStale()) return;
      if (!result.ok) {
        this.reportPhysicsError('ASSET_FETCH_FAILED', result.reason, arenaId);
        return;
      }

      const { files, transferables } = result;
      const { arenaXml, propsXml, robotXml, collisionMeshes, controllerSource, sharedControllers } = files;
      // Use the current seat and pose, including changes made while assets were in flight.
      const { spawnPosition, spawnYawRad, remoteObstacles } = this.hooks.placement(arenaId, localRobotId, manifest);
      const loadReq: WorkerLoadSceneRequest = {
        type: 'load-scene',
        requestId: loadEpoch,
        arenaId,
        arenaXml,
        propsXml,
        robotXml,
        robotManifest: manifest,
        ...(controllerSource !== undefined ? { controllerSource } : {}),
        ...(sharedControllers !== undefined ? { sharedControllers } : {}),
        spawnPosition,
        spawnYawRad,
        collisionMeshes,
        remoteObstacles,
      };
      // Dispatch `load-scene` BEFORE any uncached XML collider parse so WASM compilation
      // starts immediately on the worker thread in parallel, guarded by the load watchdog.
      this.startLoadWatchdog();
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
          } catch { /* intentionally ignored: malformed mock XML in unit tests falls back cleanly until MuJoCo scene-loaded arrives */ }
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
