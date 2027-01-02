import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import {
  createWebGpuFloorPrintMaterial, createWebGpuLabGridMaterial, createWebGpuLabSkyMaterial,
  createWebGpuPostSharpPipeline,
} from '../WebGpuNodeMaterials';
import { createDrawingBufferGrade } from './DrawingBufferGrade';

it('builds the lab and lossless decal materials from the real TSL factories', async () => {
  const atlas = new THREE.Texture();
  const [sky, grid, decal] = await Promise.all([
    createWebGpuLabSkyMaterial(), createWebGpuLabGridMaterial(),
    createWebGpuFloorPrintMaterial(atlas, 8192, 4096),
  ]);
  try {
    expect(sky).toMatchObject({ side: THREE.BackSide, fog: false, depthWrite: false, toneMapped: false });
    expect(grid).toMatchObject({ roughness: 0.72, metalness: 0.04 });
    expect(decal).toMatchObject({
      transparent: true, depthWrite: false, roughness: 0.88, metalness: 0, envMapIntensity: 0.14,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
  } finally {
    for (const item of [sky, grid, decal, atlas]) item.dispose();
  }
});

it('uses the pending warm size then returns to the live drawing buffer on the next grade pass', async () => {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const resetRendererState = vi.fn();
  const restoreRendererState = vi.fn();
  const grade = createDrawingBufferGrade({
    ...webgpu, RendererUtils: { ...webgpu.RendererUtils, resetRendererState, restoreRendererState },
  }, tsl, tsl.vec4(0.2, 0.4, 0.6, 1));
  const renderer = {
    getDrawingBufferSize: vi.fn((size: THREE.Vector2) => size.set(1280, 720)),
    setRenderTarget: vi.fn<(target: THREE.RenderTarget) => void>(),
    render: vi.fn(),
  };
  const frame = Object.assign(new webgpu.NodeFrame(), { renderer });
  const node = grade.gradedTexNode.passNode;
  try {
    grade.setWarmSize({ width: 1920, height: 1080 });
    node.updateBefore(frame);
    expect(renderer.getDrawingBufferSize).not.toHaveBeenCalled();
    expect(grade.invSizeUniform.value.toArray()).toEqual([1 / 1920, 1 / 1080]);
    const target = renderer.setRenderTarget.mock.calls[0][0];
    expect(target.texture).toBe(grade.gradedTexNode.value);
    expect(target.width).toBe(1920);
    expect(target.height).toBe(1080);

    grade.setWarmSize(undefined);
    node.updateBefore(frame);
    expect(renderer.getDrawingBufferSize).toHaveBeenCalledOnce();
    expect(grade.invSizeUniform.value.toArray()).toEqual([1 / 1280, 1 / 720]);
    expect(renderer.setRenderTarget.mock.calls[1][0]).toBe(target);
    expect(target.width).toBe(1280);
    expect(target.height).toBe(720);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(resetRendererState).toHaveBeenCalledTimes(2);
    expect(restoreRendererState).toHaveBeenCalledTimes(2);
  } finally {
    grade.dispose();
  }
});

it('restores the live render target, tone mapping, color space and XR state after a failed warm draw', async () => {
  const previous = new THREE.RenderTarget(64, 64);
  const setRenderTarget = vi.fn<(target: THREE.RenderTarget) => void>();
  const renderer = {
    toneMapping: THREE.ACESFilmicToneMapping,
    outputColorSpace: THREE.SRGBColorSpace,
    xr: { enabled: true },
    getRenderTarget: () => previous,
    setRenderTarget,
    render: vi.fn(() => { throw new Error('Interrupted draw'); }),
  };

  const pipeline = await createWebGpuPostSharpPipeline(
    renderer, new THREE.Scene(), new THREE.PerspectiveCamera(),
    { msaaEnabled: false, bloomStrength: 0.1, bloomThreshold: 2.5, bloomRadius: 0.25, sharpness: 0.3 },
  );
  try {
    expect(pipeline.bloomStrengthUniform.value).toBe(0.1);
    expect(pipeline.bloomRadiusUniform.value).toBe(0.25);
    expect(pipeline.bloomThresholdUniform.value).toBe(2.5);
    expect(pipeline.sharpnessUniform.value).toBe(0.3);
    expect(() => pipeline.warm(960, 540, 0.75)).toThrow('Interrupted draw');
    expect(setRenderTarget.mock.calls[0][0]).toMatchObject({ width: 4, height: 4 });
    expect(setRenderTarget).toHaveBeenLastCalledWith(previous);
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(renderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
    expect(renderer.xr.enabled).toBe(true);
  } finally {
    pipeline.disposeResources();
    previous.dispose();
  }
});

it('builds the WebGPU post pipeline without BloomNode when bloomEnabled is false', async () => {
  const renderer = {
    toneMapping: THREE.ACESFilmicToneMapping,
    outputColorSpace: THREE.SRGBColorSpace,
    xr: { enabled: false },
    getRenderTarget: () => null,
    setRenderTarget: vi.fn(),
    render: vi.fn(),
  };

  const pipeline = await createWebGpuPostSharpPipeline(
    renderer, new THREE.Scene(), new THREE.PerspectiveCamera(),
    { msaaEnabled: false, bloomEnabled: false, bloomStrength: 0, bloomThreshold: 2.55, bloomRadius: 0.16, sharpness: 0.26 },
  );
  try {
    expect(pipeline.bloomEnabled).toBe(false);
    expect(pipeline.bloomStrengthUniform.value).toBe(0);
    expect(pipeline.sharpnessUniform.value).toBe(0.26);
  } finally {
    pipeline.disposeResources();
  }
});
