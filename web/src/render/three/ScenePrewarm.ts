import * as THREE from 'three';
import type { RenderFrameState, RenderQualityConfig } from '@/contracts';
import { waitForSceneInitialHdrReady } from '../ArenaEnvironmentAndLighting';
import type { ArenaSceneManager } from '../ArenaSceneManager';
import type { RobotVisualRigManager } from '../RobotVisualRig';
import { pendingWebGlMaps } from '../WebGlPostPipeline';
import { compileScenePass, scenePassTarget, waitAnimationFrame } from './SceneCompilation';
import type { PrewarmBatch, ScenePrewarmCache } from './ScenePrewarmCache';
import type { ThreeDevice, ThreeScene } from './ThreeDevice';
import type { ThreePostPipeline } from './ThreePostPipeline';
import { positionCamera, type ViewportSize } from './ViewportSettings';

export interface ScenePrewarmOptions {
  coldBoot?: boolean;
  yieldForBudget?: () => Promise<void>;
  cameraPose?: RenderFrameState['mainCamera'];
  robots?: RenderFrameState['robots'];
  onStage?: (fraction01: number, stageLabel: string, currentFile?: string) => void;
}

interface ScenePreparation extends ThreeScene {
  arena: ArenaSceneManager | null;
  robots: RobotVisualRigManager | null;
  device: ThreeDevice;
  size: ViewportSize;
  quality: () => RenderQualityConfig;
  post: ThreePostPipeline | null;
  cache: ScenePrewarmCache;
  stale: () => boolean;
  disposed: () => boolean;
}

function finish(post: ThreePostPipeline | null, { onStage }: ScenePrewarmOptions): void {
  // compileAsync omits fullscreen passes. Touch the active post pipeline once.
  if (post?.gpu) {
    onStage?.(0.96, '预热后处理管线', 'WebGPU');
    post.gpu.postProcessing.render();
  } else if (post?.gl) {
    onStage?.(0.96, '预热后处理管线', 'WebGL2');
    post.gl.render();
  }
  onStage?.(1, '渲染管线预热完成', '渲染管线已就绪');
}

/** Preserve light visibility while compiling one mesh batch, including hidden projectile pools. */
function showBatch(
  batch: PrewarmBatch, visibility: Map<THREE.Object3D, boolean>, culled: THREE.Object3D[],
): void {
  for (const node of visibility.keys()) node.visible = false;
  for (const node of batch.nodes) {
    node.visible = true;
    node.traverse(obj => {
      if (((obj as THREE.Mesh).isMesh || (obj as THREE.Sprite).isSprite) && obj.frustumCulled) {
        culled.push(obj);
        obj.frustumCulled = false;
      }
    });
  }
}

function restoreVisibility(visibility: Map<THREE.Object3D, boolean>): void {
  for (const [node, visible] of visibility) node.visible = visible;
}

/** WebGL compiles invisible objects too. Limit geometry to this subset and use the scene for lighting. */
async function compileWebGlBatch(
  view: ScenePreparation, gl: THREE.WebGLRenderer, batch: PrewarmBatch,
  uploaded: Set<THREE.Texture>, nextBatch: () => Promise<void>,
): Promise<void> {
  const subset = new THREE.Group();
  subset.children = batch.nodes;
  await view.renderer.compileAsync!(subset, view.mainCamera, view.scene);
  if (view.stale()) return;
  // Linking does not upload textures. Avoid deferring every upload to the first visible draw.
  let start = performance.now();
  for (const texture of pendingWebGlMaps(subset, uploaded)) {
    gl.initTexture(texture);
    uploaded.add(texture);
    if (performance.now() - start >= 8) {
      await nextBatch();
      if (view.stale()) return;
      start = performance.now();
    }
  }
}

