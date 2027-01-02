import type { AssetManager } from '@/assets';
import { audioManager } from '@/audio';
import type { ArenaId, CameraMode, VenueId } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { identityService } from '@/identity';
import { logUserAction, offlineLogger } from '@/logging';
import type { MultiplayerSessionBridge, RelayPool, UnifiedMultiplayerManager } from '@/net';
import type { LoadedRobotZipPackage, WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import type { AppCommandBus, RobotCatalogEntry } from '@/store/types';
import { canSendVt13Remote, type LocalEngineBridge } from './LocalEngineBridge';
import { buildPlayerCommands } from './commands/PlayerCommands';
import { buildRefereeCommands } from './commands/RefereeCommands';
import { buildRobotCommands } from './commands/RobotCommands';
import { buildRoomCommands } from './commands/RoomCommands';
import { observeRoomStore } from './commands/RoomStoreSync';
import { buildSessionCommands } from './commands/SessionCommands';

export { joinRoomByCodeAndSync } from './commands/RoomCommands';
export { formatMultiplayerErrorToast } from './commands/RoomView';

export interface EnterArenaParams {
  arenaId: ArenaId;
  venueId: VenueId;
  profileId: string;
  robotId: number;
  team: 'red' | 'blue' | 'spectator';
  controlSource: 'direct' | 'mcu';
  silentRestore?: boolean;
  slotVehicles?: Record<string, string>;
  initialCameraMode?: CameraMode;
  /** Keep the entry bound to this room while loading the arena. */
  joiningRoomCode?: string;
}

export interface RuntimeCommandRegistrarDeps {
  session: WebLocalSession;
  assets: AssetManager;
  multiplayer: UnifiedMultiplayerManager;
  sessionBridge?: MultiplayerSessionBridge;
  relayPool?: RelayPool;
  engineBridge: LocalEngineBridge;
  registerCustomPackage: (
    pkg: LoadedRobotZipPackage, archive: File, fileHashes: ReadonlyMap<string, string>, entry: RobotCatalogEntry,
  ) => void | Promise<void>;
  switchArenaPreview: (arenaId: ArenaId, venueId: VenueId) => Promise<void>;
  startSoloSession: (params: EnterArenaParams) => Promise<void>;
  joinRoomByCode: (roomCode: string, password?: string) => Promise<void>;
}

function buildEngineAndHardwareCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'engineBridge' | 'session'>,
): Partial<AppCommandBus> {
  return {
    wakeupLocalEngine: () => deps.engineBridge.wakeupLocalEngine(),
    launchLocalEngine: () => deps.engineBridge.launchLocalEngine(),
    openDesktopDownload: () => deps.engineBridge.openDesktopDownload(),
    checkDesktopUpdates: () => deps.engineBridge.checkDesktopUpdates(),
    downloadAndInstallDesktopUpdate: () => deps.engineBridge.downloadAndInstallDesktopUpdate(),
    openDesktopManualDownload: (url) => deps.engineBridge.openManualDownload(url),
    requestControlTakeover: () => deps.engineBridge.requestControlTakeover(),
    switchRenderBackend: (backendId) => deps.engineBridge.switchRenderBackend(backendId),
    applyRenderQuality: (quality) => deps.session.setRenderQuality(quality),
    toggleMcuGdb: (boardId, enabled) => deps.engineBridge.toggleMcuGdb(boardId, enabled),
    restartMcuBoard: (boardId) => deps.engineBridge.restartMcuBoard(boardId),
    loadMcuFirmware: (profileId, boardId, elfPath) => deps.engineBridge.loadMcuFirmware(profileId, boardId, elfPath),
    restoreDefaultMcuFirmware: (boardId) => deps.engineBridge.restoreDefaultMcuFirmware(boardId),
    clearMcuBoardStorage: (boardId) => deps.engineBridge.clearMcuBoardStorage(boardId),
    setMcuSupplyVoltage: (voltageV) => deps.engineBridge.setMcuSupplyVoltage(voltageV),
    setMcuElectricalConfig: (patch) => deps.engineBridge.setMcuElectricalConfig(patch),
    refreshWslDistros: () => deps.engineBridge.refreshWslDistros(),
    ensureElectronEngineConnected: (timeoutMs) => deps.engineBridge.ensureElectronEngineConnected(timeoutMs),
    updateSensorsConfig: (patch) => deps.engineBridge.updateSensorsConfig(patch),
    onVt13Input: (vt) => {
      const st = useAppStore.getState();
      if (!canSendVt13Remote(st)) return;
      if (deps.engineBridge.isViewportVt13Bound?.()) return;
      const isDrivingCam = st.cameraMode === 1 || st.cameraMode === 2;
      deps.engineBridge.sendVt13Input(isDrivingCam ? vt : { ...vt, pressedKeys: {} });
    },
  };
}

