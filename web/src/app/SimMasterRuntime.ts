import {
  DEFAULT_WEB_CAPABILITIES,
  type ArenaId,
  type AssetLoadProgress,
  type CameraMode,
  type EngineCapabilities,
  type RenderBackendId,
  type VenueId,
} from '@/contracts';
import { assetManager, type AssetManager, type BundleLoadResult } from '@/assets';
import { audioManager } from '@/audio';
import { offlineLogger } from '@/logging';
import { identityService } from '@/identity';
import {
  LocalEngineClient,
  RelayPool,
  TurnCredentialResolver,
  UnifiedMultiplayerManager,
  probeRelay,
  saveRelayPool,
} from '@/net';
import { loadRobotZipPackage, WebLocalSession, type LoadedRobotZipPackage } from '@/sim';
import { defaultRenderBackendRegistry } from '@/render';
import { useAppStore } from '@/store';
import type { RobotCatalogEntry } from '@/store/types';
import {
  computeManifestHash,
  evaluateBootRestore,
  fromPersistedScreen,
  getRequiredBundleIdsForSession,
  loadPersistedSession,
  savePersistedSession,
  toPersistedScreen,
} from './SessionPersistence';

function arenaIdToBundle(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'lab_flat':
      return 'arena_lab_flat';
    case 'rmul2027_1v1':
      return 'arena_rmul2027_1v1';
    case 'rmul2027_3v3':
      return 'arena_rmul2027_3v3';
    case 'rmuc2027_7v7':
      return 'arena_rmuc2027_7v7';
  }
}

function venueIdToBundle(venueId: VenueId): string | null {
  if (venueId === 'default_studio') return 'venue_default_studio';
  return null;
}

function arenaDisplayLabel(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'lab_flat':
      return '平地实验室';
    case 'rmul2027_1v1':
      return 'RMUL 2027 1V1';
    case 'rmul2027_3v3':
      return 'RMUL 2027 3V3';
    case 'rmuc2027_7v7':
      return 'RMUC 2027 7V7';
  }
}

function profileIdToBundle(profileId: string): string | null {
  if (profileId === 'wheel_leg') return 'robot_wheel_leg';
  if (profileId === 'tunnel_sentry') return 'robot_tunnel_sentry';
  return null;
}

function formatForArena(arenaId: ArenaId): 'LAB' | '1V1' | '3V3' | '7V7' {
  switch (arenaId) {
    case 'lab_flat':
      return 'LAB';
    case 'rmul2027_1v1':
      return '1V1';
    case 'rmul2027_3v3':
      return '3V3';
    case 'rmuc2027_7v7':
      return '7V7';
  }
}

function makeVisualKey(arenaId: ArenaId, venueId: VenueId): string {
  return `${arenaId}|${venueId}`;
}

function parseVisualKey(key: string | null): { arenaId: ArenaId; venueId: VenueId } | null {
  if (!key) return null;
  const idx = key.indexOf('|');
  if (idx <= 0) return null;
  return {
    arenaId: key.slice(0, idx) as ArenaId,
    venueId: key.slice(idx + 1) as VenueId,
  };
}

function waitOneAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

export type LoadProgressListener = (progress: AssetLoadProgress | null) => void;
export type ArenaAssetsReadyListener = (arenaId: ArenaId, venueId: VenueId) => void;

export interface SimMasterRuntimeOptions {
  assetManager?: AssetManager;
  localEngine?: LocalEngineClient;
  visualReadyTimeoutMs?: number;
  assemblyOverlayDelayMs?: number;
  /** Disable `window.__SIMMASTER_DIAG__` registration (useful for isolated unit tests). */
  registerGlobalDiag?: boolean;
}

/**
 * Central application runtime singleton wiring all 8 modules cleanly to `useAppStore`
 * without leaking Three.js, WebRTC, or Worker loops into React component renders.
 */
export class SimMasterRuntime {
  readonly session = new WebLocalSession({
    assetBaseUrl: './assets',
    enableWasmWorker: true,
    autoRunLoop: false,
  });

  readonly relayPool = new RelayPool();
  readonly turnResolver = new TurnCredentialResolver();
  readonly localEngine: LocalEngineClient;
  readonly multiplayer: UnifiedMultiplayerManager;
  private readonly assets: AssetManager;
  private readonly visualReadyTimeoutMs: number;
  private readonly assemblyOverlayDelayMs: number;
  private readonly registerGlobalDiag: boolean;

