import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import type { AssetManifest } from '@/contracts';
import { loadRobotZipPackageSync } from '../../RobotZipLoader';
import { WebLocalSession } from '../../WebLocalSession';
import { makeControlInput } from '../../physics/__tests__/physicsFixture';
import { InProcessRealMujocoWorker } from '../../physics/__tests__/PhysicsTestWorker';

const assets = resolve(__dirname, '../../../../../assets');

// Use a different ID so neither the built-in registry nor its geometry can mask a missing ZIP dependency.
function customBody(profile: string, customId: string) {
  const index: AssetManifest = JSON.parse(readFileSync(resolve(assets, 'manifest.json'), 'utf8'));
  const prefix = `robots/${profile}/`;
  const files: Record<string, Uint8Array> = {};
  for (const { path } of index.files) {
    if (!path.startsWith(prefix) || path.startsWith(prefix + 'local/')) continue;
    const relative = path.slice(prefix.length);
    const bytes = readFileSync(resolve(assets, path));
    if (relative === 'robot.json' || relative === 'model/materials.json') {
      const document = JSON.parse(bytes.toString());
      document.profileId = customId;
      files[relative] = new TextEncoder().encode(JSON.stringify(document));
    } else {
      files[relative] = new Uint8Array(bytes);
    }
  }
  return loadRobotZipPackageSync(zipSync(files, { level: 6 }));
}

it.each(['wheel_leg', 'tunnel_sentry'])('drives a bare %s ZIP through WebLocalSession and real MuJoCo WASM', async source => {
  const profileId = 'body_' + source;
  const result = customBody(source, profileId);
  expect(result.errors).toEqual([]);
  const body = result.package!;
  expect(body.local).toBeUndefined();
  const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
    if (!String(url).endsWith('/arenas/lab_flat/physics/mujoco.xml')) throw new Error('Unexpected asset ' + url);
    return new Response(readFileSync(resolve(assets, 'arenas/lab_flat/physics/mujoco.xml'), 'utf8'));
  });
  const worker = new InProcessRealMujocoWorker();
  const posted = vi.spyOn(worker, 'postMessage');
  const session = new WebLocalSession({
    workerFactory: () => worker, autoRunLoop: false, fetchImpl,
    enableWasmWorker: true, allowKinematicFallback: false, reportPhysicsErrorsToStore: false,
  });
  try {
    session.registerCustomRobotPackage(body);
    await session.startArena('lab_flat', 'none', profileId, 103);
    const physics = session.getPhysicsBridge();
    await physics.waitForPendingLoad();
    await worker.waitForSceneLoaded();
    expect(physics.isWasmReady()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const load = posted.mock.calls.map(([message]) => message).find(message => message.type === 'load-scene');
    expect(load?.robotManifest).toEqual(body.manifest);
    expect(load?.robotManifest).not.toHaveProperty('firmwareControls');
    expect(load?.collisionMeshes.length).toBe(body.collisionMeshes.length);
    physics.placeRobotAtSpawn(103, { position: { x: -2, y: 0, z: body.manifest.standingPose.baseHeightM }, yawRad: 0 });
    for (let frame = 0; frame < 70; frame++) {
      session.pushInput(makeControlInput({ moveForward: 1 }));
      session.stepFrame(0.016);
    }
    const robot = physics.getRobotState(103)!;
    expect(robot.profileId).toBe(profileId);
    expect(robot.position.x).toBeGreaterThan(-1.5);
    for (const joint of body.manifest.syncJoints) expect(Number.isFinite(robot.joints[joint]), joint).toBe(true);
    expect(session.getLatestRenderFrame().industrialCamera).toBeDefined();
    expect(worker.engine.getCircuitBreakerTrips()).toBe(0);
  } finally {
    session.dispose();
  }
}, 15000);
