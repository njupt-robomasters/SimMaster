import type { AssetManager } from '@/assets';
import type { ArenaId, AssetLoadProgress, VenueId } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { offlineLogger } from '@/logging';
import {
  createRestoreProgressTracker, makeVisualKey, presentReadySplash,
  type RestoreProgressPatch, type RestoreProgressTracker,
} from '../bundleCatalogResolver';
import type { ViewportReadiness } from './ViewportReadiness';

export type LoadProgressListener = (progress: AssetLoadProgress | null) => void;

interface ActiveSwitchProgressState {
  seq: number;
  joiningPreview: boolean;
  key: string;
  arenaBundle: string;
  transferStart: number;
  transferEnd: number;
  percent: number;
  phaseLabel: string;
  currentFile: string;
  canCancel: boolean;
  cachedFileCount: number;
  totalFileCount: number;
  updatedFileCount: number;
}

/** Arbitrate the single loading overlay across startup, map/vehicle changes and GPU work. */
export class LoadProgress {
  private bootstrapping = false;
  private stalledSplash: { lateFrameKey: string | null; onReady?: () => void } | null = null;
  private activeSwitchProgress: ActiveSwitchProgressState | null = null;
  private activeTransientTaskSeq = 0;
  private activeTransientTask: {
    token: number;
    percent: number;
    phaseLabel: string;
    currentFile: string;
  } | null = null;
  private arenaEntryInFlight = false;
  private readonly progressListeners = new Set<LoadProgressListener>();
  private unsubscribeAssetProgress: (() => void) | null = null;
  private restoreTracker: RestoreProgressTracker | null = null;
  private pendingViewportRestorePatch: RestoreProgressPatch | null = null;

  constructor(
    private readonly viewport: ViewportReadiness,
    private readonly lifetime: AbortSignal,
    private lastLoadProgress: AssetLoadProgress | null,
  ) {}

  get current(): AssetLoadProgress | null {
    return this.lastLoadProgress;
  }

  get isBootstrapping(): boolean {
    return this.bootstrapping;
  }

  get entering(): boolean {
    return this.arenaEntryInFlight;
  }

  get restoring(): boolean {
    return this.restoreTracker !== null;
  }

  get switching(): boolean {
    return this.activeSwitchProgress !== null;
  }

  beginStartup(): void {
    this.bootstrapping = true;
  }

  finishStartup(onReady: () => void): void {
    const finish = () => {
      this.bootstrapping = false;
      if (this.lifetime.aborted) return;
      if (!this.restoreTracker) this.emit(null);
      onReady();
    };
    // Preserve the blocking layer and avoid stamping a failed boot as completed.
    if (this.stalledSplash?.lateFrameKey) this.stalledSplash.onReady = finish;
    else if (!this.stalledSplash) finish();
  }

  beginEntry(previewKey: string | null): void {
    this.arenaEntryInFlight = true;
    this.activeTransientTask = null;
    const progress = this.activeSwitchProgress;
    if (progress) progress.joiningPreview = progress.key === previewKey;
  }

  finishPreview(seq: number): void {
    if (!this.arenaEntryInFlight) {
      this.clearSwitchProgress(seq);
    } else if (this.activeSwitchProgress?.seq === seq) {
      // Keep the last percentage until the match transfer takes over.
      this.activeSwitchProgress.joiningPreview = false;
    }
  }

  finishEntry(): void {
    this.arenaEntryInFlight = false;
    this.activeSwitchProgress = null;
    if (!this.restoreTracker) this.emit(null);
  }

  dispose(): void {
    this.stopTasks();
    this.stalledSplash = null;
    this.unsubscribeAssetProgress?.();
    this.unsubscribeAssetProgress = null;
    this.progressListeners.clear();
  }

  stopTasks(): void {
    this.stopRestoreVisualProgress();
    this.activeSwitchProgress = null;
    this.activeTransientTask = null;
  }

  subscribe(listener: LoadProgressListener): () => void {
    this.progressListeners.add(listener);
    listener(this.lastLoadProgress);
    return () => { this.progressListeners.delete(listener); };
  }

  emit(progress: AssetLoadProgress | null): void {
    this.lastLoadProgress = progress;
    for (const listener of this.progressListeners) listener(progress);
  }

