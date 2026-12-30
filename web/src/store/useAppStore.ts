import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import { initialWebBackend } from '@/app/WebGpuRecovery';
import { create } from 'zustand';
import type { RobotParameters } from '@/sim/types';
import { availableTurnMode } from '@/net/TurnCredentialResolver';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import {
  DEFAULT_LOBBY_RULES,
  DEFAULT_RENDER_QUALITY,
  DEFAULT_WEB_CAPABILITIES,
  NATIVE_KEY_BINDINGS,
  exposureEvToMs,
  exposureMsToEv,
  type ArenaId,
  type AssetCacheSummary,
  type CameraImagingPreset,
  type CameraMode,
  type ControlLeaseState,
  type ControlSource,
  type EngineCapabilities,
  type EngineWelcomePayload,
  type GpuAdapterInfo,
  type HostMigrationSnapshot,
  type LobbyRules,
  type LogLevel,
  type LogStorageStats,
  type MatchSnapshot,
  type McuBackend,
  type McuBoardTelemetry,
  type MinimapRobotPose,
  type NativeKeyBindingsConfig,
  type OscilloscopeSample,
  type PlayerIdentityRecord,
  type RelayEndpointConfig,
  type RenderBackendId,
  type RenderQualityConfig,
  type RobotAppearanceConfig,
  type RenderStats,
  type RenderStatus,
  type RoomDirectoryEntry,
  type RoomMemberView,
  type SensorsBridgeStatus,
  type SimPerformanceStats,
  type TeamSide,
  type TurnConfig,
  type VenueId,
} from '@/contracts';
import {
  createInitialDesktopHandoffState,
} from '@/app/desktopHandoff';
import {
  fromPersistedScreen,
  loadFreshPersistedSession,
  type BootRestoreDecision,
} from '@/app/SessionPersistence';
import {
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedKeyBindings,
  resolveHydratedRenderQuality,
} from '@/app/UserPreferencesStore';
import {
  clearAllWebCachesPreservingIdentity,
  type ClearWebCachesOptions,
  type ClearWebCachesResult,
} from '@/identity';
import { audioManager, readPersistedAudioSettings } from '@/audio';
import { logUserAction, offlineLogger } from '@/logging';
import { APP_BUILD_ID } from '@/version';
import {
  detectInitialLanguagePreference,
  LANGUAGE_STORAGE_KEY,
  resolveLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
} from '@/i18n';
import {
  DEFAULT_ARENAS,
  DEFAULT_AUDIO_CONFIG,
  DEFAULT_RELAYS,
  DEFAULT_ROBOTS,
  DEFAULT_SENSORS_STATUS,
  DEFAULT_TURN_CONFIG,
  DEFAULT_VENUES,
  DEFAULT_VT13_STATE,
} from './catalog';
import {
  DEFAULT_MCU_RUNTIME,
  type AppCommandBus,
  type AppScreen,
  type ArenaCatalogEntry,
  type AudioConfig,
  type DesktopHandoffState,
  type DesktopUpdateState,
  type McuRuntimePhase,
  type McuRuntimeTelemetry,
  type OverlayId,
  type PendingGpuRestartState,
  type RobotCatalogEntry,
  type SensorPendingAction,
  type SensorPendingTransitions,
  type SensorPeripheralKey,
  type SettingsOverlayMode,
  type SettingsTabId,
  type SystemPreferencesTabId,
  type ToastItem,
  type ToastKind,
  type VenueCatalogEntry,
  type Vt13ControlState,
} from './types';

export { DEFAULT_MCU_RUNTIME };

// Include both endpoints of the 60 s diagnostic history on the 100 Hz MCU clock.
export const MAX_OSCILLOSCOPE_SAMPLES = 60 * 100 + 1;

export type PendingIdentityAction = (identity: PlayerIdentityRecord) => void | Promise<void>;

export interface OpenOverlaysState {
  settings: boolean;
  playerSettings: boolean;
  oscilloscope: boolean;
  positionIndicators: boolean;
  vt13: boolean;
  touchEditor: boolean;
  identityModal: boolean;
  takeoverPrompt: boolean;
}

const INITIAL_OVERLAYS: OpenOverlaysState = {
  settings: false,
  playerSettings: false,
  oscilloscope: false,
  positionIndicators: false,
  vt13: false,
  touchEditor: false,
  identityModal: false,
  takeoverPrompt: false,
};

const INITIAL_LEASE: ControlLeaseState = {
  activeControllerClientId: null,
  activeControllerKind: null,
  activeControllerLabel: null,
  isSelfActiveController: true,
  connectedClientsCount: 1,
  leaseEpoch: 0,
};

const INITIAL_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Auto',
  fps: 0,
  frameTimeMs: 0,
  gpuUtilizationPct: null,
  renderWorkMs: null,
  drawCalls: 0,
  triangles: 0,
  activeArenaId: 'rmuc2027_7v7',
};

