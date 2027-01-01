import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArenaId, DirectControlInput } from '@/contracts';
import { RAD_TO_DEG, type RobotManifest } from '../../index';
import type { WorkerLoadSceneRequest, WorkerRobotObstacle, WorkerStepRequest } from '../MujocoDirectCore';
import { getDefaultSpawnPose, sampleArenaFloorZ } from '../KinematicFallbackWorld';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

let nextReqId = 1000;

export function loadManifest(profileId: 'wheel_leg' | 'tunnel_sentry'): RobotManifest {
  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  return JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8')) as RobotManifest;
}

export function loadRealSceneRequest(
  arenaId: ArenaId,
  profileId: 'wheel_leg' | 'tunnel_sentry',
  robotId: number,
  options?: {
    spawnYawOverride?: number;
    arenaXmlOverride?: string;
    spawnPosOverride?: { x: number; y: number; z?: number };
    remoteObstacles?: readonly WorkerRobotObstacle[];
  },
): WorkerLoadSceneRequest {
  const arenaDir = path.join(ASSETS_ROOT, 'arenas', arenaId, 'physics');
  const arenaXml =
    options?.arenaXmlOverride ?? fs.readFileSync(path.join(arenaDir, 'mujoco.xml'), 'utf8');
  const propsPath = path.join(arenaDir, 'props.xml');
  const propsXml =
    !options?.arenaXmlOverride && fs.existsSync(propsPath)
      ? fs.readFileSync(propsPath, 'utf8')
      : undefined;

  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  const manifest = loadManifest(profileId);
  const physicsPath = manifest.physicsPath;
  const robotXml = fs.readFileSync(path.join(robotDir, physicsPath), 'utf8');
  const physicsDir = path.dirname(path.join(robotDir, physicsPath));

  const meshPaths = new Set<string>();
  const regex = /<mesh[^>]+file="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(robotXml)) !== null) {
    meshPaths.add(match[1]);
  }

  const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
  for (const rel of meshPaths) {
    const buf = fs.readFileSync(path.join(physicsDir, rel));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    collisionMeshes.push({ relativePath: rel, bytes: ab });
  }

  const spawn = getDefaultSpawnPose(arenaId, robotId);
  const { x, y } = options?.spawnPosOverride ?? spawn.position;
  const z = options?.spawnPosOverride?.z ?? sampleArenaFloorZ(arenaId, x, y) + manifest.standingPose.baseHeightM;

  return {
    type: 'load-scene',
    requestId: nextReqId++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    spawnPosition: { x, y, z },
    spawnYawRad: options?.spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
    remoteObstacles: options?.remoteObstacles,
  };
}

export function makeIdleStep(yawRad: number, overrides: Partial<WorkerStepRequest> = {}): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016, // 6.4 substeps at 0.0025s -> 100 frames = 640 substeps (1.6s)
    moveForward: 0,
    moveRight: 0,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    legStance: 'middle',
    wantFold: false,
    gimbalWorldYawRad: yawRad,
    gimbalPitchRad: 0,
    driveCutActive: false,
    jumpHeightM: 0.45,
    wheelFriction: 1.0,
    ...overrides,
  };
}

export function makeStep(yawRad: number, overrides: Partial<WorkerStepRequest> = {}): WorkerStepRequest {
  return makeIdleStep(yawRad, { spinAccelRadS2: 100, ...overrides });
}

export function makeControlInput(overrides: Partial<DirectControlInput> = {}): DirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    jump: false,
    crouchOrFold: false,
    boostCap: false,
    cameraMode: 1,
    freeFlyUp: 0,
    freeFlyFast: false,
    ...overrides,
  };
}

export function rollPitchDegFromQuat(q: { x: number; y: number; z: number; w: number }): {
  rollDeg: number;
  pitchDeg: number;
} {
  // Body-to-world 3x3 matrix entries needed for MuJoCo Z-up pitchUp & rollRight
  const { x, y, z, w } = q;
  const rm6 = 2 * (x * z - w * y);
  const rm7 = 2 * (y * z + w * x);
  const rm8 = 1 - 2 * (x * x + y * y);
  const pitchRad = Math.asin(Math.max(-1, Math.min(1, rm6)));
  const rollRad = Math.atan2(rm7, rm8);
  return {
    rollDeg: rollRad * RAD_TO_DEG,
    pitchDeg: pitchRad * RAD_TO_DEG,
  };
}

export function makeRealAssetsFetch(): typeof fetch {
  return async (input) => {
    const raw = typeof input === 'string' ? input : input.toString();
    const cleaned = raw.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
    const fullPath = path.join(ASSETS_ROOT, ...cleaned.split('/'));
    if (!fs.existsSync(fullPath)) {
      return new Response('Not found', { status: 404 });
    }
    const bytes = fs.readFileSync(fullPath);
    return new Response(bytes, { status: 200 });
  };
}
