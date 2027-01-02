import type * as THREE from 'three';
import { createLanguageTranslator } from '@/i18n';
import type { ArenaSceneManager } from '../ArenaSceneManager';

/** Maximum non-light child wrappers compiled per `PropsRoot` `compileAsync` sub-batch (coalesces 7V7 props into ~3–4 responsive batches). */
export const MAX_PROP_COMPILE_BATCH_NODES = 16;

export interface PrewarmBatch {
  nodes: THREE.Object3D[];
  label: string;
  file: string;
}

type ArenaCache = Pick<
  ArenaSceneManager,
  'getVenueGeneration' | 'wasLastVenueReused' | 'wasLastArenaLoadFromCache'
> & { getActiveArenaId?: () => string };

function objectContainsMesh(root: THREE.Object3D): boolean {
  if ((root as THREE.Mesh).isMesh) return true;
  for (const child of root.children) {
    if (child.visible && objectContainsMesh(child)) return true;
  }
  return false;
}

function objectContainsLight(root: THREE.Object3D): boolean {
  if ((root as THREE.Light).isLight) return true;
  for (const child of root.children) {
    if (child.visible && objectContainsLight(child)) return true;
  }
  return false;
}

function describePrewarmRoot(rootName: string): { label: string; detail: string } {
  const t = createLanguageTranslator();
  switch (rootName) {
    case 'ArenaRoot':
      return { label: t('web.renderProgress.compileFieldShaders'), detail: t('web.renderProgress.compileFieldGeoTex') };
    case 'VenueRoot':
      return { label: t('web.renderProgress.compileVenueShaders'), detail: t('web.renderProgress.compileVenueLighting') };
    case 'PropsRoot':
      return { label: t('web.renderProgress.compilePropShaders'), detail: t('web.renderProgress.compilePropMaterials') };
    case 'RobotsRoot':
      return { label: t('web.renderProgress.compileRobotShaders'), detail: t('web.renderProgress.compileRobotMaterials') };
    case 'ProjectilesRoot':
      return { label: t('web.renderProgress.compileProjectileFx'), detail: t('web.renderProgress.compileProjectileShaders') };
    default:
      return { label: t('web.renderProgress.prewarmSceneShaders'), detail: t('web.renderProgress.compileSceneMaterials') };
  }
}

function addChunks(batches: PrewarmBatch[], name: string, nodes: THREE.Object3D[]): void {
  const { label, detail } = describePrewarmRoot(name);
  const count = Math.ceil(nodes.length / MAX_PROP_COMPILE_BATCH_NODES);
  for (let offset = 0; offset < nodes.length; offset += MAX_PROP_COMPILE_BATCH_NODES) {
    const index = Math.floor(offset / MAX_PROP_COMPILE_BATCH_NODES) + 1;
    batches.push({
      nodes: nodes.slice(offset, offset + MAX_PROP_COMPILE_BATCH_NODES),
      label,
      file: count > 1 ? `${detail} · ${index} / ${count}` : detail,
    });
  }
}

function addArenaParts(batches: PrewarmBatch[], nodes: THREE.Object3D[]): void {
  const t = createLanguageTranslator();
  nodes.forEach((node, index) => {
    const first = index === 0;
    const last = index === nodes.length - 1;
    batches.push({
      nodes: [node],
      label: first
        ? t('web.renderProgress.compileFieldShaders')
        : last
          ? t('web.renderProgress.uploadFloorDecals')
          : t('web.renderProgress.compilePerimeterPipeline'),
      file: first
        ? t('web.renderProgress.compileFieldGeoTex')
        : last
          ? t('web.renderProgress.uploadFloorDecalsDetail')
          : t('web.renderProgress.compilePerimeterMaterials'),
    });
  });
}

/** Signatures become reusable only after all planned batches have finished. */
export class ScenePrewarmCache {
  private pipeline = '';
  private venue = '';
  private robots = '';
  private readonly compiledArenas = new Set<string>();