const INITIAL_PERF_STATS: SimPerformanceStats = {
  worldTimeScale: 1.0,
  localRobotTimeScale: 1.0,
  physicsStepMs: 0,
  physicsHz: 500,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

const INITIAL_RENDER_STATUS: RenderStatus = {
  available: false,
  running: false,
  shmName: '',
  width: 1280,
  height: 720,
  backendName: '光追渲染器',
  activeGpu: '',
};

export interface AppStoreState {
  // Navigation & Overlays
  screen: AppScreen;
  openOverlays: OpenOverlaysState;
  settingsTab: SettingsTabId;
  systemPreferencesTab: SystemPreferencesTabId;
  settingsOverlayMode: SettingsOverlayMode;
  pendingMultiplayerEntry: boolean;
  pendingIdentityAction: PendingIdentityAction | null;
  desktopSystemUsername: string | null;
  cameraMode: CameraMode;
  bootDecision: BootRestoreDecision | null;

  // Localization
  language: LanguagePreference;

  // Capabilities & Local Engine Lease
  capabilities: EngineCapabilities;
  lease: ControlLeaseState;
  isEngineConnecting: boolean;
  desktopUpdateState: DesktopUpdateState | null;
  desktopHandoffState: DesktopHandoffState;

  // Render Pipeline
  renderQuality: RenderQualityConfig;
  robotAppearance: RobotAppearanceConfig;
  patchRobotAppearance: (patch: RobotAppearanceConfig) => void;
  activeRenderBackendId: RenderBackendId;
  renderContextRevision: number;
  renderStarting: boolean;
  renderStats: RenderStats;
  availableGpus: GpuAdapterInfo[];
  pendingGpuRestart: PendingGpuRestartState | null;

  // Catalogs & Selection
  arenaCatalog: ArenaCatalogEntry[];
  venueCatalog: VenueCatalogEntry[];
  robotCatalog: RobotCatalogEntry[];
  arenaId: ArenaId;
  venueId: VenueId;
  selectedProfileId: string;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  controlSource: ControlSource;

  // Simulation Telemetry
  matchSnapshot: MatchSnapshot | null;
  minimapRobots: readonly MinimapRobotPose[];
  perfStats: SimPerformanceStats;
  mcuBackend: McuBackend;
  mcuRuntime: McuRuntimeTelemetry;
  mcuBoards: McuBoardTelemetry[];
  sensorsStatus: SensorsBridgeStatus;
  sensorsPending: SensorPendingTransitions;
  renderStatus: RenderStatus;
  oscilloscopeSamples: OscilloscopeSample[];

  // Identity & Multiplayer
  identity: PlayerIdentityRecord | null;
  rooms: RoomDirectoryEntry[];
  currentRoom: RoomDirectoryEntry | null;
  roomMembers: RoomMemberView[];
  roomRobotParameters: Partial<RobotParameters> | null;
  hostMigration: HostMigrationSnapshot | null;
  roomConnectionNotice: RoomConnectionNotice | null;
  lobbyRules: LobbyRules;
  relays: RelayEndpointConfig[];
  turnConfig: TurnConfig;

  // Controls, Audio & Diagnostics
  keyBindings: NativeKeyBindingsConfig;
  audioConfig: AudioConfig;
  logLevel: LogLevel;
  logStats: LogStorageStats | null;
  assetCacheSummary: AssetCacheSummary | null;
  physicsError: string | null;
  vt13State: Vt13ControlState;

  // Notifications & Command Bus
  toastNotifications: ToastItem[];
  commands: AppCommandBus;

  // Actions — Navigation
  setScreen: (screen: AppScreen) => void;
  openOverlay: (overlay: OverlayId) => void;
  closeOverlay: (overlay: OverlayId) => void;
  toggleOverlay: (overlay: OverlayId) => void;
  closeAllOverlays: () => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  setSystemPreferencesTab: (tab: SystemPreferencesTabId) => void;
  setSettingsOverlayMode: (mode: SettingsOverlayMode) => void;
  openSystemPreferences: (tab?: SystemPreferencesTabId) => void;
  openArenaEscModal: () => void;
  setCameraMode: (mode: CameraMode) => void;
  setBootDecision: (decision: BootRestoreDecision | null) => void;
  setHostMigration: (migration: HostMigrationSnapshot | null) => void;
  enterMultiplayer: () => void;
  requestMultiplayerEntry: () => void;
  setPendingIdentityAction: (action: PendingIdentityAction | null) => void;
  requestIdentityThen: (action: PendingIdentityAction) => void;
  consumePendingIdentityAction: () => PendingIdentityAction | null;
  setDesktopSystemUsername: (username: string | null) => void;

  // Actions — Language
  setLanguage: (language: LanguagePreference) => void;
  toggleLanguage: () => void;

  // Actions — Capabilities & Engine
  setCapabilities: (capabilities: EngineCapabilities) => void;
  patchCapabilities: (patch: Partial<EngineCapabilities>) => void;
  setLease: (lease: ControlLeaseState) => void;
  setEngineConnecting: (connecting: boolean) => void;
  setDesktopUpdateState: (state: DesktopUpdateState | null) => void;
  patchDesktopUpdateState: (patch: Partial<DesktopUpdateState>) => void;
  dismissDesktopUpdateBanner: () => void;
  setDesktopHandoffState: (state: DesktopHandoffState) => void;
  resetDesktopHandoff: () => void;
  applyEngineWelcome: (welcome: EngineWelcomePayload) => void;
  clearLocalEngineConnection: () => void;

  // Actions — Render
  setRenderQuality: (quality: RenderQualityConfig) => void;
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void;
  patchMainImaging: (patch: Partial<CameraImagingPreset>) => void;
  patchAimbotImaging: (patch: Partial<CameraImagingPreset>) => void;
  /** Live one-way sync from external GenICam / UVC camera registers (does not overwrite persisted preferences). */
  applyCameraLiveImaging: (patch: {
    exposureMs: number;
    gainDb: number;
    autoExposure: boolean;
    exposureEv?: number;
  }) => void;
  togglePreviewAimbotCamera: () => void;
  setActiveRenderBackendId: (backendId: RenderBackendId) => void;
  requestRenderBackendSwitch: (backendId: RenderBackendId) => void;
  rebuildRenderContext: () => void;
  setRenderStarting: (starting: boolean) => void;
  setRenderStats: (stats: RenderStats) => void;
  setAvailableGpus: (gpus: GpuAdapterInfo[]) => void;
  setPendingGpuRestart: (pending: PendingGpuRestartState | null) => void;

  // Actions — Setup & Catalog
  setArenaCatalog: (arenas: ArenaCatalogEntry[]) => void;
  setVenueCatalog: (venues: VenueCatalogEntry[]) => void;
  setRobotCatalog: (robots: RobotCatalogEntry[]) => void;
  registerCustomRobot: (robot: RobotCatalogEntry) => void;
  setArenaId: (arenaId: ArenaId) => void;
  setVenueId: (venueId: VenueId) => void;
  setSelectedProfileId: (profileId: string) => void;
  setSelectedTeam: (team: TeamSide) => void;
  setPlayerSelection: (selection: PlayerSelection) => void;
  setSelectedRobotId: (robotId: number) => void;
  setControlSource: (source: ControlSource) => void;

  // Actions — Telemetry & Simulation
  setMatchSnapshot: (snapshot: MatchSnapshot | null) => void;
  setPerfStats: (stats: SimPerformanceStats) => void;
  setMcuBackend: (backend: McuBackend) => void;
  setMcuRuntime: (patch: Partial<McuRuntimeTelemetry>) => void;
  resetMcuRuntime: (phase?: McuRuntimePhase) => void;
  setMcuBoards: (boards: McuBoardTelemetry[]) => void;
  updateMcuBoard: (boardId: string, patch: Partial<McuBoardTelemetry>) => void;
  setSensorsStatus: (status: SensorsBridgeStatus) => void;
  patchSensorsStatus: (patch: Partial<SensorsBridgeStatus>) => void;
  setSensorPending: (key: SensorPeripheralKey, action: SensorPendingAction | null) => void;
  clearSensorsPending: () => void;
  setRenderStatus: (status: RenderStatus) => void;
  pushOscilloscopeSample: (sample: OscilloscopeSample) => void;
  pushOscilloscopeSamples: (samples: readonly OscilloscopeSample[]) => void;
  clearOscilloscopeSamples: () => void;

  // Actions — Identity & Multiplayer
  setIdentity: (identity: PlayerIdentityRecord | null) => void;
  setRooms: (rooms: RoomDirectoryEntry[]) => void;
  mergeRooms: (incoming: RoomDirectoryEntry[]) => void;
  setCurrentRoom: (room: RoomDirectoryEntry | null) => void;
  setRoomMembers: (members: RoomMemberView[]) => void;
  setLobbyRules: (rules: LobbyRules) => void;
  patchLobbyRules: (patch: Partial<LobbyRules>) => void;
  setRelays: (relays: RelayEndpointConfig[]) => void;
  addRelay: (kind: 'mqtt' | 'nostr', url: string) => RelayEndpointConfig;
  removeRelay: (id: string) => void;
  toggleRelay: (id: string) => void;
  updateRelayProbe: (
    id: string,
    status: RelayEndpointConfig['status'],
    latencyMs: number | null
  ) => void;
  setTurnConfig: (config: TurnConfig) => void;
  patchTurnConfig: (patch: Partial<TurnConfig>) => void;

  // Actions — Controls, Audio, System & VT13
  setKeyBinding: (
    action: keyof NativeKeyBindingsConfig,
    code: string
  ) => { swappedWith: keyof NativeKeyBindingsConfig | null };
  resetKeyBindings: () => void;
  patchAudioConfig: (patch: Partial<AudioConfig>) => void;
  setLogLevel: (level: LogLevel) => void;
  setLogStats: (stats: LogStorageStats | null) => void;
  setAssetCacheSummary: (summary: AssetCacheSummary | null) => void;
  setPhysicsError: (error: string | null) => void;
  clearNonIdentityWebCaches: (options?: ClearWebCachesOptions) => Promise<ClearWebCachesResult>;
  setVt13State: (state: Vt13ControlState) => void;
  patchVt13State: (patch: Partial<Vt13ControlState>) => void;

  // Actions — Toasts & Commands
  pushToast: (kind: ToastKind, message: string, durationMs?: number, dedupeKey?: string) => string;
  dismissToast: (id: string) => void;
  dismissToastByKey: (key: string) => void;
  clearToasts: () => void;
  registerCommands: (commands: Partial<AppCommandBus>) => void;
  clearCommands: () => void;

  // Utility
  resetStore: () => void;
}

const KEYBIND_ALIAS_MAP: Partial<
  Record<keyof NativeKeyBindingsConfig, keyof NativeKeyBindingsConfig>
> = {
  spinTop: 'spinTopCcw',
  spinTopCcw: 'spinTop',
  crouchFold: 'fold',
  fold: 'crouchFold',
};

let toastSeq = 0;

function cloneDefaultRenderQuality(): RenderQualityConfig {
  return {
    ...DEFAULT_RENDER_QUALITY,
    mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
    aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
  };
}

export function readHydratedSessionInitials() {
  if (typeof window === 'undefined') return null;
  const persisted = loadFreshPersistedSession();
  if (!persisted) return null;
  if (persisted.buildVersion && persisted.buildVersion !== APP_BUILD_ID) {
    return null;
  }
  const screen = fromPersistedScreen(persisted.screen);
  return {
    // Only restore valid non-room routes synchronously so F5 never flashes MainMenuPanel
    screen: screen === 'room' ? ('lobby' as AppScreen) : screen,
    arenaId: persisted.arenaId,
    venueId: persisted.venueId,
    selectedProfileId: persisted.selectedProfileId,
    selectedTeam: persisted.roomCode ? 'spectator' as const : persisted.selectedTeam,
    selectedRobotId: persisted.roomCode ? 0 : persisted.selectedRobotId,
    controlSource: persisted.controlSource,
    cameraMode: persisted.roomCode ? 3 as const : persisted.cameraMode,
  };
}

function readInitialAudioConfig(): AudioConfig {
  const saved = readPersistedAudioSettings();
  return {
    enabled: saved.muted !== undefined ? !saved.muted : DEFAULT_AUDIO_CONFIG.enabled,
    bgmVolume: saved.bgmVolume ?? DEFAULT_AUDIO_CONFIG.bgmVolume,
    sfxVolume: saved.sfxVolume ?? DEFAULT_AUDIO_CONFIG.sfxVolume,
  };
}

function readInitialLogLevel(): LogLevel {
  return offlineLogger.getLevel();
}

const DEFAULT_MCU_BACKEND: McuBackend = 'qemu';

export function createInitialDataState(hydrateFromStorage = false) {
  const hydrated = hydrateFromStorage ? readHydratedSessionInitials() : null;
  const savedPrefs = hydrateFromStorage ? readUserPreferences() : null;
  const activeRenderBackendId = initialWebBackend(savedPrefs?.activeRenderBackendId);
  const initialArenaId = (hydrated?.arenaId ?? 'rmuc2027_7v7') as ArenaId;
  return {
    screen: (hydrated?.screen ?? 'menu') as AppScreen,
    openOverlays: { ...INITIAL_OVERLAYS },
    settingsTab: 'graphics' as SettingsTabId,
    systemPreferencesTab: 'general' as SystemPreferencesTabId,
    settingsOverlayMode: 'system-preferences' as SettingsOverlayMode,
    pendingMultiplayerEntry: false,
    pendingIdentityAction: null as PendingIdentityAction | null,
    desktopSystemUsername: null as string | null,
    cameraMode: (hydrated?.cameraMode ?? 3) as CameraMode,
    bootDecision: null as BootRestoreDecision | null,
    language: detectInitialLanguagePreference(),
    capabilities: {
      ...DEFAULT_WEB_CAPABILITIES,
      availableRenderBackends: [...DEFAULT_WEB_CAPABILITIES.availableRenderBackends],
    },
    lease: { ...INITIAL_LEASE },
    isEngineConnecting: false,
    desktopUpdateState: null as DesktopUpdateState | null,
    desktopHandoffState: createInitialDesktopHandoffState(),
    robotAppearance: savedPrefs?.robotAppearance ?? {},
    renderQuality: savedPrefs?.renderQuality
      ? resolveHydratedRenderQuality(savedPrefs.renderQuality)
      : cloneDefaultRenderQuality(),
    activeRenderBackendId,
    renderContextRevision: 0,
    renderStarting: false,
    renderStats: {
      ...INITIAL_RENDER_STATS, activeArenaId: initialArenaId, backendId: activeRenderBackendId,
      backendBadge: activeRenderBackendId === 'three-webgl2' ? 'WebGL2' : INITIAL_RENDER_STATS.backendBadge,
    },
    availableGpus: [] as GpuAdapterInfo[],
    pendingGpuRestart: null as PendingGpuRestartState | null,
    arenaCatalog: DEFAULT_ARENAS.map((a) => ({ ...a, redSeatIds: [...a.redSeatIds], blueSeatIds: [...a.blueSeatIds] })),
    venueCatalog: DEFAULT_VENUES.map((v) => ({ ...v })),
    robotCatalog: DEFAULT_ROBOTS.map((r) => ({ ...r, roles: [...r.roles], capabilitySlots: [...r.capabilitySlots] })),
    arenaId: initialArenaId,
    venueId: (hydrated?.venueId ?? 'default_studio') as VenueId,
    selectedProfileId: hydrated?.selectedProfileId ?? 'wheel_leg',
    selectedTeam: (hydrated?.selectedTeam ?? 'red') as TeamSide,
    selectedRobotId: hydrated?.selectedRobotId ?? 3,
    controlSource: (hydrated?.controlSource ?? 'direct') as ControlSource,
    mcuBackend: savedPrefs?.mcuBackend ?? DEFAULT_MCU_BACKEND,
    matchSnapshot: null as MatchSnapshot | null,
    minimapRobots: [],
    perfStats: { ...INITIAL_PERF_STATS },
    mcuRuntime: { ...DEFAULT_MCU_RUNTIME },
    mcuBoards: [] as McuBoardTelemetry[],
    sensorsStatus: { ...DEFAULT_SENSORS_STATUS, availableWslDistros: [...DEFAULT_SENSORS_STATUS.availableWslDistros] },
    sensorsPending: {} as SensorPendingTransitions,
    renderStatus: { ...INITIAL_RENDER_STATUS },
    oscilloscopeSamples: [] as OscilloscopeSample[],
    identity: null as PlayerIdentityRecord | null,
    rooms: [] as RoomDirectoryEntry[],
    currentRoom: null as RoomDirectoryEntry | null,
    roomMembers: [] as RoomMemberView[],
    roomRobotParameters: null,
    hostMigration: null as HostMigrationSnapshot | null,
    roomConnectionNotice: null,
    lobbyRules: { ...DEFAULT_LOBBY_RULES },
    relays: DEFAULT_RELAYS.map((r) => ({ ...r })),
    turnConfig: {
      ...DEFAULT_TURN_CONFIG,
      turnUrls: [...DEFAULT_TURN_CONFIG.turnUrls],
      stunUrls: [...DEFAULT_TURN_CONFIG.stunUrls],
    },
    keyBindings: savedPrefs?.keyBindings
      ? resolveHydratedKeyBindings(savedPrefs.keyBindings)
      : { ...NATIVE_KEY_BINDINGS },
    audioConfig: hydrateFromStorage ? readInitialAudioConfig() : { ...DEFAULT_AUDIO_CONFIG },
    logLevel: hydrateFromStorage ? readInitialLogLevel() : ('Info' as LogLevel),
    logStats: null as LogStorageStats | null,
    assetCacheSummary: null as AssetCacheSummary | null,
    physicsError: null as string | null,
    vt13State: { ...DEFAULT_VT13_STATE, leds: [...DEFAULT_VT13_STATE.leds] as [boolean, boolean, boolean, boolean], pressedKeys: {} },
    toastNotifications: [] as ToastItem[],
    commands: {} as AppCommandBus,
  };
}

function sortRooms(list: RoomDirectoryEntry[]): RoomDirectoryEntry[] {
  return [...list].sort((a, b) => {
    if (b.memberCount !== a.memberCount) return b.memberCount - a.memberCount;
    return b.lastSeenMs - a.lastSeenMs;
  });
}

function pickDefaultSeat(arenas: ArenaCatalogEntry[], arenaId: ArenaId, team: TeamSide): number {
  if (team === 'spectator') return 0;
  const arena = arenas.find((a) => a.id === arenaId) ?? arenas[0];
  if (!arena) return team === 'red' ? 3 : 103;
  const seats = team === 'red' ? arena.redSeatIds : arena.blueSeatIds;
  return seats.find((id) => isRobotSeatAvailableInArena(arenaId, id)) ?? (team === 'red' ? 3 : 103);
}

export function selectSessionMcuBackend(s: AppStoreState): McuBackend {
  return s.mcuRuntime.backend ?? s.mcuBackend;
}

interface PlayerSelection {
  team: TeamSide;
  robotId: number;
  profileId?: string;
  controlSource?: ControlSource;
  mcuBackend?: McuBackend;
  arenaId?: ArenaId;
  venueId?: VenueId;
}

function capabilityPatch(s: AppStoreState, capabilities: EngineCapabilities): Partial<AppStoreState> {
  const available = capabilities.availableMcuBackends;
  // A single-runtime host may have temporarily displaced the user's selection.
  const regainedChoice = available.length > 1 &&
    available.some(backend => !s.capabilities.availableMcuBackends.includes(backend));
  const preferred = regainedChoice ? readUserPreferences().mcuBackend ?? DEFAULT_MCU_BACKEND : s.mcuBackend;
  const mcuBackend = available.includes(preferred) ? preferred : available[0] ?? s.mcuBackend;
  // Restoring the local choice must not restart a live or followed session.
  if (s.mcuRuntime.backend && available.includes(s.mcuRuntime.backend)) return { capabilities, mcuBackend };
  const dropMcu = available.length === 0 && s.controlSource === 'mcu';
  if (!dropMcu && !s.mcuRuntime.backend && mcuBackend === s.mcuBackend) return { capabilities };
  return {
    capabilities,
    ...playerSelectionPatch(s, {
      team: s.selectedTeam,
      robotId: s.selectedRobotId,
      mcuBackend,
      controlSource: dropMcu ? 'direct' : s.controlSource,
    }),
  };
}

/** HIL subscribes synchronously. Publish one complete selection, including changes of team and profile. */
function playerSelectionPatch(s: AppStoreState, selection: PlayerSelection): Partial<AppStoreState> {
  const { team, robotId, profileId = s.selectedProfileId, arenaId = s.arenaId, venueId = s.venueId } = selection;
  const controlSource = selection.controlSource === 'mcu' && s.capabilities.availableMcuBackends.length === 0
    ? s.controlSource : selection.controlSource ?? s.controlSource;
  const patch: Partial<AppStoreState> = {
    arenaId, venueId, controlSource, selectedTeam: team, selectedRobotId: robotId, selectedProfileId: profileId,
  };
  const spectator = team === 'spectator' || robotId <= 0;
  if (spectator && (s.openOverlays.oscilloscope || s.openOverlays.positionIndicators || s.openOverlays.vt13)) {
    patch.openOverlays = { ...s.openOverlays, oscilloscope: false, positionIndicators: false, vt13: false };
  }
  const seatChanged = robotId !== s.selectedRobotId || team !== s.selectedTeam ||
    arenaId !== s.arenaId || profileId !== s.selectedProfileId;
  if (selection.mcuBackend) patch.mcuBackend = selection.mcuBackend;
  const resetMcu = controlSource !== s.controlSource ||
    (controlSource === 'mcu' && !!selection.mcuBackend && selection.mcuBackend !== selectSessionMcuBackend(s)) ||
    (controlSource === 'mcu' && s.screen === 'arena' && seatChanged) ||
    (selection.controlSource === 'direct' && s.mcuRuntime.phase !== 'idle');
  if (resetMcu) {
    const starting = controlSource === 'mcu' && !spectator;
    patch.oscilloscopeSamples = [];
    patch.mcuRuntime = { ...DEFAULT_MCU_RUNTIME, phase: starting ? 'starting' : 'idle' };
    patch.perfStats = {
      ...s.perfStats,
      localRobotTimeScale: starting ? 0 : 1,
      isLocalSlowdownActive: false,
      ...(controlSource === 'direct' && { engineBackend: 'mujoco-wasm' as const }),
    };
    patch.mcuBoards = s.mcuBoards.map((b) => ({ ...b, running: false, simSpeedRatio: 0 }));
  }
  return patch;
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  ...createInitialDataState(true),

  setScreen: (screen) => {
    const prevScreen = get().screen;
    if (screen === prevScreen) return;
    set((s) => {
      if (screen === s.screen) return {};
      const leavingArena = s.screen === 'arena' && screen !== 'arena';
      const cleanedOverlays = leavingArena
        ? {
            openOverlays: {
              ...s.openOverlays,
              oscilloscope: false,
              positionIndicators: false,
              vt13: false,
              playerSettings: false,
              touchEditor: false,
            },
          }
        : {};
      if (s.controlSource === 'mcu') {
        if (screen !== 'arena') {
          return {
            screen,
            ...cleanedOverlays,
            mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase: 'idle' },
            mcuBoards: s.mcuBoards.map((b) => ({ ...b, running: false, simSpeedRatio: 0 })),
          };
        }
        if (s.selectedTeam !== 'spectator' && s.selectedRobotId > 0) {
          return {
            screen,
            mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase: 'starting' },
            perfStats: {
              ...s.perfStats,
              localRobotTimeScale: 0,
              isLocalSlowdownActive: false,
            },
            mcuBoards: s.mcuBoards.map((b) => ({ ...b, running: false, simSpeedRatio: 0 })),
          };
        }
      }
      return { screen, ...cleanedOverlays };
    });
    logUserAction('screen.navigate', { from: prevScreen, to: screen });
  },

  openOverlay: (overlay) =>
    set((s) => {
      const isLoggedInRobot = s.selectedTeam !== 'spectator' && s.selectedRobotId > 0;
      if (
        (overlay === 'oscilloscope' || overlay === 'positionIndicators' || overlay === 'vt13') &&
        !isLoggedInRobot
      ) {
        return {};
      }
      return {
        openOverlays: { ...s.openOverlays, [overlay]: true },
        ...(overlay === 'settings'
          ? { settingsOverlayMode: s.screen === 'arena' ? 'esc-confirm' : 'system-preferences' }
          : {}),
      };
    }),

  closeOverlay: (overlay) =>
    set((s) => ({
      openOverlays: { ...s.openOverlays, [overlay]: false },
      pendingMultiplayerEntry: overlay === 'identityModal' ? false : s.pendingMultiplayerEntry,
      pendingIdentityAction: overlay === 'identityModal' ? null : s.pendingIdentityAction,
    })),

  toggleOverlay: (overlay) =>
    set((s) => {
      const nextOpen = !s.openOverlays[overlay];
      const isLoggedInRobot = s.selectedTeam !== 'spectator' && s.selectedRobotId > 0;
      if (
        nextOpen &&
        (overlay === 'oscilloscope' || overlay === 'positionIndicators' || overlay === 'vt13') &&
        !isLoggedInRobot
      ) {
        return {};
      }
      return {
        openOverlays: { ...s.openOverlays, [overlay]: nextOpen },
        ...(overlay === 'settings' && nextOpen
          ? { settingsOverlayMode: s.screen === 'arena' ? 'esc-confirm' : 'system-preferences' }
          : {}),
      };
    }),

  closeAllOverlays: () =>
    set({
      openOverlays: { ...INITIAL_OVERLAYS },
      pendingMultiplayerEntry: false,
      pendingIdentityAction: null,
    }),

  setSettingsTab: (settingsTab) => set({ settingsTab }),
  setSystemPreferencesTab: (systemPreferencesTab) => set({ systemPreferencesTab }),
  setSettingsOverlayMode: (settingsOverlayMode) => set({ settingsOverlayMode }),
  openSystemPreferences: (tab = 'general') =>
    set((s) => ({
      settingsTab: 'system',
      systemPreferencesTab: tab,
      settingsOverlayMode: 'system-preferences',
      openOverlays: { ...s.openOverlays, settings: true },
    })),
  openArenaEscModal: () =>
    set((s) => ({
      settingsOverlayMode: 'esc-confirm',
      openOverlays: { ...s.openOverlays, settings: true },
    })),
  setCameraMode: (cameraMode) => set({ cameraMode }),
  setBootDecision: (bootDecision) => set({ bootDecision }),
  setHostMigration: (hostMigration) => set({ hostMigration }),

  enterMultiplayer: () => {
    const state = get();
    const targetScreen = state.currentRoom ? 'arena' : 'lobby';
    set({
      pendingMultiplayerEntry: false,
      screen: targetScreen,
    });
    if (targetScreen !== state.screen) {
      logUserAction('screen.navigate', { from: state.screen, to: targetScreen });
    }
  },

  requestMultiplayerEntry: () => {
    get().enterMultiplayer();
  },

  setPendingIdentityAction: (pendingIdentityAction) => set({ pendingIdentityAction }),

  requestIdentityThen: (action) => {
    const current = get().identity;
    if (current) {
      void action(current);
      return;
    }
    set((s) => ({
      pendingIdentityAction: action,
      openOverlays: { ...s.openOverlays, identityModal: true },
    }));
  },

  consumePendingIdentityAction: () => {
    const action = get().pendingIdentityAction;
    if (!action) return null;
    set((s) => ({
      pendingIdentityAction: null,
      openOverlays: { ...s.openOverlays, identityModal: false },
    }));
    return action;
  },

  setDesktopSystemUsername: (username) => {
    const normalized = typeof username === 'string' ? username.trim() : '';
    set({ desktopSystemUsername: normalized.length > 0 ? normalized : null });
  },

  setLanguage: (language) => {
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
      } catch {
        // Ignore storage errors
      }
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = resolveLanguagePreference(language);
    }
    set({ language });
    get().commands.syncLanguage?.(language);
  },

  toggleLanguage: () => {
    const resolved = resolveLanguagePreference(get().language);
    const next: SupportedLanguage = resolved === 'zh-CN' ? 'en-US' : 'zh-CN';
    get().setLanguage(next);
  },

  setCapabilities: (capabilities) => set((s) => capabilityPatch(s, capabilities)),

  patchCapabilities: (patch) => set((s) => capabilityPatch(s, { ...s.capabilities, ...patch })),

  setLease: (lease) =>
    set((s) => ({
      lease,
      openOverlays:
        s.capabilities.localEngineConnected && !lease.isSelfActiveController && lease.activeControllerClientId
          ? s.openOverlays
          : { ...s.openOverlays, takeoverPrompt: false },
    })),

  setEngineConnecting: (isEngineConnecting) => set({ isEngineConnecting }),

  setDesktopUpdateState: (desktopUpdateState) => set({ desktopUpdateState }),

  patchDesktopUpdateState: (patch) =>
    set((s) => ({
      desktopUpdateState: s.desktopUpdateState
        ? { ...s.desktopUpdateState, ...patch }
        : null,
    })),

  dismissDesktopUpdateBanner: () =>
    set((s) => ({
      desktopUpdateState: s.desktopUpdateState
        ? { ...s.desktopUpdateState, dismissed: true }
        : null,
    })),

  setDesktopHandoffState: (desktopHandoffState) => set({ desktopHandoffState }),

  resetDesktopHandoff: () =>
    set({ desktopHandoffState: createInitialDesktopHandoffState() }),

  applyEngineWelcome: (welcome) =>
    set((s) => {
      const capabilities = {
        ...welcome.capabilities,
        localEngineConnected: true,
      };
      const normalizedSystemUser =
        typeof welcome.systemUserName === 'string' && welcome.systemUserName.trim().length > 0
          ? welcome.systemUserName.trim()
          : null;
      return {
        ...capabilityPatch(s, capabilities),
        lease: welcome.lease,
        availableGpus: welcome.gpus,
        // Process discovery cannot confirm a frame for this viewport. Never retain launch tickets.
        renderStatus: {
          ...INITIAL_RENDER_STATUS,
          available: welcome.render.available,
          adapterDetails: welcome.render.adapterDetails,
          error: welcome.render.error,
        },
        sensorsStatus: welcome.sensors,
        mcuBoards: welcome.mcuBoards,
        desktopSystemUsername: normalizedSystemUser ?? s.desktopSystemUsername,
        isEngineConnecting: false,
      };
    }),

  clearLocalEngineConnection: () =>
    set((s) => {
      const webCaps: EngineCapabilities = {
        ...DEFAULT_WEB_CAPABILITIES,
        isElectronShell: s.capabilities.isElectronShell,
        availableRenderBackends: ['three-webgpu', 'three-webgl2'],
      };
      const fallbackBackend: RenderBackendId =
        s.activeRenderBackendId === 'render-shm' ? initialWebBackend() : s.activeRenderBackendId;
      const wasMcu = s.controlSource === 'mcu';
      return {
        capabilities: webCaps,
        lease: { ...INITIAL_LEASE },
        isEngineConnecting: false,
        activeRenderBackendId: fallbackBackend,
        renderStarting: false,
        controlSource: wasMcu ? 'direct' : s.controlSource,
        mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase: 'idle' },
        ...(wasMcu
          ? {
              perfStats: {
                ...s.perfStats,
                localRobotTimeScale: 1,
                isLocalSlowdownActive: false,
                engineBackend: 'mujoco-wasm',
              },
            }
          : {}),
        mcuBoards: [],
        availableGpus: [],
        renderStatus: { ...INITIAL_RENDER_STATUS },
        sensorsStatus: {
          ...s.sensorsStatus,
          enabled: false,
          usbipListening: false,
          cdcSerialEnabled: false,
          cdcSerialAttached: false,
          mid360UdpEnabled: false,
        },
        sensorsPending: {},
        desktopSystemUsername: null,
      };
    }),

  patchRobotAppearance: (patch) => {
    const robotAppearance = { ...get().robotAppearance, ...patch };
    set({ robotAppearance });
    patchUserPreferences({ robotAppearance });
  },

  setRenderQuality: (renderQuality) => {
    const { renderQuality: previous, activeRenderBackendId, renderContextRevision } = get();
    const prevPreset = previous.preset;
    const rebuild = activeRenderBackendId === 'render-shm' &&
      previous.selectedAdapterId !== renderQuality.selectedAdapterId;
    set({ renderQuality, renderContextRevision: renderContextRevision + (rebuild ? 1 : 0) });
    patchUserPreferences({ renderQuality });
    get().commands.applyRenderQuality?.(renderQuality);
    if (renderQuality.preset !== prevPreset) {
      logUserAction('render.preset', { from: prevPreset, to: renderQuality.preset });
    }
  },

  patchRenderQuality: (patch) => {
    const current = get().renderQuality;
    let next: RenderQualityConfig = { ...current, ...patch };
    if (patch.aimbotExposureMs !== undefined && !patch.aimbotImaging) {
      const syncedEv = exposureMsToEv(patch.aimbotExposureMs);
      next = {
        ...next,
        aimbotExposureMs: patch.aimbotExposureMs,
        aimbotImaging: {
          ...next.aimbotImaging,
          exposureEv: syncedEv,
          exposureMs: patch.aimbotExposureMs,
        },
      };
    }
    get().setRenderQuality(next);
  },

  patchMainImaging: (patch) => {
    const current = get().renderQuality;
    const next: RenderQualityConfig = {
      ...current,
      mainImaging: { ...current.mainImaging, ...patch },
    };
    set({ renderQuality: next });
    patchUserPreferences({ renderQuality: next });
    get().commands.applyRenderQuality?.(next);
  },

  patchAimbotImaging: (patch) => {
    const current = get().renderQuality;
    const nextAimbot: CameraImagingPreset = { ...current.aimbotImaging, ...patch };
    let nextMs =
      current.aimbotExposureMs ??
      nextAimbot.exposureMs ??
      exposureEvToMs(nextAimbot.exposureEv);
    if (patch.exposureMs !== undefined && patch.exposureEv === undefined) {
      nextAimbot.exposureEv = exposureMsToEv(patch.exposureMs);
      nextAimbot.exposureMs = patch.exposureMs;
      nextMs = patch.exposureMs;
    } else if (patch.exposureEv !== undefined && patch.exposureMs === undefined) {
      nextMs = exposureEvToMs(patch.exposureEv);
      nextAimbot.exposureMs = nextMs;
    }
    const next: RenderQualityConfig = {
      ...current,
      aimbotExposureMs: nextMs,
      aimbotImaging: nextAimbot,
    };
    set({ renderQuality: next });
    patchUserPreferences({ renderQuality: next });
    get().commands.applyRenderQuality?.(next);
  },

  applyCameraLiveImaging: (patch) => {
    const current = get().renderQuality;
    const clampedMs = Number.isFinite(patch.exposureMs)
      ? Math.max(0.01, Math.min(1000, patch.exposureMs))
      : (current.aimbotImaging.exposureMs ?? current.aimbotExposureMs ?? 2.0);
    const clampedGain = Number.isFinite(patch.gainDb)
      ? Math.max(0, Math.min(48, patch.gainDb))
      : (current.aimbotImaging.gainDb ?? 0);
    const nextAuto = Boolean(patch.autoExposure);
    const nextEv =
      typeof patch.exposureEv === 'number' && Number.isFinite(patch.exposureEv)
        ? patch.exposureEv
        : Number((Math.log2(clampedMs / 16.0) + clampedGain / 6.0206).toFixed(3));
    const prevAimbot = current.aimbotImaging;
    if (
      prevAimbot.exposureMs === clampedMs &&
      prevAimbot.gainDb === clampedGain &&
      prevAimbot.autoExposure === nextAuto &&
      prevAimbot.exposureEv === nextEv &&
      current.aimbotExposureMs === clampedMs
    ) {
      return;
    }
    const next: RenderQualityConfig = {
      ...current,
      aimbotExposureMs: clampedMs,
      aimbotImaging: {
        ...prevAimbot,
        exposureMs: clampedMs,
        gainDb: clampedGain,
        autoExposure: nextAuto,
        exposureEv: nextEv,
      },
    };
    set({ renderQuality: next });
    get().commands.applyRenderQuality?.(next);
  },

  togglePreviewAimbotCamera: () => {
    const current = get().renderQuality;
    const next: RenderQualityConfig = {
      ...current,
      previewAimbotCamera: !current.previewAimbotCamera,
    };
    set({ renderQuality: next });
    patchUserPreferences({ renderQuality: next });
    get().commands.applyRenderQuality?.(next);
  },

  setActiveRenderBackendId: (activeRenderBackendId) => {
    patchUserPreferences({ activeRenderBackendId });
    set((s) => (s.activeRenderBackendId === activeRenderBackendId ? s : { activeRenderBackendId }));
  },

  requestRenderBackendSwitch: (backendId) => {
    const switchCmd = get().commands.switchRenderBackend;
    if (switchCmd) {
      void switchCmd(backendId);
      return;
    }
    patchUserPreferences({ activeRenderBackendId: backendId });
    set((s) => (s.activeRenderBackendId === backendId ? s : { activeRenderBackendId: backendId }));
  },

  rebuildRenderContext: () => set((s) => ({ renderContextRevision: s.renderContextRevision + 1 })),

  setRenderStarting: (renderStarting) =>
    set((s) => (s.renderStarting === renderStarting ? s : { renderStarting })),

  setRenderStats: (renderStats) => set({ renderStats }),
  setAvailableGpus: (availableGpus) => set({ availableGpus }),
  setPendingGpuRestart: (pendingGpuRestart) => set({ pendingGpuRestart }),

  setArenaCatalog: (arenaCatalog) => set({ arenaCatalog }),
  setVenueCatalog: (venueCatalog) => set({ venueCatalog }),
  setRobotCatalog: (robotCatalog) => set({ robotCatalog }),

  registerCustomRobot: (robot) =>
    set((s) => {
      const idx = s.robotCatalog.findIndex((r) => r.profileId === robot.profileId);
      const next = [...s.robotCatalog];
      if (idx >= 0) {
        next[idx] = { ...robot, isCustomImported: true };
      } else {
        next.push({ ...robot, isCustomImported: true });
      }
      return { robotCatalog: next };
    }),

  setArenaId: (arenaId) =>
    set((s) => {
      const arena = s.arenaCatalog.find((a) => a.id === arenaId);
      const validSeats = s.selectedTeam === 'red' ? arena?.redSeatIds : arena?.blueSeatIds;
      const keepSeat = s.selectedTeam === 'spectator' || (validSeats?.includes(s.selectedRobotId)
        && isRobotSeatAvailableInArena(arenaId, s.selectedRobotId, s.lobbyRules));
      const robotId = keepSeat ? s.selectedRobotId : pickDefaultSeat(s.arenaCatalog, arenaId, s.selectedTeam);
      return playerSelectionPatch(s, { arenaId, team: s.selectedTeam, robotId });
    }),

  setVenueId: (venueId) => set({ venueId }),

  setPlayerSelection: (selection) => set((s) => playerSelectionPatch(s, selection)),

  setSelectedProfileId: (profileId) => set((s) =>
    playerSelectionPatch(s, { profileId, team: s.selectedTeam, robotId: s.selectedRobotId })),

  setSelectedTeam: (team) => set((s) =>
    playerSelectionPatch(s, { team, robotId: pickDefaultSeat(s.arenaCatalog, s.arenaId, team) })),

  setSelectedRobotId: (robotId) => set((s) => playerSelectionPatch(s, { team: s.selectedTeam, robotId })),

  setControlSource: (controlSource) => set((s) =>
    playerSelectionPatch(s, { controlSource, team: s.selectedTeam, robotId: s.selectedRobotId })),

  setMcuBackend: (mcuBackend) => {
    const s = get();
    if (mcuBackend === selectSessionMcuBackend(s) || !s.capabilities.availableMcuBackends.includes(mcuBackend) ||
      !s.lease.isSelfActiveController) return;
    patchUserPreferences({ mcuBackend });
    set(playerSelectionPatch(s, { mcuBackend, team: s.selectedTeam, robotId: s.selectedRobotId }));
  },
  setMatchSnapshot: (matchSnapshot) => set({ matchSnapshot }),
  setPerfStats: (perfStats) => set({ perfStats }),
  setMcuRuntime: (patch) =>
    set((s) => ({
      mcuRuntime: { ...s.mcuRuntime, ...patch },
      ...(patch.backend && patch.backend !== selectSessionMcuBackend(s) && { oscilloscopeSamples: [] }),
    })),
  resetMcuRuntime: (phase = 'idle') =>
    set({
      mcuRuntime: { ...DEFAULT_MCU_RUNTIME, phase },
    }),
  setMcuBoards: (mcuBoards) => set({ mcuBoards }),

  updateMcuBoard: (boardId, patch) =>
    set((s) => ({
      mcuBoards: s.mcuBoards.map((b) => (b.boardId === boardId ? { ...b, ...patch } : b)),
    })),

  setSensorsStatus: (sensorsStatus) => set({ sensorsStatus }),
  patchSensorsStatus: (patch) =>
    set((s) => {
      const next: SensorsBridgeStatus = { ...s.sensorsStatus, ...patch };
      if (s.sensorsStatus.cameraLiveSettings && patch.cameraLiveSettings === undefined) {
        const live = s.sensorsStatus.cameraLiveSettings;
        const syncLive =
          patch.cameraWidth !== undefined ||
          patch.cameraHeight !== undefined ||
          patch.cameraFps !== undefined ||
          patch.cameraExposureMs !== undefined ||
          patch.cameraGainDb !== undefined;
        if (syncLive) {
          next.cameraLiveSettings = {
            ...live,
            ...(patch.cameraWidth !== undefined ? { width: patch.cameraWidth } : {}),
            ...(patch.cameraHeight !== undefined ? { height: patch.cameraHeight } : {}),
            ...(patch.cameraFps !== undefined ? { frameRate: Math.round(patch.cameraFps) } : {}),
            ...(patch.cameraExposureMs !== undefined ? { exposureUs: patch.cameraExposureMs * 1000 } : {}),
            ...(patch.cameraGainDb !== undefined ? { gainDb: patch.cameraGainDb } : {}),
          };
        }
      }
      return { sensorsStatus: next };
    }),
  setSensorPending: (key, action) =>
    set((s) => {
      if (action === null) {
        if (!(key in s.sensorsPending)) return {};
        const next = { ...s.sensorsPending };
        delete next[key];
        return { sensorsPending: next };
      }
      if (s.sensorsPending[key] === action) return {};
      return { sensorsPending: { ...s.sensorsPending, [key]: action } };
    }),
  clearSensorsPending: () =>
    set((s) => (Object.keys(s.sensorsPending).length === 0 ? {} : { sensorsPending: {} })),

  setRenderStatus: (renderStatus) => set({ renderStatus }),

  pushOscilloscopeSample: (sample) => get().pushOscilloscopeSamples([sample]),
  pushOscilloscopeSamples: (samples) =>
    set((s) => {
      if (samples.length === 0) return s;
      const reset = samples[0].timestampS < (s.oscilloscopeSamples.at(-1)?.timestampS ?? 0);
      const next = reset ? [...samples] : [...s.oscilloscopeSamples, ...samples];
      if (next.length > MAX_OSCILLOSCOPE_SAMPLES) {
        next.splice(0, next.length - MAX_OSCILLOSCOPE_SAMPLES);
      }
      return { oscilloscopeSamples: next };
    }),

  clearOscilloscopeSamples: () => set({ oscilloscopeSamples: [] }),

  setIdentity: (identity) =>
    set((s) => {
      const shouldEnterLobby = Boolean(identity && s.pendingMultiplayerEntry);
      return {
        identity,
        pendingMultiplayerEntry: shouldEnterLobby ? false : s.pendingMultiplayerEntry,
        openOverlays: shouldEnterLobby ? { ...s.openOverlays, identityModal: false } : s.openOverlays,
        screen: shouldEnterLobby ? (s.currentRoom ? 'arena' : 'lobby') : s.screen,
      };
    }),

  setRooms: (rooms) => set({ rooms: sortRooms(rooms) }),

  mergeRooms: (incoming) =>
    set((s) => {
      const map = new Map<string, RoomDirectoryEntry>();
      for (const r of s.rooms) {
        map.set(`${r.source}:${r.roomId}`, r);
      }
      for (const r of incoming) {
        map.set(`${r.source}:${r.roomId}`, r);
      }
      return { rooms: sortRooms(Array.from(map.values())) };
    }),

  setCurrentRoom: (currentRoom) => set({ currentRoom }),
  setRoomMembers: (roomMembers) => set({ roomMembers }),
  setLobbyRules: (lobbyRules) => set({ lobbyRules }),
  patchLobbyRules: (patch) => set((s) => ({ lobbyRules: { ...s.lobbyRules, ...patch } })),

  setRelays: (relays) => {
    set({ relays });
    get().commands.saveRelays?.(relays);
  },

  addRelay: (kind, url) => {
    const trimmed = url.trim();
    const entry: RelayEndpointConfig = {
      id: `${kind}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      kind,
      url: trimmed,
      enabled: true,
      latencyMs: null,
      status: 'unknown',
    };
    const next = [...get().relays, entry];
    set({ relays: next });
    get().commands.saveRelays?.(next);
    return entry;
  },

  removeRelay: (id) => {
    const next = get().relays.filter((r) => r.id !== id);
    set({ relays: next });
    get().commands.saveRelays?.(next);
  },

  toggleRelay: (id) => {
    const next = get().relays.map((r) => (r.id === id ? { ...r, enabled: !r.enabled } : r));
    set({ relays: next });
    get().commands.saveRelays?.(next);
  },

  updateRelayProbe: (id, status, latencyMs) =>
    set((s) => ({
      relays: s.relays.map((r) => (r.id === id ? { ...r, status, latencyMs } : r)),
    })),

  setTurnConfig: (turnConfig) => {
    const next = { ...turnConfig, mode: availableTurnMode(turnConfig.mode) };
    set({ turnConfig: next });
    get().commands.saveTurnConfig?.(next);
  },

  patchTurnConfig: (patch) => {
    get().setTurnConfig({ ...get().turnConfig, ...patch });
  },

  setKeyBinding: (action, code) => {
    const defaults: Partial<Record<keyof NativeKeyBindingsConfig, string>> = NATIVE_KEY_BINDINGS;
    const current: NativeKeyBindingsConfig = { ...NATIVE_KEY_BINDINGS, ...get().keyBindings };
    const prevCode = current[action] ?? defaults[action];
    const actionAlias = KEYBIND_ALIAS_MAP[action];
    const next: NativeKeyBindingsConfig = { ...current, [action]: code };
    if (actionAlias) {
      next[actionAlias] = code;
    }

    let swappedWith: keyof NativeKeyBindingsConfig | null = null;
    if (prevCode && prevCode !== code) {
      for (const key of Object.keys(NATIVE_KEY_BINDINGS) as Array<keyof NativeKeyBindingsConfig>) {
        if (key === action || key === actionAlias) continue;
        const keyCode = current[key] ?? defaults[key];
        if (keyCode === code) {
          next[key] = prevCode;
          const conflictAlias = KEYBIND_ALIAS_MAP[key];
          if (conflictAlias && conflictAlias !== action) {
            next[conflictAlias] = prevCode;
          }
          swappedWith = key;
          break;
        }
      }
    }

    set({ keyBindings: next });
    patchUserPreferences({ keyBindings: next });
    get().commands.syncKeyBindings?.(next);
    return { swappedWith };
  },

  resetKeyBindings: () => {
    const next: NativeKeyBindingsConfig = { ...NATIVE_KEY_BINDINGS };
    set({ keyBindings: next });
    patchUserPreferences({ keyBindings: next });
    get().commands.syncKeyBindings?.(next);
  },

  patchAudioConfig: (patch) => {
    const next: AudioConfig = { ...get().audioConfig, ...patch };
    set({ audioConfig: next });
    const syncCmd = get().commands.syncAudioConfig;
    if (syncCmd) {
      syncCmd(next);
    } else {
      audioManager.setBgmVolume(next.bgmVolume);
      audioManager.setSfxVolume(next.sfxVolume);
      audioManager.setMuted(!next.enabled);
    }
  },

  setLogLevel: (logLevel) => {
    const prev = get().logLevel;
    set({ logLevel });
    get().commands.setLogLevel?.(logLevel);
    if (prev !== logLevel) {
      logUserAction('logs.level', { from: prev, to: logLevel });
    }
  },

  setLogStats: (logStats) => set({ logStats }),
  setAssetCacheSummary: (assetCacheSummary) => set({ assetCacheSummary }),
  setPhysicsError: (physicsError) => set({ physicsError }),

  clearNonIdentityWebCaches: async (options) => {
    const result = await clearAllWebCachesPreservingIdentity({
      ...options,
      beforeClear: async () => {
        if (options?.beforeClear) {
          await options.beforeClear();
        } else {
          await get().commands.clearAssetCache?.();
        }
      },
    });
    set((s) => ({
      assetCacheSummary: null,
      logStats: null,
      physicsError: null,
      ...(result.desktopResult?.renderStopped
        ? {
            renderStatus: {
              ...s.renderStatus,
              running: false,
              shmName: '',
            },
          }
        : {}),
    }));
    return result;
  },

  setVt13State: (vt13State) => {
    set({ vt13State });
    get().commands.onVt13Input?.(vt13State);
  },

  patchVt13State: (patch) => {
    const next: Vt13ControlState = { ...get().vt13State, ...patch };
    set({ vt13State: next });
    get().commands.onVt13Input?.(next);
  },

  pushToast: (kind, message, durationMs = 3600, dedupeKey) => {
    const now = Date.now();
    if (dedupeKey) {
      const existing = get().toastNotifications.find((t) => t.dedupeKey === dedupeKey);
      if (existing) {
        set((s) => ({
          toastNotifications: s.toastNotifications.map((t) =>
            t.id === existing.id
              ? { ...t, kind, message, createdAtMs: now, durationMs }
              : t,
          ),
        }));
        return existing.id;
      }
    }
    toastSeq += 1;
    const id = `toast-${toastSeq}-${now}`;
    const item: ToastItem = {
      id,
      kind,
      message,
      createdAtMs: now,
      durationMs,
      ...(dedupeKey ? { dedupeKey } : {}),
    };
    set((s) => ({
      toastNotifications: [...s.toastNotifications.slice(-4), item],
    }));
    return id;
  },

  dismissToast: (id) =>
    set((s) => ({
      toastNotifications: s.toastNotifications.filter((t) => t.id !== id),
    })),

  dismissToastByKey: (key) => {
    const item = get().toastNotifications.find(t => t.dedupeKey === key);
    if (item) get().dismissToast(item.id);
  },

  clearToasts: () => set({ toastNotifications: [] }),

  registerCommands: (commands) =>
    set((s) => ({
      commands: { ...s.commands, ...commands },
    })),

  clearCommands: () => set({ commands: {} }),

  resetStore: () => set(createInitialDataState(false)),
}));
