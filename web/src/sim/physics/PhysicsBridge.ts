import type {
  ArenaId,
  DirectControlInput,
  McuHilPosePayload,
  RenderPropState,
  SimPerformanceStats,
  Vec3Tuple,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from '../types';
import { DEFAULT_ROBOT_PARAMETERS } from '../types';
import { yawFromQuat } from '../math3d';
import {
  KinematicFallbackWorld,
  type RemoteRobotMotionTarget,
  type RobotSpawnPose,
} from './KinematicFallbackWorld';
import type { WorkerResetPoseRequest, WorkerRobotObstacle } from './mujocoWorkerTypes';
import type { ArenaBallisticsCollider } from './ArenaBallisticsCollider';
import type { CollisionDebugFrame } from './collisionDebug';
import { placeAtSpawn, recordedSpawn, scenePlacement } from './physicsPlacement';
import type { CustomPhysicsAssets, PhysicsAssetUrlResolver } from './PhysicsSceneAssets';
import { PhysicsWorkerSession, type PhysicsBridgeOptions, type PhysicsErrorInfo } from './PhysicsWorkerSession';
import {
  applyWorkerEnergy,
  initialDrivePower,
  kinematicEnergyTelemetry,
  workerEnergyTelemetry,
  type LocalChassisEnergySnapshot,
} from './physicsEnergy';

export type { PhysicsAssetUrlResolver } from './PhysicsSceneAssets';
export type { LocalChassisEnergySnapshot } from './physicsEnergy';
export {
  formatPhysicsLoadErrorMessage,
  type PhysicsBridgeOptions,
  type PhysicsErrorCode,
  type PhysicsErrorInfo,
} from './PhysicsWorkerSession';

export interface PhysicsStepOutput {
  localOverpowerTripped: boolean;
  measuredStepMs: number;
  engineBackend: SimPerformanceStats['engineBackend'];
  physicsError: PhysicsErrorInfo | null;
}

export type ExternalLocalPose = Pick<McuHilPosePayload,
  'robotId' | 'profileId' | 'arenaId' | 'position' | 'orientation' | 'joints' |
  'linearVelocity' | 'angularVelocity' | 'gimbalYawRad' | 'gimbalPitchRad' | 'isGrounded'>;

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
  private readonly session: PhysicsWorkerSession;
  private readonly allowKinematicFallback: boolean;
  private externalLocalPose: ExternalLocalPose | null = null;
  private externalEnergy: LocalChassisEnergySnapshot | null = null;
  private lastAuthoritativeRemoteIds = new Set<number>();
  private parameters: RobotParameters = { ...DEFAULT_ROBOT_PARAMETERS };
  private localRobotId = 0;
  private localManifest: RobotManifest | null = null;
  private readonly pendingSpawnPoses = new Map<number, RobotSpawnPose>();
  private drive = initialDrivePower();

  constructor(options: PhysicsBridgeOptions = {}) {
    this.session = new PhysicsWorkerSession(options, {
      placement: (arenaId, initialRobotId, manifest) => {
        const id = this.localRobotId > 0 ? this.localRobotId : initialRobotId;
        return scenePlacement(
          this.fallback, arenaId, id, manifest, this.pendingSpawnPoses.get(id), this.lastAuthoritativeRemoteIds,
        );
      },
      onReady: () => this.replayPendingSpawn(),
    });
    this.allowKinematicFallback = options.allowKinematicFallback ?? !this.session.enabled;
  }

  setAssetUrlResolver(resolver?: PhysicsAssetUrlResolver): void {
    this.session.setAssetUrlResolver(resolver);
  }

  get engineBackend(): SimPerformanceStats['engineBackend'] {
    if (this.session.externalDrive) return 'local-native-mujoco';
    if (this.session.ready) return 'mujoco-wasm';
    if (this.allowKinematicFallback) return 'fallback-kinematic';
    return 'mujoco-wasm';
  }

  isWasmReady(): boolean {
    return this.session.ready;
  }

  getWorkerStepTimeSec(): number | undefined {
    return this.session.latestState?.simTimeSec;
  }

  isWasmLoading(): boolean {
    return this.session.loading;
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
    return this.session.matchesLoadedScene(arenaId, manifest, custom);
  }

  getPhysicsError(): PhysicsErrorInfo | null {
    return this.session.error;
  }

  waitForPendingLoad(): Promise<void> {
    return this.session.waitForPendingLoad();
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
    return this.session.getArenaCollider();
  }

  requestCollisionDebug(sceneId: number | undefined, receive: (frame: CollisionDebugFrame) => void): void {
    this.session.requestCollisionDebug(sceneId, this.externalLocalPose ?? undefined, receive);
  }

  stopCollisionDebug(): void {
    this.session.stopCollisionDebug();
  }

  setArenaCollider(collider: ArenaBallisticsCollider | null): void {
    this.session.setArenaCollider(collider);
  }

  getLatestPitchPivotWorld(): Vec3Tuple | undefined {
    return this.session.latestState?.pitchPivotWorld;
  }

  setExternalLocalPose(pose: ExternalLocalPose | null, enabled = pose !== null): void {
    this.externalLocalPose = pose;
    if (enabled === this.session.externalDrive) return;
    this.session.setExternalDrive(enabled);
    if (!enabled) this.externalEnergy = null;
    const previous = !enabled && this.session.enabled ? this.fallback.getRobotState(this.localRobotId) : null;
    if (previous) {
      // Hand direct control back at the final HIL pose, even while the scene is compiling.
      const resume = {
        position: previous.position, yawRad: yawFromQuat(previous.orientation),
        gimbalWorldYawRad: previous.gimbalWorldYawRad, gimbalPitchRad: previous.gimbalPitchRad,
      };
      if (this.session.ready) this.postWorkerSpawnPose(resume);
      else this.pendingSpawnPoses.set(previous.robotId, resume);
    }
  }

  setPropsState(props: RenderPropState): void {
    this.session.setPropsState(props);
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    this.parameters = { ...this.parameters, ...params };
    this.fallback.setRobotParameters(params);
  }

  setChassisPowerLimit(
    robotId: number,
    limitW: number,
    cutSeconds = 0,
    drivePowered?: boolean,
    gimbalPowered?: boolean,
    refereeDead?: boolean,
  ): void {
    const safeLimitW = Number.isFinite(limitW) ? Math.max(1, limitW) : 80;
    const safeCutSec = Number.isFinite(cutSeconds) ? Math.max(0, cutSeconds) : 0;
    this.fallback.setChassisPowerLimit(robotId, safeLimitW, safeCutSec, drivePowered, gimbalPowered, refereeDead);
    if (robotId === this.localRobotId || this.localRobotId === 0) {
      this.drive.limitW = safeLimitW;
      this.drive.limitEnabled = safeLimitW < 65535;
      this.drive.externalCutSeconds = safeCutSec;
      if (refereeDead !== undefined) this.drive.refereeDead = refereeDead;
      if (drivePowered !== undefined) {
        this.drive.drivePowered = drivePowered;
      }
      if (gimbalPowered !== undefined) {
        this.drive.gimbalPowered = gimbalPowered;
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
    if (this.session.externalDrive && robotId === this.localRobotId) {
      return this.externalEnergy ? { ...this.externalEnergy } : null;
    }
    const ws = this.session.latestState;
    if (this.session.ready && ws && robotId === this.localRobotId) {
      return workerEnergyTelemetry(ws, this.drive, this.parameters);
    }
    const state = this.fallback.getRobotState(robotId);
    return state ? kinematicEnergyTelemetry(state, this.drive, this.parameters) : null;
  }

  uprightRobot(robotId: number): void {
    this.fallback.uprightRobot(robotId);
    const s = this.fallback.getRobotState(robotId);
    if (s && this.session.ready && robotId === this.localRobotId) {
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
      this.session.setPose(msg, 'upright');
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
    const recordedPose = placeAtSpawn(this.fallback, this.session.arenaId, robotId, pose, this.localManifest);
    this.recordSpawn(robotId, recordedPose);
  }

  spawnRobot(robotId: number, manifest: RobotManifest, spawn?: RobotSpawnPose): void {
    if (robotId === this.localRobotId) {
      this.localManifest = manifest;
    }
    this.fallback.spawnRobot(robotId, manifest, spawn);
    if (spawn) this.recordSpawn(robotId, recordedSpawn(spawn, this.fallback.getRobotState(robotId)));
  }

  private recordSpawn(robotId: number, recordedPose: RobotSpawnPose): void {
    if (robotId === this.localRobotId && this.session.ready) {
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
    this.session.activateSeat();
    this.externalEnergy = null;
    this.localManifest = manifest;
    this.drive = initialDrivePower(manifest);
    this.spawnRobot(robotId, manifest, spawn);
  }

  private replayPendingSpawn(): void {
    const pendingSpawn = this.pendingSpawnPoses.get(this.localRobotId);
    if (pendingSpawn) {
      this.pendingSpawnPoses.delete(this.localRobotId);
      this.postWorkerSpawnPose(pendingSpawn);
    }
  }

  private postWorkerSpawnPose(pose: RobotSpawnPose): void {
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
    this.session.setPose(msg, 'spawn');
  }

  async loadArena(
    arenaId: ArenaId,
    localRobotId: number,
    localManifest: RobotManifest,
    additionalRobots: Array<{ robotId: number; manifest: RobotManifest }> = [],
    customPhysicsAssets?: CustomPhysicsAssets,
  ): Promise<void> {
    this.externalLocalPose = null;
    this.externalEnergy = null;
    this.localRobotId = localRobotId;
    this.localManifest = localManifest;
    this.pendingSpawnPoses.clear();
    this.drive = initialDrivePower(localManifest);
    this.lastAuthoritativeRemoteIds.clear();

    this.session.loadScene(arenaId, localRobotId, localManifest, customPhysicsAssets, () => {
      // Seed static spawn poses for rendering/camera orientation before WASM scene finishes loading
      this.fallback.setArena(arenaId);
      this.fallback.spawnRobot(localRobotId, localManifest);
      for (const r of additionalRobots) {
        if (r.robotId !== localRobotId) {
          this.fallback.spawnRobot(r.robotId, r.manifest);
        }
      }
    });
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
    let localOverpowerTripped = false;
    if (localRobotId > 0) this.localRobotId = localRobotId;
    this.drive.limitEnabled = powerLimitEnabled && this.drive.limitW < 65535;
    const authoritativeRemoteIds = new Set<number>();
    if (remoteMotion) {
      for (const r of remoteMotion) authoritativeRemoteIds.add(r.robotId);
    }
    this.lastAuthoritativeRemoteIds = authoritativeRemoteIds;

    const external = this.externalLocalPose;
    if (this.session.externalDrive) {
      if (external && external.robotId === localRobotId) {
        this.fallback.setGimbalAngles(localRobotId, external.gimbalYawRad, external.gimbalPitchRad);
        this.fallback.setRobotPoseDirect(
          localRobotId, external.position, external.orientation, external.joints,
          external.linearVelocity, external.angularVelocity, { isGrounded: external.isGrounded },
        );
      }
      this.fallback.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);
    } else if (this.session.ready) {
      localOverpowerTripped = this.session.step({
        world: this.fallback,
        localRobotId,
        localDtSec,
        worldDtSec,
        input,
        drive: this.drive,
        tripEnabled,
        remoteMotion,
        authoritativeRemoteIds,
        parameters: this.parameters,
      });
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
    const measuredStepMs = this.session.latestState?.stepDurationMs ?? localMs;
    return {
      localOverpowerTripped,
      measuredStepMs,
      engineBackend: this.engineBackend,
      physicsError: this.session.error,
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
    const energy = this.externalEnergy;
    if (this.session.externalDrive && energy && state.robotId === this.localRobotId) {
      return {
        ...state,
        chassisPowerWatts: energy.powerW, superCapEnergyRatio: energy.capacitorRatio,
        bufferEnergyJ: energy.bufferJ, chassisCutSeconds: Math.max(this.drive.externalCutSeconds, energy.cutSeconds),
      };
    }
    const ws = this.session.latestState;
    if (!this.session.ready || !ws || state.robotId !== this.localRobotId) return state;
    return applyWorkerEnergy(state, ws, this.drive);
  }

  getRobotPositionsMap(): Map<number, Vec3Tuple> {
    const map = new Map<number, Vec3Tuple>();
    for (const s of this.fallback.getAllRobotStates()) {
      map.set(s.robotId, s.position);
    }
    return map;
  }

  dispose(): void {
    this.externalLocalPose = null;
    this.externalEnergy = null;
    this.lastAuthoritativeRemoteIds.clear();
    this.pendingSpawnPoses.clear();
    this.localManifest = null;
    this.session.dispose();
  }
}
