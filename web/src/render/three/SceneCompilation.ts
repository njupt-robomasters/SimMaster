import * as THREE from 'three';
import type { RenderQualityConfig } from '@/contracts';
import type { WebGpuPostSharpPipelineHandle } from '../WebGpuNodeMaterials';
import type { ThreeScene } from './ThreeDevice';
import type { ViewportSize } from './ViewportSettings';

interface PassNodeLike {
  renderTarget?: THREE.RenderTarget;
  setPixelRatio?: (pixelRatio: number) => void;
  setSize?: (width: number, height: number) => void;
  getMRT?: () => unknown;
  dispose?: () => void;
}

export type BatchScope = <T>(operation: () => T) => T;

export function waitAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/** Match the format, depth attachment and sample count of the first WebGPU scene pass. */
export function scenePassTarget(
  gpu: WebGpuPostSharpPipelineHandle, size: ViewportSize, quality: RenderQualityConfig,
) {
  const pass = gpu.scenePass as PassNodeLike;
  pass.setPixelRatio?.(size.pixelRatio(quality));
  pass.setSize?.(size.width, size.height);
  const mrt = pass.getMRT?.() ?? null;
  if (pass.renderTarget) return { target: pass.renderTarget, mrt, owned: false };

  const target = new THREE.RenderTarget(16, 16, {
    type: THREE.HalfFloatType,
    samples: gpu.msaaEnabled ? 4 : 0,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const depth = new THREE.DepthTexture(16, 16);
  depth.isRenderTargetTexture = true;
  target.depthTexture = depth;
  return { target, mrt, owned: true };
}

/** Three r175 captures draw commands synchronously. Only the driver wait is
 * asynchronous. Never leave the HDR target bound while that promise is pending. */
export function compileWebGpuScene(
  { renderer, scene, mainCamera }: ThreeScene, pass: { target: THREE.RenderTarget; mrt: unknown },
): Promise<unknown> {
  const target = renderer.getRenderTarget?.() ?? null;
  const mrt = renderer.getMRT?.() ?? null;
  const { toneMapping, outputColorSpace } = renderer;
  try {
    renderer.setRenderTarget?.(pass.target);
    renderer.setMRT?.(pass.mrt);
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    return renderer.compileAsync!(scene, mainCamera);
  } finally {
    renderer.setRenderTarget?.(target);
    renderer.setMRT?.(mrt);
    renderer.toneMapping = toneMapping;
    renderer.outputColorSpace = outputColorSpace;
  }
}

/** A new sample count needs new scene pipelines. In three r175 compileAsync
 * does most of its work synchronously and reuses the previous quad's frustum.
 * Keep all lights and child meshes reachable, limiting only which drawables
 * match the camera layers. Restore the live scene before every yield. */
export async function compileScenePass(
  view: ThreeScene, size: ViewportSize,
  gpu: WebGpuPostSharpPipelineHandle, ratio: number, stale: () => boolean,
  inBatch: BatchScope = operation => operation(),
): Promise<void> {
  const pass = gpu.scenePass as PassNodeLike;
  if (!view.renderer.compileAsync || !pass.renderTarget) return;
  pass.renderTarget.samples = gpu.msaaEnabled ? 4 : 0;
  pass.setPixelRatio?.(ratio);
  pass.setSize?.(size.width, size.height);
  const binding = { target: pass.renderTarget, mrt: pass.getMRT?.() ?? null };
  const nodes: THREE.Object3D[] = [];
  inBatch(() => view.scene.traverseVisible(node => {
    if ((node as THREE.Mesh).isMesh || (node as THREE.Sprite).isSprite) nodes.push(node);
  }));
  const masks = new Int32Array(nodes.length);
  const cull = new Uint8Array(nodes.length);
  // One mesh can cost an entire frame on a cold pipeline. Cached draws
  // continue in the same turn until the 8 ms CPU budget runs out.
  let sliceStart = performance.now();
  for (let start = 0; start < nodes.length; start++) {
    let compiling: Promise<unknown>;
    try {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        masks[i] = node.layers.mask;
        cull[i] = Number(node.frustumCulled);
        if (i !== start) node.layers.disableAll();
        else node.frustumCulled = false;
      }
      compiling = inBatch(() => compileWebGpuScene(view, binding));
    } finally {
      for (let i = 0; i < nodes.length; i++) {
        nodes[i].layers.mask = masks[i];
        nodes[i].frustumCulled = Boolean(cull[i]);
      }
    }
    await compiling;
    if (stale()) return;
    if (performance.now() - sliceStart >= 8) {
      await waitAnimationFrame();
      if (stale()) return;
      sliceStart = performance.now();
    }
  }
  await waitAnimationFrame();
}
