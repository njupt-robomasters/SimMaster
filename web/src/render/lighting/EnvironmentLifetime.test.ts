import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ArenaEnvironmentAndLighting, type PmremGeneratorLike, waitForSceneInitialHdrReady,
} from '../ArenaEnvironmentAndLighting';
import { AssetModelLoader } from '../AssetModelLoader';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('disposes a superseded async PMREM result without rebinding the active map', async () => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const hdr = new THREE.DataTexture(new Uint8Array([1, 2, 3, 255]), 1, 1);
  vi.spyOn(loader, 'getCachedHdr').mockReturnValue(hdr);
  const court = new THREE.MeshStandardMaterial();
  const environment = new ArenaEnvironmentAndLighting(scene, loader, true, () => ({
    venue: [], court: [court], prop: [],
  }));
  const notify = vi.fn();
  environment.setEnvironmentListener(notify);
  const stale = { texture: new THREE.Texture(), dispose: vi.fn() };
  const current = { texture: new THREE.Texture(), dispose: vi.fn() };
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const generator: PmremGeneratorLike = {
    fromScene: vi.fn(), fromEquirectangular: () => current, dispose: vi.fn(),
  };
  const bake = vi.fn(async () => { await pending; return stale; });
  try {
    environment.initEnvironment({ ...generator, fromEquirectangularAsync: bake }, 'first.hdr');
    const first = waitForSceneInitialHdrReady(scene);
    await Promise.resolve();
    expect(bake).toHaveBeenCalledOnce();
    environment.initEnvironment(generator, 'second.hdr');
    expect(await waitForSceneInitialHdrReady(scene)).toBe(true);
    finish();
    expect(await first).toBe(false);
    expect(scene.environment).toBe(current.texture);
    expect(court.envMap).toBe(current.texture);
    expect(notify).toHaveBeenCalledExactlyOnceWith(current.texture);
    expect(stale.dispose).toHaveBeenCalledOnce();
    expect(current.dispose).not.toHaveBeenCalled();
  } finally {
    finish();
    environment.dispose();
    loader.dispose();
    court.dispose();
    hdr.dispose();
    stale.texture.dispose();
    current.texture.dispose();
  }
  expect(current.dispose).toHaveBeenCalledOnce();
  expect(stale.dispose).toHaveBeenCalledOnce();
});

it('cancels HDR readiness waiters and avoids procedural baking after teardown', async () => {
  vi.useFakeTimers();
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(loader, 'loadHdr').mockImplementation(async () => { await pending; return null; });
  vi.spyOn(loader, 'canSkipProceduralPmremFallback').mockReturnValue(true);
  const environment = new ArenaEnvironmentAndLighting(scene, loader, true, () => ({
    venue: [], court: [], prop: [],
  }));
  const fromScene = vi.fn();
  environment.initEnvironment({ fromScene, fromEquirectangular: vi.fn(), dispose: vi.fn() });
  const first = waitForSceneInitialHdrReady(scene, 5000);
  const second = waitForSceneInitialHdrReady(scene, 2000);
  environment.dispose();
  finish();
  expect(await Promise.all([first, second])).toEqual([false, false]);
  expect(await waitForSceneInitialHdrReady(scene)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(fromScene).not.toHaveBeenCalled();
  loader.dispose();
});
