import {
  type IIndustrialCameraSource,
  type IRenderBackend,
  type RenderBackendId,
  type RenderFrameState,
  type RenderQualityConfig,
  type RenderStats,
} from '@/contracts';

export interface WgpuCapabilityDescriptor {
  readonly backendId: 'wgpu-native';
  readonly slotSchemaVersion: 1;
  readonly status: 'reserved' | 'registered';
  readonly targetRuntimes: readonly ('native-desktop' | 'wasm-webgpu')[];
  readonly supportsRayTracing: boolean;
  readonly supportsMeshShaders: boolean;
  readonly supportsSharedMemoryPresent: boolean;
  readonly supportsComputeSkinning: boolean;
  readonly description: string;
}

export type WgpuImplementationFactory = () => IRenderBackend;

let registeredWgpuFactory: WgpuImplementationFactory | null = null;

/**
 * Register a concrete native or WebAssembly `wgpu` backend implementation into the
 * reserved `'wgpu-native'` slot without modifying any UI or session code.
 */
export function registerWgpuImplementation(factory: WgpuImplementationFactory | null): void {
  registeredWgpuFactory = factory;
}

/** Inspect structured capability metadata for the `'wgpu-native'` render backend slot. */
export function getWgpuCapabilityDescriptor(): WgpuCapabilityDescriptor {
  const registered = registeredWgpuFactory !== null;
  return {
    backendId: 'wgpu-native',
    slotSchemaVersion: 1,
    status: registered ? 'registered' : 'reserved',
    targetRuntimes: ['native-desktop', 'wasm-webgpu'],
    supportsRayTracing: true,
    supportsMeshShaders: true,
    supportsSharedMemoryPresent: true,
    supportsComputeSkinning: true,
    description: registered
      ? 'Registered wgpu rendering backend implementation.'
      : 'Reserved pluggable slot for a native or WebAssembly wgpu render backend.',
  };
}

/**
 * Reserved `'wgpu-native'` slot implementing `IRenderBackend`.
 * If a concrete implementation is registered via `registerWgpuImplementation()`,
 * delegates all calls transparently; otherwise maintains safe no-op rendering
 * with structured capability diagnostics.
 */
export class WgpuBackendSlot implements IRenderBackend {
  readonly id: RenderBackendId = 'wgpu-native';

  private delegate: IRenderBackend | null = null;
  private activeArenaId = '';
  private canvas: HTMLCanvasElement | null = null;

  constructor(customDelegate?: IRenderBackend) {
    if (customDelegate) {
      this.delegate = customDelegate;
    } else if (registeredWgpuFactory) {
      this.delegate = registeredWgpuFactory();
    }
  }

  getCapabilityDescriptor(): WgpuCapabilityDescriptor {
    return getWgpuCapabilityDescriptor();
  }

  isImplementationRegistered(): boolean {
    return this.delegate !== null;
  }

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    this.canvas = canvas;
    if (this.delegate) {
      await this.delegate.init(canvas, quality);
      return;
    }
    this.paintReservedStatus();
  }

  async loadArena(arenaId: string, venueId: string): Promise<void> {
    this.activeArenaId = arenaId;
    if (this.delegate) {
      await this.delegate.loadArena(arenaId, venueId);
    }
  }

  async ensureRobotModel(profileId: string): Promise<void> {
    if (this.delegate) {
      await this.delegate.ensureRobotModel(profileId);
    }
  }

  setQuality(quality: RenderQualityConfig): void {
    this.delegate?.setQuality(quality);
  }

  resize(width: number, height: number, dpr: number): void {
    if (this.delegate) {
      this.delegate.resize(width, height, dpr);
      return;
    }
    if (this.canvas) {
      this.canvas.width = Math.max(1, Math.round(width * (dpr || 1)));
      this.canvas.height = Math.max(1, Math.round(height * (dpr || 1)));
      this.paintReservedStatus();
    }
  }

  render(frame: RenderFrameState): void {
    this.activeArenaId = frame.arenaId;
    this.delegate?.render(frame);
  }

  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return this.delegate ? this.delegate.getIndustrialCameraSource() : null;
  }

  getStats(): RenderStats {
    if (this.delegate) {
      return this.delegate.getStats();
    }
    return {
      backendId: this.id,
      backendBadge: 'wgpu · Reserved',
      gpuName: 'wgpu slot (unregistered)',
      fps: 0,
      frameTimeMs: 0,
      drawCalls: 0,
      triangles: 0,
      activeArenaId: this.activeArenaId,
    };
  }

  dispose(): void {
    this.delegate?.dispose();
    this.delegate = null;
    this.canvas = null;
  }

  private paintReservedStatus(): void {
    if (!this.canvas || typeof this.canvas.getContext !== 'function') return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const { width, height } = this.canvas;
    ctx.fillStyle = '#0c121d';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '600 14px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('wgpu Render Backend Slot (Reserved)', width * 0.5, height * 0.5);
  }
}
