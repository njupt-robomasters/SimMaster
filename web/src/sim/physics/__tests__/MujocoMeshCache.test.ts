import type { MjData } from 'mujoco-js';
import { expect, it } from 'vitest';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { MujocoMeshCache } from '../mujocoMeshCache';
import { MJ_OBJ_GEOM } from '../mujocoWorkerTypes';
import { loadRealSceneRequest, makeIdleStep } from './physicsFixture';
import { physics } from './tunnelVisualProbe';

function variant(scale: number) {
  const req = loadRealSceneRequest('lab_flat', 'tunnel_sentry', 7);
  // Keep path, robot ID, XML, STL header and byte count fixed. Only geometry differs.
  const body = req.collisionMeshes.find(m => m.relativePath === 'collision/base_link_col.stl')!;
  const stl = new DataView(body.bytes);
  const faces = stl.getUint32(80, true);
  expect(body.bytes.byteLength).toBe(84 + faces * 50);
  for (let face = 0; face < faces; face++) {
    const start = 84 + face * 50 + 12; // Skip the face normal.
    for (let p = start; p < start + 36; p += 4) {
      stl.setFloat32(p, stl.getFloat32(p, true) * scale, true);
    }
  }
  return req;
}

function baseRadius(engine: MujocoDirectEngine): number {
  const { mujoco, model } = physics(engine);
  const id = mujoco.mj_name2id(model, MJ_OBJ_GEOM, 'base_link_col_geom');
  expect(id).toBeGreaterThanOrEqual(0);
  return model.geom_rbound[id];
}

it('reuses mesh paths across new request IDs and reordered files without growing the WASM heap', async () => {
  const engine = new MujocoDirectEngine();
  try {
    const req = loadRealSceneRequest('rmul2027_3v3', 'tunnel_sentry', 7);
    const module = await engine.ensureLoaded();
    let warmBytes = 0;
    for (let i = 0; i < 20; i++) {
      req.collisionMeshes.reverse();
      const result = await engine.loadScene({ ...req, requestId: i });
      expect(result.ok, result.error).toBe(true);
      expect(result.requestId).toBe(i);
      const { mujoco, data } = physics(engine);
      expect(mujoco === module).toBe(true);
      const bytes = data.qpos.buffer.byteLength;
      if (i === 3) warmBytes = bytes;
      if (i > 3) expect(bytes).toBe(warmBytes);
    }
  } finally {
    engine.dispose();
  }
});

it('reloads modified STLs under the same name and retires both states before replacing a full module', async () => {
  const engine = new MujocoDirectEngine();
  try {
    const original = await engine.ensureLoaded();
    let radius = 0;
    for (let i = 0; i < 8; i++) {
      const scale = 1 + i / 100;
      const result = await engine.loadScene(variant(scale));
      expect(result.ok, result.error).toBe(true);
      expect(physics(engine).mujoco === original).toBe(true);
      if (!i) radius = baseRadius(engine);
      expect(baseRadius(engine)).toBeCloseTo(radius * scale, 5);
    }
    const { data, model } = physics(engine);
    const { projectionData } = engine as unknown as { projectionData: MjData };
    // Queue the same new geometry twice across a module boundary.
    const next = variant(1.08);
    const loads = [{ ...next, requestId: 101 }, { ...variant(1.08), requestId: 102 }];
    const replies = await Promise.all(loads.map(req => engine.loadScene(req)));
    expect(replies.map(r => r.requestId)).toEqual(loads.map(r => r.requestId));
    for (const reply of replies) expect(reply.ok, reply.error).toBe(true);
    expect([model, data, projectionData].every(handle => handle.isDeleted())).toBe(true);
    expect(original.FS.readdir('/working')).toEqual(['.', '..']);
    const current = await engine.ensureLoaded();
    expect(current !== original).toBe(true);
    expect(baseRadius(engine)).toBeCloseTo(radius * 1.08, 5);
    const restored = await engine.loadScene(variant(1));
    expect(restored.ok, restored.error).toBe(true);
    expect(physics(engine).mujoco === current).toBe(true);
    expect(baseRadius(engine)).toBeCloseTo(radius, 5);
    expect(engine.step(makeIdleStep(next.spawnYawRad))?.circuitBreakerTrips).toBe(0);
  } finally {
    engine.dispose();
  }
});

it('charges source bytes once and lets a single oversized mesh reuse its module', () => {
  const cache = new MujocoMeshCache();
  const small = [{ relativePath: 'body.stl', bytes: new ArrayBuffer(100) }];
  const large = [{ relativePath: 'body.stl', bytes: new ArrayBuffer(2 * 1024 * 1024 + 1) }];
  expect(cache.reserve(small).replaceModule).toBe(false);
  const first = cache.reserve(large);
  expect(first.replaceModule).toBe(true);
  expect(cache.reserve(large)).toEqual({ sceneDir: first.sceneDir, replaceModule: false });
  expect(cache.reserve(small).replaceModule).toBe(true);
});
