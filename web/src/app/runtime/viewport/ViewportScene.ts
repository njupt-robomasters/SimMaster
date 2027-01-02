import type {
  ArenaId, IRenderBackend, RenderBackendId, RenderFrameState, RenderQualityConfig, RenderStats, VenueId,
} from '@/contracts';
import { shouldShowOverheadHealthBars } from '@/contracts/CameraPermissions';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { offlineLogger } from '@/logging';
import { computeMenuOrbitPose } from '@/sim';
import { useAppStore, type AppScreen, type AppStoreState } from '@/store';
import type { ArenaViewportControllerCallbacks, RenderBackendFactoryLike } from '../../ArenaViewportController';
import { isLandscapeFallback, measureLogicalViewportSize, subscribePhoneViewport } from '../../PhoneViewport';
import type { SimMasterRuntime } from '../../SimMasterRuntime';
import { makeVisualKey } from '../bundleCatalogResolver';
import type { PreparedArena, PrewarmableBackend } from '../prepareViewportBackend';
import { RobotModelTasks } from '../RobotModelTasks';
import { ViewportHandoff } from '../ViewportHandoff';
import type { IndustrialCamera } from './IndustrialCamera';
import { applyVideoOrientationToFrame, buildMenuOrbitFrame, type ViewportVideoOrientation } from './ViewportFrames';

interface RenderBackendExtended extends PrewarmableBackend {
  captureFreezeFrameDataUrl?: (mimeType?: 'image/jpeg' | 'image/png', quality?: number) => string | null;
  drawLastFrameToCanvas?: (target: HTMLCanvasElement) => boolean;
}

/** Own the presented arena until its replacement is ready to receive frames. */
export class ViewportScene {
  private readonly models: RobotModelTasks;
  private backend: RenderBackendExtended | null = null;
  private mountedCanvas: HTMLCanvasElement | null = null;
  private backendReady = false;
  private disposed = false;
  private arenaLoadEpoch = 0;
  private arenaSwitchInFlight = false;
  private pendingVenueId?: VenueId;
  private loadedArenaKey: string | null = null;
  private queuedArenaCommit: { arenaId: ArenaId; venueId: VenueId } | null = null;
  private renderedArena: { arenaId: ArenaId; venueId: VenueId };
  private pendingVisualNotify: { arenaId: ArenaId; venueId: VenueId; framesRemaining: number } | null = null;
  private handoff?: ViewportHandoff;
  private deferredBackend?: { id: RenderBackendId; force: boolean };
  private unsubBackend?: () => void;
  private resizeObserver: ResizeObserver | null = null;
  private unsubPhoneViewport: (() => void) | null = null;
  private viewportSyncRaf = 0;
  private lastLandscapeFallback = false;
  private unsubArenaReady: (() => void) | null = null;
  private unsubViewportDriver: (() => void) | null = null;

  constructor(
    private readonly runtime: SimMasterRuntime,
    private readonly backendFactory: RenderBackendFactoryLike,
    private readonly callbacks: ArenaViewportControllerCallbacks,
    private readonly camera: IndustrialCamera,
  ) {
    this.models = new RobotModelTasks(this.runtime);
    const { arenaId, venueId } = useAppStore.getState();
    this.renderedArena = { arenaId, venueId };
  }

  /** Subscribe before the first frame so assets delivered during startup are queued. */
  attach(canvas: HTMLCanvasElement): void {
    this.disposed = false;
    this.mountedCanvas = canvas;
    this.deferredBackend = undefined;
    this.backendReady = false;
    this.arenaSwitchInFlight = false;
    this.loadedArenaKey = null;
    this.queuedArenaCommit = null;
    this.pendingVisualNotify = null;
    this.callbacks.onVisualReadyKeyChange?.(null);

    this.unsubViewportDriver = this.runtime.attachViewportBootDriver();
    this.unsubArenaReady = this.runtime.subscribeArenaAssetsReady(
      (a, v) => { void this.loadAndCommitArena(a, v); },
      async profileId => {
        const backend = this.backend;
        if (!backend || !this.backendReady) return;
        // Initial decoding belongs to the entry bar. Only subsequent changes own a robot bar.
        await backend.ensureRobotModel(profileId).catch(error => {
          if (this.backend === backend) this.models.reportFailure(profileId, error);
        });
      },
    );
  }

