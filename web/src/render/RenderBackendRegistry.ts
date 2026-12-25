import type { EngineCapabilities, IRenderBackend, RenderBackendId } from '@/contracts';
import type { AssetUrlResolver } from './AssetModelLoader';
import { SimRenderShmBackend } from './SimRenderShmBackend';
import { ThreeJsRenderBackend } from './ThreeJsRenderBackend';
import {
  WgpuBackendSlot,
  getWgpuCapabilityDescriptor,
  type WgpuCapabilityDescriptor,
} from './WgpuBackendSlot';

export interface RenderBackendFactoryOptions {
  /** Base URL for standalone asset loading (default: './assets'). */
  assetBaseUrl?: string;
  /** Optional CacheStorage AssetManager resolver hook. */
  assetUrlResolver?: AssetUrlResolver;
}

export type RenderBackendFactory = (options?: RenderBackendFactoryOptions) => IRenderBackend;

export interface RenderBackendRegistryEntry {
  readonly id: RenderBackendId;
  readonly displayName: string;
  readonly factory: RenderBackendFactory;
}

/**
 * Pluggable factory registry mapping `RenderBackendId` slots to concrete `IRenderBackend` instances.
 */
export class RenderBackendRegistry {
  private readonly entries = new Map<RenderBackendId, RenderBackendRegistryEntry>();

  constructor() {
    this.register({
      id: 'three-webgpu',
      displayName: 'Three.js · WebGPU',
      factory: (opts) =>
        new ThreeJsRenderBackend({
          preferredBackend: 'three-webgpu',
          assetBaseUrl: opts?.assetBaseUrl,
          assetUrlResolver: opts?.assetUrlResolver,
        }),
    });

    this.register({
      id: 'three-webgl2',
      displayName: 'Three.js · WebGL2',
      factory: (opts) =>
        new ThreeJsRenderBackend({
          preferredBackend: 'three-webgl2',
          assetBaseUrl: opts?.assetBaseUrl,
          assetUrlResolver: opts?.assetUrlResolver,
        }),
    });

    this.register({
      id: 'simrender-shm',
      displayName: 'SimRender · D3D12/Vulkan',
      factory: () => new SimRenderShmBackend(),
    });

    this.register({
      id: 'wgpu-native',
      displayName: 'wgpu · Native/WASM',
      factory: () => new WgpuBackendSlot(),
    });
  }

  register(entry: RenderBackendRegistryEntry): void {
    this.entries.set(entry.id, entry);
  }

  has(id: RenderBackendId): boolean {
    return this.entries.has(id);
  }

  listRegistered(): RenderBackendRegistryEntry[] {
    return Array.from(this.entries.values());
  }

  create(id: RenderBackendId, options?: RenderBackendFactoryOptions): IRenderBackend {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Render backend '${id}' is not registered.`);
    }
    return entry.factory(options);
  }

  /**
   * Determine available render backends driven strictly by runtime `EngineCapabilities`
   * (no hardcoded platform checks in business logic).
   */
  getAvailableBackends(capabilities?: Partial<EngineCapabilities>): RenderBackendId[] {
    const result: RenderBackendId[] = [];
    const hasWebGpu =
      capabilities?.hasWebGpu ?? (typeof navigator !== 'undefined' && 'gpu' in navigator);

    if (hasWebGpu && this.has('three-webgpu')) {
      result.push('three-webgpu');
    }
    if (this.has('three-webgl2')) {
      result.push('three-webgl2');
    }
    if (capabilities?.canUseNativeSimRender && this.has('simrender-shm')) {
      result.push('simrender-shm');
    }
    if (getWgpuCapabilityDescriptor().status === 'registered' && this.has('wgpu-native')) {
      result.push('wgpu-native');
    }
    return result;
  }

  /** Select the optimal default backend given user preference and active host capabilities. */
  selectBestBackend(
    preferred?: RenderBackendId | null,
    capabilities?: Partial<EngineCapabilities>,
  ): RenderBackendId {
    const available = this.getAvailableBackends(capabilities);
    if (preferred && available.includes(preferred)) {
      return preferred;
    }
    if (preferred === 'three-webgpu' && available.includes('three-webgl2')) {
      return 'three-webgl2';
    }
    return available[0] ?? 'three-webgl2';
  }

  getWgpuSlotDescriptor(): WgpuCapabilityDescriptor {
    return getWgpuCapabilityDescriptor();
  }
}

export const defaultRenderBackendRegistry = new RenderBackendRegistry();

export function createRenderBackend(
  id: RenderBackendId,
  options?: RenderBackendFactoryOptions,
): IRenderBackend {
  return defaultRenderBackendRegistry.create(id, options);
}
