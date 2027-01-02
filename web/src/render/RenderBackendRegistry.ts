import type {
  EngineCapabilities,
  IRenderBackend,
  RenderBackendId,
} from '@/contracts';
import type { ArenaAssetSource } from './ArenaSceneManager';
import type { AssetModelLoaderOptions } from './AssetModelLoader';
import { webGpuRecoveryReason } from './WebGpuRecovery';

export type RenderBackendFactoryOptions = Pick<
  AssetModelLoaderOptions,
  'assetBaseUrl' | 'assetUrlResolver' | 'assetArrayBufferResolver' | 'corruptAssetRecovery' | 'decodedAssets'
> & {
  arenaAssetSource?: ArenaAssetSource;
  bootAssetsReady?: Promise<void>;
  bootVenue?: () => string;
  isImportedRobot?: (profileId: string) => boolean;
};

export type RenderBackendFactory = (options?: RenderBackendFactoryOptions) => IRenderBackend;
export type RenderBackendAsyncFactory = (
  options?: RenderBackendFactoryOptions,
) => Promise<IRenderBackend>;

export interface RenderBackendRegistryEntry {
  readonly id: RenderBackendId;
  readonly displayName: string;
  readonly factory?: RenderBackendFactory;
  readonly asyncFactory?: RenderBackendAsyncFactory;
}

/**
 * Pluggable factory registry mapping `RenderBackendId` slots to concrete `IRenderBackend` instances.
 * Built-in GPU/native backends load asynchronously via dynamic `import()` so `three` stays out of
 * the synchronous initial boot chunk.
 */
export class RenderBackendRegistry {
  private readonly entries = new Map<RenderBackendId, RenderBackendRegistryEntry>();

  constructor() {
    this.register({
      id: 'three-webgpu',
      displayName: 'Three.js · WebGPU',
      asyncFactory: async (opts) => {
        const { ThreeJsRenderBackend } = await import('./ThreeJsRenderBackend');
        return new ThreeJsRenderBackend({
          ...opts,
          preferredBackend: 'three-webgpu',
        });
      },
    });

    this.register({
      id: 'three-webgl2',
      displayName: 'Three.js · WebGL2',
      asyncFactory: async (opts) => {
        const { ThreeJsRenderBackend } = await import('./ThreeJsRenderBackend');
        return new ThreeJsRenderBackend({
          ...opts,
          preferredBackend: 'three-webgl2',
        });
      },
    });

    this.register({
      id: 'render-shm',
      displayName: '光追渲染器',
      asyncFactory: async () => {
        const { RenderShmBackend } = await import('./RenderShmBackend');
        return new RenderShmBackend();
      },
    });
  }

  register(entry: RenderBackendRegistryEntry): void {
    if (!entry.factory && !entry.asyncFactory) {
      throw new Error(`Render backend '${entry.id}' must provide factory or asyncFactory.`);
    }
    this.entries.set(entry.id, entry);
  }

  has(id: RenderBackendId): boolean {
    return this.entries.has(id);
  }

  listRegistered(): RenderBackendRegistryEntry[] {
    return Array.from(this.entries.values());
  }

  async createAsync(
    id: RenderBackendId,
    options?: RenderBackendFactoryOptions,
  ): Promise<IRenderBackend> {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Render backend '${id}' is not registered.`);
    }
    if (entry.asyncFactory) {
      return entry.asyncFactory(options);
    }
    return entry.factory!(options);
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
    if (capabilities?.canUseNativeRender && this.has('render-shm')) {
      result.push('render-shm');
    }
    return result;
  }

  /** Select the optimal default backend given user preference and active host capabilities. */
  selectBestBackend(
    preferred?: RenderBackendId | null,
    capabilities?: Partial<EngineCapabilities>,
  ): RenderBackendId {
    const available = this.getAvailableBackends(capabilities);
    if (webGpuRecoveryReason() && (!preferred || preferred === 'three-webgpu' || !available.includes(preferred))) {
      return 'three-webgl2';
    }
    if (preferred && available.includes(preferred)) {
      return preferred;
    }
    if (preferred === 'three-webgpu' && available.includes('three-webgl2')) {
      return 'three-webgl2';
    }
    return available[0] ?? 'three-webgl2';
  }
}

export const defaultRenderBackendRegistry = new RenderBackendRegistry();

export function createRenderBackendAsync(
  id: RenderBackendId,
  options?: RenderBackendFactoryOptions,
): Promise<IRenderBackend> {
  return defaultRenderBackendRegistry.createAsync(id, options);
}
