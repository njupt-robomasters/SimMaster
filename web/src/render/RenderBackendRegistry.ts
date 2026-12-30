import type {
  ArenaDecodeProgress,
  EngineCapabilities,
  IIndustrialCameraSource,
  IRenderBackend,
  RenderBackendId,
  RenderFrameState,
  RenderQualityConfig,
  RenderStats,
} from '@/contracts';
import type { AssetModelLoaderOptions } from './AssetModelLoader';
import { webGpuRecoveryReason } from './WebGpuRecovery';

export type RenderBackendFactoryOptions = Pick<
  AssetModelLoaderOptions, 'assetBaseUrl' | 'assetUrlResolver' | 'assetArrayBufferResolver' | 'decodedAssets'
> & { bootAssetsReady?: Promise<void>; isImportedRobot?: (profileId: string) => boolean };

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
 * Lightweight synchronous `IRenderBackend` proxy returned by `create()` for dynamically split
 * backends so synchronous registry callers work without pulling `three` into the initial bundle.
 * Prefer `createAsync()` / `createRenderBackendAsync()` for direct unwrapped backend instances.
 */
class LazyRenderBackendProxy implements IRenderBackend {
  readonly id: RenderBackendId;
  private readonly displayName: string;
  private readonly loader: () => Promise<IRenderBackend>;
  private instance: IRenderBackend | null = null;
  private pending: Promise<IRenderBackend> | null = null;
  private readonly deviceListeners = new Set<(error: Error) => void>();
  private unsubscribeDevice?: () => void;
  private disposed = false;
  private appearance: import('@/contracts').RobotAppearanceConfig = {};

  setRobotAppearance(appearance: import('@/contracts').RobotAppearanceConfig): void {
    this.appearance = appearance;
    this.instance?.setRobotAppearance?.(appearance);
  }

  private pendingQuality: RenderQualityConfig | null = null;
  private pendingResize: { width: number; height: number; dpr: number } | null = null;

  constructor(
    id: RenderBackendId,
    displayName: string,
    loader: () => Promise<IRenderBackend>,
  ) {
    this.id = id;
    this.displayName = displayName;
    this.loader = loader;
  }

  private async ensureLoaded(): Promise<IRenderBackend> {
    if (this.instance) return this.instance;
    if (!this.pending) {
      this.pending = this.loader().then((inst) => {
        if (this.disposed) {
          inst.dispose();
          throw new Error(`Render backend '${this.id}' disposed before initialization completed.`);
        }
        this.instance = inst;
        this.unsubscribeDevice = inst.onDeviceLost?.(error => {
          for (const listener of this.deviceListeners) listener(error);
        });
        return inst;
      });
    }
    return this.pending;
  }

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    const inst = await this.ensureLoaded();
    if (this.disposed) {
      inst.dispose();
      return;
    }
    inst.setRobotAppearance?.(this.appearance);
    await inst.init(canvas, this.pendingQuality ?? quality);
    if (this.disposed) {
      inst.dispose();
      return;
    }
    if (this.pendingResize) {
      const { width, height, dpr } = this.pendingResize;
      this.pendingResize = null;
      inst.resize(width, height, dpr);
    }
  }

  async loadArena(arenaId: string, venueId: string, onDecode?: ArenaDecodeProgress): Promise<void> {
    const inst = await this.ensureLoaded();
    await inst.loadArena(arenaId, venueId, onDecode);
  }

  async ensureRobotModel(profileId: string, onProgress?: import('@/contracts').RobotModelProgress): Promise<void> {
    const inst = await this.ensureLoaded();
    await inst.ensureRobotModel(profileId, onProgress);
  }

  invalidateRobotModel(profileId: string): void {
    this.instance?.invalidateRobotModel?.(profileId);
  }

  setQuality(quality: RenderQualityConfig): void {
    this.pendingQuality = quality;
    this.instance?.setQuality(quality);
  }

  async prepareQuality(quality: RenderQualityConfig, signal: AbortSignal): Promise<void> {
    await this.instance?.prepareQuality?.(quality, signal);
  }

  hasPresentedFrame(): boolean {
    return !!this.instance && (this.instance.hasPresentedFrame?.() ?? true);
  }

  isSuperseded(): boolean {
    return this.instance?.isSuperseded?.() ?? false;
  }

  isPresentationLost(): boolean {
    return this.instance?.isPresentationLost?.() ?? false;
  }

  onDeviceLost(listener: (error: Error) => void): () => void {
    this.deviceListeners.add(listener);
    return () => this.deviceListeners.delete(listener);
  }

  resize(width: number, height: number, dpr: number): void {
    this.pendingResize = { width, height, dpr };
    this.instance?.resize(width, height, dpr);
  }

  render(frame: RenderFrameState): void {
    this.instance?.render(frame);
  }

  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return this.instance?.getIndustrialCameraSource() ?? null;
  }

  getStats(): RenderStats {
    if (this.instance) return this.instance.getStats();
    return {
      backendId: this.id,
      backendBadge: this.displayName,
      gpuName: '',
      fps: 0,
      frameTimeMs: 0,
      gpuUtilizationPct: null,
      renderWorkMs: null,
      drawCalls: 0,
      triangles: 0,
      activeArenaId: '',
    };
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeDevice?.();
    this.deviceListeners.clear();
    this.instance?.dispose();
    this.instance = null;
  }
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

  create(id: RenderBackendId, options?: RenderBackendFactoryOptions): IRenderBackend {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new Error(`Render backend '${id}' is not registered.`);
    }
    if (entry.factory) {
      return entry.factory(options);
    }
    return new LazyRenderBackendProxy(entry.id, entry.displayName, () =>
      entry.asyncFactory!(options),
    );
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

export function createRenderBackend(
  id: RenderBackendId,
  options?: RenderBackendFactoryOptions,
): IRenderBackend {
  return defaultRenderBackendRegistry.create(id, options);
}

export function createRenderBackendAsync(
  id: RenderBackendId,
  options?: RenderBackendFactoryOptions,
): Promise<IRenderBackend> {
  return defaultRenderBackendRegistry.createAsync(id, options);
}
