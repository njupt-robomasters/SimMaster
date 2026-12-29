import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { ArenaSceneManager } from '../ArenaSceneManager';
import { AssetModelLoader } from '../AssetModelLoader';
import { ThreeJsRenderBackend } from '../ThreeJsRenderBackend';
import { createEnergyRunePatternTextures } from '../props/arenaPropTextures';

it('uploads every dark and lit rune texture during scene prewarming only when the prop is present', async () => {
  const backend = new ThreeJsRenderBackend();
  const scene = new THREE.Scene();
  const arenaManager = new ArenaSceneManager(scene, new AssetModelLoader(), false);
  const patterns = createEnergyRunePatternTextures();
  const initTexture = vi.fn();
  Object.assign(backend, { scene, arenaManager, renderer: { initTexture, dispose: vi.fn() } });
  Object.assign(arenaManager, { energyRunePatterns: patterns });
  try {
    await backend.prewarmSceneAsync();
    expect(initTexture).not.toHaveBeenCalled();

    Object.assign(arenaManager, { propLightTargets: [{ hasRunePatternUvs: true }] });
    await backend.prewarmSceneAsync();
    const uploaded = initTexture.mock.calls.map(([texture]) => texture);
    expect(uploaded).toEqual([
      patterns.smallBullseye, patterns.largeBullseye, patterns.lockedBullseye, patterns.completedBullseye,
      patterns.lockedArm, patterns.completedArm, patterns.progressArmTexture,
      patterns.lockedLargeArmTexture, patterns.flowArmTexture,
    ]);
    expect(new Set(uploaded).size).toBe(uploaded.length);
  } finally {
    backend.dispose();
  }
});