  bindAssets(assets: Pick<AssetManager, 'onProgress'>): void {
    // Register AssetManager progress listener BEFORE starting restore tracker and guard against
    // idle `null` clobbering pre-seeded restore progress, an active restoreTracker, or an arena switch.
    let registeringAssetProgress = true;
    this.unsubscribeAssetProgress?.();
    this.unsubscribeAssetProgress = assets.onProgress((p) => {
      if (this.stalledSplash || (this.bootstrapping && this.viewport.assetsReady && this.lastLoadProgress?.isBlocking)) return;
      if (
        p === null &&
        (registeringAssetProgress ||
          this.arenaEntryInFlight ||
          this.restoreTracker ||
          this.activeSwitchProgress ||
          this.activeTransientTask)
      ) {
        return;
      }
      if (p && !p.isBlocking && this.activeSwitchProgress) {
        const sw = this.activeSwitchProgress;
        const fraction = Math.max(0, Math.min(95, p.percent)) / 95;
        const scaledPct = Math.max(sw.percent, Math.round(sw.transferStart + fraction * (sw.transferEnd - sw.transferStart)));
        sw.percent = scaledPct;
        sw.cachedFileCount = Math.max(sw.cachedFileCount, p.cachedFileCount);
        sw.totalFileCount = Math.max(sw.totalFileCount, p.totalFileCount);
        sw.updatedFileCount = Math.max(sw.updatedFileCount, p.updatedFileCount);
        if (p.currentFile) sw.currentFile = p.currentFile;
        this.emit({
          ...p,
          percent: scaledPct,
          phaseLabel: p.totalBytes > 0 ? p.phaseLabel : sw.phaseLabel,
          canCancel: sw.canCancel,
          isBlocking: false,
        });
        return;
      }
      this.emit(p);
    });
    registeringAssetProgress = false;
  }

  onVisualReady(key: string): void {
    const splash = this.lastLoadProgress;
    if (this.stalledSplash?.lateFrameKey === key && splash?.error) {
      void presentReadySplash(splash, (p) => this.emit(p)).then(() => {
        const finish = this.stalledSplash?.onReady;
        this.stalledSplash = null;
        finish?.();
      });
    }
  }

  holdSplashUntilRendered(arenaId: ArenaId, venueId: VenueId, assetError?: string): void {
    const key = makeVisualKey(arenaId, venueId);
    if (this.stalledSplash || this.viewport.activeKey === key || this.lifetime.aborted) return;
    const error = assetError ?? (this.viewport.failure?.key === key ? this.viewport.failure.message : null);
    if (!error) offlineLogger.warn('RENDER', `Splash visual-ready wait timed out (${this.viewport.coldBootTimeoutMs}ms) for ${key}`);
    // Finish bootstrap even on headless clients. An attached, slow viewport may
    // still submit both frames later, so never expose its empty drawing buffer.
    if (this.viewport.hasViewportBootDriver() && this.lastLoadProgress?.isBlocking) {
      const t = createLanguageTranslator();
      this.stalledSplash = { lateFrameKey: error ? null : key };
      this.emit({
        ...this.lastLoadProgress,
        phaseLabel: assetError
          ? t('web.loading.assetLoadFailed')
          : error
            ? t('web.loading.arenaRenderFailed')
            : t('web.loading.waitingFirstFrame'),
        speedBytesPerSec: 0,
        canCancel: false,
        error: error ?? t('web.loading.renderTakingLong'),
      });
    }
  }

  /** The blocking splash and warm restore bar share the viewport's real GPU milestones. */
  reportRestoreProgress(patch: RestoreProgressPatch): void {
    if (this.stalledSplash) return;
    const splash = this.lastLoadProgress;
    if (this.bootstrapping && this.viewport.assetsReady && splash?.isBlocking) {
      const percent = Math.min(99, patch.percent ?? splash.percent);
      if (percent >= splash.percent) this.emit({ ...splash, ...patch, percent });
      return;
    }
    if (this.restoreTracker) {
      this.restoreTracker.advance(patch);
      return;
    }
    const prevPct = this.pendingViewportRestorePatch?.percent ?? 0;
    const nextPct = patch.percent ?? prevPct;
    if (!this.pendingViewportRestorePatch || nextPct >= prevPct) {
      this.pendingViewportRestorePatch = { ...this.pendingViewportRestorePatch, ...patch };
    }
  }

