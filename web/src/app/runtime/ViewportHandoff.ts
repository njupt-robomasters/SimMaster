import type { IRenderBackend, RenderBackendId, RenderFrameState, RenderQualityConfig } from '@/contracts';
import { venueForArena } from '@/contracts/ISimulationSession';
import { BUILTIN_FALLBACK_DICTIONARIES, resolveLanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { offlineLogger } from '@/logging';
import { DecodedAssetPool } from '@/render/DecodedAssetPool';
import { useAppStore } from '@/store';
import type { RenderBackendFactoryLike } from '../ArenaViewportController';
import { isLandscapeFallback, measureLogicalViewportSize } from '../PhoneViewport';
import type { SimMasterRuntime } from '../SimMasterRuntime';
import { RenderQualityTransition } from './RenderQualityTransition';
import { effectiveQuality, prepareViewportBackend, type PreparedArena, type RenderPhase } from './prepareViewportBackend';

export interface RenderProgress {
  id: RenderBackendId;
  phase: RenderPhase;
  percent: number;
  error?: string;
}

export interface ViewportLayers {
  create(id: RenderBackendId): HTMLCanvasElement;
  reveal(canvas: HTMLCanvasElement): void;
  discard(canvas: HTMLCanvasElement): void;
  /** True only after a real copy has been made visible on a constrained GPU. */
  freeze?(signal: AbortSignal): Promise<boolean>;
  remember?(canvas: HTMLCanvasElement): void;
}

interface Callbacks {
  layers?: ViewportLayers;
  progress?(progress: RenderProgress | null): void;
  activate(backend: IRenderBackend, canvas: HTMLCanvasElement, arena: PreparedArena, initial: boolean): void;
  invalidate(): void;
  stalled(): void;
  presented(): void;
  modelFailure(profile: string, error: unknown): void;
}

interface Surface {
  id: RenderBackendId;
  generation: number;
  canvas: HTMLCanvasElement;
  initial: boolean;
  cancel: AbortController;
  backend?: IRenderBackend;
  arena?: PreparedArena;
  quality?: RenderQualityTransition;
  unwatch?: () => void;
  size?: [number, number, number];
  deadline?: ReturnType<typeof setTimeout>;
  presented: boolean;
  stalled?: boolean;
  percent: number;
}

const labels: Record<RenderBackendId, string> = {
  'three-webgl2': 'WebGL2', 'three-webgpu': 'WebGPU', 'render-shm': '光追渲染器', 'wgpu-native': 'WebGPU',
};

// RenderChild reports a localized title plus private pipe output. A v2 session
// may report the driver error directly. Only a known title belongs in a toast.
const missingVulkan = /^(?:未检测到可用硬件 Vulkan 驱动|Vulkan loader unavailable|No compatible Vulkan ICD|No hardware Vulkan driver detected)/i;

/**
 * One front surface, at most one candidate. The controller is the only owner of
 * animation time, session stepping and input. A candidate consumes the same
 * RenderFrameState as the front until it confirms a presented image.
 */
export class ViewportHandoff {
  private readonly assets = new DecodedAssetPool();
  private front?: Surface;
  private candidate?: Surface;
  private fallbackTarget?: RenderBackendId;
  private started = false;
  private disposed = false;
  private failures = 0;
  private stableFrames = 0;
  private generation = 0;
  private rememberedView = '';
  private latestSize?: [number, number, number];
  private readonly retired = new Map<() => void, () => void>();

  constructor(
    private readonly runtime: SimMasterRuntime,
    private readonly factory: RenderBackendFactoryLike,
    private readonly callbacks: Callbacks,
  ) {}

  get active(): IRenderBackend | undefined {
    return this.front?.presented && !this.front.deadline ? this.front.backend : undefined;
  }

  request(id: RenderBackendId, force = false, initialCanvas?: HTMLCanvasElement): void {
    if (this.disposed || (!force && this.candidate?.id === id)) return;
    this.cancelCandidate();
    if (!force && this.front?.id === id && !this.front.backend?.isSuperseded?.()) {
      this.callbacks.progress?.(null);
      return;
    }
    const canvas = initialCanvas ?? this.callbacks.layers?.create(id) ?? document.createElement('canvas');
    const surface: Surface = {
      id, canvas, generation: ++this.generation, initial: !this.started,
      cancel: new AbortController(), presented: false, percent: 0,
    };
    offlineLogger.info('RENDER', 'Backend requested', {
      from: this.front?.id, to: id, generation: surface.generation,
      reason: this.failures && !this.front ? 'recovery' : force ? 'rebuild' : surface.initial ? 'startup' : 'switch',
    });
    this.candidate = surface;
    if (!surface.initial || id === 'render-shm') this.expectFirstFrame(surface);
    this.report(surface, this.failures && !this.front ? 'recover' : 'init', 5);
    void this.start(surface).catch(error => this.failed(surface, error));
  }

  private expectFirstFrame(surface: Surface, probing = false): void {
    clearTimeout(surface.deadline);
    surface.deadline = setTimeout(
      () => this.failed(surface, new Error(probing ? 'WebGPU 初始化超时' : '首帧超时')),
      probing ? 15_000 : 90_000,
    );
  }

  private report(surface: Surface, phase: RenderPhase, percent: number): void {
    if (surface.initial || this.candidate !== surface || surface.percent > percent) return;
    surface.percent = percent;
    this.callbacks.progress?.({ id: surface.id, phase, percent });
  }

  private async start(surface: Surface): Promise<void> {
    const { signal } = surface.cancel;
    const previous = this.front;
    if (previous?.presented && previous.id !== 'render-shm' && surface.id !== 'render-shm'
      && await this.callbacks.layers?.freeze?.(signal) && this.front === previous && !signal.aborted) {
      this.invalidate(previous);
    }
    if (signal.aborted) return;

    const bootAssetsReady = this.runtime.waitForBootAssetsReady();
    // A cold asset download can take arbitrarily long. Once the bytes are
    // local, bound both a hung WebGPU probe and the first actual presentation.
    let probing = surface.id === 'three-webgpu';
    void bootAssetsReady.then(() => {
      if (signal.aborted || surface.presented || surface.id === 'render-shm') return;
      if (surface.initial || probing) this.expectFirstFrame(surface, probing);
    }, error => this.failed(surface, error));
    const created = this.factory(surface.id, {
      assetBaseUrl: './assets', bootAssetsReady, decodedAssets: this.assets,
      corruptAssetRecovery: this.runtime.assets,
      arenaAssetSource: this.runtime.assets,
      bootVenue: () => {
        const { arenaId, venueId } = useAppStore.getState();
        return venueForArena(arenaId, venueId);
      },
      assetUrlResolver: rel => this.runtime.resolveAssetUrl(rel),
      assetArrayBufferResolver: rel => this.runtime.resolveRobotModelBuffer(rel),
      isImportedRobot: id => !!useAppStore.getState().robotCatalog.find(robot => robot.profileId === id)?.isCustomImported,
    });
    const backend = 'then' in created ? await created : created;
    if (signal.aborted) {
      backend.dispose();
      return;
    }
    surface.backend = backend;
    const unwatch = backend.onDeviceLost?.(error => this.failed(surface, error));
    if (signal.aborted) {
      unwatch?.();
      return;
    }
    surface.unwatch = unwatch;
    const quality = effectiveQuality();
    const arena = await prepareViewportBackend(backend, surface.canvas, this.runtime, {
      quality, bootAssetsReady, initial: surface.initial, signal,
      progress: (phase, percent) => {
        if (phase === 'init' && probing) {
          probing = false;
          if (surface.deadline) this.expectFirstFrame(surface);
        }
        this.report(surface, phase, percent);
      },
      modelFailure: this.callbacks.modelFailure,
    });
    if (signal.aborted) return;
    // Resize notifications may have arrived during mesh decode
    // or compilation, while applying them to the candidate was unsafe.
    // Also restore untransformed CSS dimensions under 90° landscape fallback
    // after prepareViewportBackend's getBoundingClientRect() call.
    const logicalSize = surface.size
      ?? this.latestSize
      ?? (isLandscapeFallback()
        ? (() => {
            const measured = measureLogicalViewportSize(surface.canvas);
            return measured
              ? ([measured.width, measured.height, globalThis.devicePixelRatio || 1] as [number, number, number])
              : undefined;
          })()
        : undefined);
    if (logicalSize) backend.resize(...logicalSize);
    surface.arena = arena;
    surface.quality = new RenderQualityTransition(backend, quality, percent => {
      if (surface === this.front && !this.candidate) {
        this.callbacks.progress?.(percent === null ? null : { id: surface.id, phase: 'quality', percent });
      }
    }, error => this.failed(surface, error));
    const latest = effectiveQuality();
    if (quality !== latest) surface.quality.request(latest);
    if (!this.front) this.activate(surface);
  }

  private activate(surface: Surface): void {
    const previous = this.front;
    this.front = surface;
    this.candidate = undefined;
    this.started = true;
    this.callbacks.activate(surface.backend!, surface.canvas, surface.arena!, surface.initial);
    if (surface.presented) this.reveal(surface);
    // Native handoffs release their transport immediately. Between WebGPU
    // and WebGL, keep driver teardown out of the first visible frame.
    if (previous) this.retire(previous, previous.id !== 'render-shm' && surface.id !== 'render-shm');
  }

  private reveal(surface: Surface): void {
    clearTimeout(surface.deadline);
    surface.deadline = undefined;
    this.callbacks.layers?.reveal(surface.canvas);
    this.rememberedView = '';
    this.callbacks.progress?.(null);
    const stats = surface.backend!.getStats();
    const store = useAppStore.getState();
    store.setRenderStats(stats);
    // Keep the cause visible on the fallback itself, until a new choice actually draws.
    if (surface.id !== this.fallbackTarget) store.dismissToastByKey('render:backend-error');
    this.fallbackTarget = undefined;
    if (surface.id !== 'three-webgl2') store.dismissToastByKey('gpu:recovery');
    offlineLogger.samples.beginBackend(stats.backendBadge);
    offlineLogger.updateEnvironment({ renderBackend: stats.backendBadge, gpuName: stats.gpuName });
    offlineLogger.info('RENDER', `Presented ${stats.backendBadge} (${stats.gpuName})`, {
      backend: surface.id, generation: surface.generation, gpuName: stats.gpuName,
    });
  }

  draw(frame: RenderFrameState): void {
    const front = this.front;
    const candidate = this.candidate;
    // If the candidate confirms its image, there is no reason to draw the
    // outgoing surface again. A pending fence still leaves the front live.
    let submitted = false;
    if (candidate?.arena && candidate === this.candidate
      && candidate.arena.arenaId === frame.arenaId && candidate.arena.venueId === frame.venueId) {
      submitted = this.drawSurface(candidate, frame);
    }
    if (!submitted && front && front === this.front) submitted = this.drawSurface(front, frame);
    if (submitted && this.front?.presented) {
      const viewed = frame.viewedRobotId ?? frame.robots.find(robot => robot.isLocalPlayer)?.robotId;
      const view = `${frame.arenaId}|${frame.venueId}|${frame.cameraMode}|${viewed}|${frame.quality.previewAimbotCamera}|${frame.robots.length > 0}`;
      if (view !== this.rememberedView) {
        this.rememberedView = view;
        this.callbacks.layers?.remember?.(this.front.canvas);
      }
      this.callbacks.presented();
      if (this.failures && ++this.stableFrames >= 120) this.failures = 0;
    }
  }

  private drawSurface(surface: Surface, frame: RenderFrameState): boolean {
    const backend = surface.backend!;
    try {
      const quality = surface.quality!.beforeDraw(frame.quality);
      backend.render(quality === frame.quality ? frame : { ...frame, quality });
      if (surface.cancel.signal.aborted) return false;
      if (backend.hasPresentedFrame?.() === false) {
        if (surface.presented) {
          // A camera change preserves the current image. Only a lost upload
          // context needs the independent backup while waiting for a replay.
          if (!surface.stalled && backend.isPresentationLost?.()) {
            surface.stalled = true;
            this.callbacks.stalled();
          }
          surface.deadline ??= setTimeout(() => this.failed(surface, new Error('画面恢复超时')), 90_000);
        }
        return false;
      }
      if (surface.presented && surface.deadline) {
        clearTimeout(surface.deadline);
        surface.deadline = undefined;
        surface.stalled = false;
      }
      if (!surface.presented) {
        surface.presented = true;
        if (surface === this.candidate) this.activate(surface);
        else this.reveal(surface);
      }
      return surface === this.front;
    } catch (error) {
      this.failed(surface, error);
      return false;
    }
  }

  private apply(fn: (backend: IRenderBackend, surface: Surface) => void): void {
    for (const surface of [this.front, this.candidate]) {
      if (!surface?.arena || !surface.backend) continue;
      try { fn(surface.backend, surface); }
      catch (error) { this.failed(surface, error); }
    }
  }

  setQuality(quality: RenderQualityConfig): void {
    this.apply((_, surface) => surface.quality!.request(quality));
  }

  invalidateRobotModel(id: string): void {
    // A candidate may already be decoding its selected model before arena is set.
    this.front?.backend?.invalidateRobotModel?.(id);
    this.candidate?.backend?.invalidateRobotModel?.(id);
  }

  resize(width: number, height: number, dpr: number): void {
    this.latestSize = [width, height, dpr];
    if (this.candidate && !this.candidate.arena) this.candidate.size = [width, height, dpr];
    this.apply(backend => backend.resize(width, height, dpr));
  }

  /** Do not compile a candidate against a retired arena. Resume after the new map has mounted. */
  deferCandidate(): { id: RenderBackendId; force: boolean } | undefined {
    const id = this.candidate?.id;
    this.cancelCandidate();
    if (id) this.callbacks.progress?.(null);
    return id && { id, force: id === this.front?.id };
  }

  private invalidate(surface: Surface): void {
    this.front = undefined;
    this.callbacks.invalidate();
    this.runtime.invalidateArenaVisualReady?.();
    this.retire(surface);
  }

  private failed(surface: Surface, error: unknown): void {
    if (this.disposed || surface.cancel.signal.aborted) return;
    const state = useAppStore.getState();
    const language = resolveLanguagePreference(state.language);
    const en = language === 'en-US';
    const detail = error instanceof Error ? error.message : String(error);
    const reason = surface.id === 'render-shm' && missingVulkan.test(detail)
      ? BUILTIN_FALLBACK_DICTIONARIES[language]['gpu.vulkanUnavailable'] : '';
    offlineLogger.warn('RENDER', `${surface.id} failed: ${String(error)}`, {
      backend: surface.id, generation: surface.generation, presented: surface.presented,
      reason: detail, stack: error instanceof Error ? error.stack : undefined,
    });
    if (surface === this.candidate) this.cancelCandidate();
    else if (surface === this.front) this.invalidate(surface);
    else return;
    // A frozen frame can cover a handoff but cannot resume on a retired asset root.
    if (this.front?.backend?.isSuperseded?.()) this.invalidate(this.front);
    if (this.front) {
      const working = this.front.id;
      offlineLogger.info('RENDER', 'Kept previous backend', {
        from: surface.id, to: working, generation: surface.generation, reason: detail,
      });
      this.callbacks.progress?.(null);
      const label = en && working === 'render-shm' ? 'Ray tracing' : labels[working];
      const notice = en ? `${reason || 'Switch failed.'} Kept ${label}.` : `${reason || '切换失败'}，已保留 ${label}`;
      state.pushToast('warning', notice, 4800, 'render:backend-error');
      // Update runtime state only — do not overwrite the persisted user backend preference.
      useAppStore.setState(s => (s.activeRenderBackendId === working ? s : { activeRenderBackendId: working }));
      return;
    }
    if (this.candidate) return;
    this.stableFrames = 0;
    this.failures++;
    const retrySame = surface.presented && this.failures === 1 && surface.id !== 'render-shm';
    if (retrySame || (surface.id !== 'three-webgl2' && this.failures <= 2)) {
      const next = retrySame ? surface.id : 'three-webgl2';
      offlineLogger.info('RENDER', retrySame ? 'Backend recovery' : 'Backend fallback', {
        from: surface.id, to: next, generation: surface.generation, reason: detail,
      });
      if (next !== surface.id) {
        this.fallbackTarget = next;
        const prefix = reason ? reason + (en ? ' ' : '，') : '';
        state.pushToast('warning', prefix + (en ? 'WebGL2 fallback' : '回退至 WebGL2'), 3200, 'render:backend-error');
      }
      this.request(next);
      // Update runtime state only — transient fallback must not clobber the user's saved backend choice.
      if (state.activeRenderBackendId !== next) {
        useAppStore.setState(s => (s.activeRenderBackendId === next ? s : { activeRenderBackendId: next }));
      }
      return;
    }
    state.setRenderStats({ ...state.renderStats, fps: 0, frameTimeMs: 0, renderWorkMs: null, gpuUtilizationPct: null });
    const message = reason || localizeRuntimeError(error, en ? 'Check the graphics driver' : '请检查显卡驱动', language);
    this.runtime.notifyArenaVisualFailure(state.arenaId, state.venueId, message);
    this.callbacks.progress?.({ id: surface.id, phase: 'recover', percent: 0, error: message });
  }

  private retire(surface: Surface, defer = false): void {
    surface.cancel.abort();
    clearTimeout(surface.deadline);
    surface.unwatch?.();
    surface.quality?.cancel();
    this.callbacks.layers?.discard(surface.canvas);
    const dispose = () => {
      this.retired.delete(dispose);
      try { surface.backend?.dispose(); }
      catch (error) { offlineLogger.warn('RENDER', `Failed to release ${surface.id}: ${String(error)}`); }
    };
    if (!defer) return dispose();
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(dispose, { timeout: 100 });
      this.retired.set(dispose, () => cancelIdleCallback(id));
    } else {
      const id = setTimeout(dispose, 16);
      this.retired.set(dispose, () => clearTimeout(id));
    }
  }

  private cancelCandidate(): void {
    const surface = this.candidate;
    this.candidate = undefined;
    if (surface) this.retire(surface);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelCandidate();
    if (this.front) this.retire(this.front);
    this.front = undefined;
    for (const [dispose, cancel] of this.retired) {
      cancel();
      dispose();
    }
    this.assets.dispose();
  }
}
