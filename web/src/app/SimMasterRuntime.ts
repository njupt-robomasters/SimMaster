import { assetManager, type AssetManager } from '@/assets';
import { audioManager } from '@/audio';
import { isValidVenueId, type ArenaId, type AssetLoadProgress, type CameraMode, type VenueId } from '@/contracts';
import { resolveLanguagePreference } from '@/i18n';
import { identityService } from '@/identity';
import {
  APP_VERSION, LocalEngineClient, MultiplayerSessionBridge, RelayPool,
  UnifiedMultiplayerManager, type NetworkProvider,
} from '@/net';
import { WebLocalSession, type PhysicsErrorInfo } from '@/sim';
import { useAppStore } from '@/store';
import { platformShellAdapter, type PlatformShellAdapter } from './PlatformShellAdapter';
import { fromPersistedScreen, loadFreshPersistedSession } from './SessionPersistence';
import { readUserPreferences, resolveHydratedDirectParams } from './UserPreferencesStore';
import {
  makeVisualKey, resolveAssetObjectUrl, resolveImportedModelBuffer, revokeCachedManifestBlobUrl,
  type ImportedRobotBody, type RestoreProgressPatch,
} from './runtime/bundleCatalogResolver';
import { bindDiagnosticSources } from './runtime/DiagnosticSources';
import { LocalEngineBridge } from './runtime/LocalEngineBridge';
import { EngineAssetBinding } from './runtime/EngineAssetBinding';
import { isRoomEntryPending } from './runtime/RoomEntry';
import { bindRoomUnloadGuard } from './SessionTab';
import {
  bindMultiplayerStoreSync, clearRegisteredRuntimeSession, joinRoomByCodeAndSync, registerRuntimeCommands,
  type EnterArenaParams,
} from './runtime/RuntimeCommandRegistrar';
import { installRuntimeDiagnostics } from './runtime/RuntimeDiagnostics';
import { RuntimeAudio } from './runtime/RuntimeAudio';
import { ArenaTransitions } from './runtime/loading/ArenaTransitions';
import { LoadProgress, type LoadProgressListener } from './runtime/loading/LoadProgress';
import { ViewportReadiness, type ArenaAssetsReadyListener } from './runtime/loading/ViewportReadiness';
import { runStartup } from './runtime/startup/RuntimeStartup';
import { StartupSession } from './runtime/startup/StartupSession';

export type { LoadProgressListener, ArenaAssetsReadyListener };

export function reportPhysicsErrorToStore(error: PhysicsErrorInfo | null): void {
  const store = useAppStore.getState();
  store.setPhysicsError(error?.userMessage ?? null);
  if (error) store.pushToast('error', error.userMessage, 10000);
}

export interface SimMasterRuntimeOptions {
  assetManager?: AssetManager;
  localEngine?: LocalEngineClient;
  network?: NetworkProvider;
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
  readonly localEngine: LocalEngineClient;
  readonly multiplayer: UnifiedMultiplayerManager;
  readonly sessionBridge: MultiplayerSessionBridge;
  readonly engineBridge: LocalEngineBridge;

  readonly assets: AssetManager;
  private readonly shell: PlatformShellAdapter;
  private readonly registerGlobalDiag: boolean;
  private readonly startup: StartupSession;
  private readonly audio: RuntimeAudio;
  private readonly viewport: ViewportReadiness;
  private readonly progress: LoadProgress;
  private readonly transitions: ArenaTransitions;
  private readonly lifetime = new AbortController();
  private readonly customPackages = new Map<string, ImportedRobotBody>();
  private initialized = false;
  private installedGlobalDiag = false;
  private registeredCommands = false;
  private testSlowdownEnabled = false;