  /**
   * Advances the active non-blocking arena-switch progress bar (`AssetLoadingOverlay`)
   * monotonically from real 3D assembly / shader prewarm milestones (`55% -> 80%..95%`).
   */
  reportArenaSwitchProgress(targetKey: string, patch: RestoreProgressPatch): void {
    if (this.activeSwitchProgress && this.activeSwitchProgress.key === targetKey) {
      this.advanceSwitchProgress(this.activeSwitchProgress.seq, patch);
      return;
    }
    if (this.restoreTracker && this.restoreTracker.key === targetKey) {
      this.restoreTracker.advance(patch);
    }
  }

  beginBackendSwitch(arenaId: ArenaId, venueId: VenueId): void {
    this.activeSwitchProgress = null;
    this.activeTransientTask = null;
    this.viewport.invalidateArenaVisualReady();
    this.pendingViewportRestorePatch = null;
    this.stopRestoreVisualProgress();
    const t = createLanguageTranslator();
    this.restoreTracker = this.createTracker(arenaId, venueId, true);
    this.restoreTracker.advance({
      percent: 15,
      phaseLabel: t('web.loading.switchingRenderEngine'),
      currentFile: t('web.loading.renderPipeline'),
    });
  }

  beginTransientTaskProgress(
    phaseLabel: string,
    currentFile = '',
    initialPercent = 15,
  ): number {
    const token = ++this.activeTransientTaskSeq;
    if (this.arenaEntryInFlight) return token;
    const percent = Math.max(0, Math.min(100, Math.round(initialPercent)));
    this.activeTransientTask = {
      token,
      percent,
      phaseLabel,
      currentFile,
    };
    if (!this.restoreTracker && !this.activeSwitchProgress) {
      this.emitTransientTaskSnapshot(this.activeTransientTask);
    }
    return token;
  }

  updateTransientTaskProgress(
    percent: number,
    phaseLabel?: string,
    currentFile?: string,
    token?: number,
  ): void {
    const task = this.activeTransientTask;
    if (!task) return;
    if (token !== undefined && task.token !== token) return;
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    if (clamped > task.percent) task.percent = clamped;
    if (phaseLabel !== undefined) task.phaseLabel = phaseLabel;
    if (currentFile !== undefined) task.currentFile = currentFile;
    if (!this.restoreTracker && !this.activeSwitchProgress) {
      this.emitTransientTaskSnapshot(task);
    }
  }

  endTransientTaskProgress(token: number): void {
    if (!this.activeTransientTask || this.activeTransientTask.token !== token) return;
    this.activeTransientTask = null;
    if (!this.restoreTracker && !this.activeSwitchProgress) {
      this.emit(null);
    }
  }

  private emitTransientTaskSnapshot(task: {
    percent: number;
    phaseLabel: string;
    currentFile: string;
  }): void {
    this.emit({
      phaseLabel: task.phaseLabel,
      bundleId: 'robot',
      currentFile: task.currentFile,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      percent: task.percent,
      cachedFileCount: 0,
      totalFileCount: 0,
      updatedFileCount: 0,
      isBlocking: false,
      canCancel: false,
      error: null,
    });
  }

  beginSwitchProgress(
    seq: number,
    key: string,
    arenaBundle: string,
    phaseLabel: string,
  ): void {
    this.activeTransientTask = null;
    const percent = this.arenaEntryInFlight ? Math.max(10, this.activeSwitchProgress?.percent ?? 0) : 10;
    const transferStart = Math.max(30, percent);
    // A joined preview has already compiled the scene. Use the remaining bar
    // for vehicles and audio. A replacement map still needs its own assembly.
    const transferEnd = percent < 54 ? 54 : this.viewport.activeKey === key
      ? 95 : Math.round((transferStart + 95) / 2);
    const state: ActiveSwitchProgressState = {
      seq,
      joiningPreview: false,
      key,
      arenaBundle,
      percent,
      transferStart,
      transferEnd,
      phaseLabel,
      currentFile: '',
      canCancel: true,
      cachedFileCount: 0,
      totalFileCount: 0,
      updatedFileCount: 0,
    };
    this.activeSwitchProgress = state;
    this.emitSwitchProgressSnapshot(state);
  }

