import type { ArenaId, AssetLoadProgress, CameraMode, VenueId } from '@/contracts';
import { assetManager, type AssetManager, type BundleLoadResult } from '@/assets';
import { audioManager } from '@/audio';
import { identityService } from '@/identity';
import { offlineLogger } from '@/logging';
import {
  LocalEngineClient, MultiplayerSessionBridge, RelayPool, TurnCredentialResolver,
  UnifiedMultiplayerManager,
} from '@/net';
import { WebLocalSession, type LoadedRobotZipPackage } from '@/sim';
import { useAppStore } from '@/store';
import { platformShellAdapter, type PlatformShellAdapter } from './PlatformShellAdapter';
import {
  attachSessionPersistence, computeManifestHash, evaluateBootRestore, fromPersistedScreen,
  getRequiredBundleIdsForSession, loadFreshPersistedSession, loadPersistedSession, toPersistedScreen,
} from './SessionPersistence';
import {
  arenaIdToBundle, createRestoreProgressTracker, getArenaDisplayLabel, makeVisualKey, parseVisualKey,
  resolveArenaEntryBundleRoots, resolveArenaSwitchBundleRoots, resolveAssetObjectUrl,
  runBlockingColdBootPreload, startDelayedAssemblyTicker,
  type RestoreProgressPatch, type RestoreProgressTracker,
} from './runtime/bundleCatalogResolver';
import { LocalEngineBridge } from './runtime/LocalEngineBridge';
import {
  bindMultiplayerStoreSync, joinRoomByCodeAndSync, registerRuntimeCommands,
  type StartSoloCommandParams,
} from './runtime/RuntimeCommandRegistrar';
import { installRuntimeDiagnostics } from './runtime/RuntimeDiagnostics';

export type LoadProgressListener = (progress: AssetLoadProgress | null) => void;
export type ArenaAssetsReadyListener = (arenaId: ArenaId, venueId: VenueId) => void;

export interface SimMasterRuntimeOptions {
  assetManager?: AssetManager;
  localEngine?: LocalEngineClient;
  platformShell?: PlatformShellAdapter;
  enableWasmWorker?: boolean;
  visualReadyTimeoutMs?: number;
  assemblyOverlayDelayMs?: number;
  registerGlobalDiag?: boolean;
}

/**
 * Central application runtime facade coordinating asset lifecycle, zero-splash restore,
 * 3D viewport visual-ready handshake, and domain sub-bridges.
 */
export class SimMasterRuntime {
  readonly session: WebLocalSession;
  readonly relayPool = new RelayPool();
  readonly turnResolver = new TurnCredentialResolver();
  readonly localEngine: LocalEngineClient;
  readonly multiplayer: UnifiedMultiplayerManager;
  readonly sessionBridge: MultiplayerSessionBridge;
  readonly engineBridge: LocalEngineBridge;

  private readonly assets: AssetManager;
  private readonly shell: PlatformShellAdapter;
  private readonly visualReadyTimeoutMs: number;
  private readonly assemblyOverlayDelayMs: number;
  private readonly registerGlobalDiag: boolean;