  constructor(options: SimMasterRuntimeOptions = {}) {
    this.assets = options.assetManager ?? assetManager;
    this.shell = options.platformShell ?? platformShellAdapter;
    if (this.shell.isElectron() && !this.assets.isLocalBundledMode()) {
      this.assets.setLocalBundledMode(true);
    }
    this.registerGlobalDiag = options.registerGlobalDiag ?? true;
    this.startup = new StartupSession(options.buildVersion);
    this.viewport = new ViewportReadiness(options.visualReadyTimeoutMs);

    // A network seat can only be hydrated once the room accepts it.
    const persisted = this.startup.compatible(loadFreshPersistedSession());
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
      onPhysicsErrorChange: (options.enableWasmWorker ?? true) ? reportPhysicsErrorToStore : undefined,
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

    // The first subscriber runs before bootstrap has initialized the logger and asset manager.
    const initialProgress = persisted
      ? this.startup.restoreProgress(persisted, this.shell.isElectron())
      : this.getInitialBlockingSplashProgress();
    this.progress = new LoadProgress(this.viewport, this.lifetime.signal, initialProgress);
    this.localEngine = options.localEngine ?? new LocalEngineClient({ clientKind: this.shell.getClientKind() });
    this.multiplayer = new UnifiedMultiplayerManager({
      isRoomEntryPending: () => isRoomEntryPending(this.multiplayer) || this.progress.entering ||
        this.progress.restoring || this.transitions.previewPending,
      audioCursorMs: (stage) => audioManager.cursorForStage(stage),
      identityService, relayPool: this.relayPool, localEngineClient: this.localEngine, network: options.network,
    });
    this.audio = new RuntimeAudio(this.multiplayer);
    this.transitions = new ArenaTransitions({
      session: this.session, assets: this.assets, localEngine: this.localEngine,
      multiplayer: this.multiplayer, shell: this.shell, lifetime: this.lifetime.signal,
      customProfiles: () => new Set(this.customPackages.keys()),
      onEntered: () => this.syncBgmForCurrentContext(),
    }, this.viewport, this.progress);
    this.sessionBridge = new MultiplayerSessionBridge(this.multiplayer, this.session, {
      onLocalUpright: (id) => {
        if (this.engineBridge.isMcuHilActive()) this.engineBridge.sendPlayerAction('upright-robot', undefined, id);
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
          (p) => this.enterArenaSession(p),
        ).catch(() => { /* The join flow already surfaced the error. */ });
      },
    });
  }

  getLastLoadProgress(): AssetLoadProgress | null {
    return this.progress.current;
  }

  private revokeCustomPackageUrls(pkg: ImportedRobotBody, keep?: ImportedRobotBody): void {
    if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    const urls = [
      [pkg.manifestBlobUrl, keep?.manifestBlobUrl],
      [pkg.visualBlobUrl, keep?.visualBlobUrl],
      [pkg.materialsBlobUrl, keep?.materialsBlobUrl],
      [pkg.physicsBlobUrl, keep?.physicsBlobUrl],
    ] as const;
    for (const [prev, next] of urls) {
      if (prev && prev !== next && prev.startsWith('blob:')) {
        URL.revokeObjectURL(prev);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.viewport.dispose();
    this.startup.dispose();
    this.audio.dispose();
    this.progress.dispose();
    this.cancelActiveAssetLoad();
    this.sessionBridge.stop();
    this.engineBridge.dispose();
    this.localEngine.disconnect();
    this.session.dispose();
    for (const pkg of this.customPackages.values()) {
      this.revokeCustomPackageUrls(pkg);
    }
    this.customPackages.clear();
    revokeCachedManifestBlobUrl(this.assets.getManifest());
    clearRegisteredRuntimeSession(this.session);
    if (this.registeredCommands) {
      useAppStore.getState().clearCommands();
      this.registeredCommands = false;
    }
    if (this.installedGlobalDiag && typeof window !== 'undefined') {
      delete window.__SIMMASTER_DIAG__;
      this.installedGlobalDiag = false;
    }
    await this.multiplayer.dispose();
  }

  isArenaRestoreSessionPending(): boolean {
    return this.viewport.restoreSession.pending;
  }

  waitForArenaSessionReady(timeoutMs = this.viewport.timeoutMs): Promise<void> {
    return this.viewport.restoreSession.wait(timeoutMs);
  }

  isArenaSwitchSessionPending(): boolean {
    return this.viewport.switchSession.pending;
  }

  waitForArenaSwitchSessionReady(timeoutMs = this.viewport.timeoutMs): Promise<void> {
    return this.viewport.switchSession.wait(timeoutMs);
  }

  subscribeLoadProgress(listener: LoadProgressListener): () => void {
    return this.progress.subscribe(listener);
  }

  subscribeArenaAssetsReady(listener: ArenaAssetsReadyListener, prepareModel?: (profileId: string) => Promise<void>): () => void {
    return this.viewport.subscribeArenaAssetsReady(listener, prepareModel);
  }

  waitForBootAssetsReady(): Promise<void> {
    return this.viewport.waitForBootAssetsReady(() => this.initialized);
  }

  invalidateArenaVisualReady(): void {
    this.viewport.invalidateArenaVisualReady();
  }

  notifyArenaVisualFailure(arenaId: ArenaId, venueId: VenueId, message: string): void {
    this.viewport.notifyArenaVisualFailure(arenaId, venueId, message);
  }

  notifyArenaVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    const key = this.viewport.notifyArenaVisualReady(arenaId, venueId);
    this.progress.onVisualReady(key);
  }

  waitForArenaVisualReady(arenaId: ArenaId, venueId: VenueId, timeoutMs = this.viewport.timeoutMs): Promise<boolean> {
    return this.viewport.waitForArenaVisualReady(arenaId, venueId, timeoutMs);
  }

  getActiveVisualReadyKey(): string | null {
    return this.viewport.activeKey;
  }

  isTestSlowdownEnabled(): boolean { return this.testSlowdownEnabled; }
  setTestSlowdownEnabled(enabled: boolean): void { this.testSlowdownEnabled = enabled; }
  resolveAssetUrl(relPath: string): Promise<string> { return resolveAssetObjectUrl(relPath, this.customPackages, this.assets); }
  resolveRobotModelBuffer(relPath: string): Promise<ArrayBuffer | null> {
    return resolveImportedModelBuffer(relPath, this.customPackages);
  }

  attachViewportBootDriver(): () => void {
    return this.viewport.attachViewportBootDriver();
  }

  hasViewportBootDriver(): boolean {
    return this.viewport.hasViewportBootDriver();
  }

  reportRestoreProgress(patch: RestoreProgressPatch): void {
    this.progress.reportRestoreProgress(patch);
  }

  reportArenaSwitchProgress(targetKey: string, patch: RestoreProgressPatch): void {
    this.progress.reportArenaSwitchProgress(targetKey, patch);
  }

  beginBackendSwitch(arenaId: ArenaId, venueId: VenueId): void {
    this.transitions.beginBackendSwitch(arenaId, venueId);
  }

  beginTransientTaskProgress(phaseLabel: string, currentFile = '', initialPercent = 15): number {
    return this.progress.beginTransientTaskProgress(phaseLabel, currentFile, initialPercent);
  }

  updateTransientTaskProgress(
    percent: number,
    phaseLabel?: string,
    currentFile?: string,
    token?: number,
  ): void {
    this.progress.updateTransientTaskProgress(percent, phaseLabel, currentFile, token);
  }

  endTransientTaskProgress(token: number): void {
    this.progress.endTransientTaskProgress(token);
  }

  cancelActiveAssetLoad(): void {
    this.transitions.cancelActiveAssetLoad();
  }

  switchArenaPreview(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    return this.transitions.switchArenaPreview(arenaId, venueId);
  }

  preloadArenaForMenuBackground(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    return this.switchArenaPreview(arenaId, venueId);
  }

  enterArenaSession(params: EnterArenaParams): Promise<void> {
    return this.transitions.enterArenaSession(params);
  }

  getInitialBlockingSplashProgress(): AssetLoadProgress | null {
    return this.startup.initialSplash(this.shell.isElectron() || this.assets.isLocalBundledMode());
  }

  async bootstrap(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.progress.beginStartup();

    const store = useAppStore.getState();
    const existingId = identityService.getIdentity();
    if (existingId) store.setIdentity(existingId);
    useAppStore.setState({ relays: this.relayPool.getRelays() });

    this.audio.initialize(this.assets, store.audioConfig);
    const unsubscribeVenues = this.assets.onManifest(({ venues }) => {
      const catalog = venues?.flatMap(({ id, labelKey }) => isValidVenueId(id) ? [{ id, labelKey }] : []);
      if (catalog?.length) store.setVenueCatalog(catalog);
    });
    this.lifetime.signal.addEventListener('abort', unsubscribeVenues, { once: true });
    const engineAssets = new EngineAssetBinding(
      this.localEngine, this.assets, () => this.waitForBootAssetsReady(), this.engineBridge.updateMcuPackage,
      () => this.transitions.entrySignal,
    );
    engineAssets.bind(this.lifetime.signal);
    this.engineBridge.bind();
    this.engineBridge.probeSilently();
    this.sessionBridge.start();
    bindRoomUnloadGuard(this.multiplayer, this.lifetime.signal, !this.shell.isElectron());
    bindMultiplayerStoreSync(
      this.multiplayer,
      (a, v) => this.switchArenaPreview(a, v),
      this.session,
      {
        signal: this.lifetime.signal,
        syncRoomArena: (params) => this.transitions.syncMultiplayerArena(params),
      },
    );
    this.audio.bind(() => this.progress.isBootstrapping);
    this.registeredCommands = true;
    registerRuntimeCommands({
      session: this.session, assets: this.assets, multiplayer: this.multiplayer,
      sessionBridge: this.sessionBridge,
      relayPool: this.relayPool, engineBridge: this.engineBridge,
      registerCustomPackage: (pkg, archive, files, entry) => engineAssets.registerArchive(pkg.profileId, archive, files, async bodyChanged => {
        const current = useAppStore.getState();
        if (bodyChanged && current.screen === 'arena' && current.controlSource === 'mcu' &&
            current.selectedProfileId === pkg.profileId && current.selectedRobotId > 0 &&
            this.session.getLocalRobotId() === current.selectedRobotId && this.session.getLocalProfileId() === pkg.profileId) {
          // Keep the local fallback and a later switch back to direct control in sync without resetting the match.
          await this.session.replaceLiveRobotPackage(pkg, current.cameraMode);
        } else {
          this.session.registerCustomRobotPackage(pkg);
        }
        const { profileId, manifest, visualBytes, manifestBlobUrl, visualBlobUrl, materialsBlobUrl, physicsBlobUrl } = pkg;
        const nextBody: ImportedRobotBody = {
          profileId, manifest, visualBytes, manifestBlobUrl, visualBlobUrl, materialsBlobUrl, physicsBlobUrl,
        };
        const previousBody = this.customPackages.get(profileId);
        if (previousBody) {
          this.revokeCustomPackageUrls(previousBody, nextBody);
        }
        this.customPackages.set(profileId, nextBody);
        // Commit capability changes before the paused HIL session decides whether to resume.
        current.registerCustomRobot(entry);
      }, pkg.bodyZip),
      switchArenaPreview: (a, v) => this.switchArenaPreview(a, v),
      startSoloSession: (p) => this.enterArenaSession(p),
      joinRoomByCode: (code, pwd) =>
        joinRoomByCodeAndSync(
          this.multiplayer,
          (a, v) => this.switchArenaPreview(a, v),
          code,
          pwd,
          (p) => this.enterArenaSession(p),
        ),
    });

    this.progress.bindAssets(this.assets);
    const earlyPersisted = loadFreshPersistedSession();
    const saved = this.startup.compatible(earlyPersisted);
    if (saved && fromPersistedScreen(saved.screen) === 'arena') this.viewport.restoreSession.begin();
    if (saved && this.viewport.activeKey !== makeVisualKey(saved.arenaId, saved.venueId)) {
      this.progress.startRestoreVisualProgress(saved.arenaId, saved.venueId);
    }

    if (earlyPersisted?.roomCode && !existingId) {
      const recovered = await identityService.restoreFromVault().catch(() => null);
      if (recovered) useAppStore.getState().setIdentity(recovered);
    }
    bindDiagnosticSources(this.assets, this.multiplayer, this.lifetime.signal);
    await this.engineBridge.initLoggerEnvironment(APP_VERSION);

    await runStartup({
      assets: this.assets, startup: this.startup, viewport: this.viewport, progress: this.progress,
      isDesktop: () => this.shell.isElectron(),
      startSolo: (params) => this.enterArenaSession(params),
      waitForVisualReady: (a, v, t) => this.waitForArenaVisualReady(a, v, t),
      onReady: (room) => {
        this.startup.commit(this.session, this.multiplayer, this.lifetime.signal, room);
        this.syncBgmForCurrentContext();
      },
    });
    void this.engineBridge.refreshLogStats();
    if (this.registerGlobalDiag && !this.lifetime.signal.aborted) {
      installRuntimeDiagnostics({
        session: this.session, assets: this.assets, engineBridge: this.engineBridge,
        startSoloSession: (p) => this.enterArenaSession(p),
        setTestSlowdownEnabled: (e) => this.setTestSlowdownEnabled(e),
      });
      this.installedGlobalDiag = true;
    }
  }

  /**
   * Stops active web simulation, physics worker, asset loads, lobby discovery,
   * and any multiplayer room connection when handing off to the Desktop client.
   */
  parkWebSessionForDesktop(): void {
    this.cancelActiveAssetLoad();
    this.audio.reset();
    void this.multiplayer.leaveRoom().catch(() => {});
    void this.multiplayer.stopLobbyDiscovery().catch(() => {});
    this.session.stopArena();
  }

  private syncBgmForCurrentContext(): void {
    this.audio.sync();
  }
}

export const simMasterRuntime = new SimMasterRuntime();
