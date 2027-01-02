import type * as THREE from 'three';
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
  switch (rootName) {
    case 'ArenaRoot':
      return { label: '编译场地着色器', detail: '编译赛场几何与贴图' };
    case 'VenueRoot':
      return { label: '编译体育馆着色器', detail: '编译体育馆光照管线' };
    case 'PropsRoot':
      return { label: '编译赛场道具着色器', detail: '编译赛场道具材质' };
    case 'RobotsRoot':
      return { label: '编译战车着色器管线', detail: '编译战车材质管线' };
    case 'ProjectilesRoot':
      return { label: '编译弹丸特效管线', detail: '编译弹丸轨迹着色器' };
    default:
      return { label: '预热 3D 场景着色器', detail: '编译场景材质管线' };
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
  nodes.forEach((node, index) => {
    const first = index === 0;
    const last = index === nodes.length - 1;
    batches.push({
      nodes: [node],
      label: first ? '编译场地着色器' : last ? '上传地贴与贴花纹理' : '编译围栏与结构管线',
      file: first ? '编译赛场几何与贴图' : last ? '上传赛场地贴与贴花' : '编译围栏与结构材质',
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