  private initialized = false;
  private isBootstrapping = false;
  private bootAssetsReady = false;
  private bootAssetsReadyResolvers: Array<() => void> = [];
  private activeVisualReadyKey: string | null = null;
  private visualReadyWaiters: Array<{
    key: string;
    resolve: (ready: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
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
  private persistenceReady = false;
  private unsubscribePersist: (() => void) | null = null;
  private unsubscribeAssetProgress: (() => void) | null = null;
  private restoreProgressCleanup: (() => void) | null = null;
  private restoreProgressKey: string | null = null;
  private restoreProgressUpdater:
    | ((opts: {
        percent?: number;
        phaseLabel?: string;
        currentFile?: string;
        cachedFileCount?: number;
        totalFileCount?: number;
      }) => void)
    | null = null;

  constructor(options: SimMasterRuntimeOptions = {}) {
    this.assets = options.assetManager ?? assetManager;
    this.visualReadyTimeoutMs = Math.max(50, options.visualReadyTimeoutMs ?? 8000);
    this.assemblyOverlayDelayMs = Math.max(10, options.assemblyOverlayDelayMs ?? 150);
    this.registerGlobalDiag = options.registerGlobalDiag ?? true;
    this.localEngine =
      options.localEngine ??
      new LocalEngineClient({
        clientKind:
          typeof window !== 'undefined' && window.simmasterDesktop?.isElectron
            ? 'electron'
            : 'browser',
      });
    this.multiplayer = new UnifiedMultiplayerManager({
      identityService,
      relayPool: this.relayPool,
      turnResolver: this.turnResolver,
      localEngineClient: this.localEngine,
    });
  }

  subscribeLoadProgress(listener: LoadProgressListener): () => void {
    this.progressListeners.add(listener);
    listener(this.lastLoadProgress);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  subscribeArenaAssetsReady(listener: ArenaAssetsReadyListener): () => void {
    this.arenaAssetsReadyListeners.add(listener);
    return () => {
      this.arenaAssetsReadyListeners.delete(listener);
    };
  }

  private emitArenaAssetsReady(arenaId: ArenaId, venueId: VenueId): void {
    for (const listener of this.arenaAssetsReadyListeners) {
      try {
        listener(arenaId, venueId);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private resolveBootAssetsReady(): void {
    if (this.bootAssetsReady) return;
    this.bootAssetsReady = true;
    const resolvers = this.bootAssetsReadyResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }

  /**
   * Called by `ArenaViewport` before mounting the initial 3D arena so cold-boot
   * `bootstrap()` finishes caching core + default arena bundles into IndexedDB first
   * (avoiding duplicate HTTP downloads of large GLB files). Resolves immediately on
   * zero-splash instant-restore or standalone viewport tests.
   */
  async waitForBootAssetsReady(timeoutMs = 15000): Promise<void> {
    if (this.bootAssetsReady) return;
    await Promise.resolve();
    if (!this.initialized || this.bootAssetsReady) return;

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.bootAssetsReadyResolvers.indexOf(done);
        if (idx >= 0) this.bootAssetsReadyResolvers.splice(idx, 1);
        resolve();
      }, timeoutMs);
      this.bootAssetsReadyResolvers.push(done);
    });
  }

  /**
   * Handshake callback invoked by `ArenaViewport` once `backend.loadArena(arenaId, venueId)`
   * has completed AND at least 1 3D frame of that arena has been rendered onto the canvas.
   */
  notifyArenaVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    const key = makeVisualKey(arenaId, venueId);
    this.activeVisualReadyKey = key;
    for (let i = this.visualReadyWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.visualReadyWaiters[i];
      if (waiter.key === key) {
        clearTimeout(waiter.timer);
        this.visualReadyWaiters.splice(i, 1);
        waiter.resolve(true);
      }
    }
  }

  /**
   * Waits until `ArenaViewport` reports that `(arenaId, venueId)` has finished loading
   * and rendered at least 1 visual frame, with a timeout fallback so UI never deadlocks.
   */
  waitForArenaVisualReady(
    arenaId: ArenaId,
    venueId: VenueId,
    timeoutMs = this.visualReadyTimeoutMs,
  ): Promise<boolean> {
    const key = makeVisualKey(arenaId, venueId);
    if (this.activeVisualReadyKey === key) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter = {
        key,
        resolve,
        timer: setTimeout(() => {
          const idx = this.visualReadyWaiters.indexOf(waiter);
          if (idx >= 0) this.visualReadyWaiters.splice(idx, 1);
          resolve(false);
        }, timeoutMs),
      };
      this.visualReadyWaiters.push(waiter);
    });
  }

  getActiveVisualReadyKey(): string | null {
    return this.activeVisualReadyKey;
  }

  private emitLoadProgress(progress: AssetLoadProgress | null): void {
    this.lastLoadProgress = progress;
    for (const l of this.progressListeners) {
      l(progress);
    }
  }

  cancelActiveAssetLoad(): void {
    this.stopRestoreVisualProgress(false);
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.activeSwitchKey = null;
    this.activeSwitchPromise = null;
    this.assets.cancelActiveLoad();
    this.emitLoadProgress(null);
  }

  private stopRestoreVisualProgress(clearOverlay = false): void {
    if (this.restoreProgressCleanup) {
      const cleanup = this.restoreProgressCleanup;
      this.restoreProgressCleanup = null;
      this.restoreProgressKey = null;
      this.restoreProgressUpdater = null;
      cleanup();
    }
    if (clearOverlay) {
      this.emitLoadProgress(null);
    }
  }

  /**
   * Drives a smooth non-blocking bottom progress indicator (`isBlocking: false`) during
   * zero-splash instant-restore refreshes so WebGPU pipeline init + cached GLB decoding
   * never feels like a silent black screen before Frame 1 fades in.
   */
  private startRestoreVisualProgress(
    arenaId: ArenaId,
    venueId: VenueId,
    opts?: { cachedFileCount?: number; totalFileCount?: number },
  ): void {
    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.activeVisualReadyKey === targetKey) {
      this.stopRestoreVisualProgress(true);
      return;
    }

    // If already tracking the exact same restore target, update file counts and avoid rewinding %
    if (this.restoreProgressCleanup && this.restoreProgressKey === targetKey) {
      this.restoreProgressUpdater?.({
        cachedFileCount: opts?.cachedFileCount,
        totalFileCount: opts?.totalFileCount,
      });
      return;
    }

    this.stopRestoreVisualProgress(false);

    const arenaBundle = arenaIdToBundle(arenaId);
    const arenaLabel = arenaDisplayLabel(arenaId);
    let disposed = false;
    let currentPercent = 0;
    let currentLabel = '初始化 3D 渲染引擎...';
    let currentFile = 'WebGPU / WebGL2 渲染管线';
    let cachedFiles = Math.max(1, opts?.cachedFileCount ?? 1);
    let totalFiles = Math.max(cachedFiles, opts?.totalFileCount ?? cachedFiles);

    const emitCurrent = () => {
      if (disposed) return;
      this.emitLoadProgress({
        phaseLabel: currentLabel,
        bundleId: arenaBundle,
        currentFile,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: currentPercent,
        speedBytesPerSec: 0,
        cachedFileCount: cachedFiles,
        totalFileCount: totalFiles,
        updatedFileCount: 0,
        isBlocking: false,
        canCancel: false,
        error: null,
      });
    };

    const advance = (patch: {
      percent?: number;
      phaseLabel?: string;
      currentFile?: string;
      cachedFileCount?: number;
      totalFileCount?: number;
    }) => {
      if (disposed) return;
      if (typeof patch.cachedFileCount === 'number' && patch.cachedFileCount > 0) {
        cachedFiles = patch.cachedFileCount;
      }
      if (typeof patch.totalFileCount === 'number' && patch.totalFileCount > 0) {
        totalFiles = Math.max(cachedFiles, patch.totalFileCount);
      }
      if (typeof patch.percent === 'number' && patch.percent > currentPercent) {
        currentPercent = patch.percent;
      }
      if (patch.phaseLabel) currentLabel = patch.phaseLabel;
      if (patch.currentFile !== undefined) currentFile = patch.currentFile;
      emitCurrent();
    };

    // Stage 1 (0ms): Immediately show 20% 3D engine initialization
    advance({
      percent: 20,
      phaseLabel: '初始化 3D 渲染引擎...',
      currentFile: 'WebGPU / WebGL2 渲染管线',
    });

    const stage2Timer = setTimeout(() => {
      if (disposed || currentPercent >= 55) return;
      advance({
        percent: 55,
        phaseLabel: `读取本地缓存赛场 · ${arenaLabel}`,
        currentFile: `arenas/${arenaId}/field.glb`,
      });
    }, 220);

    let creepInterval: ReturnType<typeof setInterval> | null = null;
    const stage3Timer = setTimeout(() => {
      if (disposed) return;
      if (currentPercent < 85) {
        advance({
          percent: 85,
          phaseLabel: `装配道具与 3D 场馆 · ${arenaLabel}`,
          currentFile: `arenas/${arenaId}/field.glb`,
        });
      }
      creepInterval = setInterval(() => {
        if (disposed) return;
        if (currentPercent < 98) {
          const nextPct = Math.min(98, currentPercent + 3);
          advance({
            percent: nextPct,
            phaseLabel: `正在装配 3D 赛场 · ${arenaLabel}`,
            currentFile: `arenas/${arenaId}/field.glb`,
          });
        }
      }, 280);
    }, 550);

    const cleanup = () => {
      disposed = true;
      clearTimeout(stage2Timer);
      clearTimeout(stage3Timer);
      if (creepInterval) {
        clearInterval(creepInterval);
        creepInterval = null;
      }
    };

    this.restoreProgressKey = targetKey;
    this.restoreProgressCleanup = cleanup;
    this.restoreProgressUpdater = advance;

    void this.waitForArenaVisualReady(arenaId, venueId, this.visualReadyTimeoutMs).then(
      async (ready) => {
        if (disposed) return;
        clearTimeout(stage2Timer);
        clearTimeout(stage3Timer);
        if (creepInterval) {
          clearInterval(creepInterval);
          creepInterval = null;
        }
        if (ready) {
          advance({
            percent: 100,
            phaseLabel: `3D 赛场首帧就绪 · ${arenaLabel}`,
            currentFile: `arenas/${arenaId}/field.glb`,
          });
          await waitOneAnimationFrame();
        } else {
          offlineLogger.warn(
            'RENDER',
            `Instant-restore visual-ready wait timed out (${this.visualReadyTimeoutMs}ms) for ${arenaId}`,
          );
        }
        if (disposed) return;
        if (this.restoreProgressCleanup === cleanup) {
          this.restoreProgressCleanup = null;
          this.restoreProgressKey = null;
          this.restoreProgressUpdater = null;
        }
        disposed = true;
        this.emitLoadProgress(null);
      },
    );
  }

  isTestSlowdownEnabled(): boolean {
    return this.testSlowdownEnabled;
  }

  setTestSlowdownEnabled(enabled: boolean): void {
    this.testSlowdownEnabled = enabled;
  }

  /**
   * Resolves an asset relative path (`arenas/...`, `robots/...`) to a cached Blob URL,
   * custom imported zip Blob URL, or standalone `./assets/...` URL.
   */
  async resolveAssetUrl(relPath: string): Promise<string> {
    const clean = relPath.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');

    for (const [profileId, pkg] of this.customPackages.entries()) {
      const prefix = `robots/${profileId}/`;
      if (clean.startsWith(prefix)) {
        const sub = clean.slice(prefix.length);
        if (sub === 'model/robot.glb' && pkg.visualBlobUrl) return pkg.visualBlobUrl;
        if (sub === 'model/materials.json' && pkg.materialsBlobUrl) return pkg.materialsBlobUrl;
        if (sub === 'physics/robot.xml' && pkg.physicsBlobUrl) return pkg.physicsBlobUrl;
      }
    }

    try {
      const url = await this.assets.getObjectUrl(clean);
      if (url) return url;
    } catch {
      // Fall back to direct URL if manifest hasn't cached this path yet
    }
    return `./assets/${clean}`;
  }

  async bootstrap(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.isBootstrapping = true;

    // 0ms smooth non-blocking progress feedback for zero-splash cache-hit refreshes:
    // if a completed prior session exists and Frame 1 is not yet ready, show an immediate
    // bottom non-blocking progress pill while manifest verification + WebGPU init run.
    const earlyPersisted = loadPersistedSession();
    if (
      earlyPersisted?.hadCompletedInitialLoad &&
      this.activeVisualReadyKey !== makeVisualKey(earlyPersisted.arenaId, earlyPersisted.venueId)
    ) {
      this.startRestoreVisualProgress(earlyPersisted.arenaId, earlyPersisted.venueId);
    }

    const store = useAppStore.getState();

    // 1. Offline Logger + global error hooks
    await offlineLogger.init().catch(() => {});
    offlineLogger.setLevel(store.logLevel);
    offlineLogger.updateEnvironment({
      appVersion: '0.13.0',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      platform:
        typeof window !== 'undefined' && window.simmasterDesktop?.isElectron
          ? `electron-${window.simmasterDesktop.platform ?? 'desktop'}`
          : typeof navigator !== 'undefined'
            ? navigator.platform
            : 'web',
      isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
      renderBackend: store.activeRenderBackendId,
      gpuName: 'Detecting...',
      sessionMode: 'web-local',
      webrtcPath: 'idle',
      cachedBundlesCount: 0,
    });
    offlineLogger.installGlobalErrorHooks();
    offlineLogger.info('BOOT', 'SimMaster-Web runtime starting');

    // Subscribe to AssetManager progress notifications
    this.unsubscribeAssetProgress?.();
    this.unsubscribeAssetProgress = this.assets.onProgress((p) => this.emitLoadProgress(p));

    // 2. Restore lazy identity ONLY if player previously created one (NEVER prompt on startup!)
    const existingId = identityService.getIdentity();
    if (existingId) {
      store.setIdentity(existingId);
    }

    // 3. Sync relays & TURN defaults into store
    store.setRelays(this.relayPool.getRelays());
    store.setTurnConfig(this.turnResolver.getConfig());

    // 4. Audio setup
    audioManager.installUnlockHooks();
    audioManager.setAssetManager(this.assets);
    audioManager.setBgmVolume(store.audioConfig.bgmVolume);
    audioManager.setSfxVolume(store.audioConfig.sfxVolume);
    audioManager.setMuted(!store.audioConfig.enabled);

    // 5. Electron desktop bridge detection & GPU adapter list
    const desktop = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    if (desktop?.isElectron) {
      store.setCapabilities({
        ...DEFAULT_WEB_CAPABILITIES,
        ...store.capabilities,
        isElectronShell: true,
        hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
        isSecureContext: window.isSecureContext,
      });

      desktop
        .getGpuList?.()
        .then((gpuInfo) => {
          useAppStore.getState().setAvailableGpus(gpuInfo.adapters);
          if (gpuInfo.currentPreference || gpuInfo.selectedAdapterId) {
            useAppStore.getState().patchRenderQuality({
              gpuPreference: gpuInfo.currentPreference,
              selectedAdapterId: gpuInfo.selectedAdapterId,
            });
          }
        })
        .catch(() => {});

      desktop.onDeepLink?.((dl) => {
        offlineLogger.info('DESKTOP', `Deep link received: ${dl.url}`);
        if (dl.action === 'join' && dl.params.code) {
          useAppStore.getState().requestMultiplayerEntry();
          void this.handleJoinRoomByCode(dl.params.code);
        }
      });
    } else {
      store.setAvailableGpus([
        { id: 'pref:high-performance', name: '高性能 GPU（独显优先）', vendor: 'Browser', kind: 'discrete' },
        { id: 'pref:low-power', name: '节能 GPU（核显优先）', vendor: 'Browser', kind: 'integrated' },
      ]);
    }

    // 6. Subscribe to LocalEngineClient & Multiplayer state changes
    this.localEngine.subscribe((snap) => {
      const s = useAppStore.getState();
      if (snap.status === 'connected') {
        const mergedCaps: EngineCapabilities = {
          ...snap.capabilities,
          isElectronShell: Boolean(desktop?.isElectron) || snap.capabilities.isElectronShell,
          hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
          isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
        };
        s.applyEngineWelcome({
          protocolVersion: 1,
          engineVersion: snap.engineVersion ?? '0.13.0',
          enginePid: snap.enginePid ?? 0,
          osPlatform: snap.osPlatform ?? 'windows',
          capabilities: mergedCaps,
          lease: snap.lease,
          gpus: snap.gpus.length > 0 ? snap.gpus : s.availableGpus,
          lanWebServer: snap.lanWebServer ?? { enabled: false, port: 18088, urls: [], connectedClients: 0 },
          simRender: snap.simRender ?? {
            available: false,
            running: false,
            shmName: '',
            width: 0,
            height: 0,
            backendName: 'SimRender',
            activeGpu: '',
          },
          sensors: snap.sensors ?? s.sensorsStatus,
          mcuBoards: snap.mcuBoards,
        });
        offlineLogger.updateEnvironment({ sessionMode: 'local-engine' });
      } else if (snap.status === 'disconnected' && s.capabilities.localEngineConnected) {
        s.clearLocalEngineConnection();
        offlineLogger.updateEnvironment({ sessionMode: 'web-local' });
      }
    });

    this.localEngine.onStatePush((push) => {
      const s = useAppStore.getState();
      if (push.mcuBoards) s.setMcuBoards(push.mcuBoards);
      if (push.sensors) s.setSensorsStatus(push.sensors);
      if (push.lanWebServer) s.setLanWebServerStatus(push.lanWebServer);
      if (push.simRender) {
        s.setSimRenderStatus(push.simRender);
        if (push.simRender.running && push.simRender.shmName && desktop?.isElectron) {
          const w = push.simRender.width || 1280;
          const h = push.simRender.height || 720;
          const slotBytes = (w * 4 * h + 63) & ~63;
          void desktop.openSimRenderShm?.(push.simRender.shmName, w, h, slotBytes);
        }
      }
    });

    this.multiplayer.subscribe((mpSnap) => {
      const s = useAppStore.getState();
      s.setRooms(mpSnap.directory);
      s.setRoomMembers(mpSnap.members);
      s.setLobbyRules(mpSnap.rules);
      s.setHostMigration(mpSnap.hostMigration ?? null);
      if (mpSnap.roomId && mpSnap.status !== 'idle') {
        s.setCurrentRoom({
          roomId: mpSnap.roomId,
          roomCode: mpSnap.roomCode ?? '000000',
          roomName: mpSnap.roomName,
          hostName: mpSnap.members.find((m) => m.isOwner)?.displayName ?? 'Host',
          arenaId: mpSnap.arenaId,
          venueId: mpSnap.venueId,
          format: mpSnap.format,
          memberCount: mpSnap.members.length,
          maxMembers: mpSnap.format === '7V7' ? 14 : mpSnap.format === '3V3' ? 6 : 2,
          hasPassword: false,
          allowDirectControl: mpSnap.rules.allowDirectControl,
          source: mpSnap.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc-public',
          lastSeenMs: Date.now(),
        });
      } else if (mpSnap.status === 'idle') {
        s.setCurrentRoom(null);
      }
      offlineLogger.updateEnvironment({ webrtcPath: mpSnap.localConnectionPath });
    });

    this.multiplayer.onHostMigrationEvent((evt) => {
      const s = useAppStore.getState();
      if (evt.kind === 'degraded-partial-mesh' || evt.kind === 'owner-return-rejected') {
        s.pushToast('warning', evt.message, 6000);
      } else if (evt.kind === 'owner-return-completed') {
        s.pushToast('success', evt.message, 4500);
      } else if (evt.kind === 'host-migrated' || evt.kind === 'election-started') {
        s.pushToast('info', evt.message, 4500);
      }
      offlineLogger.info('NET', `HostMigration[${evt.kind}]: ${evt.message}`);
    });

    // 7. Wire complete AppCommandBus
    this.registerCommands();

    // 8. Zero-Splash Browser Refresh Restoration + Cold-Boot Default Arena Preload & Visual Ready Handshake
    try {
      const persisted = loadPersistedSession();
      const manifest = await this.assets.loadManifest(true).catch(() => null);
      if (manifest) {
        this.latestAppVersion = manifest.appVersion || '0.13.0';
        this.latestManifestHash = computeManifestHash(manifest);
      }
      const preCacheSummary = await this.assets.getCacheSummary().catch(() => null);
      const completedBundles = new Set(
        (preCacheSummary?.bundles ?? []).filter((b) => b.isComplete).map((b) => b.bundleId)
      );
      const requiredForRestore =
        manifest && persisted
          ? getRequiredBundleIdsForSession(manifest, persisted)
          : ['core'];
      const cachedReady = requiredForRestore.every((id) => completedBundles.has(id));

      const decision = manifest
        ? evaluateBootRestore(persisted, manifest, { cachedBundlesReady: cachedReady })
        : null;
      useAppStore.getState().setBootDecision(decision);

      if (decision?.mode === 'instant-restore' && decision.skipSplash) {
        const target = decision.targetState;
        const st = useAppStore.getState();
        st.setArenaId(target.arenaId);
        st.setVenueId(target.venueId);
        st.setSelectedProfileId(target.selectedProfileId);
        st.setSelectedTeam(target.selectedTeam);
        st.setSelectedRobotId(target.selectedRobotId);
        st.setControlSource(target.controlSource);
        st.setCameraMode(target.cameraMode);

        const targetKey = makeVisualKey(target.arenaId, target.venueId);
        const cachedCount = Math.max(1, preCacheSummary?.totalCachedFiles ?? 1);
        const totalCount = Math.max(cachedCount, manifest?.files.length ?? cachedCount);

        if (this.activeVisualReadyKey !== targetKey) {
          this.startRestoreVisualProgress(target.arenaId, target.venueId, {
            cachedFileCount: cachedCount,
            totalFileCount: totalCount,
          });
          this.restoreProgressUpdater?.({
            percent: 55,
            phaseLabel: `读取本地缓存赛场 · ${arenaDisplayLabel(target.arenaId)}`,
            currentFile: `arenas/${target.arenaId}/field.glb`,
            cachedFileCount: cachedCount,
            totalFileCount: totalCount,
          });
        }

        // Silently warm Stage 0 cache with zero blocking splash and release 3D viewport immediately
        await this.assets
          .loadStage0Core({ blocking: false, silent: true, skipEmitWhenFullyCached: true })
          .catch(() => {});
        this.resolveBootAssetsReady();

        if (this.activeVisualReadyKey !== targetKey) {
          this.restoreProgressUpdater?.({
            percent: 85,
            phaseLabel: `装配道具与 3D 场馆 · ${arenaDisplayLabel(target.arenaId)}`,
            currentFile: `arenas/${target.arenaId}/field.glb`,
          });
        }

        const restoredScreen = fromPersistedScreen(target.screen);
        if (restoredScreen === 'arena') {
          await this.handleStartSolo({
            arenaId: target.arenaId,
            venueId: target.venueId,
            profileId: target.selectedProfileId,
            robotId: target.selectedTeam === 'spectator' ? 0 : target.selectedRobotId,
            team: target.selectedTeam,
            controlSource: target.controlSource,
            silentRestore: true,
            initialCameraMode: target.cameraMode,
          });
        } else {
          st.setScreen(restoredScreen);
          this.emitArenaAssetsReady(target.arenaId, target.venueId);
        }
        offlineLogger.info(
          'BOOT',
          `Zero-splash refresh restored screen=${restoredScreen} arena=${target.arenaId}`
        );
      } else {
        this.stopRestoreVisualProgress(false);
        if (decision?.mode === 'full-reload-updated') {
          useAppStore
            .getState()
            .pushToast('info', '检测到版本或资源更新，正在为您重新同步最新资源包…', 4200);
        }

        const stInit = useAppStore.getState();
        const initialArenaId = stInit.arenaId;
        const initialVenueId = stInit.venueId;
        const arenaBundle = arenaIdToBundle(initialArenaId);
        const venueBundle = venueIdToBundle(initialVenueId);

        const startupRoots: string[] = [];
        if (manifest) {
          for (const b of Object.values(manifest.bundles)) {
            if (b.stage === 0) startupRoots.push(b.id);
          }
          if (startupRoots.length === 0 && manifest.bundles.core) {
            startupRoots.push('core');
          }
          if (manifest.bundles[arenaBundle]) {
            startupRoots.push(arenaBundle);
          }
          if (venueBundle && manifest.bundles[venueBundle]) {
            startupRoots.push(venueBundle);
          }
        }

        // Emit initial blocking Splash state immediately so cold boot / version reload shows live telemetry
        this.emitLoadProgress({
          phaseLabel: `预加载核心与 ${arenaDisplayLabel(initialArenaId)} 赛场`,
          bundleId: arenaBundle,
          currentFile: '',
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 0,
          speedBytesPerSec: 0,
          cachedFileCount: 0,
          totalFileCount: 0,
          updatedFileCount: 0,
          isBlocking: true,
          canCancel: false,
          error: null,
        });

        let loadResult: BundleLoadResult | null = null;
        if (startupRoots.length > 0) {
          loadResult = await this.assets.loadBundlesWithDeps(startupRoots, {
            blocking: true,
            forceManifestRefresh: false,
            primaryBundleId: arenaBundle,
            phaseLabel: `预加载核心与 ${arenaDisplayLabel(initialArenaId)} 赛场`,
            maxPercent: 95,
            clearOnComplete: false,
          });
        } else {
          loadResult = await this.assets
            .loadStage0Core({ blocking: true, maxPercent: 95, clearOnComplete: false })
            .catch(() => null);
        }

        // Transition Splash smoothly into 96%..100% 3D scene assembly & wait for first rendered frame
        const displayTotalBytes =
          loadResult && loadResult.downloadedBytes > 0
            ? loadResult.downloadedBytes
            : loadResult?.cachedBytes ?? 0;
        const readyFiles =
          (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
        const totalFiles = loadResult?.totalFileCount ?? readyFiles;
        const updatedFiles = loadResult?.updatedFileCount ?? 0;

        let assemblyPct = 96;
        const emitAssembly = (pct: number) => {
          this.emitLoadProgress({
            phaseLabel: '正在装配 3D 赛场...',
            bundleId: arenaBundle,
            currentFile: `arenas/${initialArenaId}/field.glb`,
            downloadedBytes: displayTotalBytes,
            totalBytes: displayTotalBytes,
            percent: pct,
            speedBytesPerSec: 0,
            cachedFileCount: readyFiles,
            totalFileCount: totalFiles,
            updatedFileCount: updatedFiles,
            isBlocking: true,
            canCancel: false,
            error: null,
          });
        };

        emitAssembly(assemblyPct);
        // Unblock ArenaViewport so it loads cached GLB blobs and renders Frame 1
        this.resolveBootAssetsReady();
        this.emitArenaAssetsReady(initialArenaId, initialVenueId);

        const ticker = setInterval(() => {
          if (assemblyPct < 99) {
            assemblyPct += 1;
            emitAssembly(assemblyPct);
          }
        }, 350);

        try {
          const visualReady = await this.waitForArenaVisualReady(
            initialArenaId,
            initialVenueId,
            this.visualReadyTimeoutMs,
          );
          if (!visualReady) {
            offlineLogger.warn(
              'RENDER',
              `Splash visual-ready wait timed out (${this.visualReadyTimeoutMs}ms) for ${initialArenaId}, proceeding to menu`
            );
          }
        } finally {
          clearInterval(ticker);
        }

        emitAssembly(100);
        await waitOneAnimationFrame();
      }

      const cacheSummary = await this.assets.getCacheSummary();
      useAppStore.getState().setAssetCacheSummary(cacheSummary);
      offlineLogger.updateEnvironment({
        cachedBundlesCount: cacheSummary.bundles.filter((b) => b.isComplete).length,
      });
      offlineLogger.info(
        'ASSETS',
        `Startup bundles ready (${cacheSummary.totalCachedFiles} cached files)`
      );
    } catch (err) {
      offlineLogger.warn('ASSETS', `Startup preload fallback: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.resolveBootAssetsReady();
      this.isBootstrapping = false;
      if (!this.restoreProgressCleanup) {
        this.emitLoadProgress(null);
      }
      this.enableSessionPersistence();
    }

    // 9. Refresh log stats & quiet background probe local engine (never floods online console!)
    void this.refreshLogStats();
    void this.localEngine.probeAndConnect({ mode: 'auto-silent' }).catch(() => {});

    // 10. Expose read-only diagnostic hook for automated E2E & visual parity verification
    if (this.registerGlobalDiag && typeof window !== 'undefined') {
      window.__SIMMASTER_DIAG__ = {
        getState: () => {
          const s = useAppStore.getState();
          return {
            screen: s.screen,
            arenaId: s.arenaId,
            venueId: s.venueId,
            cameraMode: s.cameraMode,
            bootDecision: s.bootDecision?.mode ?? null,
            selectedProfileId: s.selectedProfileId,
            selectedRobotId: s.selectedRobotId,
            activeRenderBackendId: s.activeRenderBackendId,
            renderStats: s.renderStats,
            perfStats: s.perfStats,
            capabilities: s.capabilities,
            identity: s.identity
              ? { publicPlayerId: s.identity.publicPlayerId, displayName: s.identity.displayName }
              : null,
            previewAimbotCamera: s.renderQuality.previewAimbotCamera,
            openOverlays: s.openOverlays,
            matchStage: s.matchSnapshot?.stage ?? null,
            localRobotHp: s.matchSnapshot?.robots.find((r) => r.robotId === s.selectedRobotId)?.hp ?? null,
            autoAimTelemetry: this.session.getAutoAimTelemetry(),
          };
        },
        enterArena: async (arenaId: string, profileId = 'wheel_leg', robotId = 3) => {
          await this.handleStartSolo({
            arenaId: arenaId as ArenaId,
            venueId: arenaId === 'rmuc2027_7v7' ? 'default_studio' : 'none',
            profileId,
            robotId,
            team: robotId <= 0 ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
            controlSource: 'direct',
          });
        },
        setCameraMode: (mode: number) => {
          const clamped = Math.max(1, Math.min(5, Math.round(mode))) as CameraMode;
          this.session.setCameraMode(clamped);
          useAppStore.getState().setCameraMode(clamped);
        },
        openOverlay: (id: string) => {
          useAppStore.getState().openOverlay(id as never);
        },
        closeOverlay: (id: string) => {
          useAppStore.getState().closeOverlay(id as never);
        },
        setScreen: (screen: string) => {
          useAppStore.getState().setScreen(screen as never);
        },
        toggleAimbotPreview: (enabled?: boolean) => {
          const cur = useAppStore.getState().renderQuality.previewAimbotCamera;
          useAppStore.getState().patchRenderQuality({
            previewAimbotCamera: enabled !== undefined ? enabled : !cur,
          });
        },
        switchRenderBackend: async (id: string) => {
          await this.handleSwitchRenderBackend(id as RenderBackendId);
        },
        exportLogsPreview: async () => {
          const engineLogs = this.localEngine.isConnected()
            ? await this.localEngine.requestLogsBundle().catch(() => undefined)
            : undefined;
          const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload: false });
          return { sizeBytes: res.zipBytes.byteLength, files: res.includedFiles };
        },
        getAssetCacheSummary: () => this.assets.getCacheSummary(),
        triggerTestSlowdown: (enabled: boolean) => {
          this.setTestSlowdownEnabled(enabled);
        },
        verifyIdentityRoundTrip: async (name: string) => {
          const created = await identityService.createIdentity(name);
          const imported = await identityService.importIdentityCode(created.identityCode);
          useAppStore.getState().setIdentity(imported);
          return {
            publicPlayerId: created.publicPlayerId,
            importedId: imported.publicPlayerId,
            matched: created.publicPlayerId === imported.publicPlayerId,
          };
        },
      };
    }
  }

  private enableSessionPersistence(): void {
    this.persistenceReady = true;
    const persistNow = () => {
      if (!this.persistenceReady) return;
      const s = useAppStore.getState();
      savePersistedSession({
        schemaVersion: 2,
        appVersion: this.latestAppVersion,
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
        roomCode: s.currentRoom?.roomCode,
        roomName: s.currentRoom?.roomName,
        wasRoomOwner: Boolean(
          (s.hostMigration?.actingHostPublicId &&
            s.identity?.publicPlayerId &&
            s.hostMigration.actingHostPublicId === s.identity.publicPlayerId) ||
            s.roomMembers.some((m) => m.isOwner)
        ),
        hadCompletedInitialLoad: true,
      });
    };
    persistNow();
    if (!this.unsubscribePersist) {
      let lastKey = '';
      this.unsubscribePersist = useAppStore.subscribe((s) => {
        const key = `${s.screen}|${s.arenaId}|${s.venueId}|${s.selectedProfileId}|${s.selectedTeam}|${s.selectedRobotId}|${s.controlSource}|${s.cameraMode}|${s.currentRoom?.roomCode ?? ''}`;
        if (key !== lastKey) {
          lastKey = key;
          persistNow();
        }
      });
    }
  }

  /**
   * Coordinated mid-session arena/venue switch:
   * - Downloads any uncached arena/venue bundles via non-blocking `AssetLoadingOverlay`
   *   (showing real MB / speed / current file / percent / cancel).
   * - After download (or immediately on 100% cache hit), mounts the 3D scene in `ArenaViewport`
   *   and transitions smoothly to `"正在装配 3D 赛场..."` only if 3D GLB parsing/mounting exceeds
   *   `assemblyOverlayDelayMs` (150ms) until the first frame of the new arena is rendered.
   * - If 100% cached AND GLB is already in RAM cache (<150ms), switches instantaneously with zero flicker!
   */
  async switchArenaPreview(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    if (this.isBootstrapping || this.arenaEntryInFlight) return;

    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.activeVisualReadyKey === targetKey) {
      return;
    }
    if (this.activeSwitchPromise && this.activeSwitchKey === targetKey) {
      return this.activeSwitchPromise;
    }

    // Cancel any previous in-flight arena switch so rapid clicks jump straight to the latest target
    this.stopRestoreVisualProgress(false);
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.activeSwitchKey = null;
    this.activeSwitchPromise = null;

    const seq = ++this.activeSwitchSeq;
    const prevVisual = parseVisualKey(this.activeVisualReadyKey);
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;
    this.activeSwitchKey = targetKey;

    const runSwitch = async () => {
      let assemblyTimer: ReturnType<typeof setTimeout> | null = null;
      let assemblyTicker: ReturnType<typeof setInterval> | null = null;
      try {
        const arenaBundle = arenaIdToBundle(arenaId);
        const venueBundle = venueIdToBundle(venueId);
        const manifest = this.assets.getManifest();
        const roots: string[] = [];
        if (!manifest || manifest.bundles[arenaBundle]) {
          roots.push(arenaBundle);
        }
        if (venueBundle && (!manifest || manifest.bundles[venueBundle])) {
          roots.push(venueBundle);
        }

        let loadResult: BundleLoadResult | null = null;
        if (roots.length > 0) {
          loadResult = await this.assets.loadBundlesWithDeps(roots, {
            blocking: false,
            forceManifestRefresh: false,
            signal: abortCtrl.signal,
            primaryBundleId: arenaBundle,
            phaseLabel: `切换赛场 · ${arenaDisplayLabel(arenaId)}`,
            maxPercent: 95,
            clearOnComplete: false,
            skipEmitWhenFullyCached: true,
          });
        }

        if (seq !== this.activeSwitchSeq) return;

        if (loadResult?.cancelled) {
          if (prevVisual) {
            const st = useAppStore.getState();
            if (st.screen !== 'arena' && st.arenaId === arenaId && st.venueId === venueId) {
              st.setArenaId(prevVisual.arenaId);
              st.setVenueId(prevVisual.venueId);
            }
          }
          this.emitLoadProgress(null);
          return;
        }

        const hadDownload = Boolean(loadResult && loadResult.downloadedFileCount > 0);
        const readyFiles =
          (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
        const totalFiles = loadResult?.totalFileCount ?? readyFiles;
        const updatedFiles = loadResult?.updatedFileCount ?? 0;
        const displayBytes =
          hadDownload && loadResult ? loadResult.downloadedBytes : 0;

        let assemblyPct = 96;
        const emitAssembly = (pct: number) => {
          if (seq !== this.activeSwitchSeq) return;
          this.emitLoadProgress({
            phaseLabel: '正在装配 3D 赛场...',
            bundleId: arenaBundle,
            currentFile: `arenas/${arenaId}/field.glb`,
            downloadedBytes: displayBytes,
            totalBytes: displayBytes,
            percent: pct,
            speedBytesPerSec: 0,
            cachedFileCount: readyFiles,
            totalFileCount: totalFiles,
            updatedFileCount: updatedFiles,
            isBlocking: false,
            canCancel: false,
            error: null,
          });
        };

        // Start 150ms delay before transitioning/showing "正在装配 3D 赛场..."
        // (instant <150ms cached GLB switches never flash a popup!)
        assemblyTimer = setTimeout(() => {
          if (seq !== this.activeSwitchSeq) return;
          emitAssembly(assemblyPct);
          assemblyTicker = setInterval(() => {
            if (seq !== this.activeSwitchSeq) return;
            if (assemblyPct < 99) {
              assemblyPct += 1;
              emitAssembly(assemblyPct);
            }
          }, 300);
        }, this.assemblyOverlayDelayMs);

        // Notify ArenaViewport to mount the cached GLB and render Frame 1
        this.emitArenaAssetsReady(arenaId, venueId);
        await this.waitForArenaVisualReady(arenaId, venueId, this.visualReadyTimeoutMs);

        if (seq !== this.activeSwitchSeq) return;

        const cacheSummary = await this.assets.getCacheSummary().catch(() => null);
        if (cacheSummary) {
          useAppStore.getState().setAssetCacheSummary(cacheSummary);
        }
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError') {
          offlineLogger.warn(
            'ASSETS',
            `Arena switch failed (${arenaId}): ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } finally {
        if (assemblyTimer) clearTimeout(assemblyTimer);
        if (assemblyTicker) clearInterval(assemblyTicker);
        if (this.activeAbortController === abortCtrl) {
          this.activeAbortController = null;
        }
        if (seq === this.activeSwitchSeq) {
          this.activeSwitchKey = null;
          this.activeSwitchPromise = null;
          this.emitLoadProgress(null);
        }
      }
    };

    this.activeSwitchPromise = runSwitch();
    return this.activeSwitchPromise;
  }

  async preloadArenaForMenuBackground(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    await this.switchArenaPreview(arenaId, venueId);
  }

  private async refreshLogStats(): Promise<void> {
    try {
      const stats = await offlineLogger.getStats();
      useAppStore.getState().setLogStats(stats);
    } catch {
      // ignore
    }
  }

  private registerCommands(): void {
    const store = useAppStore.getState();
    store.registerCommands({
      wakeupLocalEngine: async () => {
        offlineLogger.info('ENGINE', 'Attempting local engine probe / simmaster:// wakeup');
        const welcome = await this.localEngine.probeAndConnect({ mode: 'manual-full' });
        if (welcome) {
          useAppStore.getState().pushToast('success', `已连接本地引擎 SimMaster.Engine v${welcome.engineVersion}`);
          return;
        }
        this.localEngine.launchDesktopEngine(window.location.href);
        useAppStore
          .getState()
          .pushToast('info', '正在尝试启动桌面端；若尚未安装，请下载并运行 SimMaster 桌面版。');
      },

      openDesktopDownload: () => {
        useAppStore
          .getState()
          .pushToast('info', '请启动或下载安装 SimMaster 桌面版，以启用本地硬件加速与真机固件仿真。');
      },

      requestControlTakeover: async () => {
        try {
          await this.localEngine.requestTakeover('User requested seamless takeover');
          useAppStore.getState().pushToast('success', '已无缝接管本地引擎操作权（单片机/WSL/联机不断开）');
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `接管失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      switchRenderBackend: (backendId) => this.handleSwitchRenderBackend(backendId),

      applyRenderQuality: (quality) => {
        this.session.setRenderQuality(quality);
        const desktop = window.simmasterDesktop;
        if (desktop?.isElectron && quality.gpuPreference !== 'auto') {
          offlineLogger.info('GPU', `GPU preference updated to ${quality.gpuPreference}`);
        }
      },

      previewArena: (arenaId, venueId) => this.switchArenaPreview(arenaId, venueId),

      startSoloSession: (params) => this.handleStartSolo(params),

      leaveToMenu: async () => {
        useAppStore.getState().setScreen('menu');
        audioManager.stopBgm();
      },

      importRobotZip: async (file) => {
        try {
          const result = await loadRobotZipPackage(file);
          if (!result.valid || !result.package) {
            const firstErr = result.errors[0]?.message ?? '无效的战车压缩包结构';
            useAppStore.getState().pushToast('error', `战车包校验失败: ${firstErr}`);
            offlineLogger.error('ROBOT', `Robot zip validation failed: ${firstErr}`);
            return;
          }
          const pkg = result.package;
          this.customPackages.set(pkg.profileId, pkg);
          this.session.registerCustomRobotPackage(pkg);
          const entry: RobotCatalogEntry = {
            profileId: pkg.profileId,
            displayNameKey: pkg.manifest.displayNameKey || pkg.profileId,
            displayNameOverride: `${pkg.profileId} (自定义导入)`,
            chassisSummaryKey: pkg.manifest.chassisSummaryKey || 'Custom Robot Package',
            chassisSummaryOverride: `Custom ZIP · ${pkg.manifest.capabilitySlots.join(', ')}`,
            roles: pkg.manifest.roles,
            capabilitySlots: pkg.manifest.capabilitySlots,
            canStrafe: Boolean(pkg.manifest.kinematics?.canStrafe),
            canJump: Boolean(pkg.manifest.kinematics?.canJump),
            hasFold: Boolean(pkg.manifest.kinematics?.fold),
            hasLegs: Boolean(
              pkg.manifest.transmissions && Object.keys(pkg.manifest.transmissions).length > 0
            ),
            isCustomImported: true,
            boardCount: pkg.ecuJson ? 2 : 1,
          };
          useAppStore.getState().registerCustomRobot(entry);
          useAppStore.getState().setSelectedProfileId(pkg.profileId);
          useAppStore.getState().pushToast('success', `已导入战车包：${pkg.profileId}`);
          offlineLogger.info('ROBOT', `Imported custom robot package: ${pkg.profileId}`);
          return entry;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          useAppStore.getState().pushToast('error', `战车包校验失败: ${msg}`);
          offlineLogger.error('ROBOT', `Robot zip import failed: ${msg}`);
        }
      },

      // Multiplayer
      refreshRooms: async () => {
        await this.multiplayer.startLobbyDiscovery();
      },

      createRoom: async (params) => {
        try {
          const snap = await this.multiplayer.hostRoom({
            roomName: params.roomName,
            arenaId: params.arenaId,
            venueId: params.venueId,
            format: formatForArena(params.arenaId),
            password: params.password,
            rules: params.rules,
          });
          useAppStore.getState().setArenaId(params.arenaId);
          useAppStore.getState().setVenueId(params.venueId);
          useAppStore.getState().setScreen('room');
          void this.switchArenaPreview(params.arenaId, params.venueId);
          useAppStore.getState().pushToast('success', `已创建房间 [${snap.roomCode}] ${snap.roomName}`);
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `创建房间失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      joinRoom: async (entry, password) => {
        try {
          const snap = await this.multiplayer.joinDirectoryRoom(entry, { password });
          useAppStore.getState().setArenaId(snap.arenaId);
          useAppStore.getState().setVenueId(snap.venueId);
          useAppStore.getState().setScreen('room');
          void this.switchArenaPreview(snap.arenaId, snap.venueId);
          if (!snap.seatEligibility.canJoinCombatSeat && snap.seatEligibility.guidanceMessage) {
            useAppStore.getState().pushToast('warning', snap.seatEligibility.guidanceMessage);
          }
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `加入房间失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      joinRoomByCode: (roomCode, password) => this.handleJoinRoomByCode(roomCode, password),

      importRoomShareCode: (shareCode) => this.handleJoinRoomByCode(shareCode),

      copyRoomShareCode: async () => {
        const mp = this.multiplayer.getSnapshot();
        const code = mp.shareCode ?? mp.roomCode ?? '';
        if (code && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(code).catch(() => {});
        }
        return code;
      },

      leaveRoom: async () => {
        await this.multiplayer.leaveRoom();
        useAppStore.getState().setCurrentRoom(null);
        useAppStore.getState().setScreen('lobby');
      },

      updateLobbyRules: async (rules) => {
        const elig = this.multiplayer.applyLobbyRules(rules);
        if (!elig.canJoinCombatSeat && elig.guidanceMessage) {
          useAppStore.getState().pushToast('warning', elig.guidanceMessage);
        }
      },

      startMatch: async () => {
        const s = useAppStore.getState();
        await this.handleStartSolo({
          arenaId: s.arenaId,
          venueId: s.venueId,
          profileId: s.selectedProfileId,
          robotId: s.selectedRobotId || 3,
          team: s.selectedTeam,
          controlSource: s.controlSource,
        });
      },

      probeRelay: async (relayId, url) => {
        const existing = useAppStore.getState().relays.find((r) => r.id === relayId);
        const res = await probeRelay(
          existing ?? { id: relayId, kind: url.includes('mqtt') ? 'mqtt' : 'nostr', url, enabled: true, latencyMs: null, status: 'checking' }
        );
        useAppStore.getState().updateRelayProbe(relayId, res.status, res.latencyMs);
        return { ok: res.status === 'online', latencyMs: res.latencyMs };
      },

      saveRelays: (relays) => {
        saveRelayPool(relays);
      },

      saveTurnConfig: (cfg) => {
        this.turnResolver.setConfig(cfg);
      },

      toggleLanWebServer: async (enabled) => {
        try {
          const status = await this.localEngine.toggleLanWebServer(enabled);
          useAppStore.getState().setLanWebServerStatus(status);
          useAppStore
            .getState()
            .pushToast('success', enabled ? `局域网网页共享已开启（端口 ${status.port}）` : '局域网网页共享已关闭');
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `局域网服务切换失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      // Identity (lazy)
      createIdentity: async (displayName) => {
        const rec = await identityService.createIdentity(displayName);
        useAppStore.getState().setIdentity(rec);
        offlineLogger.info('IDENTITY', `Created identity ${rec.publicPlayerId} (${rec.algorithm})`);
        return rec;
      },

      importIdentity: async (identityCode, displayNameOverride) => {
        const rec = await identityService.importIdentityCode(identityCode, displayNameOverride);
        useAppStore.getState().setIdentity(rec);
        offlineLogger.info('IDENTITY', `Imported identity ${rec.publicPlayerId}`);
        return rec;
      },

      renameIdentity: async (displayName) => {
        const current = identityService.getIdentity();
        if (!current) return;
        const rec = await identityService.importIdentityCode(current.identityCode, displayName);
        useAppStore.getState().setIdentity(rec);
        return rec;
      },

      // MCU & Sensors
      toggleMcuGdb: async (boardId, enabled) => {
        await this.localEngine.sendRequest('mcu.openOcdToggle', { boardId, enabled }).catch(() => {});
      },

      restartMcuBoard: async (boardId) => {
        await this.localEngine.sendRequest('mcu.resetBoard', { boardId }).catch(() => {});
      },

      updateSensorsConfig: async (patch) => {
        if (this.localEngine.isConnected()) {
          await this.localEngine.sendRequest('sensors.configure', patch).catch(() => {});
        }
      },

      updateRobotParams: async (patch) => {
        this.session.setRobotParameters({
          projectileMuzzleSpeedMps: patch.muzzleSpeedMps,
        });
      },

      onVt13Input: (vt) => {
        if (this.localEngine.isConnected()) {
          void this.localEngine.sendRequest('mcu.vt13', vt).catch(() => {});
        }
      },

      // Cache, Logs, Audio
      refreshAssetManifest: async () => {
        await this.assets.loadManifest(true);
        const summary = await this.assets.getCacheSummary();
        useAppStore.getState().setAssetCacheSummary(summary);
        useAppStore.getState().pushToast('success', '已刷新资产清单哈希');
      },

      clearAssetCache: async () => {
        await this.assets.clearCache();
        const summary = await this.assets.getCacheSummary();
        useAppStore.getState().setAssetCacheSummary(summary);
        useAppStore.getState().pushToast('info', '已清空本地资产缓存');
      },

      setLogLevel: (level) => {
        offlineLogger.setLevel(level);
        void this.refreshLogStats();
      },

      exportDiagnosticLogsZip: async () => {
        try {
          const engineLogs = this.localEngine.isConnected()
            ? await this.localEngine.requestLogsBundle().catch(() => undefined)
            : undefined;
          const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload: true });
          await this.refreshLogStats();
          useAppStore
            .getState()
            .pushToast(
              'success',
              `已导出诊断包 ${res.fileName}（含 ${res.includedFiles.join(', ')}）`
            );
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `日志导出失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      syncAudioConfig: (cfg) => {
        audioManager.setBgmVolume(cfg.bgmVolume);
        audioManager.setSfxVolume(cfg.sfxVolume);
        audioManager.setMuted(!cfg.enabled);
      },

      selectCameraMode: (mode) => {
        this.session.setCameraMode(mode);
        useAppStore.getState().setCameraMode(mode);
      },

      applyRefereeCommand: (action, targetId, value) => {
        this.session.applyRefereeCommand(action, targetId, value);
        useAppStore.getState().setMatchSnapshot(this.session.getLatestMatchSnapshot());
      },

      applyPropOverride: (patch) => {
        this.session.applyPropOverride(patch);
      },

      locatePropCamera: (prop, team) => {
        this.session.setCameraMode(5);
        useAppStore.getState().setCameraMode(5);
        useAppStore.getState().pushToast('info', `已切换至自由视角定位 ${team === 'red' ? '红方' : '蓝方'} ${prop}`);
      },

      launchDartTest: (team, target) => {
        const opponent = team === 'red' ? 'blue' : 'red';
        if (target === 'outpost') {
          this.session.getRefereeEngine().applyOutpostDamage(opponent, 250);
        } else {
          this.session.getRefereeEngine().applyBaseDamage(opponent, 250);
        }
        useAppStore.getState().setMatchSnapshot(this.session.getLatestMatchSnapshot());
        useAppStore.getState().pushToast('info', `已发射测试飞镖 -> ${opponent === 'red' ? '红方' : '蓝方'} ${target}`);
      },

      editScoreboardField: (field, team, value) => {
        if (field === 'outpost-hp') {
          this.session.applyPropOverride(
            team === 'blue' ? { blueOutpostHp: value } : { redOutpostHp: value }
          );
        } else if (field === 'base-hp') {
          this.session.applyPropOverride(
            team === 'blue' ? { blueBaseHp: value } : { redBaseHp: value }
          );
        } else {
          this.session.applyRefereeCommand(`edit-${field}`, team === 'blue' ? 100 : 0, value);
        }
        useAppStore.getState().setMatchSnapshot(this.session.getLatestMatchSnapshot());
      },

      switchPlayerRobot: async (cfg) => {
        const s = useAppStore.getState();
        const isSpec = cfg.team === 'spectator' || cfg.robotId <= 0;
        s.setSelectedTeam(cfg.team);
        s.setSelectedRobotId(isSpec ? 0 : cfg.robotId);
        s.setSelectedProfileId(cfg.profileId);
        s.setControlSource(cfg.controlSource);
        await this.handleStartSolo({
          arenaId: s.arenaId,
          venueId: s.venueId,
          profileId: cfg.profileId,
          robotId: isSpec ? 0 : cfg.robotId,
          team: cfg.team,
          controlSource: cfg.controlSource,
          silentRestore: true,
        });
      },
    });
  }

  private async handleJoinRoomByCode(roomCode: string, password?: string): Promise<void> {
    try {
      const snap = await this.multiplayer.joinRoomByCode(roomCode, { password });
      useAppStore.getState().setArenaId(snap.arenaId);
      useAppStore.getState().setVenueId(snap.venueId);
      useAppStore.getState().setScreen('room');
      void this.switchArenaPreview(snap.arenaId, snap.venueId);
    } catch (err) {
      useAppStore
        .getState()
        .pushToast('error', `加入房间失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleSwitchRenderBackend(backendId: RenderBackendId): Promise<void> {
    const store = useAppStore.getState();
    if (backendId === 'simrender-shm') {
      if (!store.capabilities.canUseNativeSimRender) {
        store.pushToast('warning', 'SimRender 本地热切需要桌面端并连接本地引擎');
        return;
      }
      try {
        const res = await this.localEngine.configureSimRender({
          enabled: true,
          width: Math.max(640, window.innerWidth),
          height: Math.max(360, window.innerHeight),
          adapterId: store.renderQuality.selectedAdapterId,
          quality: store.renderQuality,
        });
        store.setSimRenderStatus(res);
        if (res.shmName && window.simmasterDesktop?.isElectron) {
          const slotBytes = (res.width * 4 * res.height + 63) & ~63;
          await window.simmasterDesktop.openSimRenderShm?.(res.shmName, res.width, res.height, slotBytes);
        }
      } catch (err) {
        store.pushToast('error', `SimRender 启动失败: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else if (store.activeRenderBackendId === 'simrender-shm') {
      if (window.simmasterDesktop?.isElectron) {
        await window.simmasterDesktop.closeSimRenderShm?.().catch(() => {});
      }
      if (this.localEngine.isConnected()) {
        await this.localEngine
          .configureSimRender({ enabled: false, width: 1280, height: 720 })
          .catch(() => {});
      }
    }

    const resolved = defaultRenderBackendRegistry.selectBestBackend(backendId, store.capabilities);
    store.setActiveRenderBackendId(resolved);
    offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
  }

  async handleStartSolo(params: {
    arenaId: ArenaId;
    venueId: VenueId;
    profileId: string;
    robotId: number;
    team: 'red' | 'blue' | 'spectator';
    controlSource: 'direct' | 'mcu';
    silentRestore?: boolean;
    initialCameraMode?: CameraMode;
  }): Promise<void> {
    if (!params.silentRestore) {
      this.stopRestoreVisualProgress(false);
    }
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.activeSwitchKey = null;
    this.activeSwitchPromise = null;
    this.arenaEntryInFlight = true;

    const seq = ++this.activeSwitchSeq;
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;
    let assemblyTimer: ReturnType<typeof setTimeout> | null = null;
    let assemblyTicker: ReturnType<typeof setInterval> | null = null;

    const store = useAppStore.getState();
    store.setArenaId(params.arenaId);
    store.setVenueId(params.venueId);
    store.setSelectedProfileId(params.profileId);
    store.setSelectedTeam(params.team);
    store.setSelectedRobotId(params.robotId);
    store.setControlSource(params.controlSource);

    try {
      const arenaBundle = arenaIdToBundle(params.arenaId);
      const venueBundle = venueIdToBundle(params.venueId);
      const robotBundle = profileIdToBundle(params.profileId);
      const manifest = this.assets.getManifest();
      const roots: string[] = [];
      if (!manifest || manifest.bundles[arenaBundle]) roots.push(arenaBundle);
      if (venueBundle && (!manifest || manifest.bundles[venueBundle])) roots.push(venueBundle);
      if (robotBundle && (!manifest || manifest.bundles[robotBundle])) roots.push(robotBundle);

      let loadResult: BundleLoadResult | null = null;
      if (roots.length > 0) {
        loadResult = await this.assets.loadBundlesWithDeps(roots, {
          blocking: false,
          forceManifestRefresh: false,
          signal: abortCtrl.signal,
          primaryBundleId: robotBundle ?? arenaBundle,
          phaseLabel: `加载赛场与战车 · ${arenaDisplayLabel(params.arenaId)}`,
          maxPercent: 95,
          clearOnComplete: false,
          skipEmitWhenFullyCached: true,
        });
      }

      if (loadResult?.cancelled) {
        offlineLogger.info('ASSETS', 'Arena entry cancelled by user');
        return;
      }

      const hadDownload = Boolean(loadResult && loadResult.downloadedFileCount > 0);
      const readyFiles =
        (loadResult?.cachedFileCount ?? 0) + (loadResult?.downloadedFileCount ?? 0);
      const totalFiles = loadResult?.totalFileCount ?? readyFiles;
      const updatedFiles = loadResult?.updatedFileCount ?? 0;
      const displayBytes = hadDownload && loadResult ? loadResult.downloadedBytes : 0;

      if (!params.silentRestore) {
        let assemblyPct = 96;
        const emitAssembly = (pct: number) => {
          if (seq !== this.activeSwitchSeq) return;
          this.emitLoadProgress({
            phaseLabel: '正在装配 3D 赛场...',
            bundleId: arenaBundle,
            currentFile: `arenas/${params.arenaId}/field.glb`,
            downloadedBytes: displayBytes,
            totalBytes: displayBytes,
            percent: pct,
            speedBytesPerSec: 0,
            cachedFileCount: readyFiles,
            totalFileCount: totalFiles,
            updatedFileCount: updatedFiles,
            isBlocking: false,
            canCancel: false,
            error: null,
          });
        };

        assemblyTimer = setTimeout(() => {
          if (seq !== this.activeSwitchSeq) return;
          emitAssembly(assemblyPct);
          assemblyTicker = setInterval(() => {
            if (seq !== this.activeSwitchSeq) return;
            if (assemblyPct < 99) {
              assemblyPct += 1;
              emitAssembly(assemblyPct);
            }
          }, 300);
        }, this.assemblyOverlayDelayMs);
      }

      const targetKey = makeVisualKey(params.arenaId, params.venueId);
      const needsArenaVisualWait =
        !params.silentRestore &&
        this.arenaAssetsReadyListeners.size > 0 &&
        this.activeVisualReadyKey !== targetKey;
      if (this.activeVisualReadyKey !== targetKey) {
        this.emitArenaAssetsReady(params.arenaId, params.venueId);
      }

      const cacheSummary = await this.assets.getCacheSummary().catch(() => null);
      if (cacheSummary) {
        useAppStore.getState().setAssetCacheSummary(cacheSummary);
      }

      const effectiveRobotId = params.team === 'spectator' ? 0 : params.robotId;
      await this.session.startArena(params.arenaId, params.venueId, params.profileId, effectiveRobotId);
      if (needsArenaVisualWait) {
        await this.waitForArenaVisualReady(params.arenaId, params.venueId, this.visualReadyTimeoutMs);
      }

      const nextCamMode: CameraMode =
        params.initialCameraMode ?? (effectiveRobotId > 0 ? 1 : 3);
      this.session.setCameraMode(nextCamMode);
      useAppStore.getState().setCameraMode(nextCamMode);
      this.session.setRenderQuality(useAppStore.getState().renderQuality);
      useAppStore.getState().setMatchSnapshot(this.session.getLatestMatchSnapshot());
      useAppStore.getState().setPerfStats(this.session.getPerformanceStats());
      useAppStore.getState().setScreen('arena');

      offlineLogger.info(
        'ARENA',
        `Entered arena=${params.arenaId} venue=${params.venueId} robot=${params.profileId}#${effectiveRobotId} cam=${nextCamMode}`
      );

      // Stage 3 silent background audio prefetch once in arena
      void this.assets.prefetchStage3Audio();
      void audioManager.playBgm(params.arenaId === 'lab_flat' ? 'robot_heart' : 'match_loop');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        offlineLogger.info('ASSETS', 'Arena switch cancelled by user');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.error('ARENA', `Failed to enter arena: ${msg}`);
        useAppStore.getState().pushToast('error', `进入赛场失败: ${msg}`);
      }
    } finally {
      if (assemblyTimer) clearTimeout(assemblyTimer);
      if (assemblyTicker) clearInterval(assemblyTicker);
      if (this.activeAbortController === abortCtrl) {
        this.activeAbortController = null;
      }
      if (seq === this.activeSwitchSeq) {
        this.arenaEntryInFlight = false;
        if (!params.silentRestore || !this.restoreProgressCleanup) {
          this.emitLoadProgress(null);
        }
      }
    }
  }
}

export const simMasterRuntime = new SimMasterRuntime();
