import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArenaId, DirectControlInput, LegStance } from '@/contracts';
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

export function loadControllerSource(profileId: 'wheel_leg' | 'tunnel_sentry'): string | undefined {
  const controllerPath = path.join(ASSETS_ROOT, 'robots', profileId, 'local', 'controller.js');
  return fs.existsSync(controllerPath) ? fs.readFileSync(controllerPath, 'utf8') : undefined;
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
    controllerSourceOverride?: string | null;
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
  const controllerSource =
    options?.controllerSourceOverride === null
      ? undefined
      : (options?.controllerSourceOverride ?? loadControllerSource(profileId));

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
    ...(controllerSource !== undefined ? { controllerSource } : {}),
    spawnPosition: { x, y, z },
    spawnYawRad: options?.spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
    remoteObstacles: options?.remoteObstacles,
  };
}

/** Test-only convenience inputs translated to generic `robotActions` / `robotActionTriggers`. */
export interface TestStepOverrides extends Partial<WorkerStepRequest> {
  jump?: boolean;
  jumpJustPressed?: boolean;
  legStance?: LegStance;
  wantFold?: boolean;
}

export function buildTestRobotActions(
  overrides: Pick<TestStepOverrides, 'jump' | 'jumpJustPressed' | 'legStance' | 'wantFold' | 'robotActions' | 'robotActionTriggers'>,
  baseActions?: Readonly<Record<string, boolean>>,
): { robotActions: Record<string, boolean>; robotActionTriggers?: string[] } {
  const actions: Record<string, boolean> = {
    ...(baseActions ?? {}),
    ...(overrides.robotActions ?? {}),
  };
  const triggers = new Set<string>(overrides.robotActionTriggers ?? []);

  if (overrides.legStance !== undefined) {
    actions.leg_low = overrides.legStance === 'low';
    actions.leg_mid = overrides.legStance === 'middle';
    actions.leg_high = overrides.legStance === 'high';
  }
  if (overrides.wantFold !== undefined) {
    actions.fold = overrides.wantFold;
    actions.unfold = !overrides.wantFold;
  }
  if (overrides.jump !== undefined) {
    actions.jump = overrides.jump;
  }
  if (overrides.jumpJustPressed) {
    triggers.add('jump');
  }
  return {
    robotActions: actions,
    ...(triggers.size > 0 ? { robotActionTriggers: Array.from(triggers) } : {}),
  };
}

export function withTestStep(base: WorkerStepRequest, overrides: TestStepOverrides): WorkerStepRequest {
  const { jump, jumpJustPressed, legStance, wantFold, robotActions, robotActionTriggers, ...rest } = overrides;
  const mapped = buildTestRobotActions(
    { jump, jumpJustPressed, legStance, wantFold, robotActions, robotActionTriggers },
    base.robotActions,
  );
  return {
    ...base,
    ...rest,
    robotActions: mapped.robotActions,
    robotActionTriggers: mapped.robotActionTriggers,
  };
}

export function makeIdleStep(yawRad: number, overrides: TestStepOverrides = {}): WorkerStepRequest {
  const { jump, jumpJustPressed, legStance = 'middle', wantFold = false, robotActions, robotActionTriggers, ...rest } = overrides;
  const mapped = buildTestRobotActions({
    jump: jump ?? false,
    jumpJustPressed: jumpJustPressed ?? false,
    legStance,
    wantFold,
    robotActions,
    robotActionTriggers,
  });
  return {
    type: 'step',
    dtSec: 0.016, // 6.4 substeps at 0.0025s -> 100 frames = 640 substeps (1.6s)
    moveForward: 0,
    moveRight: 0,
    spinTop: false,
    spinDirection: 0,
    robotActions: mapped.robotActions,
    ...(mapped.robotActionTriggers ? { robotActionTriggers: mapped.robotActionTriggers } : {}),
    gimbalWorldYawRad: yawRad,
    gimbalPitchRad: 0,
    driveCutActive: false,
    jumpHeightM: 0.45,
    wheelFriction: 1.0,
    ...rest,
  };
}

export function makeStep(yawRad: number, overrides: TestStepOverrides = {}): WorkerStepRequest {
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