  reset(): void {
    this.pipeline = '';
    this.venue = '';
    this.robots = '';
    this.compiledArenas.clear();
  }

  invalidateRobots(): void { this.robots = ''; }

  plan(scene: THREE.Scene, arena: ArenaCache | null, webGpu: boolean, msaa: boolean) {
    const pipeline = `${webGpu ? 'gpu' : 'gl'}|${scene.environment?.id ?? 0}|${webGpu && msaa ? 1 : 0}`;
    const venue = `${pipeline}|v${arena?.getVenueGeneration() ?? 0}`;
    const arenaId = arena?.getActiveArenaId?.() ?? '';
    const changed = this.pipeline !== '' && this.pipeline !== pipeline;
    const arenaCompiled = !arenaId || this.compiledArenas.has(arenaId);
    const cached = Boolean(arena?.wasLastArenaLoadFromCache() && !changed && (this.pipeline === '' ? !arenaId : arenaCompiled));
    const batches: PrewarmBatch[] = [];
    const skipped: THREE.Object3D[] = [];
    let compiledVenue = false;
    let compiledArena = false;
    let robots = '';

    for (const child of scene.children) {
      if (!child.visible || (child as THREE.Light).isLight) continue;
      const name = child.name;
      // Empty projectile pools are hidden but still require their actual instanced layouts.
      if (name === 'ProjectilesRoot') {
        if (this.pipeline === pipeline) {
          skipped.push(child);
        } else {
          const nodes = child.children.filter(node => (node as THREE.InstancedMesh).isInstancedMesh);
          const { label, detail } = describePrewarmRoot(name);
          if (nodes.length) batches.push({ nodes, label, file: detail });
        }
        continue;
      }
      if (!objectContainsMesh(child)) continue;
      if (name === 'ArenaRoot') {
        if (cached) {
          skipped.push(child);
          continue;
        }
        compiledArena = true;
      }
      if (name === 'VenueRoot') {
        if (arena?.wasLastVenueReused() && this.venue === venue) {
          skipped.push(child);
          continue;
        }
        compiledVenue = true;
      }
      if (objectContainsLight(child)) {
        // Keep all lights visible in every batch to retain identical LightsNode keys.
        const meshes = child.children.filter(sub =>
          sub.visible && !(sub as THREE.Light).isLight && !objectContainsLight(sub) && objectContainsMesh(sub));
        if (name === 'PropsRoot' && cached) skipped.push(...meshes);
        else addChunks(batches, name, meshes);
        continue;
      }
      if (name === 'PropsRoot' && cached) {
        skipped.push(child);
        continue;
      }
      const { label, detail } = describePrewarmRoot(name);
      if (name === 'RobotsRoot') {
        const signature = `${pipeline}|${child.children.map(node => node.uuid).join(',')}`;
        if (this.robots === signature && signature.length > pipeline.length + 1) {
          skipped.push(child);
          continue;
        }
        robots = signature;
        batches.push({ nodes: [child], label, file: detail });
        continue;
      }
      const meshes = child.children.filter(sub => sub.visible && objectContainsMesh(sub));
      if (name === 'PropsRoot' && meshes.length > MAX_PROP_COMPILE_BATCH_NODES) {
        addChunks(batches, name, meshes);
      } else if (name === 'ArenaRoot' && meshes.length >= 2 && meshes.length <= 6) {
        addArenaParts(batches, meshes);
      } else {
        batches.push({ nodes: [child], label, file: detail });
      }
    }

    return {
      batches,
      skipped,
      commit: () => {
        if (this.pipeline !== pipeline) {
          this.compiledArenas.clear();
          this.pipeline = pipeline;
        }
        if (compiledVenue) this.venue = venue;
        if (compiledArena && arenaId) this.compiledArenas.add(arenaId);
        if (robots) this.robots = robots;
      },
    };
  }
}
