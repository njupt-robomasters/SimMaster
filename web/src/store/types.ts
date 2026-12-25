import type {
  ArenaId,
  AssetCacheSummary,
  ControlSource,
  EngineCapabilities,
  KeyBindingsConfig,
  LobbyRules,
  LogLevel,
  LogStorageStats,
  MatchSnapshot,
  McuBoardTelemetry,
  OscilloscopeSample,
  PlayerIdentityRecord,
  RelayEndpointConfig,
  RenderBackendId,
  RenderQualityConfig,
  RoomDirectoryEntry,
  RoomMemberView,
  SensorsBridgeStatus,
  TeamSide,
  TurnConfig,
  VenueId,
} from '@/contracts';
import type { SupportedLanguage } from '@/i18n';

export type AppScreen = 'menu' | 'solo-setup' | 'lobby' | 'room' | 'arena';

export type OverlayId =
  | 'settings'
  | 'oscilloscope'
  | 'vt13'
  | 'touchEditor'
  | 'identityModal'
  | 'takeoverPrompt';

export type SettingsTabId = 'graphics' | 'robot' | 'controls' | 'system';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  message: string;
  createdAtMs: number;
  durationMs: number;
}

export interface ArenaCatalogEntry {
  id: ArenaId;
  labelKey: string;
  format: 'LAB' | '1V1' | '3V3' | '7V7';
  minimapPath: string;
  maxMembers: number;
  redSeatIds: number[];
  blueSeatIds: number[];
}

export interface VenueCatalogEntry {
  id: VenueId;
  labelKey: string;
}

export interface RobotCatalogEntry {
  profileId: string;
  displayNameKey: string;
  displayNameOverride?: string;
  chassisSummaryKey: string;
  chassisSummaryOverride?: string;
  roles: string[];
  capabilitySlots: string[];
  canStrafe: boolean;
  canJump: boolean;
  isCustomImported?: boolean;
  boardCount?: number;
}

export interface AudioConfig {
  enabled: boolean;
  bgmVolume: number; // 0..1
  sfxVolume: number; // 0..1
}

export interface Vt13ControlState {
  leftX: number; // -1..1
  leftY: number; // -1..1
  rightX: number; // -1..1
  rightY: number; // -1..1
  wheel: number; // -1..1
  modeSwitch: 'C' | 'N' | 'S';
  trigger: boolean;
  fn1: boolean;
  fn2: boolean;
  pause: boolean;
  power: boolean;
  leds: [boolean, boolean, boolean, boolean];
  pressedKeys: Record<string, boolean>;
}

export interface CreateRoomParams {
  roomName: string;
  arenaId: ArenaId;
  venueId: VenueId;
  password?: string;
  rules: LobbyRules;
}

export interface RobotPhysicsParamsPatch {
  chassisPowerLimitWatts?: number;
  muzzleSpeedMps?: number;
}

/**
 * Command bus hooks wired by `App.tsx` to concrete session, renderer, network,
 * local engine, asset manager, and offline logger services.
 */
export interface AppCommandBus {
  wakeupLocalEngine?: () => Promise<void> | void;
  openDesktopDownload?: () => void;
  requestControlTakeover?: () => Promise<void> | void;
  switchRenderBackend?: (backendId: RenderBackendId) => Promise<void> | void;
  applyRenderQuality?: (quality: RenderQualityConfig) => void;
  startSoloSession?: (params: {
    arenaId: ArenaId;
    venueId: VenueId;
    profileId: string;
    robotId: number;
    team: TeamSide;
    controlSource: ControlSource;
  }) => Promise<void> | void;
  leaveToMenu?: () => Promise<void> | void;
  importRobotZip?: (file: File) => Promise<RobotCatalogEntry | void> | void;

  // Multiplayer & Room
  refreshRooms?: () => Promise<void> | void;
  createRoom?: (params: CreateRoomParams) => Promise<void> | void;
  joinRoom?: (entry: RoomDirectoryEntry, password?: string) => Promise<void> | void;
  joinRoomByCode?: (roomCode: string, password?: string) => Promise<void> | void;
  importRoomShareCode?: (shareCode: string) => Promise<void> | void;
  copyRoomShareCode?: () => Promise<string | void> | string | void;
  leaveRoom?: () => Promise<void> | void;
  setReady?: (ready: boolean) => Promise<void> | void;
  selectSeat?: (robotId: number, role: 0 | 1) => Promise<void> | void;
  kickMember?: (peerId: string) => Promise<void> | void;
  startMatch?: () => Promise<void> | void;
  updateLobbyRules?: (rules: LobbyRules) => Promise<void> | void;
  probeRelay?: (relayId: string, url: string) => Promise<{ ok: boolean; latencyMs: number | null }>;
  saveRelays?: (relays: RelayEndpointConfig[]) => void;
  saveTurnConfig?: (config: TurnConfig) => void;
  toggleLanWebServer?: (enabled: boolean) => Promise<void> | void;

  // Identity
  createIdentity?: (displayName: string) => Promise<PlayerIdentityRecord>;
  importIdentity?: (identityCode: string, displayNameOverride?: string) => Promise<PlayerIdentityRecord>;
  renameIdentity?: (displayName: string) => Promise<PlayerIdentityRecord | void> | void;

  // MCU, Sensors & Robot Params
  toggleMcuGdb?: (boardId: string, enabled: boolean) => Promise<void> | void;
  restartMcuBoard?: (boardId: string) => Promise<void> | void;
  updateSensorsConfig?: (patch: Partial<SensorsBridgeStatus>) => Promise<void> | void;
  updateRobotParams?: (patch: RobotPhysicsParamsPatch) => Promise<void> | void;
  onVt13Input?: (state: Vt13ControlState) => void;

  // Asset Cache, Logs & System
  refreshAssetManifest?: () => Promise<void> | void;
  clearAssetCache?: () => Promise<void> | void;
  setLogLevel?: (level: LogLevel) => void;
  exportDiagnosticLogsZip?: () => Promise<void> | void;
  syncKeyBindings?: (bindings: KeyBindingsConfig) => void;
  syncAudioConfig?: (audio: AudioConfig) => void;
  syncLanguage?: (lang: SupportedLanguage) => void;
}

export type EngineCapabilityKey = keyof Pick<
  EngineCapabilities,
  | 'localEngineConnected'
  | 'isElectronShell'
  | 'canRunRenodeMcu'
  | 'canBridgeWslSensors'
  | 'canOfflineLanMdns'
  | 'canHostLanWebServer'
  | 'canUseNativeSimRender'
  | 'allowDirectControlInRoom'
  | 'hasWebGpu'
  | 'isSecureContext'
>;
