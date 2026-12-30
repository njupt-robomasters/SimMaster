import {
  DEFAULT_RENDER_QUALITY,
  NATIVE_KEY_BINDINGS,
  type ArenaId,
  type AssetLoadProgress,
  type CameraMode,
  type VenueId,
} from '@/contracts';
import { assetManager, type AssetManager, type BundleLoadResult } from '@/assets';
import { audioManager, readPersistedAudioSettings } from '@/audio';
import { detectInitialLanguagePreference, resolveLanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { identityService } from '@/identity';
import { logUserAction, offlineLogger } from '@/logging';
import { bindDiagnosticSources } from './runtime/DiagnosticSources';
import {
  APP_VERSION, LocalEngineClient, MultiplayerSessionBridge, RelayPool, TurnCredentialResolver,
  UnifiedMultiplayerManager,
} from '@/net';
import { WebLocalSession, type LoadedRobotZipPackage } from '@/sim';
import { useAppStore } from '@/store';
import { DEFAULT_AUDIO_CONFIG } from '@/store/catalog';
import { APP_BUILD_ID } from '@/version';
import { platformShellAdapter, type PlatformShellAdapter } from './PlatformShellAdapter';
import {
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedDirectParams,
} from './UserPreferencesStore';
import {
  attachSessionPersistence, clearPersistedSession, computeManifestHash,
  evaluateBootRestore, fromPersistedScreen,
  getRequiredBundleIdsForSession, loadBuildStamp, loadFreshPersistedSession,
  loadPersistedSession, saveBuildStamp, toPersistedScreen,
  type BootRestoreDecision, type PersistedSessionState,
} from './SessionPersistence';
import {
  arenaIdToBundle, createRestoreProgressTracker, getArenaDisplayLabel, makeVisualKey, parseVisualKey,
  resolveArenaEntryBundleRoots, resolveArenaSwitchBundleRoots, resolveAssetObjectUrl, resolveImportedModelBuffer,
  presentReadySplash, resolveTransitiveStartupBundleIds, runBlockingColdBootPreload, waitOneAnimationFrame,
  type RestoreProgressPatch, type RestoreProgressTracker,
} from './runtime/bundleCatalogResolver';
import { LocalEngineBridge } from './runtime/LocalEngineBridge';
import { EngineAssetBinding } from './runtime/EngineAssetBinding';
import { resumeRoom } from './runtime/RoomRestore';
import { bindRoomUnloadGuard } from './SessionTab';
import {
  bindMultiplayerStoreSync, convertRobotParamsPatch, joinRoomByCodeAndSync, registerRuntimeCommands,
  type StartSoloCommandParams,
} from './runtime/RuntimeCommandRegistrar';
import { installRuntimeDiagnostics } from './runtime/RuntimeDiagnostics';

export type LoadProgressListener = (progress: AssetLoadProgress | null) => void;
export type ArenaAssetsReadyListener = (arenaId: ArenaId, venueId: VenueId) => void;

interface ActiveSwitchProgressState {
  seq: number;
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

export interface SimMasterRuntimeOptions {
  assetManager?: AssetManager;
  localEngine?: LocalEngineClient;
  platformShell?: PlatformShellAdapter;
  enableWasmWorker?: boolean;
  visualReadyTimeoutMs?: number;
  registerGlobalDiag?: boolean;
  /** Optional frontend bundle build fingerprint override (defaults to `APP_BUILD_ID`). */
  buildVersion?: string;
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

  readonly assets: AssetManager;
  private readonly shell: PlatformShellAdapter;
  private readonly visualReadyTimeoutMs: number;
  private readonly coldBootVisualReadyTimeoutMs: number;
  private readonly registerGlobalDiag: boolean;
  private readonly buildVersion: string;
  private readonly explicitBuildVersion: boolean;

  private initialized = false;
  private isBootstrapping = false;
  private bootAssetsReady = false;
  private bootAssetsReadyResolvers: Array<() => void> = [];
  private pendingArenaRestoreSession = false;
  private arenaSessionReadyResolvers: Array<() => void> = [];
  private pendingArenaSwitchSession = false;
  private arenaSwitchSessionResolvers: Array<() => void> = [];
  private activeVisualReadyKey: string | null = null;
  private failedVisual: { key: string; message: string } | null = null;
  private stalledSplash: { lateFrameKey: string | null; onReady?: () => void } | null = null;
  private visualReadyWaiters: Array<{ key: string; resolve: (r: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private arenaAssetsReadyListeners = new Set<ArenaAssetsReadyListener>();
  private entryModelLoaders = new Set<(profileId: string) => Promise<void>>();
  private activeSwitchKey: string | null = null;
  private activeSwitchPromise: Promise<void> | null = null;
  private activeSwitchSeq = 0;
  private activeSwitchProgress: ActiveSwitchProgressState | null = null;
  private activeTransientTaskSeq = 0;
  private activeTransientTask: {
    token: number;
    percent: number;
    phaseLabel: string;
    currentFile: string;
  } | null = null;
  private arenaEntryInFlight = false;
  private entryAssets?: AbortSignal;
  private customPackages = new Map<string, LoadedRobotZipPackage>();
  private progressListeners = new Set<LoadProgressListener>();
  private activeAbortController: AbortController | null = null;
  private lastLoadProgress: AssetLoadProgress | null = null;
  private testSlowdownEnabled = false;
  private latestManifestHash = '';
  private latestAppVersion = APP_VERSION;
  private unsubscribePersist: (() => void) | null = null;
  private readonly lifetime = new AbortController();
  private unsubscribeBgmSync: (() => void) | null = null;
  private lastBgmStageKey: string | null = null;
  private unsubscribeAssetProgress: (() => void) | null = null;
  private restoreTracker: RestoreProgressTracker | null = null;
  private viewportBootDrivers = 0;
  private pendingViewportRestorePatch: RestoreProgressPatch | null = null;

  constructor(options: SimMasterRuntimeOptions = {}) {
    this.assets = options.assetManager ?? assetManager;
    this.shell = options.platformShell ?? platformShellAdapter;
    if (this.shell.isElectron() && !this.assets.isLocalBundledMode()) {
      this.assets.setLocalBundledMode(true);
    }
    this.visualReadyTimeoutMs = Math.max(50, options.visualReadyTimeoutMs ?? 8000);
    this.coldBootVisualReadyTimeoutMs = Math.max(50, options.visualReadyTimeoutMs ?? 30_000);
    this.registerGlobalDiag = options.registerGlobalDiag ?? true;
    this.explicitBuildVersion =
      typeof options.buildVersion === 'string' && options.buildVersion.trim().length > 0;
    this.buildVersion = this.explicitBuildVersion ? options.buildVersion!.trim() : APP_BUILD_ID;

    // Hydrate the saved arena synchronously. A network seat must first be accepted by the room.
    const rawPersisted = loadFreshPersistedSession();
    const rawBuildVersion = rawPersisted?.buildVersion;
    const isBuildMismatched = Boolean(
      rawPersisted &&
        ((rawBuildVersion && rawBuildVersion !== this.buildVersion) ||
          (this.explicitBuildVersion && !rawBuildVersion && rawPersisted.appVersion !== this.buildVersion)),
    );
    const persisted = isBuildMismatched ? null : rawPersisted;
    const storeState = useAppStore.getState();
    const initialArenaId: ArenaId = persisted?.arenaId ?? storeState.arenaId;
    const initialVenueId: VenueId = persisted?.venueId ?? storeState.venueId;
    const initialProfileId = persisted?.selectedProfileId ?? storeState.selectedProfileId;
    const initialTeam = persisted?.roomCode ? 'spectator' : persisted?.selectedTeam ?? storeState.selectedTeam;
    const initialRobotId =
      initialTeam === 'spectator' ? 0 : (persisted?.selectedRobotId ?? storeState.selectedRobotId);
    const rawInitialCameraMode: CameraMode =
      persisted?.cameraMode ?? (initialRobotId > 0 ? storeState.cameraMode : 3);
    const initialCameraMode: CameraMode =
      initialRobotId <= 0 && (rawInitialCameraMode === 1 || rawInitialCameraMode === 2)
        ? 3
        : rawInitialCameraMode;

    const hydratedRobotParameters = resolveHydratedDirectParams(
      readUserPreferences().directControlParams,
    );

    this.session = new WebLocalSession({
      assetBaseUrl: './assets',
      enableWasmWorker: options.enableWasmWorker ?? true,
      autoRunLoop: false,
      initialArenaId,
      initialVenueId,
      initialProfileId,
      initialRobotId,
      initialCameraMode,
      robotParameters: hydratedRobotParameters,
      onUnfoldBlocked: () => {
        const store = useAppStore.getState();
        const english = resolveLanguagePreference(store.language) === 'en-US';
        store.pushToast('info', english ? 'Insufficient space to unfold' : '空间不足，无法展开', 2000, 'robot:unfold');
      },
    });

    const existingId = identityService.getIdentity();
    if (existingId && !storeState.identity) {
      storeState.setIdentity(existingId);
    }

    if (storeState.screen === 'arena' && storeState.matchSnapshot === null) {
      storeState.setMatchSnapshot(this.session.getLatestMatchSnapshot());
    }

    if (persisted) {
      this.lastLoadProgress = {
        phaseLabel: this.shell.isElectron()
          ? `加载本地赛场 · ${getArenaDisplayLabel(persisted.arenaId)}`
          : `校验本地缓存 · ${getArenaDisplayLabel(persisted.arenaId)}`,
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
    } else {
      // The first subscriber fires before async logger initialization. Seed it
      // with the same frame-zero state as React so no idle null can hide the splash.
      this.lastLoadProgress = this.getInitialBlockingSplashProgress();
    }

    this.localEngine = options.localEngine ?? new LocalEngineClient({ clientKind: this.shell.getClientKind() });
    this.multiplayer = new UnifiedMultiplayerManager({
      audioCursorMs: (stage) => audioManager.cursorForStage(stage),
      identityService, relayPool: this.relayPool, turnResolver: this.turnResolver, localEngineClient: this.localEngine,
    });
    this.multiplayer.updateRobotParameters(
      convertRobotParamsPatch(hydratedRobotParameters, this.session.getLauncherAmmoType()).protoPatch,
    );
    this.sessionBridge = new MultiplayerSessionBridge(this.multiplayer, this.session, {
      onRoomRobotParametersUpdated: (roomRobotParameters) => {
        useAppStore.setState({ roomRobotParameters });
        const settings = this.session.getRobotParameters();
        this.engineBridge.setMcuElectricalConfig({
          muzzleSpeedRangeMps: settings.projectileSpeedRangeMps,
          ballisticDispersionDistM: settings.dispersionDistanceM,
          wheelFriction: settings.wheelFriction,
          superCapEnabled: settings.superCapEnabled,
          chassisUnlimitedPower: settings.chassisUnlimitedPower,
        });
      },
      onMatchSnapshotUpdated: (snap) => {
        if (useAppStore.getState().screen === 'arena') {
          useAppStore.getState().setMatchSnapshot(snap);
        }
      },
    });
    this.engineBridge = new LocalEngineBridge({
      localEngine: this.localEngine, shell: this.shell,
      waitForInitialViewport: async () => {
        if (!this.hasViewportBootDriver()) return;
        const { arenaId, venueId } = useAppStore.getState();
        await this.waitForArenaVisualReady(arenaId, venueId);
      },
      resolveLivePose: (robotId) => this.session.resolveLivePose(robotId),
      resolveSpawnPose: (robotId) => this.session.resolveSpawnPose(robotId),
      resolveLauncherSpread: (robotId, profileId) => this.session.getRobotParameters(robotId, profileId),
      onParkWebSession: () => this.parkWebSessionForDesktop(),
      onDeepLinkJoinCode: (code) => {
        void joinRoomByCodeAndSync(
          this.multiplayer,
          (a, v) => this.switchArenaPreview(a, v),
          code,
          undefined,
          (p) => this.handleStartSolo(p),
        );
      },
    });
  }

  getLastLoadProgress(): AssetLoadProgress | null {
    return this.lastLoadProgress;
  }

  async dispose(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.stalledSplash = null;
    this.resolveBootAssetsReady();
    for (const waiter of this.visualReadyWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.unsubscribePersist?.();
    this.unsubscribeBgmSync?.();
    audioManager.setRoomAudioAnchor(null);
    this.unsubscribeAssetProgress?.();
    this.cancelActiveAssetLoad();
    this.sessionBridge.stop();
    this.engineBridge.dispose();
    this.localEngine.disconnect();
    this.session.dispose();
    await this.multiplayer.dispose();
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

  isArenaSwitchSessionPending(): boolean {
    return this.pendingArenaSwitchSession;
  }

  async waitForArenaSwitchSessionReady(timeoutMs = this.visualReadyTimeoutMs): Promise<void> {
    if (!this.pendingArenaSwitchSession) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const i = this.arenaSwitchSessionResolvers.indexOf(done);
        if (i >= 0) this.arenaSwitchSessionResolvers.splice(i, 1);
        resolve();
      }, timeoutMs);
      this.arenaSwitchSessionResolvers.push(done);
    });
  }

  subscribeLoadProgress(listener: LoadProgressListener): () => void {
    this.progressListeners.add(listener); listener(this.lastLoadProgress);
    return () => { this.progressListeners.delete(listener); };
  }

  subscribeArenaAssetsReady(listener: ArenaAssetsReadyListener, prepareModel?: (profileId: string) => Promise<void>): () => void {
    this.arenaAssetsReadyListeners.add(listener);
    if (prepareModel) this.entryModelLoaders.add(prepareModel);
    return () => {
      this.arenaAssetsReadyListeners.delete(listener);
      if (prepareModel) this.entryModelLoaders.delete(prepareModel);
    };
  }

  async waitForBootAssetsReady(): Promise<void> {
    if (this.bootAssetsReady) return;
    await Promise.resolve();
    if (!this.initialized || this.bootAssetsReady) return;
    // Startup always releases this gate in finally. A slow download must not trigger a
    // second, uncached request for the same HDR or GLB from the viewport.
    await new Promise<void>((resolve) => this.bootAssetsReadyResolvers.push(resolve));
  }

  private settleVisualWaiters(key: string, ready: boolean): void {
    for (let i = this.visualReadyWaiters.length - 1; i >= 0; i -= 1) {
      const w = this.visualReadyWaiters[i];
      if (w.key === key) { clearTimeout(w.timer); this.visualReadyWaiters.splice(i, 1); w.resolve(ready); }
    }
  }

  invalidateArenaVisualReady(): void {
    this.activeVisualReadyKey = null;
    this.failedVisual = null;
  }

  notifyArenaVisualFailure(arenaId: ArenaId, venueId: VenueId, message: string): void {
    const key = makeVisualKey(arenaId, venueId);
    this.failedVisual = { key, message };
    this.settleVisualWaiters(key, false);
  }

  notifyArenaVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    const key = makeVisualKey(arenaId, venueId);
    this.activeVisualReadyKey = key;
    this.failedVisual = null;
    this.settleVisualWaiters(key, true);
    const splash = this.lastLoadProgress;
    if (this.stalledSplash?.lateFrameKey === key && splash?.error) {
      void presentReadySplash(splash, (p) => this.emitLoadProgress(p)).then(() => {
        const finish = this.stalledSplash?.onReady;
        this.stalledSplash = null;
        finish?.();
      });
    }
  }

  private holdSplashUntilRendered(arenaId: ArenaId, venueId: VenueId, assetError?: string): void {
    const key = makeVisualKey(arenaId, venueId);
    if (this.stalledSplash || this.activeVisualReadyKey === key || this.lifetime.signal.aborted) return;
    const error = assetError ?? (this.failedVisual?.key === key ? this.failedVisual.message : null);
    if (!error) offlineLogger.warn('RENDER', `Splash visual-ready wait timed out (${this.coldBootVisualReadyTimeoutMs}ms) for ${key}`);
    // Finish bootstrap even on headless clients. An attached, slow viewport may
    // still submit both frames later, so never expose its empty drawing buffer.
    if (this.hasViewportBootDriver() && this.lastLoadProgress?.isBlocking) {
      this.stalledSplash = { lateFrameKey: error ? null : key };
      this.emitLoadProgress({
        ...this.lastLoadProgress,
        phaseLabel: assetError ? '资源加载失败' : error ? '赛场渲染失败' : '等待赛场首帧',
        speedBytesPerSec: 0,
        canCancel: false,
        error: error ?? '渲染时间较长，可继续等待或重试加载。',
      });
    }
  }

  waitForArenaVisualReady(arenaId: ArenaId, venueId: VenueId, timeoutMs = this.visualReadyTimeoutMs): Promise<boolean> {
    const key = makeVisualKey(arenaId, venueId);
    if (this.failedVisual?.key === key) return Promise.resolve(false);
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
  resolveRobotModelBuffer(relPath: string): Promise<ArrayBuffer | null> {
    return resolveImportedModelBuffer(relPath, this.customPackages);
  }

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

  /** The blocking splash and warm restore bar share the viewport's real GPU milestones. */
  reportRestoreProgress(patch: RestoreProgressPatch): void {
    if (this.stalledSplash) return;
    const splash = this.lastLoadProgress;
    if (this.isBootstrapping && this.bootAssetsReady && splash?.isBlocking) {
      const percent = Math.min(99, patch.percent ?? splash.percent);
      if (percent >= splash.percent) this.emitLoadProgress({ ...splash, ...patch, percent });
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

  /**
   * Routes mid-session `WebGPU <-> WebGL2` backend engine switches onto the unified
   * non-blocking `AssetLoadingOverlay` progress bar (replacing cramped text pills)
   * and dismisses cleanly right after the new backend commits Frame 1.
   */
  beginBackendSwitch(arenaId: ArenaId, venueId: VenueId): void {
    this.abortInFlightSwitch();
    this.activeSwitchProgress = null;
    this.activeTransientTask = null;
    this.activeVisualReadyKey = null;
    this.failedVisual = null;
    this.pendingViewportRestorePatch = null;
    this.stopRestoreVisualProgress(false);
    this.restoreTracker = createRestoreProgressTracker({
      arenaId,
      venueId,
      visualReadyTimeoutMs: this.visualReadyTimeoutMs,
      realPipelineDriven: true,
      completeHoldMs: 0,
      waitForVisualReady: (a, v, t) => this.waitForArenaVisualReady(a, v, t),
      emitProgress: (p) => this.emitLoadProgress(p),
      onFinished: (t) => {
        if (this.restoreTracker === t) this.restoreTracker = null;
      },
      onTimeoutWarn: (msg) => offlineLogger.warn('RENDER', msg),
    });
    this.restoreTracker.advance({
      percent: 15,
      phaseLabel: '正在切换渲染引擎…',
      currentFile: 'WebGPU / WebGL2 渲染管线',
    });
  }

  /**
   * Drives the unified non-blocking `AssetLoadingOverlay` (`isBlocking: false`, `canCancel: false`)
   * for short in-session tasks (such as robot login / vehicle switch) without clobbering active
   * arena-switch or restore trackers.
   */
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
      this.emitLoadProgress(null);
    }
  }

  private emitTransientTaskSnapshot(task: {
    percent: number;
    phaseLabel: string;
    currentFile: string;
  }): void {
    this.emitLoadProgress({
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

  cancelActiveAssetLoad(): void {
    this.stopRestoreVisualProgress(false);
    this.activeSwitchProgress = null;
    this.activeTransientTask = null;
    this.abortInFlightSwitch();
    this.assets.cancelActiveLoad();
    this.emitLoadProgress(null);
  }

  async bootstrap(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.isBootstrapping = true;

    const store = useAppStore.getState();
    const existingId = identityService.getIdentity();
    if (existingId) store.setIdentity(existingId);
    useAppStore.setState({ relays: this.relayPool.getRelays(), turnConfig: this.turnResolver.getConfig() });

    audioManager.installUnlockHooks();
    audioManager.setAssetManager(this.assets);
    const savedAudio = readPersistedAudioSettings();
    const effectiveAudio = {
      enabled: savedAudio.muted !== undefined ? !savedAudio.muted : store.audioConfig.enabled,
      bgmVolume: savedAudio.bgmVolume ?? store.audioConfig.bgmVolume,
      sfxVolume: savedAudio.sfxVolume ?? store.audioConfig.sfxVolume,
    };
    audioManager.setBgmVolume(effectiveAudio.bgmVolume, { persist: false });
    audioManager.setSfxVolume(effectiveAudio.sfxVolume, { persist: false });
    audioManager.setMuted(!effectiveAudio.enabled, { persist: false });
    if (
      store.audioConfig.enabled !== effectiveAudio.enabled ||
      store.audioConfig.bgmVolume !== effectiveAudio.bgmVolume ||
      store.audioConfig.sfxVolume !== effectiveAudio.sfxVolume
    ) {
      useAppStore.setState({ audioConfig: effectiveAudio });
    }

    const engineAssets = new EngineAssetBinding(
      this.localEngine, this.assets, () => this.waitForBootAssetsReady(), this.engineBridge.updateMcuPackage,
      () => this.entryAssets,
    );
    engineAssets.bind(this.lifetime.signal);
    this.engineBridge.bind();
    this.engineBridge.probeSilently();
    this.sessionBridge.start();
    if (!this.shell.isElectron()) bindRoomUnloadGuard(this.multiplayer, this.lifetime.signal);
    bindMultiplayerStoreSync(this.multiplayer, (a, v) => this.switchArenaPreview(a, v), this.session);
    this.enableBgmContextSync();
    registerRuntimeCommands({
      session: this.session, assets: this.assets, multiplayer: this.multiplayer,
      sessionBridge: this.sessionBridge,
      relayPool: this.relayPool, turnResolver: this.turnResolver, engineBridge: this.engineBridge,
      registerCustomPackage: (pkg, archive, files) => engineAssets.registerArchive(pkg.profileId, archive, files, async changed => {
        const current = useAppStore.getState();
        if (changed && current.screen === 'arena' && current.controlSource === 'mcu' &&
            current.selectedProfileId === pkg.profileId && current.selectedRobotId > 0 &&
            this.session.getLocalRobotId() === current.selectedRobotId && this.session.getLocalProfileId() === pkg.profileId) {
          // Keep the local fallback and a later switch back to direct control in sync without resetting the match.
          await this.session.replaceLiveRobotPackage(pkg, current.cameraMode);
        } else {
          this.session.registerCustomRobotPackage(pkg);
        }
        this.customPackages.set(pkg.profileId, pkg);
      }),
      switchArenaPreview: (a, v) => this.switchArenaPreview(a, v),
      startSoloSession: (p) => this.handleStartSolo(p),
      joinRoomByCode: (code, pwd) =>
        joinRoomByCodeAndSync(
          this.multiplayer,
          (a, v) => this.switchArenaPreview(a, v),
          code,
          pwd,
          (p) => this.handleStartSolo(p),
        ),
    });

    // Register AssetManager progress listener BEFORE starting restore tracker and guard against
    // idle `null` clobbering pre-seeded restore progress, an active restoreTracker, or an arena switch.
    let registeringAssetProgress = true;
    this.unsubscribeAssetProgress?.();
    this.unsubscribeAssetProgress = this.assets.onProgress((p) => {
      if (this.stalledSplash || (this.isBootstrapping && this.bootAssetsReady && this.lastLoadProgress?.isBlocking)) return;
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
        this.emitLoadProgress({
          ...p,
          percent: scaledPct,
          phaseLabel: p.totalBytes > 0 ? p.phaseLabel : sw.phaseLabel,
          canCancel: sw.canCancel,
          isBlocking: false,
        });
        return;
      }
      this.emitLoadProgress(p);
    });
    registeringAssetProgress = false;

    const earlyPersisted = loadFreshPersistedSession();
    const earlyBuildVersion = earlyPersisted?.buildVersion;
    const earlyBuildMismatch = Boolean(
      earlyPersisted &&
        ((earlyBuildVersion && earlyBuildVersion !== this.buildVersion) ||
          (this.explicitBuildVersion && !earlyBuildVersion && earlyPersisted.appVersion !== this.buildVersion)),
    );
    if (earlyPersisted && !earlyBuildMismatch && fromPersistedScreen(earlyPersisted.screen) === 'arena') {
      this.pendingArenaRestoreSession = true;
    }
    if (
      earlyPersisted &&
      !earlyBuildMismatch &&
      this.activeVisualReadyKey !== makeVisualKey(earlyPersisted.arenaId, earlyPersisted.venueId)
    ) {
      this.startRestoreVisualProgress(earlyPersisted.arenaId, earlyPersisted.venueId);
    }

    if (earlyPersisted?.roomCode && !existingId) {
      const recovered = await identityService.restoreFromVault().catch(() => null);
      if (recovered) useAppStore.getState().setIdentity(recovered);
    }
    bindDiagnosticSources(this.assets, this.multiplayer, this.lifetime.signal);
    await this.engineBridge.initLoggerEnvironment(APP_VERSION);

    await this.runStartupAssetOrchestration();
    void this.engineBridge.refreshLogStats();
    if (this.registerGlobalDiag) {
      installRuntimeDiagnostics({
        session: this.session, assets: this.assets, engineBridge: this.engineBridge,
        startSoloSession: (p) => this.handleStartSolo(p),
        setTestSlowdownEnabled: (e) => this.setTestSlowdownEnabled(e),
      });
    }
  }

  /** A cache hit still needs the active Engine root before sending scene commands. */
  private async prepareNativeScene(): Promise<void> {
    if (useAppStore.getState().activeRenderBackendId !== 'render-shm' || !this.localEngine.isConnected() ||
        !this.localEngine.getControlLease().isSelfActiveController) return;
    try {
      await this.localEngine.prepareAssets();
    } catch (error) {
      // Losing the native lease can switch the viewport back to Web rendering.
      if (useAppStore.getState().activeRenderBackendId === 'render-shm' || (error as Error).name !== 'AbortError') throw error;
    }
  }

  async switchArenaPreview(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    if (this.isBootstrapping || this.arenaEntryInFlight) return;
    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.activeSwitchPromise && this.activeSwitchKey === targetKey) return this.activeSwitchPromise;
    if (this.activeVisualReadyKey === targetKey) {
      if (this.activeSwitchKey) {
        ++this.activeSwitchSeq;
        this.cancelActiveAssetLoad();
      }
      return;
    }

    this.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();
    this.activeSwitchKey = targetKey;

    const seq = ++this.activeSwitchSeq;
    const prevVisual = parseVisualKey(this.activeVisualReadyKey);
    const isVenueOnlyToggle = Boolean(prevVisual && prevVisual.arenaId === arenaId && prevVisual.venueId !== venueId);
    const arenaLabel = getArenaDisplayLabel(arenaId);
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;

    const revertStoreToPrevVisual = () => {
      if (!prevVisual) return;
      const st = useAppStore.getState();
      if (st.screen !== 'arena' && st.arenaId === arenaId && st.venueId === venueId) {
        st.setArenaId(prevVisual.arenaId);
        st.setVenueId(prevVisual.venueId);
      }
    };

    this.activeSwitchPromise = (async () => {
      try {
        const { roots, arenaBundle } = resolveArenaSwitchBundleRoots(this.assets.getManifest(), arenaId, venueId);

        if (!isVenueOnlyToggle) {
          // 10%: Paint non-blocking AssetLoadingOverlay IMMEDIATELY and yield 1 rAF BEFORE
          // any IndexedDB / GPU / GLB work starts — eliminates the click-frame micro-freeze!
          this.beginSwitchProgress(seq, targetKey, arenaBundle, `正在切换赛场 · ${arenaLabel}`);
          await waitOneAnimationFrame();
          if (seq !== this.activeSwitchSeq) return;
          if (abortCtrl.signal.aborted) {
            revertStoreToPrevVisual();
            this.clearSwitchProgress(seq);
            return;
          }
          // 30%: Verify local cache / local bundled manifest
          this.advanceSwitchProgress(seq, {
            percent: 30,
            phaseLabel: this.shell.isElectron() ? '正在读取本地资源清单…' : '正在校验本地缓存…',
            currentFile: 'manifest.json',
          });
        }

        const loadResult = await this.loadNonBlockingBundles(
          roots,
          arenaBundle,
          this.getArenaAssetLoadLabel(arenaLabel),
          abortCtrl.signal,
        );
        if (seq !== this.activeSwitchSeq) return;
        if (loadResult?.cancelled || abortCtrl.signal.aborted) {
          revertStoreToPrevVisual();
          this.clearSwitchProgress(seq);
          return;
        }

        if (!isVenueOnlyToggle) {
          const readyFiles = (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
          const totalFiles = loadResult?.totalFileCount ?? readyFiles;
          // 55%: Assemble 3D arena & materials (1-wave parallel + off-thread ImageBitmap + VenueRoot reuse)
          this.advanceSwitchProgress(seq, {
            percent: 55,
            phaseLabel: '正在装配 3D 赛场与材质…',
            currentFile: arenaId === 'lab_flat' ? '' : `arenas/${arenaId}/field.glb`,
            cachedFileCount: readyFiles,
            totalFileCount: totalFiles,
            canCancel: false,
          });
        }

        await this.prepareNativeScene();
        if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted) return;
        this.emitArenaAssetsReady(arenaId, venueId);
        const visualReady = await this.waitForArenaVisualReady(arenaId, venueId, this.visualReadyTimeoutMs);
        if (seq !== this.activeSwitchSeq) return;

        if (!isVenueOnlyToggle && visualReady && !this.arenaEntryInFlight) {
          this.advanceSwitchProgress(seq, {
            percent: 100,
            phaseLabel: `3D 赛场首帧就绪 · ${arenaLabel}`,
            currentFile: arenaId === 'lab_flat' ? '' : `arenas/${arenaId}/field.glb`,
            canCancel: false,
          });
        }
        void this.syncCacheSummary();
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' && seq === this.activeSwitchSeq && abortCtrl.signal.aborted) {
          revertStoreToPrevVisual();
        } else if ((err as Error)?.name !== 'AbortError') {
          offlineLogger.warn('ASSETS', `Arena switch failed (${arenaId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
        if (seq === this.activeSwitchSeq) {
          this.activeSwitchKey = null;
          this.activeSwitchPromise = null;
          if (!this.arenaEntryInFlight) this.clearSwitchProgress(seq);
        }
      }
    })();
    return this.activeSwitchPromise;
  }

  preloadArenaForMenuBackground(arenaId: ArenaId, venueId: VenueId): Promise<void> { return this.switchArenaPreview(arenaId, venueId); }

  async handleStartSolo(params: StartSoloCommandParams): Promise<void> {
    const screen = useAppStore.getState().screen;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.screen !== previous.screen && state.screen === 'menu' && screen !== 'menu') {
        this.cancelActiveAssetLoad();
      }
    });
    this.arenaEntryInFlight = true;
    this.activeTransientTask = null;
    let seq = this.activeSwitchSeq;
    try {
      // Keep the last reader of a menu preview alive, including its GPU commit.
      if (this.activeSwitchPromise && this.activeSwitchKey === makeVisualKey(params.arenaId, params.venueId)) {
        const preview = this.activeAbortController;
        await this.activeSwitchPromise;
        if (seq !== this.activeSwitchSeq || preview?.signal.aborted) return;
      }
      seq = ++this.activeSwitchSeq;
      if (!params.joiningRoomCode) return await this.enterArena(params, seq);

      // An authoritative checkpoint can replace a code-only join's provisional arena.
      // Keep a single progress owner until the final room map is ready.
      while (seq === this.activeSwitchSeq && !this.lifetime.signal.aborted) {
        const room = this.multiplayer.getSnapshot();
        if (!room.roomId || room.roomCode !== params.joiningRoomCode) return;
        const peerId = this.multiplayer.getSelfPeerId();
        const seat = room.members.find(m => m.peerId === peerId && m.isOnline &&
          m.isVerifiedIdentity && m.role === 0 && m.robotId > 0);
        const target = { ...params, arenaId: room.arenaId, venueId: room.venueId,
          profileId: seat?.profileId || params.profileId };
        const isCurrent = () => {
          const latest = this.multiplayer.getSnapshot();
          return latest.roomCode === room.roomCode && latest.arenaId === room.arenaId &&
            latest.venueId === room.venueId;
        };
        await this.enterArena(target, seq, isCurrent);
        if (isCurrent() || useAppStore.getState().screen !== screen) return;
      }
    } finally {
      unsubscribe();
      if (seq === this.activeSwitchSeq) {
        this.arenaEntryInFlight = false;
        this.activeSwitchProgress = null;
        if (!this.restoreTracker) this.emitLoadProgress(null);
      }
    }
  }

  private async enterArena(params: StartSoloCommandParams, seq: number, isCurrent = () => true): Promise<void> {
    if (!params.silentRestore) this.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();

    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;
    const targetKey = makeVisualKey(params.arenaId, params.venueId);
    const prevVisual = parseVisualKey(this.activeVisualReadyKey);
    const isVenueOnlyToggle = Boolean(
      prevVisual && prevVisual.arenaId === params.arenaId && prevVisual.venueId !== params.venueId,
    );
    // A code join may still replace the provisional scene. Reserve the assembly
    // portion even when the menu happens to display that provisional arena.
    const provisional = params.joiningRoomCode && this.multiplayer.getSnapshot().status === 'joining';
    const showSwitchProgress = !params.silentRestore && (provisional || !!this.activeSwitchProgress ||
      (!isVenueOnlyToggle && this.activeVisualReadyKey !== targetKey));
    const arenaLabel = getArenaDisplayLabel(params.arenaId);

    const st = useAppStore.getState();
    const sameScene = this.activeVisualReadyKey === targetKey;
    const preparing = resolveLanguagePreference(st.language) === 'en-US' ? 'Preparing match assets' : '正在准备比赛资源';

    try {
      const { roots, arenaBundle, primaryBundleId } = resolveArenaEntryBundleRoots(
        this.assets.getManifest(), params.arenaId, params.venueId, params.profileId, new Set(this.customPackages.keys()),
      );

      if (showSwitchProgress) {
        // 10%: Paint non-blocking AssetLoadingOverlay IMMEDIATELY and yield 1 rAF BEFORE
        // any IndexedDB / GPU / WASM work starts — eliminates the click-frame micro-freeze!
        this.beginSwitchProgress(seq, targetKey, arenaBundle, sameScene ? preparing : `正在切换赛场 · ${arenaLabel}`);
        await waitOneAnimationFrame();
        if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted) return;
        // 30%: Verify local cache / local bundled manifest
        this.advanceSwitchProgress(seq, {
          percent: 30,
          phaseLabel: this.shell.isElectron() ? '正在读取本地资源清单…' : '正在校验本地缓存…',
          currentFile: 'manifest.json',
        });
      }

      const loadResult = await this.loadNonBlockingBundles(
        roots,
        primaryBundleId,
        preparing,
        abortCtrl.signal,
      );
      if (seq !== this.activeSwitchSeq || loadResult?.cancelled || abortCtrl.signal.aborted || !isCurrent()) return;
      this.entryAssets = abortCtrl.signal;
      st.setPlayerSelection(params);
      // The same home field may still have a scene-only native asset root. Add
      // vehicles before the viewport asks that process for the first match frame.
      await this.prepareNativeScene();
      if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || !isCurrent()) return;

      if (!showSwitchProgress && !params.silentRestore && this.lastLoadProgress?.bundleId === primaryBundleId) {
        this.emitLoadProgress({ ...this.lastLoadProgress, canCancel: false });
      }
      if (showSwitchProgress) {
        const readyFiles = (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
        const totalFiles = loadResult?.totalFileCount ?? readyFiles;
        // 55%: Assemble 3D arena & materials while WASM physics initializes concurrently
        this.advanceSwitchProgress(seq, {
          percent: 55,
          phaseLabel: sameScene ? preparing : '正在装配 3D 赛场与材质…',
          currentFile: sameScene || params.arenaId === 'lab_flat' ? '' : `arenas/${params.arenaId}/field.glb`,
          cachedFileCount: readyFiles,
          totalFileCount: totalFiles,
          canCancel: false,
        });
      }

      const needsVisualWait =
        !params.silentRestore &&
        this.arenaAssetsReadyListeners.size > 0 &&
        this.activeVisualReadyKey !== targetKey;
      if (needsVisualWait) {
        this.pendingArenaSwitchSession = true;
      }
      if (this.activeVisualReadyKey !== targetKey) {
        this.emitArenaAssetsReady(params.arenaId, params.venueId);
      }

      const effectiveRobotId = params.team === 'spectator' ? 0 : params.robotId;
      const rawNextCamMode: CameraMode = params.initialCameraMode ?? (effectiveRobotId > 0 ? 1 : 3);
      const nextCamMode: CameraMode =
        effectiveRobotId <= 0 && (rawNextCamMode === 1 || rawNextCamMode === 2) ? 3 : rawNextCamMode;
      const options = params.joiningRoomCode ? { minResetSequence: this.multiplayer.getArenaEpoch() }
        : params.slotVehicles ? { slotVehicles: params.slotVehicles } : undefined;
      await Promise.all([
        this.session.startArena(params.arenaId, params.venueId, params.profileId, effectiveRobotId, nextCamMode, options),
        ...Array.from(this.entryModelLoaders, prepare => prepare(params.profileId)),
      ]);
      if (seq !== this.activeSwitchSeq) return;
      this.resolveArenaSwitchSession();

      if (needsVisualWait) {
        const ready = await this.waitForArenaVisualReady(params.arenaId, params.venueId, this.visualReadyTimeoutMs);
        if (!ready && isCurrent()) throw new Error(this.failedVisual?.message ?? '赛场首帧加载失败');
      }
      if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || !isCurrent()) return;

      const sNow = useAppStore.getState();
      this.session.setCameraMode(nextCamMode); sNow.setCameraMode(nextCamMode);
      this.session.setRenderQuality(sNow.renderQuality);
      sNow.setMatchSnapshot(this.session.getLatestMatchSnapshot());
      sNow.setPerfStats(this.session.getPerformanceStats());
      sNow.setScreen('arena');
      if (params.silentRestore) this.resolveArenaRestoreSession();

      if (showSwitchProgress) {
        this.advanceSwitchProgress(seq, {
          percent: 100,
          phaseLabel: `3D 赛场首帧就绪 · ${arenaLabel}`,
          currentFile: params.arenaId === 'lab_flat' ? '' : `arenas/${params.arenaId}/field.glb`,
          canCancel: false,
        });
      }

      if (!params.silentRestore) {
        logUserAction('arena.enter', {
          arenaId: params.arenaId,
          venueId: params.venueId,
          profileId: params.profileId,
          robotId: effectiveRobotId,
          team: params.team,
          controlSource: params.controlSource,
          cameraMode: nextCamMode,
        });
      }
      offlineLogger.info('ARENA', `Entered arena=${params.arenaId} venue=${params.venueId} robot=${params.profileId}#${effectiveRobotId} cam=${nextCamMode}`);
      void this.syncCacheSummary();
      void this.assets.prefetchStage3Audio({ deferToIdle: true, signal: this.lifetime.signal });
      this.syncBgmForCurrentContext();
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.error('ARENA', `Failed to enter arena: ${msg}`);
        useAppStore
          .getState()
          .pushToast('error', `进入赛场失败：${localizeRuntimeError(err, '请稍后重试')}`);
      }
    } finally {
      if (this.entryAssets === abortCtrl.signal) this.entryAssets = undefined;
      if (seq === this.activeSwitchSeq) this.resolveArenaSwitchSession();
      if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
      if (params.silentRestore) this.resolveArenaRestoreSession();
    }
  }

  private beginSwitchProgress(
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
    const transferEnd = percent < 54 ? 54 : this.activeVisualReadyKey === key
      ? 95 : Math.round((transferStart + 95) / 2);
    const state: ActiveSwitchProgressState = {
      seq,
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

  private advanceSwitchProgress(
    seq: number,
    patch: RestoreProgressPatch & { canCancel?: boolean },
  ): void {
    const sw = this.activeSwitchProgress;
    if (!sw || sw.seq !== seq) return;
    if (typeof patch.percent === 'number') {
      const clamped = Math.max(0, Math.min(100, Math.round(patch.percent)));
      // Starting a match while a menu preview is loading adds another transfer.
      // Let assembly advance to 65%, keeping every previously displayed step.
      const joining = this.arenaEntryInFlight && this.activeSwitchKey === sw.key;
      const next = joining && clamped > 55 ? 55 + Math.round((clamped - 55) * 10 / 45) : clamped;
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
    this.emitLoadProgress({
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

  private clearSwitchProgress(seq: number): void {
    if (this.activeSwitchProgress && this.activeSwitchProgress.seq === seq) {
      this.activeSwitchProgress = null;
    }
    if (!this.restoreTracker && !this.activeSwitchProgress && !this.activeTransientTask) {
      this.emitLoadProgress(null);
    }
  }

  private getArenaAssetLoadLabel(arenaLabel: string): string {
    return this.shell.isElectron()
      ? `正在加载本地赛场资源 · ${arenaLabel}`
      : `正在下载赛场资源 · ${arenaLabel}`;
  }
  private abortInFlightSwitch(): void {
    this.activeAbortController?.abort(); this.activeAbortController = null; this.activeSwitchKey = null; this.activeSwitchPromise = null;
  }
  private async syncCacheSummary(): Promise<void> {
    const summary = await this.assets.getCacheSummary().catch(() => null);
    if (summary) useAppStore.getState().setAssetCacheSummary(summary);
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
  private resolveArenaSwitchSession(): void {
    if (!this.pendingArenaSwitchSession && this.arenaSwitchSessionResolvers.length === 0) return;
    this.pendingArenaSwitchSession = false;
    for (const resolve of this.arenaSwitchSessionResolvers.splice(0)) resolve();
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
      completeHoldMs: 0,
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

  /**
   * Synchronously predicts whether Frame 0 should immediately show the blocking SplashView
   * (true first-ever empty-cache visit or version upgrade), preventing MainMenuPanel from
   * flashing briefly before SplashView pops over it.
   * Returns `null` on Desktop local builds, F5 refreshes, and warm-cache same-version reopens.
   */
  public getInitialBlockingSplashProgress(): AssetLoadProgress | null {
    if (this.shell.isElectron() || this.assets.isLocalBundledMode()) return null;
    const persisted = loadPersistedSession();
    if (persisted && persisted.hadCompletedInitialLoad) {
      const baseline = persisted.buildVersion ?? persisted.appVersion;
      const versionChanged =
        (persisted.buildVersion !== undefined || this.explicitBuildVersion) &&
        baseline !== this.buildVersion;
      if (!versionChanged) return null;
      return {
        phaseLabel: '检测到新版本，正在同步最新资源…',
        bundleId: 'core',
        currentFile: '',
        downloadedBytes: 0,
        totalBytes: 0,
        speedBytesPerSec: 0,
        percent: 0,
        cachedFileCount: 0,
        totalFileCount: 0,
        updatedFileCount: 0,
        isBlocking: true,
        canCancel: false,
        error: null,
      };
    }

    const buildStamp = loadBuildStamp();
    if (buildStamp && buildStamp.buildVersion === this.buildVersion) {
      return null;
    }

    return {
      phaseLabel: buildStamp ? '检测到新版本，正在同步最新资源…' : '正在初始化仿真环境…',
      bundleId: 'core',
      currentFile: '',
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      percent: 0,
      cachedFileCount: 0,
      totalFileCount: 0,
      updatedFileCount: 0,
      isBlocking: true,
      canCancel: false,
      error: null,
    };
  }

  private async runStartupAssetOrchestration(): Promise<void> {
    let shouldNotifyVersionUpdated = false;
    let roomToResume: PersistedSessionState | undefined;
    try {
      const persisted = loadPersistedSession();
      const freshPersisted = loadFreshPersistedSession();
      const buildStamp = loadBuildStamp();
      const persistedBuildVersion = persisted?.buildVersion;
      const shouldCheckBuildVersion =
        persistedBuildVersion !== undefined || this.explicitBuildVersion;
      const freshBuildVersion = freshPersisted?.buildVersion;
      const freshBuildMismatch = Boolean(
        freshPersisted &&
          ((freshBuildVersion && freshBuildVersion !== this.buildVersion) ||
            (this.explicitBuildVersion && !freshBuildVersion && freshPersisted.appVersion !== this.buildVersion)),
      );
      if (freshPersisted && !freshBuildMismatch && fromPersistedScreen(freshPersisted.screen) !== 'menu') {
        const persistedKey = makeVisualKey(freshPersisted.arenaId, freshPersisted.venueId);
        if (this.activeVisualReadyKey !== persistedKey) {
          this.startRestoreVisualProgress(freshPersisted.arenaId, freshPersisted.venueId);
        }
      }
      const manifest = await this.assets.loadManifest(true).catch(() => null);
      if (manifest) {
        this.latestAppVersion = manifest.appVersion || APP_VERSION;
        this.latestManifestHash = computeManifestHash(manifest);
        offlineLogger.updateEnvironment({ manifestVersion: manifest.appVersion || 'n/a' });
      }
      const preCache = await this.assets.getCacheSummary().catch(() => null);
      const completed = new Set((preCache?.bundles ?? []).filter((b) => b.isComplete).map((b) => b.bundleId));
      const required = manifest && persisted ? getRequiredBundleIdsForSession(manifest, persisted) : ['core'];

      let decision: BootRestoreDecision | null;
      if (persisted) {
        decision = manifest
          ? evaluateBootRestore(persisted, manifest, {
              cachedBundlesReady: required.every((id) => completed.has(id)),
              ...(shouldCheckBuildVersion ? { currentBuildVersion: this.buildVersion } : {}),
            })
          : shouldCheckBuildVersion
            ? (() => {
                const offlineBuildCheck = evaluateBootRestore(persisted, null, {
                  currentBuildVersion: this.buildVersion,
                });
                return offlineBuildCheck.mode === 'full-reload-updated' ? offlineBuildCheck : null;
              })()
            : null;
      } else {
        const manifestHash = this.latestManifestHash;
        const crossVisitUpdated = buildStamp && (
          buildStamp.buildVersion !== this.buildVersion ||
          (manifest && (buildStamp.appVersion !== manifest.appVersion ||
            (buildStamp.manifestHash.length > 0 && buildStamp.manifestHash !== manifestHash)))
        );
        decision = crossVisitUpdated
          ? {
              mode: 'full-reload-updated',
              skipSplash: false,
              reason: 'app-or-assets-updated',
              fallbackScreen: 'menu',
              previousVersion: buildStamp.buildVersion,
              nextVersion: this.buildVersion,
              manifestHash,
              silent: true,
            }
          : manifest
            ? evaluateBootRestore(null, manifest)
            : null;
      }
      if (decision?.mode === 'cold-boot' && decision.reason === 'cache-missing' && freshPersisted && manifest) {
        // A cache eviction changes the amount of work to do, not the destination of this visit.
        await this.assets.loadBundlesWithDeps(required, { blocking: true, forceManifestRefresh: false });
        decision = evaluateBootRestore(freshPersisted, manifest, {
          ...(shouldCheckBuildVersion ? { currentBuildVersion: this.buildVersion } : {}),
        });
      }
      const wasNonMenuScreen = Boolean(
        persisted && fromPersistedScreen(persisted.screen) !== 'menu',
      );
      if (decision?.mode === 'full-reload-updated') {
        decision = { ...decision, silent: !wasNonMenuScreen };
      }

      const currentStoreState = useAppStore.getState();
      const startupBundleIds = resolveTransitiveStartupBundleIds(
        manifest,
        currentStoreState.arenaId,
        currentStoreState.venueId,
      );
      // Warm starts have already verified their dependencies. Unrelated cached
      // arenas and models are outside this launch's file count.
      const verifiedCounts = (ids: string[]) => {
        const count = ids.reduce((sum, id) => sum + (manifest?.bundles[id]?.fileCount ?? 0), 0);
        return { cachedFileCount: count, totalFileCount: count };
      };
      const warmCacheReopen = Boolean(
        !persisted &&
          buildStamp?.buildVersion === this.buildVersion &&
          decision?.mode === 'cold-boot' &&
          manifest &&
          startupBundleIds.length > 0 &&
          startupBundleIds.every((id) => completed.has(id)),
      );
      if (warmCacheReopen && decision?.mode === 'cold-boot') {
        decision = { ...decision, skipSplash: true };
      }
      useAppStore.getState().setBootDecision(decision);

      if (decision?.mode === 'instant-restore' && decision.skipSplash) {
        const saved = decision.targetState;
        if (saved.roomCode && (saved.screen === 'arena' || saved.screen === 'room')) roomToResume = saved;
        const t = roomToResume
          ? { ...saved, selectedTeam: 'spectator' as const, selectedRobotId: 0, cameraMode: 3 as const }
          : saved;
        const st = useAppStore.getState();
        st.setPlayerSelection({
          arenaId: t.arenaId, venueId: t.venueId, profileId: t.selectedProfileId,
          team: t.selectedTeam, robotId: t.selectedRobotId, controlSource: t.controlSource,
        });
        const restoredCamMode: CameraMode =
          (t.selectedTeam === 'spectator' || t.selectedRobotId <= 0) &&
          (t.cameraMode === 1 || t.cameraMode === 2)
            ? 3
            : t.cameraMode;
        st.setCameraMode(restoredCamMode);

        const targetKey = makeVisualKey(t.arenaId, t.venueId);
        const counts = verifiedCounts(required);
        const realDriven = this.hasViewportBootDriver();
        if (this.activeVisualReadyKey !== targetKey) {
          this.startRestoreVisualProgress(t.arenaId, t.venueId, counts);
          if (realDriven) {
            this.restoreTracker?.advance({
              percent: 15,
              phaseLabel: `本地缓存校验完成 · ${getArenaDisplayLabel(t.arenaId)}`,
              currentFile: `arenas/${t.arenaId}/field.glb`,
              ...counts,
            });
          } else {
            this.restoreTracker?.advance({
              percent: 55, phaseLabel: `读取本地缓存赛场 · ${getArenaDisplayLabel(t.arenaId)}`,
              currentFile: `arenas/${t.arenaId}/field.glb`, ...counts,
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
        const restoredScreen = roomToResume ? 'arena' : fromPersistedScreen(t.screen);
        if (restoredScreen === 'arena') {
          await this.handleStartSolo({
            arenaId: t.arenaId, venueId: t.venueId, profileId: t.selectedProfileId,
            robotId: t.selectedTeam === 'spectator' ? 0 : t.selectedRobotId, team: t.selectedTeam,
            slotVehicles: t.slotVehicles,
            controlSource: t.controlSource, silentRestore: true, initialCameraMode: restoredCamMode,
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
        if (decision?.mode === 'full-reload-updated') {
          // The validated manifest already reconciled asset paths. Drop obsolete files and
          // reset the previous build's session and preferences before opening the menu.
          clearPersistedSession();
          const preserveVerifiedAssets = Boolean(manifest && preCache && !this.assets.isLocalBundledMode());
          await useAppStore.getState().clearNonIdentityWebCaches({
            preserveVerifiedAssets,
            beforeClear: async () => {
              await this.assets.clearCache(undefined, { staleOnly: preserveVerifiedAssets });
            },
            reload: false,
          });
          // Reset in-memory store prefs and re-sync audioManager without re-persisting cleared keys.
          // The desktop process owns the browser power hint. Native hardware identity
          // is persisted separately and remains valid across application upgrades.
          const { gpuPreference, selectedAdapterId } = useAppStore.getState().renderQuality;
          if (selectedAdapterId) patchUserPreferences({ renderQuality: { selectedAdapterId } });
          const defaultRenderQuality = {
            ...DEFAULT_RENDER_QUALITY,
            selectedAdapterId,
            ...(this.shell.isElectron() ? { gpuPreference } : {}),
            mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
            aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
          };
          const defaultAudioConfig = { ...DEFAULT_AUDIO_CONFIG };
          const defaultKeyBindings = { ...NATIVE_KEY_BINDINGS };
          const defaultLanguage = detectInitialLanguagePreference();
          useAppStore.setState({
            robotAppearance: {},
            renderQuality: defaultRenderQuality,
            audioConfig: defaultAudioConfig,
            keyBindings: defaultKeyBindings,
            language: defaultLanguage,
          });
          if (typeof document !== 'undefined') {
            document.documentElement.lang = resolveLanguagePreference(defaultLanguage);
          }
          audioManager.setBgmVolume(defaultAudioConfig.bgmVolume, { persist: false });
          audioManager.setSfxVolume(defaultAudioConfig.sfxVolume, { persist: false });
          audioManager.setMuted(!defaultAudioConfig.enabled, { persist: false });
          const st = useAppStore.getState();
          st.commands.applyRenderQuality?.(defaultRenderQuality);
          st.commands.syncKeyBindings?.(defaultKeyBindings);
          st.commands.syncLanguage?.(defaultLanguage);
          st.closeAllOverlays();
          st.setCurrentRoom(null);
          st.setRoomMembers([]);
          st.setScreen('menu');
          st.setArenaId('rmuc2027_7v7');
          st.setVenueId('default_studio');
          st.setSelectedProfileId('wheel_leg');
          st.setSelectedTeam('red');
          st.setSelectedRobotId(3);
          st.setControlSource('direct');
          st.setCameraMode(3);
          shouldNotifyVersionUpdated = wasNonMenuScreen;
        } else if (useAppStore.getState().screen !== 'menu') {
          useAppStore.getState().setScreen('menu');
        }
        const { arenaId, venueId } = useAppStore.getState();
        if (this.shell.isElectron() && this.assets.isLocalBundledMode()) {
          // Packaged Electron Desktop ships all assets locally on disk (`./assets/`).
          // Skip redundant blocking download / IndexedDB copy and mount the 3D scene directly.
          const counts = verifiedCounts(startupBundleIds);
          const targetKey = makeVisualKey(arenaId, venueId);
          if (this.activeVisualReadyKey !== targetKey) {
            this.startRestoreVisualProgress(arenaId, venueId, counts);
            this.restoreTracker?.advance({
              percent: 20,
              phaseLabel: this.getArenaAssetLoadLabel(getArenaDisplayLabel(arenaId)),
              currentFile: `arenas/${arenaId}/field.glb`,
              ...counts,
            });
          }
          this.resolveBootAssetsReady();
          this.emitArenaAssetsReady(arenaId, venueId);
          offlineLogger.info(
            'BOOT',
            `Electron local bundled assets ready (${counts.totalFileCount} startup files on disk; skipped IndexedDB copy & blocking splash)`,
          );
        } else if (warmCacheReopen) {
          // Fresh tab/window reopen when version is unchanged and all startup assets are already cached:
          // skip the full-screen SplashView and use the same sleek bottom progress bar as F5 refresh.
          const counts = verifiedCounts(startupBundleIds);
          const targetKey = makeVisualKey(arenaId, venueId);
          const realDriven = this.hasViewportBootDriver();
          if (this.activeVisualReadyKey !== targetKey) {
            this.startRestoreVisualProgress(arenaId, venueId, counts);
            this.restoreTracker?.advance({
              percent: realDriven ? 15 : 55,
              phaseLabel: realDriven
                ? `本地缓存校验完成 · ${getArenaDisplayLabel(arenaId)}`
                : `读取本地缓存赛场 · ${getArenaDisplayLabel(arenaId)}`,
              currentFile: `arenas/${arenaId}/field.glb`,
              ...counts,
            });
          } else if (this.lastLoadProgress?.isBlocking) {
            this.emitLoadProgress(null);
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
              percent: 85,
              phaseLabel: `装配道具与 3D 场馆 · ${getArenaDisplayLabel(arenaId)}`,
              currentFile: `arenas/${arenaId}/field.glb`,
            });
          }
          this.emitArenaAssetsReady(arenaId, venueId);
          offlineLogger.info(
            'BOOT',
            `Warm-cache tab reopen skipped blocking splash (arena=${arenaId}, files=${counts.totalFileCount})`,
          );
        } else {
          await runBlockingColdBootPreload({
            assets: this.assets, manifest, arenaId, venueId, visualReadyTimeoutMs: this.coldBootVisualReadyTimeoutMs,
            emitProgress: (p) => this.emitLoadProgress(p),
            onBootAssetsReadyForViewport: () => { this.resolveBootAssetsReady(); this.emitArenaAssetsReady(arenaId, venueId); },
            waitForVisualReady: (a, v, t) => this.waitForArenaVisualReady(a, v, t),
            onVisualUnavailable: () => this.holdSplashUntilRendered(arenaId, venueId),
          });
        }
      }

      const summary = await this.assets.getCacheSummary();
      useAppStore.getState().setAssetCacheSummary(summary);
      offlineLogger.updateEnvironment({ cachedBundlesCount: summary.bundles.filter((b) => b.isComplete).length });
      offlineLogger.info('ASSETS', `Startup bundles ready (${summary.totalCachedFiles} cached files)`);
    } catch (err) {
      offlineLogger.warn('ASSETS', `Startup preload fallback: ${err instanceof Error ? err.message : String(err)}`);
      const { arenaId, venueId } = useAppStore.getState();
      this.holdSplashUntilRendered(arenaId, venueId, localizeRuntimeError(err, '请检查网络连接后重试。'));
    } finally {
      this.resolveBootAssetsReady();
      this.resolveArenaRestoreSession();
      // A reload after failure must retry cold boot without a premature success stamp.
      const finish = () => this.finishStartup(shouldNotifyVersionUpdated, roomToResume);
      if (this.stalledSplash?.lateFrameKey) this.stalledSplash.onReady = finish;
      else if (!this.stalledSplash) finish();
    }
  }

  private finishStartup(shouldNotifyVersionUpdated: boolean, roomToResume?: PersistedSessionState): void {
    this.isBootstrapping = false;
    if (this.lifetime.signal.aborted) return;
    if (!this.restoreTracker) this.emitLoadProgress(null);
    if (shouldNotifyVersionUpdated) {
      useAppStore.getState().pushToast('info', '版本已更新，已返回主菜单');
    }
    saveBuildStamp({
      schemaVersion: 1,
      buildVersion: this.buildVersion,
      appVersion: this.latestAppVersion,
      manifestHash: this.latestManifestHash,
      savedAtMs: Date.now(),
    });
    if (roomToResume && useAppStore.getState().screen === 'arena') {
      // Retain the verified record through a second refresh while ICE or owner return is pending.
      void resumeRoom(this.multiplayer, roomToResume, this.lifetime.signal).finally(() => this.enableSessionPersistence());
    } else {
      this.enableSessionPersistence();
    }
    this.syncBgmForCurrentContext();
  }

  /**
   * Stops active web simulation, physics worker, asset loads, lobby discovery,
   * and any multiplayer room connection when handing off to the Desktop client.
   */
  parkWebSessionForDesktop(): void {
    this.cancelActiveAssetLoad();
    this.lastBgmStageKey = null;
    audioManager.setRoomAudioAnchor(null);
    void this.multiplayer.leaveRoom().catch(() => {});
    void this.multiplayer.stopLobbyDiscovery().catch(() => {});
    this.session.stopArena();
  }

  private enableBgmContextSync(): void {
    if (this.unsubscribeBgmSync) return;
    this.unsubscribeBgmSync = useAppStore.subscribe(() => {
      // Wait for the manifest so playback uses a verified cached URL from the first request.
      if (this.isBootstrapping) return;
      this.syncBgmForCurrentContext();
    });
  }

  /**
   * Aligns BGM & cue timing with native `RoomAudioClock.Track` + `WavLoopPlayer.StreamTrackSequence`:
   *  - Outside arena / NotStarted: `robot_heart`
   *  - Preparation (1) & SelfCheck (2): `prep_3min`
   *  - Countdown5s (3): NO BGM (stop immediately) + `countdown_5s` SFX cue only
   *  - InProgress (4): `match_loop` (starting only after countdown finishes & any active `countdown_5s` completes)
   *  - Settlement (5): stop BGM immediately, play `match_end` SFX to completion, THEN resume `robot_heart`
   *  - Paused (6): pause active BGM in place without switching tracks
   */
  private syncBgmForCurrentContext(): void {
    const s = useAppStore.getState();
    if (s.desktopHandoffState.status === 'parked-in-desktop') {
      this.lastBgmStageKey = null;
      audioManager.setRoomAudioAnchor(null);
      return;
    }
    const roomAnchor = s.screen === 'arena' ? this.multiplayer.getRoomAudioAnchor() : null;
    audioManager.setRoomAudioAnchor(roomAnchor);
    if (roomAnchor) {
      this.lastBgmStageKey = null;
      return;
    }
    const stage = s.screen === 'arena' ? (s.matchSnapshot?.stage ?? 0) : -1;
    const key = `${s.screen}:${stage}`;
    if (key === this.lastBgmStageKey) return;
    const prevKey = this.lastBgmStageKey;
    const prevParts = prevKey ? prevKey.split(':') : null;
    const prevScreen = prevParts ? prevParts[0] : null;
    const prevStage = prevParts ? Number(prevParts[1]) : null;
    this.lastBgmStageKey = key;

    if (s.screen !== 'arena') {
      audioManager.stopCue();
      void audioManager.playBgm('robot_heart');
      return;
    }

    // MatchStage: 0=NotStarted, 1=Preparation, 2=SelfCheck, 3=Countdown5s, 4=InProgress, 5=Settlement, 6=Paused
    if (stage === 6) {
      audioManager.pauseBgm();
      return;
    }

    if (stage === 1 || stage === 2) {
      if (prevStage === 6 && audioManager.getState().activeBgm === 'prep_3min') {
        audioManager.resumeBgm();
      } else {
        void audioManager.playBgm('prep_3min');
      }
      return;
    }

    if (stage === 3) {
      // Strictly NO BGM during 5-second countdown; only countdown_5s cue plays.
      audioManager.stopBgm(0);
      if (prevKey !== null && prevScreen === 'arena') {
        void audioManager.playCue('countdown_5s');
      }
      return;
    }

    if (stage === 4) {
      if (prevStage === 6 && audioManager.getState().activeBgm === 'match_loop') {
        audioManager.resumeBgm();
      } else if (prevStage === 3) {
        void audioManager.playBgmAfterActiveCue('countdown_5s', 'match_loop', { fadeMs: 0 });
      } else {
        void audioManager.playBgm('match_loop');
      }
      return;
    }

    if (stage === 5) {
      if (prevKey !== null && prevScreen === 'arena') {
        void audioManager.playCueThenBgm('match_end', 'robot_heart', { fadeMs: 250 });
      } else {
        void audioManager.playBgm('robot_heart');
      }
      return;
    }

    if (prevStage === 6 && audioManager.getState().activeBgm === 'robot_heart') {
      audioManager.resumeBgm();
    } else {
      void audioManager.playBgm('robot_heart');
    }
  }

  private enableSessionPersistence(): void {
    if (this.unsubscribePersist || this.lifetime.signal.aborted) return;
    let lastRobotId = loadFreshPersistedSession()?.lastRobotId;
    let lastSeatKey = '';
    let slotVehicles: Record<string, string> | undefined;
    let lastRoom: ReturnType<typeof useAppStore.getState>['currentRoom'] = null;
    let owner: ReturnType<typeof this.multiplayer.getOwnerResumeSnapshot> = null;
    this.unsubscribePersist = attachSessionPersistence(
      () => {
        const s = useAppStore.getState();
        const inArena = s.screen === 'arena' || s.screen === 'room';
        const room = inArena ? s.currentRoom : null;
        const playerId = s.identity?.publicPlayerId;
        const member = room && playerId ? s.roomMembers.find((m) => m.publicPlayerId === playerId &&
          m.peerId === this.multiplayer.getSelfPeerId() && m.isVerifiedIdentity && m.isOnline) : undefined;
        const verifiedRoom = member && room && room.roomId !== 'room_' + room.roomCode ? room : null;
        // The room mirror changes on multiplayer updates. Do not clone the roster on every simulation tick.
        if (verifiedRoom !== lastRoom) {
          lastRoom = verifiedRoom;
          owner = verifiedRoom && playerId ? this.multiplayer.getOwnerResumeSnapshot(verifiedRoom.roomId, playerId) : null;
        }
        if (inArena && s.selectedTeam !== 'spectator' && s.selectedRobotId > 0 &&
            (!room || (member && member.robotId === s.selectedRobotId))) lastRobotId = s.selectedRobotId;
        // Snapshot the seat map only on selection changes, never on the render loop.
        const seatKey = [s.screen, s.arenaId, room?.roomId, s.selectedRobotId, s.selectedProfileId].join('|');
        if (seatKey !== lastSeatKey) {
          lastSeatKey = seatKey;
          slotVehicles = inArena && !room && s.arenaId === this.session.getArenaId()
            ? this.session.getSeatVehicles() : undefined;
          if (slotVehicles && s.selectedTeam !== 'spectator' && s.selectedRobotId > 0) {
            slotVehicles[s.selectedRobotId] = s.selectedProfileId;
          }
        }
        const key = [s.screen, s.arenaId, s.venueId, s.selectedProfileId, s.selectedTeam, s.selectedRobotId,
          s.controlSource, s.cameraMode, lastRobotId, verifiedRoom?.roomId, verifiedRoom?.roomName,
          verifiedRoom?.hasPassword, playerId, member?.peerId, owner?.wasSoloOwner, owner?.authorityEpoch, owner?.metaRevision,
          owner?.arenaEpoch, this.buildVersion].join('|');
        const state: PersistedSessionState = {
          schemaVersion: 2,
          appVersion: this.latestAppVersion,
          buildVersion: this.buildVersion,
          manifestHash: this.latestManifestHash,
          savedAtMs: Date.now(),
          screen: toPersistedScreen(s.screen),
          arenaId: s.arenaId,
          venueId: s.venueId,
          selectedProfileId: s.selectedProfileId,
          selectedTeam: s.selectedTeam,
          selectedRobotId: s.selectedRobotId,
          controlSource: s.controlSource,
          cameraMode: s.cameraMode,
          lastRobotId,
          slotVehicles,
          hadCompletedInitialLoad: true,
          ...(verifiedRoom && {
            roomId: verifiedRoom.roomId, roomCode: verifiedRoom.roomCode, roomName: verifiedRoom.roomName,
            hasPassword: verifiedRoom.hasPassword, roomPlayerId: playerId, roomPeerId: member?.peerId, wasRoomOwner: Boolean(owner),
            ...owner,
          }),
        };
        return { key, state };
      },
      (listener) => useAppStore.subscribe(() => listener()),
    );
  }
}

export const simMasterRuntime = new SimMasterRuntime();