/** Compile in the same linear HDR target, sample layout and lighting environment as live rendering. */
export async function prewarmScene(view: ScenePreparation, options: ScenePrewarmOptions): Promise<void> {
  const { renderer, scene, mainCamera, arena, robots, device, post, size, quality, stale } = view;
  const compileAsync = renderer.compileAsync;
  const nextBatch = options.yieldForBudget ?? waitAnimationFrame;
  await waitForSceneInitialHdrReady(scene, options.coldBoot ? 800 : undefined);
  if (stale()) return;
  if (post?.pending) {
    await post.pending;
    if (stale()) return;
  }

  // Include persistent dark rune maps and any robot already decoded before the first frame.
  const uploaded = new Set<THREE.Texture>(arena?.runePatternTextures);
  for (const texture of uploaded) renderer.initTexture(texture);
  if (options.robots?.length) {
    robots?.syncRobots(options.robots, 0, Boolean(quality().showOverheadHealthBars), 2, false);
  }
  if (options.cameraPose) positionCamera(options.cameraPose, mainCamera);
  scene.updateMatrixWorld(true);
  mainCamera.updateMatrixWorld(true);

  const plan = view.cache.plan(scene, arena, device.isWebGpu, Boolean(post?.gpu?.msaaEnabled));
  if (!compileAsync || !plan.batches.length) {
    if (options.yieldForBudget) await nextBatch();
    if (!stale()) finish(post, options);
    return;
  }

  const gpuPass = device.isWebGpu && post?.gpu ? scenePassTarget(post.gpu, size, quality()) : null;
  // WebGL's default framebuffer has a different sRGB + ACES variant from RenderPass.
  const glTarget = options.yieldForBudget && device.webgl ? post?.gl?.sceneTarget : null;
  const target = gpuPass?.target ?? glTarget;
  const visibility = new Map<THREE.Object3D, boolean>();
  for (const node of plan.skipped) visibility.set(node, node.visible);
  for (const batch of plan.batches) {
    for (const node of batch.nodes) visibility.set(node, node.visible);
  }

  try {
    await nextBatch();
    for (const [index, batch] of plan.batches.entries()) {
      if (stale()) return;
      const previousTarget = renderer.getRenderTarget?.() ?? null;
      const previousMrt = renderer.getMRT?.() ?? null;
      const { toneMapping, outputColorSpace } = renderer;
      const culled: THREE.Object3D[] = [];
      try {
        showBatch(batch, visibility, culled);
        if (gpuPass) {
          renderer.setRenderTarget?.(gpuPass.target);
          renderer.setMRT?.(gpuPass.mrt);
          renderer.toneMapping = THREE.NoToneMapping;
          renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        }
        if (options.yieldForBudget && post?.gpu && target) {
          await compileScenePass(view, size, post.gpu, size.pixelRatio(quality()), stale);
        } else if (options.yieldForBudget && device.webgl) {
          if (target) renderer.setRenderTarget?.(target);
          await compileWebGlBatch(view, device.webgl, batch, uploaded, nextBatch);
        } else {
          await compileAsync.call(renderer, scene, mainCamera);
        }
      } catch {
        // A driver that cannot precompile a batch can still compile on its first draw.
      } finally {
        if (!view.disposed()) {
          if (target) renderer.setRenderTarget?.(previousTarget);
          if (gpuPass) {
            renderer.setMRT?.(previousMrt);
            renderer.toneMapping = toneMapping;
            renderer.outputColorSpace = outputColorSpace;
          }
        }
        for (const obj of culled) obj.frustumCulled = true;
        restoreVisibility(visibility);
      }
      if (stale()) return;
      options.onStage?.((index + 1) / (plan.batches.length + 2), batch.label, batch.file);
      await nextBatch();
    }
    if (!stale()) plan.commit();
  } catch {
    // A viewport switch may cancel its budget callback between batches.
  } finally {
    restoreVisibility(visibility);
    if (gpuPass?.owned) gpuPass.target.dispose();
  }
  if (!stale()) finish(post, options);
}