  advanceSwitchProgress(
    seq: number,
    patch: RestoreProgressPatch & { canCancel?: boolean },
  ): void {
    const sw = this.activeSwitchProgress;
    if (!sw || sw.seq !== seq) return;
    if (typeof patch.percent === 'number') {
      const clamped = Math.max(0, Math.min(100, Math.round(patch.percent)));
      // Starting a match while a menu preview is loading adds another transfer.
      // Let assembly advance to 65%, keeping every previously displayed step.
      const next = sw.joiningPreview && clamped > 55 ? 55 + Math.round((clamped - 55) * 10 / 45) : clamped;
      sw.percent = Math.max(sw.percent, next);
    }
    if (patch.phaseLabel) sw.phaseLabel = patch.phaseLabel;
    if (patch.currentFile !== undefined) sw.currentFile = patch.currentFile;
    if (typeof patch.canCancel === 'boolean') sw.canCancel = patch.canCancel;
    if (typeof patch.cachedFileCount === 'number' && patch.cachedFileCount > 0) {
      sw.cachedFileCount = patch.cachedFileCount;
    }
    if (typeof patch.totalFileCount === 'number' && patch.totalFileCount > 0) {
      sw.totalFileCount = Math.max(sw.cachedFileCount, patch.totalFileCount);
    }
    this.emitSwitchProgressSnapshot(sw);
  }

  private emitSwitchProgressSnapshot(sw: ActiveSwitchProgressState): void {
    this.emit({
      phaseLabel: sw.phaseLabel,
      bundleId: sw.arenaBundle,
      currentFile: sw.currentFile,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      percent: sw.percent,
      cachedFileCount: sw.cachedFileCount,
      totalFileCount: sw.totalFileCount,
      updatedFileCount: sw.updatedFileCount,
      isBlocking: false,
      canCancel: sw.canCancel,
      error: null,
    });
  }

  clearSwitchProgress(seq: number): void {
    if (this.activeSwitchProgress && this.activeSwitchProgress.seq === seq) {
      this.activeSwitchProgress = null;
    }
    if (!this.restoreTracker && !this.activeSwitchProgress && !this.activeTransientTask) {
      this.emit(null);
    }
  }

  stopRestoreVisualProgress(clearOverlay = false): void {
    this.restoreTracker?.stop();
    this.restoreTracker = null;
    if (clearOverlay) this.emit(null);
  }

  private createTracker(
    arenaId: ArenaId, venueId: VenueId, realPipelineDriven: boolean,
    initialCounts?: { cachedFileCount?: number; totalFileCount?: number },
  ): RestoreProgressTracker {
    return createRestoreProgressTracker({
      arenaId, venueId, visualReadyTimeoutMs: this.viewport.timeoutMs, initialCounts,
      realPipelineDriven,
      completeHoldMs: 0,
      waitForVisualReady: (a, v, t) => this.viewport.waitForArenaVisualReady(a, v, t),
      emitProgress: (p) => this.emit(p),
      onFinished: (t) => { if (this.restoreTracker === t) this.restoreTracker = null; },
      onTimeoutWarn: (msg) => offlineLogger.warn('RENDER', msg),
    });
  }

  advanceRestore(patch: RestoreProgressPatch): void {
    this.restoreTracker?.advance(patch);
  }

  startRestoreVisualProgress(arenaId: ArenaId, venueId: VenueId, initialCounts?: { cachedFileCount?: number; totalFileCount?: number }): void {
    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.viewport.activeKey === targetKey) { this.stopRestoreVisualProgress(true); return; }
    if (this.restoreTracker?.key === targetKey) { if (initialCounts) this.restoreTracker.advance(initialCounts); return; }
    this.stopRestoreVisualProgress(false);
    const hasViewport = this.viewport.hasViewportBootDriver();
    this.restoreTracker = this.createTracker(arenaId, venueId, hasViewport, initialCounts);
    if (this.pendingViewportRestorePatch) {
      const buffered = this.pendingViewportRestorePatch;
      this.pendingViewportRestorePatch = null;
      this.restoreTracker.advance(buffered);
    }
  }
}