function buildIdentityAndSystemCommands(
  deps: Pick<RuntimeCommandRegistrarDeps, 'assets' | 'engineBridge' | 'multiplayer'>,
): Partial<AppCommandBus> {
  return {
    createIdentity: async (displayName) => {
      const rec = await identityService.createIdentity(displayName);
      useAppStore.getState().setIdentity(rec);
      offlineLogger.info('IDENTITY', `Created identity ${rec.publicPlayerId} (${rec.algorithm})`);
      return rec;
    },

    importIdentity: async (identityCode, displayNameOverride) => {
      const rec = await identityService.importIdentityPem(identityCode, displayNameOverride);
      useAppStore.getState().setIdentity(rec);
      offlineLogger.info('IDENTITY', `Imported identity ${rec.publicPlayerId}`);
      return rec;
    },

    renameIdentity: async (displayName) => {
      const rec = identityService.updateDisplayName(displayName);
      if (!rec) return;
      useAppStore.getState().setIdentity(rec);
      deps.multiplayer.renameSelf(rec.displayName);
      return rec;
    },

    refreshAssetManifest: async () => {
      await deps.assets.loadManifest(true);
      const summary = await deps.assets.getCacheSummary();
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      st.setAssetCacheSummary(summary);
      st.pushToast('success', t('web.assets.manifestRefreshed'), 2600, 'asset:manifest');
    },

    clearAssetCache: async () => {
      logUserAction('cache.clear', { scope: 'assets' });
      await deps.assets.clearCache();
      const summary = await deps.assets.getCacheSummary();
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      st.setAssetCacheSummary(summary);
      st.pushToast('info', t('web.assets.cacheCleared'), 2600, 'asset:cache');
    },

    setLogLevel: (level) => {
      offlineLogger.setLevel(level);
      deps.engineBridge.syncLogPolicyToEngine({ level });
      void deps.engineBridge.refreshLogStats();
    },

    syncLogPolicy: (policy) => {
      deps.engineBridge.syncLogPolicyToEngine(policy);
    },

    exportDiagnosticLogsZip: async () => {
      await deps.engineBridge.exportDiagnosticLogs({ autoDownload: true, notifyToast: true });
    },

    syncAudioConfig: (cfg) => {
      audioManager.setBgmVolume(cfg.bgmVolume);
      audioManager.setSfxVolume(cfg.sfxVolume);
      audioManager.setMuted(!cfg.enabled);
    },
  };
}

/** Weakly tracks the latest registered session for standalone test callers without retaining disposed sessions. */
let activeRegisteredSessionRef: WeakRef<WebLocalSession> | null = null;

export function clearRegisteredRuntimeSession(session: WebLocalSession): void {
  if (activeRegisteredSessionRef?.deref() === session) {
    activeRegisteredSessionRef = null;
  }
}

/**
 * Project room membership, authority and settings into the UI.
 */
export function bindMultiplayerStoreSync(
  multiplayer: UnifiedMultiplayerManager,
  switchArenaPreview?: (arenaId: ArenaId, venueId: VenueId) => Promise<void>,
  session?: WebLocalSession,
  options?: {
    signal?: AbortSignal;
    syncRoomArena?: (params: {
      arenaId: ArenaId;
      venueId: VenueId;
      profileId: string;
      robotId: number;
      cameraMode: CameraMode;
      minResetSequence: number;
    }) => Promise<void>;
  },
): () => void {
  if (session) activeRegisteredSessionRef = new WeakRef(session);
  return observeRoomStore(
    multiplayer,
    () => session ?? activeRegisteredSessionRef?.deref() ?? null,
    switchArenaPreview,
    options,
  );
}

/**
 * Builds the domain-grouped UI command handlers bound to a runtime's session/multiplayer stack.
 */
export function createRuntimeCommandBus(deps: RuntimeCommandRegistrarDeps): Partial<AppCommandBus> {
  return {
    ...buildEngineAndHardwareCommands(deps),
    ...buildSessionCommands(deps),
    ...buildRobotCommands(deps),
    ...buildPlayerCommands(deps),
    ...buildRefereeCommands(deps),
    ...buildRoomCommands(deps),
    ...buildIdentityAndSystemCommands(deps),
  };
}

/**
 * Registers all domain-grouped UI commands onto `useAppStore.commands`.
 */
export function registerRuntimeCommands(deps: RuntimeCommandRegistrarDeps): void {
  activeRegisteredSessionRef = new WeakRef(deps.session);
  useAppStore.getState().registerCommands(createRuntimeCommandBus(deps));
}