  start(canvas: HTMLCanvasElement, backendId: RenderBackendId, startFrameLoop: () => void): void {
    const host = canvas.parentElement ?? canvas;
    const syncLogicalSize = () => {
      const target = this.mountedCanvas?.parentElement ?? this.mountedCanvas ?? host;
      const measured = measureLogicalViewportSize(target);
      if (!measured) return;
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      this.handoff?.resize(measured.width, measured.height, dpr);
    };
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const { width, height } = entry.contentRect;
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        this.handoff?.resize(Math.max(1, width), Math.max(1, height), dpr);
      });
      this.resizeObserver.observe(host);
    }
    this.lastLandscapeFallback = isLandscapeFallback();
    this.unsubPhoneViewport = subscribePhoneViewport(() => {
      const fallback = isLandscapeFallback();
      const toggled = fallback !== this.lastLandscapeFallback;
      this.lastLandscapeFallback = fallback;
      syncLogicalSize();
      if (toggled && typeof requestAnimationFrame === 'function') {
        if (this.viewportSyncRaf) cancelAnimationFrame(this.viewportSyncRaf);
        this.viewportSyncRaf = requestAnimationFrame(() => {
          this.viewportSyncRaf = 0;
          if (!this.disposed) syncLogicalSize();
        });
      }
    });
    this.handoff = new ViewportHandoff(this.runtime, this.backendFactory, {
      layers: this.callbacks.layers,
      progress: this.callbacks.onRenderProgress,
      activate: (backend, next, arena, initial) => {
        this.activateBackend(backend, next, arena, initial);
        startFrameLoop();
      },
      invalidate: () => {
        this.camera.detach();
        this.backendReady = false;
        ++this.arenaLoadEpoch;
        this.arenaSwitchInFlight = false;
        this.pendingVenueId = undefined;
        this.pendingVisualNotify = null;
        // Let the overlay copy the last presented view before releasing the surface.
        this.callbacks.onVisualReadyKeyChange?.(null);
        this.backend = null;
        this.mountedCanvas = null;
      },
      stalled: () => {
        this.callbacks.onVisualReadyKeyChange?.(null);
        this.runtime.invalidateArenaVisualReady();
        this.pendingVisualNotify ??= { ...this.renderedArena, framesRemaining: 1 };
      },
      presented: () => this.onFrameSubmitted(),
      modelFailure: (profile, error) => this.models.reportFailure(profile, error),
    });
    this.unsubBackend = useAppStore.subscribe((state, previous) => {
      if (state.robotCatalog !== previous.robotCatalog) {
        for (const entry of state.robotCatalog) {
          if (!entry.isCustomImported || previous.robotCatalog.includes(entry)) continue;
          const id = entry.profileId;
          this.models.invalidate(id);
          this.handoff?.invalidateRobotModel(id);
          if (id === state.selectedProfileId && this.backend?.invalidateRobotModel) {
            this.ensureSelectedRobotModel(state.screen, id);
          }
        }
      }
      const force = state.renderContextRevision !== previous.renderContextRevision;
      if (!force && state.activeRenderBackendId === previous.activeRenderBackendId) return;
      const id = state.activeRenderBackendId;
      if (this.arenaSwitchInFlight || this.pendingVenueId !== undefined) this.deferredBackend = { id, force };
      else this.handoff?.request(id, force);
    });
    this.handoff.request(backendId, false, canvas);
  }

  dispose(): void {
    this.disposed = true;
    this.models.dispose();
    this.backendReady = false;
    this.arenaSwitchInFlight = false;
    this.pendingVenueId = undefined;
    this.queuedArenaCommit = null;
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    if (this.viewportSyncRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.viewportSyncRaf);
    }
    this.viewportSyncRaf = 0;
    this.unsubPhoneViewport?.(); this.unsubPhoneViewport = null;
    this.unsubArenaReady?.(); this.unsubArenaReady = null;
    this.unsubViewportDriver?.(); this.unsubViewportDriver = null;
    this.unsubBackend?.();
    this.unsubBackend = undefined;
    this.handoff?.dispose();
    this.handoff = undefined;
    this.backend = null;
    this.mountedCanvas = null;
  }

  getLastWorkingBackendId(): RenderBackendId | null {
    return this.handoff?.active?.id ?? null;
  }

  /**
   * Copies the last rendered 3D frame into an overlay `<canvas>` so backend/arena transitions
   * pin the outgoing frame smoothly until 2 new frames render (zero black flash).
   */
  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    try {
      if (this.backend?.drawLastFrameToCanvas) return this.backend.drawLastFrameToCanvas(target);
      const src = this.mountedCanvas;
      if (!src || src.width <= 0 || src.height <= 0) return false;
      if (target.width !== src.width || target.height !== src.height) {
        target.width = src.width;
        target.height = src.height;
      }
      const ctx = target.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(src, 0, 0, target.width, target.height);
      return true;
    } catch {
      return false;
    }
  }

  /** Captures the last rendered 3D frame as a data URL for freeze-frame transition overlays. */
  captureFreezeFrameDataUrl(
    mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg',
    quality = 0.92,
  ): string | null {
    if (this.backend?.captureFreezeFrameDataUrl) {
      return this.backend.captureFreezeFrameDataUrl(mimeType, quality);
    }
    const src = this.mountedCanvas;
    if (!src || src.width <= 0 || src.height <= 0) return null;
    try {
      return src.toDataURL(mimeType, quality);
    } catch {
      return null;
    }
  }

  requestArenaSwitch(arenaId: ArenaId, venueId: VenueId): void {
    if (this.backendReady) {
      void this.runtime.switchArenaPreview(arenaId, venueId);
    }
  }

  ensureSelectedRobotModel(screen: AppScreen, profileId: string): void {
    if (this.backend && this.backendReady && screen === 'arena') {
      void this.models.load(this.backend, profileId);
    }
  }

  loadVehicle(profileId: string, login: () => Promise<void>): Promise<void> {
    if (this.backend && this.backendReady) return this.models.load(this.backend, profileId, login);
    return login();
  }

  get started(): boolean {
    return !!this.handoff;
  }

  get stats(): RenderStats | undefined {
    return this.backend?.getStats();
  }

  setQuality(quality: RenderQualityConfig): void {
    this.handoff?.setQuality(quality);
  }

  drawMenu(orbitSec: number, nowMs: number, quality: RenderQualityConfig, shouldRender: boolean): void {
    this.models.stopWarmup();
    if (!shouldRender || this.arenaSwitchInFlight) return;
    const { arenaId, venueId } = this.renderedArena;
    this.handoff?.draw(buildMenuOrbitFrame(arenaId, venueId, orbitSec, nowMs, quality));
  }

  drawMatch(
    frame: RenderFrameState,
    st: Pick<AppStoreState, 'renderQuality' | 'lobbyRules' | 'currentRoom' | 'arenaId' | 'selectedTeam' | 'selectedRobotId'>,
    orientation: ViewportVideoOrientation,
  ): void {
    if (this.arenaSwitchInFlight) return;
    const isSpectator = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
    const frameToRender = applyVideoOrientationToFrame(
      {
        ...frame,
        ...(this.loadedArenaKey
          ? { arenaId: this.renderedArena.arenaId, venueId: this.renderedArena.venueId }
          : {}),
        quality: {
          ...st.renderQuality,
          showOverheadHealthBars: shouldShowOverheadHealthBars({
            isSpectator,
            renderQualityEnabled: st.renderQuality.showOverheadHealthBars,
            assistInfoEnhanced: st.lobbyRules.assistInfoEnhanced,
          }),
        },
      },
      orientation,
    );
    this.handoff?.draw(frameToRender);
    this.models.afterFrame(`${st.currentRoom?.roomCode ?? ''}|${st.arenaId}`, frameToRender.robots);
  }

  private onFrameSubmitted(): void {
    offlineLogger.samples.frame();
    const pending = this.pendingVisualNotify;
    if (!pending || this.loadedArenaKey !== makeVisualKey(pending.arenaId, pending.venueId)) return;
    pending.framesRemaining -= 1;
    if (pending.framesRemaining === 0) {
      this.commitVisualReady(pending.arenaId, pending.venueId);
    } else if (this.runtime.getLastLoadProgress?.()?.isBlocking) {
      this.runtime.reportRestoreProgress({ percent: 98, phaseLabel: '正在呈现 3D 赛场首帧' });
    }
  }

  private commitVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    if (this.pendingVisualNotify) {
      offlineLogger.info('RENDER', 'Arena visual ready', {
        arenaId, venueId, generation: this.arenaLoadEpoch, backend: this.backend?.id,
      });
    }
    this.pendingVisualNotify = null;
    this.callbacks.onVisualReadyKeyChange?.(makeVisualKey(arenaId, venueId));
    this.runtime.notifyArenaVisualReady(arenaId, venueId);
  }

  private activateBackend(
    backend: IRenderBackend, canvas: HTMLCanvasElement, arena: PreparedArena, initial: boolean,
  ): void {
    this.backend = backend;
    this.mountedCanvas = canvas;
    this.backendReady = true;
    this.loadedArenaKey = makeVisualKey(arena.arenaId, arena.venueId);
    this.renderedArena = { arenaId: arena.arenaId, venueId: arena.venueId };
    this.pendingVisualNotify = { ...this.renderedArena, framesRemaining: initial ? 2 : 1 };
    this.camera.activate(backend);
    const state = useAppStore.getState();
    if (state.selectedProfileId !== arena.profileId) {
      this.ensureSelectedRobotModel(state.screen, state.selectedProfileId);
    }
    const queued = this.queuedArenaCommit;
    this.queuedArenaCommit = null;
    if (queued && queued.arenaId === state.arenaId && queued.venueId === state.venueId) {
      void this.loadAndCommitArena(queued.arenaId, queued.venueId);
    } else if (state.arenaId !== arena.arenaId || state.venueId !== arena.venueId) {
      void this.loadAndCommitArena(state.arenaId, state.venueId);
    }
  }

  private async loadAndCommitArena(nextArenaId: ArenaId, nextVenueId: VenueId): Promise<void> {
    const backend = this.backend;
    if (this.disposed) return;
    if (!backend || !this.backendReady) {
      this.queuedArenaCommit = { arenaId: nextArenaId, venueId: nextVenueId };
      return;
    }
    // A cold venue decode mutates the same scene even if the user switches
    // back before it finishes. Apply only the latest request before presenting.
    if (this.pendingVenueId !== undefined && this.renderedArena.arenaId === nextArenaId) {
      this.pendingVenueId = nextVenueId;
      return;
    }
    const targetKey = makeVisualKey(nextArenaId, nextVenueId);
    if (!this.arenaSwitchInFlight && this.loadedArenaKey === targetKey && this.renderedArena.arenaId === nextArenaId && this.renderedArena.venueId === nextVenueId) {
      if (!this.pendingVisualNotify) this.commitVisualReady(nextArenaId, nextVenueId);
      return;
    }
    const isVenueOnlyToggle = !this.arenaSwitchInFlight && this.renderedArena.arenaId === nextArenaId
      && this.renderedArena.venueId !== nextVenueId;
    this.deferredBackend = this.handoff?.deferCandidate() ?? this.deferredBackend;
    const epoch = ++this.arenaLoadEpoch;
    offlineLogger.info('RENDER', 'Arena switch begin', {
      from: this.loadedArenaKey, to: targetKey, generation: epoch, backend: backend.id,
    });
    if (!isVenueOnlyToggle) this.callbacks.onVisualReadyKeyChange?.(null);
    this.runtime.invalidateArenaVisualReady();
    this.arenaSwitchInFlight = !isVenueOnlyToggle;
    this.pendingVenueId = isVenueOnlyToggle ? nextVenueId : undefined;
    this.pendingVisualNotify = null;
    try {
      if (!isVenueOnlyToggle) {
        this.runtime.reportArenaSwitchProgress?.(targetKey, {
          percent: 55,
          phaseLabel: '正在装配 3D 赛场与材质…',
          currentFile: nextArenaId === 'lab_flat' ? '' : `arenas/${nextArenaId}/field.glb`,
        });
      }

      do {
        nextVenueId = this.pendingVenueId ?? nextVenueId;
        await backend.loadArena(nextArenaId, nextVenueId);
        if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      } while (this.pendingVenueId !== undefined && this.pendingVenueId !== nextVenueId);

      if (!isVenueOnlyToggle && typeof backend.prewarmSceneAsync === 'function') {
        this.runtime.reportArenaSwitchProgress?.(targetKey, {
          percent: 80,
          phaseLabel: '正在预热渲染管线…',
          currentFile: nextArenaId === 'lab_flat' ? '' : `arenas/${nextArenaId}/field.glb`,
        });
        const st = useAppStore.getState();
        const sessionFrame =
          st.screen === 'arena' ? this.runtime.session?.getLatestRenderFrame?.() : undefined;
        await backend.prewarmSceneAsync({
          cameraPose:
            sessionFrame && sessionFrame.arenaId === nextArenaId
              ? sessionFrame.mainCamera
              : computeMenuOrbitPose(nextArenaId, 0),
          onStage: (fraction01, stageLabel, currentFile) => {
            if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
            const percent = Math.round(80 + Math.max(0, Math.min(1, fraction01)) * 16);
            const detail = currentFile && currentFile.trim() ? currentFile : stageLabel;
            this.runtime.reportArenaSwitchProgress?.(targetKey, {
              percent,
              phaseLabel: '正在预热渲染管线…',
              ...(detail ? { currentFile: detail } : {}),
            });
          },
        });
        if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      }

      if (!isVenueOnlyToggle && this.runtime.isArenaSwitchSessionPending?.()) {
        await this.runtime.waitForArenaSwitchSessionReady?.();
        if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      }

      this.loadedArenaKey = makeVisualKey(nextArenaId, nextVenueId);
      this.renderedArena = { arenaId: nextArenaId, venueId: nextVenueId };
      this.pendingVisualNotify = {
        arenaId: nextArenaId,
        venueId: nextVenueId,
        framesRemaining: 2,
      };
    } catch (err) {
      if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      offlineLogger.warn('RENDER', 'Arena switch failed', {
        arenaId: nextArenaId, venueId: nextVenueId, generation: epoch, backend: backend.id,
        reason: String(err), stack: err instanceof Error ? err.stack : undefined,
      });
      this.runtime.notifyArenaVisualFailure(nextArenaId, nextVenueId, localizeRuntimeError(err, '赛场渲染失败'));
    } finally {
      if (epoch === this.arenaLoadEpoch) {
        this.arenaSwitchInFlight = false;
        this.pendingVenueId = undefined;
        if (this.deferredBackend) {
          this.handoff?.request(this.deferredBackend.id, this.deferredBackend.force);
          this.deferredBackend = undefined;
        }
      }
    }
  }
}
