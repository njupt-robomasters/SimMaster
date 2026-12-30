import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArenaId } from '@/contracts';
import { RobotManifestRegistry, type RobotManifest } from '../../index';
import type { WorkerLoadSceneRequest, WorkerStepRequest } from '../MujocoDirectCore';
import { getDefaultSpawnPose, sampleArenaFloorZ } from '../KinematicFallbackWorld';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

const registry = new RobotManifestRegistry();
let nextReqId = 1000;

export function loadManifest(profileId: 'wheel_leg' | 'tunnel_sentry'): RobotManifest {
  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  const manifest = JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8')) as RobotManifest;
  registry.register(manifest);
  return manifest;
}

export function loadRealSceneRequest(
  arenaId: ArenaId,
  profileId: 'wheel_leg' | 'tunnel_sentry',
  robotId: number,
  options?: {
    spawnYawOverride?: number;
    arenaXmlOverride?: string;
    spawnPosOverride?: { x: number; y: number; z: number };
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
  const floorZ = sampleArenaFloorZ(arenaId, spawn.position.x, spawn.position.y);

  return {
    type: 'load-scene',
    requestId: nextReqId++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    spawnPosition: options?.spawnPosOverride ?? {
      x: spawn.position.x,
      y: spawn.position.y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: options?.spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
  };
}

export function makeStep(yawRad: number, overrides: Partial<WorkerStepRequest> = {}): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016,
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
    spinAccelRadS2: 100,
    ...overrides,
  };
}
