import type { ArenaId, DirectControlInput, SimPerformanceStats, Vec3Tuple } from '@/contracts';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from '../types';
import {
  getDefaultSpawnPose,
  KinematicFallbackWorld,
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

export interface PhysicsBridgeOptions {
  assetBaseUrl?: string;
  enableWasmWorker?: boolean;
}

export interface PhysicsStepOutput {
  localOverpowerTripped: boolean;
  measuredStepMs: number;
  engineBackend: SimPerformanceStats['engineBackend'];
}

/**
 * Seamless Physics Bridge:
 * - Always runs `KinematicFallbackWorld` instantaneously so 60–120 FPS driving, jumping,
 *   wheel-leg crouch, tunnel-sentry fold, spin-top, and headless Vitest tests work everywhere.
 * - When running in a browser with Web Worker support, loads `mujoco-js` WASM inside
 *   `mujoco.worker.ts`, mounts arena/props/robot MJCF + collision STLs into Emscripten MEMFS,
 *   and seamlessly upgrades local rigid-body stepping to `'mujoco-wasm'` if XML compiles cleanly.
 */
export class PhysicsBridge {
  private readonly fallback = new KinematicFallbackWorld();
  private readonly assetBaseUrl: string;
  private readonly enableWasmWorker: boolean;

  private worker: Worker | null = null;
  private wasmReady = false;
  private workerBusy = false;
  private lastWorkerStepMs = 0;
  private latestWorkerState: WorkerStateResponse | null = null;
  private requestCounter = 0;
  private activeLoadRequestId = 0;

  constructor(options: PhysicsBridgeOptions = {}) {
    this.assetBaseUrl = (options.assetBaseUrl ?? './assets').replace(/\/+$/, '');
    this.enableWasmWorker = options.enableWasmWorker ?? true;
  }

  get engineBackend(): SimPerformanceStats['engineBackend'] {
    return this.wasmReady ? 'mujoco-wasm' : 'fallback-kinematic';
  }

  getFallbackWorld(): KinematicFallbackWorld {
    return this.fallback;
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    this.fallback.setRobotParameters(params);
  }

  setChassisPowerLimit(robotId: number, limitW: number, cutSeconds = 0): void {
    this.fallback.setChassisPowerLimit(robotId, limitW, cutSeconds);
  }

  uprightRobot(robotId: number): void {
    this.fallback.uprightRobot(robotId);
    const s = this.fallback.getRobotState(robotId);
    if (s && this.wasmReady && this.worker) {
      const msg: WorkerResetPoseRequest = {
        type: 'set-pose',
        position: s.position,
        yawRad: s.gimbalWorldYawRad,
      };
      this.worker.postMessage(msg);
    }
  }

  returnToSpawn(robotId: number): void {
    this.fallback.returnToSpawn(robotId);
    const s = this.fallback.getRobotState(robotId);
    if (s && this.wasmReady && this.worker) {
      const msg: WorkerResetPoseRequest = {
        type: 'set-pose',
        position: s.position,
        yawRad: s.gimbalWorldYawRad,
      };
      this.worker.postMessage(msg);
    }
  }

  setGimbalAngles(robotId: number, worldYawRad: number, pitchRad: number): void {
    this.fallback.setGimbalAngles(robotId, worldYawRad, pitchRad);
  }

  spawnRobot(robotId: number, manifest: RobotManifest, spawn?: RobotSpawnPose): void {
    this.fallback.spawnRobot(robotId, manifest, spawn);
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
    this.wasmReady = false;
    this.workerBusy = false;
    this.latestWorkerState = null;

    this.fallback.setArena(arenaId);
    this.fallback.spawnRobot(localRobotId, localManifest);
    for (const r of additionalRobots) {
      if (r.robotId !== localRobotId) {
        this.fallback.spawnRobot(r.robotId, r.manifest);
      }
    }

    if (!this.enableWasmWorker || typeof Worker === 'undefined' || typeof fetch !== 'function') {
      return;
    }

    // Attempt asynchronous upgrade to MuJoCo WASM worker (never blocks instant fallback startup)
    void this.tryUpgradeToMujocoWorker(arenaId, localRobotId, localManifest, customPhysicsAssets);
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
    const res = this.fallback.step(
      localRobotId,
      localDtSec,
      worldDtSec,
      input,
      powerLimitEnabled,
      tripEnabled,
      remoteMotion,
    );

    if (this.wasmReady && this.worker) {
      if (this.latestWorkerState) {
        const ws = this.latestWorkerState;
        // Blend/apply authoritative rigid-body pose from MuJoCo WASM when finite
        if (
          Number.isFinite(ws.position.x) &&
          Number.isFinite(ws.position.y) &&
          Number.isFinite(ws.position.z) &&
          ws.position.z > -1.0 &&
          ws.position.z < 10.0
        ) {
          this.fallback.setRobotPoseDirect(
            localRobotId,
            ws.position,
            ws.orientation,
            ws.joints,
            ws.linearVelocity,
            ws.angularVelocity,
          );
        }
      }

      if (!this.workerBusy && localDtSec > 0) {
        const localState = this.fallback.getRobotState(localRobotId);
        if (localState) {
          this.workerBusy = true;
          const stepMsg: WorkerStepRequest = {
            type: 'step',
            dtSec: localDtSec,
            moveForward: input.moveForward,
            moveRight: input.moveRight,
            spinTop: input.spinTop,
            jump: input.jump,
            gimbalWorldYawRad: localState.gimbalWorldYawRad,
            gimbalPitchRad: localState.gimbalPitchRad,
            driveCutActive: localState.chassisCutSeconds > 0,
          };
          this.worker.postMessage(stepMsg);
        }
      }
    }

    const localMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const measuredStepMs = this.wasmReady ? Math.max(localMs, this.lastWorkerStepMs) : localMs;
    return {
      localOverpowerTripped: res.localOverpowerTripped,
      measuredStepMs,
      engineBackend: this.engineBackend,
    };
  }

  getRobotState(robotId: number): PhysicsRobotState | null {
    return this.fallback.getRobotState(robotId);
  }

  getAllRobotStates(): PhysicsRobotState[] {
    return this.fallback.getAllRobotStates();
  }

  getRobotPositionsMap(): Map<number, Vec3Tuple> {
    const map = new Map<number, Vec3Tuple>();
    for (const s of this.fallback.getAllRobotStates()) {
      map.set(s.robotId, s.position);
    }
    return map;
  }

  dispose(): void {
    this.wasmReady = false;
    this.workerBusy = false;
    this.latestWorkerState = null;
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

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    try {
      const worker = new Worker(new URL('./mujoco.worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent<MujocoWorkerOutbound>) => {
        const msg = ev.data;
        if (msg.type === 'scene-loaded') {
          if (msg.requestId === this.activeLoadRequestId) {
            this.wasmReady = msg.ok;
          }
        } else if (msg.type === 'state') {
          this.workerBusy = false;
          this.lastWorkerStepMs = msg.stepDurationMs;
          this.latestWorkerState = msg;
        }
      };
      worker.onerror = () => {
        this.wasmReady = false;
        this.workerBusy = false;
      };
      this.worker = worker;
      return worker;
    } catch {
      return null;
    }
  }

  private async tryUpgradeToMujocoWorker(
    arenaId: ArenaId,
    localRobotId: number,
    manifest: RobotManifest,
    customPhysicsAssets?: {
      robotXml: string;
      collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }>;
    },
  ): Promise<void> {
    const worker = this.ensureWorker();
    if (!worker) return;

    try {
      const arenaXmlResp = await fetch(`${this.assetBaseUrl}/arenas/${arenaId}/physics/arena.xml`);
      if (!arenaXmlResp.ok) return;
      const arenaXml = await arenaXmlResp.text();

      let propsXml: string | undefined;
      if (arenaId === 'rmuc2027_7v7') {
        const propsResp = await fetch(`${this.assetBaseUrl}/arenas/${arenaId}/physics/props.xml`);
        if (propsResp.ok) propsXml = await propsResp.text();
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
        const robotBase = `${this.assetBaseUrl}/robots/${encodeURIComponent(manifest.profileId)}`;
        const robotXmlResp = await fetch(`${robotBase}/${manifest.physicsPath}`);
        if (!robotXmlResp.ok) return;
        robotXml = await robotXmlResp.text();

        // Discover referenced collision STL mesh files inside <asset><mesh file="..."/>
        const meshPaths = new Set<string>();
        const regex = /<mesh[^>]+file="([^"]+)"/g;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(robotXml)) !== null) {
          meshPaths.add(match[1]);
        }

        const physicsDir = manifest.physicsPath.includes('/')
          ? manifest.physicsPath.slice(0, manifest.physicsPath.lastIndexOf('/'))
          : '';
        for (const rel of meshPaths) {
          const fetchPath = physicsDir ? `${robotBase}/${physicsDir}/${rel}` : `${robotBase}/${rel}`;
          const meshResp = await fetch(fetchPath);
          if (!meshResp.ok) return; // Missing STL -> stay cleanly on fallback
          const buf = await meshResp.arrayBuffer();
          collisionMeshes.push({ relativePath: rel, bytes: buf });
          transferables.push(buf);
        }
      }

      const spawn = getDefaultSpawnPose(arenaId, localRobotId);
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
          x: spawn.position.x,
          y: spawn.position.y,
          z: spawn.position.z + manifest.standingPose.baseHeightM,
        },
        spawnYawRad: spawn.yawRad,
        collisionMeshes,
      };
      worker.postMessage(loadReq, transferables);
    } catch {
      this.wasmReady = false;
    }
  }
}