  private initialized = false;
  private isBootstrapping = false;
  private bootAssetsReady = false;
  private bootAssetsReadyResolvers: Array<() => void> = [];
  private pendingArenaRestoreSession = false;
  private arenaSessionReadyResolvers: Array<() => void> = [];
  private activeVisualReadyKey: string | null = null;
  private visualReadyWaiters: Array<{ key: string; resolve: (r: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private arenaAssetsReadyListeners = new Set<ArenaAssetsReadyListener>();
  private activeSwitchKey: string | null = null;
  private activeSwitchPromise: Promise<void> | null = null;
  private activeSwitchSeq = 0;
  private arenaEntryInFlight = false;
  private customPackages = new Map<string, LoadedRobotZipPackage>();
  private progressListeners = new Set<LoadProgressListener>();
  private activeAbortController: AbortController | null = null;
  private lastLoadProgress: AssetLoadProgress | null = null;
  private testSlowdownEnabled = false;
  private latestManifestHash = '';
  private latestAppVersion = '0.13.0';
  private unsubscribePersist: (() => void) | null = null;
  private unsubscribeBgmSync: (() => void) | null = null;
  private lastBgmStageKey: string | null = null;
  private unsubscribeAssetProgress: (() => void) | null = null;
  private restoreTracker: RestoreProgressTracker | null = null;
  private viewportBootDrivers = 0;
  private pendingViewportRestorePatch: RestoreProgressPatch | null = null;

  constructor(options: SimMasterRuntimeOptions = {}) {
    this.assets = options.assetManager ?? assetManager;
    this.shell = options.platformShell ?? platformShellAdapter;
    this.visualReadyTimeoutMs = Math.max(50, options.visualReadyTimeoutMs ?? 8000);
    this.assemblyOverlayDelayMs = Math.max(10, options.assemblyOverlayDelayMs ?? 150);
    this.registerGlobalDiag = options.registerGlobalDiag ?? true;

    // Hydrate `WebLocalSession` synchronously at t = 0 ms from persisted session (or hydrated store)
    // so F5 reloads into `'arena'` NEVER construct or flash a `'lab_flat'` HUD snapshot!
    const persisted = loadFreshPersistedSession();
    const storeState = useAppStore.getState();
    const initialArenaId: ArenaId = persisted?.arenaId ?? storeState.arenaId;
    const initialVenueId: VenueId = persisted?.venueId ?? storeState.venueId;
    const initialProfileId = persisted?.selectedProfileId ?? storeState.selectedProfileId;
    const initialTeam = persisted?.selectedTeam ?? storeState.selectedTeam;
    const initialRobotId =
      initialTeam === 'spectator' ? 0 : (persisted?.selectedRobotId ?? storeState.selectedRobotId);
    const initialCameraMode: CameraMode =
      persisted?.cameraMode ?? (initialRobotId > 0 ? storeState.cameraMode : 3);

    this.session = new WebLocalSession({
      assetBaseUrl: './assets',
      enableWasmWorker: options.enableWasmWorker ?? true,
      autoRunLoop: false,
      initialArenaId,
      initialVenueId,
      initialProfileId,
      initialRobotId,
      initialCameraMode,
    });

    if (storeState.screen === 'arena' && storeState.matchSnapshot === null) {
      storeState.setMatchSnapshot(this.session.getLatestMatchSnapshot());
    }

    if (persisted && fromPersistedScreen(persisted.screen) === 'arena') {
      this.lastLoadProgress = {
        phaseLabel: `校验本地缓存 · ${getArenaDisplayLabel(persisted.arenaId)}`,
        bundleId: arenaIdToBundle(persisted.arenaId),
        currentFile: 'manifest.json',
        downloadedBytes: 0,
        totalBytes: 0,
        speedBytesPerSec: 0,
        percent: 10,
        cachedFileCount: 1,
        totalFileCount: 1,
        updatedFileCount: 0,
        isBlocking: false,
        canCancel: false,
        error: null,
      };
    }

    this.localEngine = options.localEngine ?? new LocalEngineClient({ clientKind: this.shell.getClientKind() });
    this.multiplayer = new UnifiedMultiplayerManager({
      identityService, relayPool: this.relayPool, turnResolver: this.turnResolver, localEngineClient: this.localEngine,
    });
    this.sessionBridge = new MultiplayerSessionBridge(this.multiplayer, this.session, {
      onMatchSnapshotUpdated: (snap) => {
        if (useAppStore.getState().screen === 'arena') {
          useAppStore.getState().setMatchSnapshot(snap);
        }
      },
    });
    this.engineBridge = new LocalEngineBridge({
      localEngine: this.localEngine, shell: this.shell,
      onDeepLinkJoinCode: (code) => { void joinRoomByCodeAndSync(this.multiplayer, (a, v) => this.switchArenaPreview(a, v), code); },
    });
  }

  getLastLoadProgress(): AssetLoadProgress | null {
    return this.lastLoadProgress;
  }

  isArenaRestoreSessionPending(): boolean {
    return this.pendingArenaRestoreSession;
  }

  async waitForArenaSessionReady(timeoutMs = this.visualReadyTimeoutMs): Promise<void> {
    if (!this.pendingArenaRestoreSession) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const i = this.arenaSessionReadyResolvers.indexOf(done);
        if (i >= 0) this.arenaSessionReadyResolvers.splice(i, 1);
        resolve();
      }, timeoutMs);
      this.arenaSessionReadyResolvers.push(done);
    });
  }

  subscribeLoadProgress(listener: LoadProgressListener): () => void {
    this.progressListeners.add(listener); listener(this.lastLoadProgress);
    return () => { this.progressListeners.delete(listener); };
  }

  subscribeArenaAssetsReady(listener: ArenaAssetsReadyListener): () => void {
    this.arenaAssetsReadyListeners.add(listener);
    return () => { this.arenaAssetsReadyListeners.delete(listener); };
  }

  async waitForBootAssetsReady(timeoutMs = 15000): Promise<void> {
    if (this.bootAssetsReady) return;
    await Promise.resolve();
    if (!this.initialized || this.bootAssetsReady) return;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { const i = this.bootAssetsReadyResolvers.indexOf(done); if (i >= 0) this.bootAssetsReadyResolvers.splice(i, 1); resolve(); }, timeoutMs);
      this.bootAssetsReadyResolvers.push(done);
    });
  }

  notifyArenaVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    const key = makeVisualKey(arenaId, venueId);
    this.activeVisualReadyKey = key;
    for (let i = this.visualReadyWaiters.length - 1; i >= 0; i -= 1) {
      const w = this.visualReadyWaiters[i];
      if (w.key === key) { clearTimeout(w.timer); this.visualReadyWaiters.splice(i, 1); w.resolve(true); }
    }
  }

  waitForArenaVisualReady(arenaId: ArenaId, venueId: VenueId, timeoutMs = this.visualReadyTimeoutMs): Promise<boolean> {
    const key = makeVisualKey(arenaId, venueId);
    if (this.activeVisualReadyKey === key) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = {
        key, resolve,
        timer: setTimeout(() => { const i = this.visualReadyWaiters.indexOf(waiter); if (i >= 0) this.visualReadyWaiters.splice(i, 1); resolve(false); }, timeoutMs),
      };
      this.visualReadyWaiters.push(waiter);
    });
  }

  getActiveVisualReadyKey(): string | null { return this.activeVisualReadyKey; }
  isTestSlowdownEnabled(): boolean { return this.testSlowdownEnabled; }
  setTestSlowdownEnabled(enabled: boolean): void { this.testSlowdownEnabled = enabled; }
  resolveAssetUrl(relPath: string): Promise<string> { return resolveAssetObjectUrl(relPath, this.customPackages, this.assets); }

  /** Registers an active 3D viewport controller driving real monotonic boot progress milestones. */
  attachViewportBootDriver(): () => void {
    this.viewportBootDrivers += 1;
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.viewportBootDrivers = Math.max(0, this.viewportBootDrivers - 1);
    };
  }

  hasViewportBootDriver(): boolean {
    return this.viewportBootDrivers > 0;
  }

  /** Advances the active instant-restore progress bar monotonically from real GPU/asset milestones. */
  reportRestoreProgress(patch: RestoreProgressPatch): void {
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

  cancelActiveAssetLoad(): void {
    this.stopRestoreVisualProgress(false); this.abortInFlightSwitch();
    this.assets.cancelActiveLoad(); this.emitLoadProgress(null);
  }

  async bootstrap(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.isBootstrapping = true;

    const earlyPersisted = loadFreshPersistedSession();
    if (earlyPersisted && fromPersistedScreen(earlyPersisted.screen) === 'arena') {
      this.pendingArenaRestoreSession = true;
    }
    if (earlyPersisted && this.activeVisualReadyKey !== makeVisualKey(earlyPersisted.arenaId, earlyPersisted.venueId)) {
      this.startRestoreVisualProgress(earlyPersisted.arenaId, earlyPersisted.venueId);
    }

    await this.engineBridge.initLoggerEnvironment(this.latestAppVersion);
    this.unsubscribeAssetProgress?.();
    this.unsubscribeAssetProgress = this.assets.onProgress((p) => this.emitLoadProgress(p));

    const store = useAppStore.getState();
    const existingId = identityService.getIdentity();
    if (existingId) store.setIdentity(existingId);
    store.setRelays(this.relayPool.getRelays());
    store.setTurnConfig(this.turnResolver.getConfig());

    audioManager.installUnlockHooks();
    audioManager.setAssetManager(this.assets);
    audioManager.setBgmVolume(store.audioConfig.bgmVolume);
    audioManager.setSfxVolume(store.audioConfig.sfxVolume);
    audioManager.setMuted(!store.audioConfig.enabled);

    this.engineBridge.bind();
    this.sessionBridge.start();
    bindMultiplayerStoreSync(this.multiplayer, (a, v) => this.switchArenaPreview(a, v));
    this.enableBgmContextSync();
    registerRuntimeCommands({
      session: this.session, assets: this.assets, multiplayer: this.multiplayer,
      relayPool: this.relayPool, turnResolver: this.turnResolver, engineBridge: this.engineBridge,
      registerCustomPackage: (pkg) => { this.customPackages.set(pkg.profileId, pkg); this.session.registerCustomRobotPackage(pkg); },
      switchArenaPreview: (a, v) => this.switchArenaPreview(a, v),
      startSoloSession: (p) => this.handleStartSolo(p),
      joinRoomByCode: (code, pwd) => joinRoomByCodeAndSync(this.multiplayer, (a, v) => this.switchArenaPreview(a, v), code, pwd),
    });

    await this.runStartupAssetOrchestration();
    void this.engineBridge.refreshLogStats();
    this.engineBridge.probeSilently();
    if (this.registerGlobalDiag) {
      installRuntimeDiagnostics({
        session: this.session, assets: this.assets, engineBridge: this.engineBridge,
        startSoloSession: (p) => this.handleStartSolo(p),
        setTestSlowdownEnabled: (e) => this.setTestSlowdownEnabled(e),
      });
    }
  }

  async switchArenaPreview(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    if (this.isBootstrapping || this.arenaEntryInFlight) return;
    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.activeVisualReadyKey === targetKey) return;
    if (this.activeSwitchPromise && this.activeSwitchKey === targetKey) return this.activeSwitchPromise;

    this.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();
    this.activeSwitchKey = targetKey;

    const seq = ++this.activeSwitchSeq;
    const prevVisual = parseVisualKey(this.activeVisualReadyKey);
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;

    this.activeSwitchPromise = (async () => {
      let stopAssembly: (() => void) | null = null;
      try {
        const { roots, arenaBundle } = resolveArenaSwitchBundleRoots(this.assets.getManifest(), arenaId, venueId);
        const loadResult = await this.loadNonBlockingBundles(roots, arenaBundle, `切换赛场 · ${getArenaDisplayLabel(arenaId)}`, abortCtrl.signal);
        if (seq !== this.activeSwitchSeq) return;
        if (loadResult?.cancelled) {
          if (prevVisual) {
            const st = useAppStore.getState();
            if (st.screen !== 'arena' && st.arenaId === arenaId && st.venueId === venueId) {
              st.setArenaId(prevVisual.arenaId); st.setVenueId(prevVisual.venueId);
            }
          }
          this.emitLoadProgress(null);
          return;
        }
        stopAssembly = this.startAssemblyTicker(seq, arenaId, arenaBundle, loadResult);
        this.emitArenaAssetsReady(arenaId, venueId);
        await this.waitForArenaVisualReady(arenaId, venueId, this.visualReadyTimeoutMs);
        if (seq === this.activeSwitchSeq) await this.syncCacheSummary();
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError') offlineLogger.warn('ASSETS', `Arena switch failed (${arenaId}): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        stopAssembly?.();
        if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
        if (seq === this.activeSwitchSeq) { this.activeSwitchKey = null; this.activeSwitchPromise = null; this.emitLoadProgress(null); }
      }
    })();
    return this.activeSwitchPromise;
  }

  preloadArenaForMenuBackground(arenaId: ArenaId, venueId: VenueId): Promise<void> { return this.switchArenaPreview(arenaId, venueId); }

  async handleStartSolo(params: StartSoloCommandParams): Promise<void> {
    if (!params.silentRestore) this.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();
    this.arenaEntryInFlight = true;

    const seq = ++this.activeSwitchSeq;
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;
    let stopAssembly: (() => void) | null = null;

    const st = useAppStore.getState();
    st.setArenaId(params.arenaId); st.setVenueId(params.venueId); st.setSelectedProfileId(params.profileId);
    st.setSelectedTeam(params.team); st.setSelectedRobotId(params.robotId); st.setControlSource(params.controlSource);

    try {
      const { roots, arenaBundle, primaryBundleId } = resolveArenaEntryBundleRoots(
        this.assets.getManifest(), params.arenaId, params.venueId, params.profileId, new Set(this.customPackages.keys()),
      );
      const loadResult = await this.loadNonBlockingBundles(roots, primaryBundleId, `加载赛场与战车 · ${getArenaDisplayLabel(params.arenaId)}`, abortCtrl.signal);
      if (loadResult?.cancelled) return;

      if (!params.silentRestore) stopAssembly = this.startAssemblyTicker(seq, params.arenaId, arenaBundle, loadResult);

      const targetKey = makeVisualKey(params.arenaId, params.venueId);
      const needsVisualWait = !params.silentRestore && this.arenaAssetsReadyListeners.size > 0 && this.activeVisualReadyKey !== targetKey;
      if (this.activeVisualReadyKey !== targetKey) this.emitArenaAssetsReady(params.arenaId, params.venueId);
      await this.syncCacheSummary();

      const effectiveRobotId = params.team === 'spectator' ? 0 : params.robotId;
      const nextCamMode: CameraMode = params.initialCameraMode ?? (effectiveRobotId > 0 ? 1 : 3);
      await this.session.startArena(params.arenaId, params.venueId, params.profileId, effectiveRobotId, nextCamMode);
      if (needsVisualWait) await this.waitForArenaVisualReady(params.arenaId, params.venueId, this.visualReadyTimeoutMs);

      const sNow = useAppStore.getState();
      this.session.setCameraMode(nextCamMode); sNow.setCameraMode(nextCamMode);
      this.session.setRenderQuality(sNow.renderQuality);
      sNow.setMatchSnapshot(this.session.getLatestMatchSnapshot());
      sNow.setPerfStats(this.session.getPerformanceStats());
      sNow.setScreen('arena');
      if (params.silentRestore) this.resolveArenaRestoreSession();

      offlineLogger.info('ARENA', `Entered arena=${params.arenaId} venue=${params.venueId} robot=${params.profileId}#${effectiveRobotId} cam=${nextCamMode}`);
      void this.assets.prefetchStage3Audio();
      this.syncBgmForCurrentContext();
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.error('ARENA', `Failed to enter arena: ${msg}`);
        useAppStore.getState().pushToast('error', `进入赛场失败: ${msg}`);
      }
    } finally {
      stopAssembly?.();
      if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
      if (seq === this.activeSwitchSeq) {
        this.arenaEntryInFlight = false;
        if (!params.silentRestore || !this.restoreTracker) this.emitLoadProgress(null);
      }
      if (params.silentRestore) this.resolveArenaRestoreSession();
    }
  }

  private abortInFlightSwitch(): void {
    this.activeAbortController?.abort(); this.activeAbortController = null; this.activeSwitchKey = null; this.activeSwitchPromise = null;
  }
  private async syncCacheSummary(): Promise<void> {
    const summary = await this.assets.getCacheSummary().catch(() => null);
    if (summary) useAppStore.getState().setAssetCacheSummary(summary);
  }
  private startAssemblyTicker(seq: number, arenaId: ArenaId, arenaBundle: string, loadResult: BundleLoadResult | null): () => void {
    return startDelayedAssemblyTicker({
      arenaId, arenaBundle, loadResult, delayMs: this.assemblyOverlayDelayMs,
      isCurrent: () => seq === this.activeSwitchSeq, emitProgress: (p) => this.emitLoadProgress(p),
    });
  }
  private loadNonBlockingBundles(roots: string[], primaryBundleId: string, phaseLabel: string, signal: AbortSignal): Promise<BundleLoadResult | null> {
    if (roots.length === 0) return Promise.resolve(null);
    return this.assets.loadBundlesWithDeps(roots, {
      blocking: false, forceManifestRefresh: false, signal, primaryBundleId, phaseLabel, maxPercent: 95, clearOnComplete: false, skipEmitWhenFullyCached: true,
    });
  }
  private emitLoadProgress(progress: AssetLoadProgress | null): void {
    this.lastLoadProgress = progress; for (const l of this.progressListeners) l(progress);
  }
  private emitArenaAssetsReady(arenaId: ArenaId, venueId: VenueId): void {
    for (const l of this.arenaAssetsReadyListeners) { try { l(arenaId, venueId); } catch { /* isolate */ } }
  }
  private resolveBootAssetsReady(): void {
    if (this.bootAssetsReady) return; this.bootAssetsReady = true;
    for (const resolve of this.bootAssetsReadyResolvers.splice(0)) resolve();
  }
  private resolveArenaRestoreSession(): void {
    if (!this.pendingArenaRestoreSession && this.arenaSessionReadyResolvers.length === 0) return;
    this.pendingArenaRestoreSession = false;
    for (const resolve of this.arenaSessionReadyResolvers.splice(0)) resolve();
  }
  private stopRestoreVisualProgress(clearOverlay = false): void {
    this.restoreTracker?.stop(); this.restoreTracker = null; if (clearOverlay) this.emitLoadProgress(null);
  }

  private startRestoreVisualProgress(arenaId: ArenaId, venueId: VenueId, initialCounts?: { cachedFileCount?: number; totalFileCount?: number }): void {
    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.activeVisualReadyKey === targetKey) { this.stopRestoreVisualProgress(true); return; }
    if (this.restoreTracker?.key === targetKey) { if (initialCounts) this.restoreTracker.advance(initialCounts); return; }
    this.stopRestoreVisualProgress(false);
    const hasViewport = this.hasViewportBootDriver();
    this.restoreTracker = createRestoreProgressTracker({
      arenaId, venueId, visualReadyTimeoutMs: this.visualReadyTimeoutMs, initialCounts,
      realPipelineDriven: hasViewport,
      completeHoldMs: hasViewport ? 180 : 0,
      waitForVisualReady: (a, v, t) => this.waitForArenaVisualReady(a, v, t),
      emitProgress: (p) => this.emitLoadProgress(p),
      onFinished: (t) => { if (this.restoreTracker === t) this.restoreTracker = null; },
      onTimeoutWarn: (msg) => offlineLogger.warn('RENDER', msg),
    });
    if (this.pendingViewportRestorePatch) {
      const buffered = this.pendingViewportRestorePatch;
      this.pendingViewportRestorePatch = null;
      this.restoreTracker.advance(buffered);
    }
  }

  private async runStartupAssetOrchestration(): Promise<void> {
    try {
      const persisted = loadPersistedSession();
      const freshPersisted = loadFreshPersistedSession();
      if (freshPersisted && fromPersistedScreen(freshPersisted.screen) !== 'menu') {
        const persistedKey = makeVisualKey(freshPersisted.arenaId, freshPersisted.venueId);
        if (this.activeVisualReadyKey !== persistedKey) {
          this.startRestoreVisualProgress(freshPersisted.arenaId, freshPersisted.venueId);
        }
      }
      const manifest = await this.assets.loadManifest(true).catch(() => null);
      if (manifest) { this.latestAppVersion = manifest.appVersion || '0.13.0'; this.latestManifestHash = computeManifestHash(manifest); }
      const preCache = await this.assets.getCacheSummary().catch(() => null);
      const completed = new Set((preCache?.bundles ?? []).filter((b) => b.isComplete).map((b) => b.bundleId));
      const required = manifest && persisted ? getRequiredBundleIdsForSession(manifest, persisted) : ['core'];
      const decision = manifest ? evaluateBootRestore(persisted, manifest, { cachedBundlesReady: required.every((id) => completed.has(id)) }) : null;
      useAppStore.getState().setBootDecision(decision);

      if (decision?.mode === 'instant-restore' && decision.skipSplash) {
        const t = decision.targetState;
        const st = useAppStore.getState();
        st.setArenaId(t.arenaId); st.setVenueId(t.venueId); st.setSelectedProfileId(t.selectedProfileId);
        st.setSelectedTeam(t.selectedTeam); st.setSelectedRobotId(t.selectedRobotId);
        st.setControlSource(t.controlSource); st.setCameraMode(t.cameraMode);

        const targetKey = makeVisualKey(t.arenaId, t.venueId);
        const cachedCount = Math.max(1, preCache?.totalCachedFiles ?? 1);
        const totalCount = Math.max(cachedCount, manifest?.files.length ?? cachedCount);
        const realDriven = this.hasViewportBootDriver();
        if (this.activeVisualReadyKey !== targetKey) {
          this.startRestoreVisualProgress(t.arenaId, t.venueId, { cachedFileCount: cachedCount, totalFileCount: totalCount });
          if (realDriven) {
            this.restoreTracker?.advance({
              percent: 15,
              phaseLabel: `本地缓存校验完成 · ${getArenaDisplayLabel(t.arenaId)}`,
              currentFile: `arenas/${t.arenaId}/field.glb`,
              cachedFileCount: cachedCount,
              totalFileCount: totalCount,
            });
          } else {
            this.restoreTracker?.advance({
              percent: 55, phaseLabel: `读取本地缓存赛场 · ${getArenaDisplayLabel(t.arenaId)}`,
              currentFile: `arenas/${t.arenaId}/field.glb`, cachedFileCount: cachedCount, totalFileCount: totalCount,
            });
          }
        }
        await this.assets
          .loadStage0Core({
            blocking: false,
            silent: true,
            forceManifestRefresh: false,
            skipEmitWhenFullyCached: true,
          })
          .catch(() => {});
        this.resolveBootAssetsReady();
        if (!realDriven && this.activeVisualReadyKey !== targetKey) {
          this.restoreTracker?.advance({
            percent: 85, phaseLabel: `装配道具与 3D 场馆 · ${getArenaDisplayLabel(t.arenaId)}`, currentFile: `arenas/${t.arenaId}/field.glb`,
          });
        }
        const restoredScreen = fromPersistedScreen(t.screen);
        if (restoredScreen === 'arena') {
          await this.handleStartSolo({
            arenaId: t.arenaId, venueId: t.venueId, profileId: t.selectedProfileId,
            robotId: t.selectedTeam === 'spectator' ? 0 : t.selectedRobotId, team: t.selectedTeam,
            controlSource: t.controlSource, silentRestore: true, initialCameraMode: t.cameraMode,
          });
          this.resolveArenaRestoreSession();
        } else {
          this.resolveArenaRestoreSession();
          st.setScreen(restoredScreen); this.emitArenaAssetsReady(t.arenaId, t.venueId);
        }
        offlineLogger.info('BOOT', `Zero-splash refresh restored screen=${restoredScreen} arena=${t.arenaId}`);
      } else {
        this.resolveArenaRestoreSession();
        this.stopRestoreVisualProgress(false);
        if (useAppStore.getState().screen !== 'menu') {
          useAppStore.getState().setScreen('menu');
        }
        if (decision?.mode === 'full-reload-updated') {
          useAppStore.getState().pushToast('info', '检测到版本或资源更新，正在为您重新同步最新资源包…', 4200);
        }
        const { arenaId, venueId } = useAppStore.getState();
        await runBlockingColdBootPreload({
          assets: this.assets, manifest, arenaId, venueId, visualReadyTimeoutMs: this.visualReadyTimeoutMs,
          emitProgress: (p) => this.emitLoadProgress(p),
          onBootAssetsReadyForViewport: () => { this.resolveBootAssetsReady(); this.emitArenaAssetsReady(arenaId, venueId); },
          waitForVisualReady: (a, v, t) => this.waitForArenaVisualReady(a, v, t),
          onTimeoutWarn: (msg) => offlineLogger.warn('RENDER', msg),
        });
      }

      const summary = await this.assets.getCacheSummary();
      useAppStore.getState().setAssetCacheSummary(summary);
      offlineLogger.updateEnvironment({ cachedBundlesCount: summary.bundles.filter((b) => b.isComplete).length });
      offlineLogger.info('ASSETS', `Startup bundles ready (${summary.totalCachedFiles} cached files)`);
    } catch (err) {
      offlineLogger.warn('ASSETS', `Startup preload fallback: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.resolveBootAssetsReady(); this.resolveArenaRestoreSession(); this.isBootstrapping = false;
      if (!this.restoreTracker) this.emitLoadProgress(null);
      this.enableSessionPersistence();
      void this.assets.prefetchStage3Audio();
      this.syncBgmForCurrentContext();
    }
  }

  private enableBgmContextSync(): void {
    if (this.unsubscribeBgmSync) return;
    this.unsubscribeBgmSync = useAppStore.subscribe(() => {
      this.syncBgmForCurrentContext();
    });
  }

  /**
   * Aligns BGM with native SimMaster: default everywhere to `robot_heart` (机甲之心),
   * switching only when an active match starts (`prep_3min` / `countdown_5s` + `match_loop`),
   * and returning to `robot_heart` upon settlement or outside the arena.
   */
  private syncBgmForCurrentContext(): void {
    const s = useAppStore.getState();
    const stage = s.screen === 'arena' ? (s.matchSnapshot?.stage ?? 0) : -1;
    const key = `${s.screen}:${stage}`;
    if (key === this.lastBgmStageKey) return;
    const prevKey = this.lastBgmStageKey;
    this.lastBgmStageKey = key;

    if (s.screen !== 'arena') {
      void audioManager.playBgm('robot_heart');
      return;
    }

    // MatchStage: 0=NotStarted, 1=Preparation, 2=SelfCheck, 3=Countdown5s, 4=InProgress, 5=Settlement, 6=Paused
    if (stage === 1) {
      void audioManager.playBgm('prep_3min');
    } else if (stage === 3) {
      if (prevKey !== null) void audioManager.playCue('countdown_5s');
      void audioManager.playBgm('match_loop');
    } else if (stage === 4) {
      void audioManager.playBgm('match_loop');
    } else if (stage === 5) {
      if (prevKey !== null) void audioManager.playCue('match_end');
      void audioManager.playBgm('robot_heart');
    } else {
      void audioManager.playBgm('robot_heart');
    }
  }

  private enableSessionPersistence(): void {
    if (this.unsubscribePersist) return;
    this.unsubscribePersist = attachSessionPersistence(
      () => {
        const s = useAppStore.getState();
        const key = `${s.screen}|${s.arenaId}|${s.venueId}|${s.selectedProfileId}|${s.selectedTeam}|${s.selectedRobotId}|${s.controlSource}|${s.cameraMode}|${s.currentRoom?.roomCode ?? ''}`;
        return {
          key,
          state: {
            schemaVersion: 2, appVersion: this.latestAppVersion, manifestHash: this.latestManifestHash,
            savedAtMs: Date.now(), screen: toPersistedScreen(s.screen), arenaId: s.arenaId, venueId: s.venueId,
            selectedProfileId: s.selectedProfileId, selectedTeam: s.selectedTeam, selectedRobotId: s.selectedRobotId,
            controlSource: s.controlSource, cameraMode: s.cameraMode, roomCode: s.currentRoom?.roomCode,
            roomName: s.currentRoom?.roomName, hadCompletedInitialLoad: true,
            wasRoomOwner: Boolean(
              (s.hostMigration?.actingHostPublicId && s.identity?.publicPlayerId && s.hostMigration.actingHostPublicId === s.identity.publicPlayerId) ||
              s.roomMembers.some((m) => m.isOwner),
            ),
          },
        };
      },
      (listener) => useAppStore.subscribe(() => listener()),
    );
  }
}

export const simMasterRuntime = new SimMasterRuntime();
