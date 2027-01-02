import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { prewarmScene } from '../ScenePrewarm';
import { ScenePrewarmCache } from '../ScenePrewarmCache';
import { ViewportSize } from '../ViewportSettings';
import { createMockCanvas } from './mockCanvas';

it.each([false, true])('releases the WebGL target before shader linking, retired = %s', async retire => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const map = new THREE.Texture();
  const field = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map }));
  const venue = field.clone();
  scene.add(field, venue);
  const screen = new THREE.WebGLRenderTarget(4, 4);
  const hdr = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType });
  let active: THREE.RenderTarget | null = screen;
  let linking!: () => void;
  let complete!: () => void;
  const started = new Promise<void>(resolve => { linking = resolve; });
  const linked = new Promise<void>(resolve => { complete = resolve; });
  const render = vi.fn();
  const initTexture = vi.fn();
  const states: boolean[] = [];
  let stale = false;

  const warm = prewarmScene({
    scene, mainCamera: camera, arena: null, robots: null, isWebGpu: false,
    quality: () => DEFAULT_RENDER_QUALITY, size: new ViewportSize(),
    cache: new ScenePrewarmCache(), stale: () => stale,
    renderer: {
      domElement: createMockCanvas(),
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1,
      outputColorSpace: THREE.SRGBColorSpace,
      shadowMap: { enabled: true, type: THREE.PCFSoftShadowMap },
      setPixelRatio: vi.fn(), setSize: vi.fn(), render: vi.fn(), dispose: vi.fn(),
      getRenderTarget: () => active, setRenderTarget: target => { active = target; },
      initTexture,
      compileAsync(subset, mainCamera, lighting) {
        states.push(active === hdr && subset.children.length === 1 && lighting === scene && mainCamera === camera);
        linking();
        return linked;
      },
    },
    post: {
      pending: null, gpu: null,
      gl: {
        sceneTarget: hdr, msaaEnabled: false, render,
        warm: vi.fn(), setImaging: vi.fn(), resize: vi.fn(), dispose: vi.fn(),
      },
    },
  }, { yieldForBudget: async () => {} });

  try {
    await started;
    expect(states).toEqual([true]);
    expect(active).toBe(screen);
    expect(venue.visible).toBe(true);
    expect(field.frustumCulled).toBe(true);
    if (retire) {
      stale = true;
      active = null;
      venue.visible = false;
    }
    complete();
    await warm;
    expect(active).toBe(retire ? null : screen);
    expect(venue.visible).toBe(!retire);
    expect(states).toEqual(retire ? [true] : [true, true]);
    expect(render).toHaveBeenCalledTimes(retire ? 0 : 1);
    expect(initTexture).toHaveBeenCalledTimes(retire ? 0 : 1);
    if (!retire) expect(initTexture).toHaveBeenCalledWith(map);
  } finally {
    complete();
    await warm;
    screen.dispose();
    hdr.dispose();
    field.geometry.dispose();
    field.material.dispose();
    map.dispose();
  }
});

it('prewarms directly against the default framebuffer and skips post-render when WebGL post pipeline is bypassed', async () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const map = new THREE.Texture();
  const field = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map }));
  scene.add(field);
  const setRenderTarget = vi.fn();
  const initTexture = vi.fn();
  const compileAsync = vi.fn(async () => {});
  const stages: string[] = [];

  try {
    await prewarmScene({
      scene, mainCamera: camera, arena: null, robots: null, isWebGpu: false,
      quality: () => ({ ...DEFAULT_RENDER_QUALITY, preset: 'low', msaa: false, bloom: false }),
      size: new ViewportSize(),
      cache: new ScenePrewarmCache(), stale: () => false,
      renderer: {
        domElement: createMockCanvas(),
        toneMapping: THREE.ACESFilmicToneMapping,
        toneMappingExposure: 1,
        outputColorSpace: THREE.SRGBColorSpace,
        shadowMap: { enabled: true, type: THREE.PCFSoftShadowMap },
        setPixelRatio: vi.fn(), setSize: vi.fn(), render: vi.fn(), dispose: vi.fn(),
        getRenderTarget: () => null, setRenderTarget,
        initTexture, compileAsync,
      },
      post: { pending: null, gpu: null, gl: null },
    }, { yieldForBudget: async () => {}, onStage: (_f, label) => stages.push(label) });

    expect(compileAsync).toHaveBeenCalledTimes(1);
    expect(setRenderTarget).not.toHaveBeenCalled();
    expect(initTexture).toHaveBeenCalledWith(map);
    expect(stages).not.toContain('预热后处理管线');
    expect(stages.at(-1)).toBe('渲染管线预热完成');
  } finally {
    field.geometry.dispose();
    field.material.dispose();
    map.dispose();
  }
});
