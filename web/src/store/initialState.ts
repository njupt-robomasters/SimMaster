import {
  createInitialDesktopHandoffState,
  DEFAULT_LOBBY_RULES,
  DEFAULT_VENUE_ID,
  DEFAULT_WEB_CAPABILITIES,
  NATIVE_KEY_BINDINGS,
  type ControlLeaseState,
  type RenderStats,
  type RenderStatus,
  type SimPerformanceStats,
} from '@/contracts';
import { isMobileArena } from '@/platform/PhoneViewport';
import { fromPersistedScreen, loadFreshPersistedSession } from '@/platform/SessionStorage';
import {
  displayRenderQuality,
  readUserPreferences,
  resolveHydratedKeyBindings,
  resolveHydratedRobotActionKeyBindings,
} from '@/platform/UserPreferencesStore';
import { initialWebBackend } from '@/platform/WebGpuRecovery';
import { readPersistedAudioSettings } from '@/audio';
import { offlineLogger } from '@/logging';
import { APP_BUILD_ID } from '@/version';
import { detectInitialLanguagePreference } from '@/i18n';
import {
  DEFAULT_ARENAS,
  DEFAULT_AUDIO_CONFIG,
  DEFAULT_RELAYS,
  DEFAULT_ROBOTS,
  DEFAULT_SENSORS_STATUS,
  DEFAULT_VENUES,
  DEFAULT_VT13_STATE,
} from './catalog';
import { DEFAULT_MCU_RUNTIME, type AudioConfig } from './types';
import type { AppStoreData, OpenOverlaysState } from './appState';

export const INITIAL_OVERLAYS: OpenOverlaysState = {
  settings: false,
  playerSettings: false,
  oscilloscope: false,
  positionIndicators: false,
  vt13: false,
  touchEditor: false,
  identityModal: false,
  takeoverPrompt: false,
};

export const INITIAL_LEASE: ControlLeaseState = {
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

export const INITIAL_RENDER_STATUS: RenderStatus = {
  available: false,
  running: false,
  shmName: '',
  width: 1280,
  height: 720,
  backendName: '光追渲染器',
  activeGpu: '',
};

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
    screen: screen === 'room' ? 'lobby' as const : screen,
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

export function createInitialDataState(hydrateFromStorage = false): AppStoreData {
  const hydrated = hydrateFromStorage ? readHydratedSessionInitials() : null;
  const savedPrefs = hydrateFromStorage ? readUserPreferences() : null;
  const handheld = isMobileArena();
  const activeRenderBackendId = initialWebBackend(savedPrefs?.activeRenderBackendId);
  const initialArenaId = hydrated?.arenaId ?? 'rmuc2027_7v7';
  return {
    screen: hydrated?.screen ?? 'menu',
    openOverlays: { ...INITIAL_OVERLAYS },
    settingsTab: 'graphics',
    systemPreferencesTab: 'general',
    settingsOverlayMode: 'system-preferences',
    pendingIdentityAction: null,
    desktopSystemUsername: null,
    engineOsPlatform: null,
    cameraMode: hydrated?.cameraMode ?? 3,
    bootDecision: null,
    language: detectInitialLanguagePreference(),
    capabilities: {
      ...DEFAULT_WEB_CAPABILITIES,
      availableRenderBackends: [...DEFAULT_WEB_CAPABILITIES.availableRenderBackends],
    },
    lease: { ...INITIAL_LEASE },
    isEngineConnecting: false,
    desktopUpdateState: null,
    desktopHandoffState: createInitialDesktopHandoffState(),
    handheld,
    renderQuality: displayRenderQuality(handheld, savedPrefs ?? undefined),
    activeRenderBackendId,
    renderContextRevision: 0,
    renderStarting: false,
    renderStats: {
      ...INITIAL_RENDER_STATS, activeArenaId: initialArenaId, backendId: activeRenderBackendId,
      backendBadge: activeRenderBackendId === 'three-webgl2' ? 'WebGL2' : INITIAL_RENDER_STATS.backendBadge,
    },
    availableGpus: [],
    autoAimFovPreviewDeg: null,
    arenaCatalog: DEFAULT_ARENAS.map((a) => ({ ...a, redSeatIds: [...a.redSeatIds], blueSeatIds: [...a.blueSeatIds] })),
    venueCatalog: DEFAULT_VENUES.map((v) => ({ ...v })),
    robotCatalog: DEFAULT_ROBOTS.map((r) => ({ ...r, roles: [...r.roles], capabilitySlots: [...r.capabilitySlots] })),
    arenaId: initialArenaId,
    venueId: hydrated?.venueId ?? DEFAULT_VENUE_ID,
    selectedProfileId: hydrated?.selectedProfileId ?? DEFAULT_ROBOTS[0].profileId,
    selectedTeam: hydrated?.selectedTeam ?? 'red',
    selectedRobotId: hydrated?.selectedRobotId ?? 3,
    controlSource: handheld ? 'direct' : hydrated?.controlSource ?? 'direct',
    matchSnapshot: null,
    minimapRobots: [],
    perfStats: { ...INITIAL_PERF_STATS },
    mcuRuntime: { ...DEFAULT_MCU_RUNTIME },
    mcuBoards: [],
    sensorsStatus: { ...DEFAULT_SENSORS_STATUS, availableWslDistros: [...DEFAULT_SENSORS_STATUS.availableWslDistros] },
    sensorsPending: {},
    renderStatus: { ...INITIAL_RENDER_STATUS },
    oscilloscopeSamples: [],
    oscilloscopeRevision: 0,
    identity: null,
    rooms: [],
    currentRoom: null,
    roomMembers: [],
    hostUid: null,
    ownerUid: null,
    roomConnectionNotice: null,
    lobbyRules: { ...DEFAULT_LOBBY_RULES },
    relays: DEFAULT_RELAYS.map((r) => ({ ...r })),
    keyBindings: savedPrefs?.keyBindings
      ? resolveHydratedKeyBindings(savedPrefs.keyBindings)
      : { ...NATIVE_KEY_BINDINGS },
    robotActionKeyBindings: savedPrefs?.robotActionKeyBindings
      ? resolveHydratedRobotActionKeyBindings(savedPrefs.robotActionKeyBindings)
      : {},
    audioConfig: hydrateFromStorage ? readInitialAudioConfig() : { ...DEFAULT_AUDIO_CONFIG },
    logLevel: hydrateFromStorage ? offlineLogger.getLevel() : 'Info',
    logStats: null,
    assetCacheSummary: null,
    physicsError: null,
    vt13State: { ...DEFAULT_VT13_STATE, leds: [...DEFAULT_VT13_STATE.leds], pressedKeys: {} },
    toastNotifications: [],
    commands: {},
  };
}
