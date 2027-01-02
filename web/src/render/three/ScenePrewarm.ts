import * as THREE from 'three';
import type { RenderFrameState, RenderQualityConfig } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { waitForSceneInitialHdrReady } from '../ArenaEnvironmentAndLighting';
import type { ArenaSceneManager } from '../ArenaSceneManager';
import type { RobotVisualRigManager } from '../RobotVisualRig';
import { pendingWebGlMaps } from '../WebGlPostPipeline';
import {
  compileScenePass, compileWebGpuScene, scenePassTarget, waitAnimationFrame, type BatchScope,
} from './SceneCompilation';
import type { PrewarmBatch, ScenePrewarmCache } from './ScenePrewarmCache';
import type { ThreeScene } from './ThreeDevice';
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
  isWebGpu: boolean;
  size: ViewportSize;
  quality: () => RenderQualityConfig;
  post: Pick<ThreePostPipeline, 'pending' | 'gpu' | 'gl'> | null;
  cache: ScenePrewarmCache;
  stale: () => boolean;
}

function finish({ post, stale }: ScenePreparation, { onStage }: ScenePrewarmOptions): void {
  const t = createLanguageTranslator();
  // compileAsync omits fullscreen passes. Touch the active post pipeline once.
  if (post?.gpu) {
    onStage?.(0.96, t('web.renderProgress.prewarmPost'), 'WebGPU');
    if (!stale()) post.gpu.postProcessing.render();
  } else if (post?.gl) {
    onStage?.(0.96, t('web.renderProgress.prewarmPost'), 'WebGL2');
    if (!stale()) post.gl.render();
  }
  if (!stale()) onStage?.(1, t('web.renderProgress.prewarmDone'), t('web.renderProgress.pipelineReady'));
}

/**
 * Scope visibility to each synchronous traversal. Per-mesh compilation revisits this
 * scope after each yield and must preserve any live changes made between slices.
 */
function selectBatch(batch: PrewarmBatch, roots: Set<THREE.Object3D>, sliced: boolean): BatchScope {
  const selected = new Set(batch.nodes);
  return operation => {
    const visibility = new Map<THREE.Object3D, boolean>();
    const culled: THREE.Object3D[] = [];
    try {
      for (const node of roots) {
        const visible = selected.has(node);
        if (visible === node.visible) continue;
        visibility.set(node, node.visible);
        node.visible = visible;
      }
      // Sliced compilation already disables culling on the selected mesh only.
      if (!sliced) {
        for (const node of batch.nodes) {
          node.traverse(obj => {
            if (((obj as THREE.Mesh).isMesh || (obj as THREE.Sprite).isSprite) && obj.frustumCulled) {
              culled.push(obj);
              obj.frustumCulled = false;
            }
          });
        }
      }
      return operation();
    } finally {
      for (const obj of culled) obj.frustumCulled = true;
      for (const [node, visible] of visibility) node.visible = visible;
    }
  };
}

/** WebGL compiles invisible objects too. Limit geometry to this subset and use the scene for lighting. */
async function compileWebGlBatch(
  view: ScenePreparation, batch: PrewarmBatch,
  inBatch: BatchScope, uploaded: Set<THREE.Texture>, nextBatch: () => Promise<void>,
): Promise<void> {
  if (view.stale()) return;
  const subset = new THREE.Group();
  subset.children = batch.nodes;
  const { renderer } = view;
  // The default framebuffer compiles a different sRGB + ACES variant from RenderPass.
  const target = view.post?.gl?.sceneTarget;
  await inBatch(() => {
    if (view.stale()) return Promise.resolve();
    const previous = renderer.getRenderTarget?.() ?? null;
    try {
      if (target) renderer.setRenderTarget?.(target);
      return renderer.compileAsync!(subset, view.mainCamera, view.scene);
    } finally {
      if (target) renderer.setRenderTarget?.(previous);
    }
  });
  if (view.stale()) return;
  // Linking does not upload textures. Avoid deferring every upload to the first visible draw.
  let start = performance.now();
  for (const texture of inBatch(() => pendingWebGlMaps(subset, uploaded))) {
    if (view.stale()) return;
    renderer.initTexture(texture);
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
  const { renderer, scene, mainCamera, arena, robots, isWebGpu, post, size, quality, stale } = view;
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
  for (const texture of uploaded) {
    if (stale()) return;
    renderer.initTexture(texture);
  }
  if (options.robots?.length) {
    robots?.syncRobots(options.robots, 0, Boolean(quality().showOverheadHealthBars), 2, false);
  }
  if (options.cameraPose) positionCamera(options.cameraPose, mainCamera);
  scene.updateMatrixWorld(true);
  mainCamera.updateMatrixWorld(true);

  const plan = view.cache.plan(scene, arena, isWebGpu, Boolean(post?.gpu?.msaaEnabled));
  if (!compileAsync || !plan.batches.length) {
    if (options.yieldForBudget) await nextBatch();
    if (!stale()) finish(view, options);
    return;
  }

  const gpu = isWebGpu ? post?.gpu : null;
  const sliced = Boolean(gpu && options.yieldForBudget);
  const gpuPass = gpu && !sliced ? scenePassTarget(gpu, size, quality()) : null;
  const roots = new Set(plan.skipped);
  for (const batch of plan.batches) {
    for (const node of batch.nodes) roots.add(node);
  }

  try {
    await nextBatch();
    for (const [index, batch] of plan.batches.entries()) {
      if (stale()) return;
      const inBatch = selectBatch(batch, roots, sliced);
      try {
        if (sliced && gpu) {
          await compileScenePass(view, size, gpu, size.pixelRatio(quality()), stale, inBatch);
        } else if (!isWebGpu) {
          await compileWebGlBatch(view, batch, inBatch, uploaded, nextBatch);
        } else {
          await inBatch(() => gpuPass
            ? compileWebGpuScene(view, gpuPass)
            : compileAsync.call(renderer, scene, mainCamera));
        }
      } catch { /* intentionally ignored: a driver that cannot precompile a batch can still compile on its first draw */ }
      if (stale()) return;
      options.onStage?.((index + 1) / (plan.batches.length + 2), batch.label, batch.file);
      await nextBatch();
    }
    if (!stale()) plan.commit();
  } catch { /* intentionally ignored: a viewport switch may cancel its budget callback between batches */ } finally {
    if (gpuPass?.owned) gpuPass.target.dispose();
  }
  if (!stale()) finish(view, options);
}
