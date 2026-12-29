import type {
  ArenaId,
  AssetCacheSummary,
  CameraMode,
  ControlSource,
  EngineCapabilities,
  GpuPreference,
  HostMigrationSnapshot,
  KeyBindingsConfig,
  LobbyRules,
  LogLevel,
  LogStorageStats,
  MatchSnapshot,
  McuBackend,
  McuBoardTelemetry,
  NativeKeyBindingsConfig,
  OscilloscopeSample,
  PlayerActionKind,
  PlayerIdentityRecord,
  RelayEndpointConfig,
  RenderBackendId,
  RenderPropState,
  RenderQualityConfig,
  RoomDirectoryEntry,
  RoomMemberView,
  SensorsBridgeStatus,
  TeamSide,
  TurnConfig,
  VenueId,
} from '@/contracts';
import type {
  AppScreen,
  BootRestoreDecision,
  PersistedScreen,
  PersistedSessionSnapshot,
  PersistedSessionState,
} from '@/contracts/SessionPersistenceTypes';
import type { DesktopHandoffState } from '@/app/desktopHandoff';
import type { DesktopUpdateStage } from '@/ui/common/DesktopUpdateBanner';
import type { LanguagePreference } from '@/i18n';

export type {
  AppScreen,
  BootRestoreDecision,
  DesktopHandoffState,
  PersistedScreen,
  PersistedSessionSnapshot,
  PersistedSessionState,
};

export interface PendingGpuRestartState {
  gpuPreference: GpuPreference;
  restarting: boolean;
}

export type DesktopUpdateMode = 'desktop-release' | 'web-desktop-outdated';

export type McuRuntimePhase = 'idle' | 'starting' | 'running' | 'error';

export interface McuRuntimeTelemetry {
  /** Observed backend for this seat, independent of the local controller preference. */
  backend?: McuBackend;
  phase: McuRuntimePhase;
  /** Real-time factor (0 while idle/starting/error). */
  rtf: number;
  /** Process/MCU load percentage (-1 when unavailable). */
  loadPct: number;
  /** Host system CPU percentage (-1 when unavailable). */
  systemCpuPct: number;
  error: string | null;
}

export const DEFAULT_MCU_RUNTIME: McuRuntimeTelemetry = {
  phase: 'idle',
  rtf: 0,
  loadPct: -1,
  systemCpuPct: -1,
  error: null,
};

export interface DesktopUpdateState {
  mode: DesktopUpdateMode;
  status?: 'idle' | 'checking' | 'update-available' | 'up-to-date' | 'offline' | 'no-stable-release' | 'missing-platform' | 'rate-limited';
  currentVersion: string;
  latestVersion?: string;
  tagName?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string | null;
  assetUrl?: string | null;
  assetSizeBytes?: number | null;
  sha256Url?: string | null;
  stage?: DesktopUpdateStage;
  downloadedBytes?: number;
  totalBytes?: number | null;
  percent?: number | null;
  bytesPerSec?: number | null;
  errorMessage?: string | null;
  fallbackManualPath?: string | null;
  updatedFromVersion?: string | null;
  dismissed?: boolean;
}

export type OverlayId =
  | 'settings'
  | 'playerSettings'
  | 'oscilloscope'
  | 'positionIndicators'
  | 'vt13'
  | 'touchEditor'
  | 'identityModal'
  | 'takeoverPrompt';

export type SettingsTabId = 'graphics' | 'robot' | 'controls' | 'system';

export type SystemPreferencesTabId = 'general' | 'identity' | 'network' | 'about';

export type SettingsOverlayMode = 'esc-confirm' | 'system-preferences';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export type SensorPeripheralKey = 'serial' | 'camera' | 'mid360';
export type SensorPendingAction = 'mounting' | 'unmounting';
export type SensorPendingTransitions = Partial<Record<SensorPeripheralKey, SensorPendingAction>>;

export interface ToastItem {
  id: string;
  kind: ToastKind;
  message: string;
  createdAtMs: number;
  durationMs: number;
  dedupeKey?: string;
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
  hasFold?: boolean;
  hasLegs?: boolean;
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
  /** Host the room in-place without resetting the active arena session or robot seat. */
  preserveArenaSession?: boolean;
}

export interface RobotPhysicsParamsPatch {
  chassisPowerLimitWatts?: number;
  muzzleSpeedMps?: number;
  directControlMoveSpeedMps?: number;
  directControlSpinRateRadS?: number;
  directControlMoveAccelMps2?: number;
  directControlSpinAccelRadS2?: number;
  jumpHeightM?: number;
  wheelFriction?: number;
  superCapEnabled?: boolean;
  chassisUnlimitedPower?: boolean;
  projectileMuzzleSpeedMps?: number;
  directControlFireRateHz?: number;
  projectileSpeedRangeMps?: number;
  heavyMuzzleSpeedMps?: number;
  heavySpeedRangeMps?: number;
  dispersionDistanceM?: number;
  directControlHeatProtectionEnabled?: boolean;
  autoAimMode?: 'off' | 'enemy' | 'both';
  autoAimFovDeg?: number;
}

/**
 * Command bus hooks wired by `App.tsx` to concrete session, renderer, network,
 * local engine, asset manager, and offline logger services.
 */
export interface AppCommandBus {
  wakeupLocalEngine?: () => Promise<void> | void;
  switchToDesktop?: () => void;
  launchLocalEngine?: () => Promise<void> | void;
  openDesktopDownload?: () => void;
  reclaimFromDesktop?: () => void;
  cancelDesktopHandoff?: () => void;
  checkDesktopUpdates?: () => Promise<void> | void;
  downloadAndInstallDesktopUpdate?: () => Promise<void> | void;
  openDesktopManualDownload?: (url?: string) => void;
  requestControlTakeover?: () => Promise<void> | void;
  switchRenderBackend?: (backendId: RenderBackendId) => Promise<void> | void;
  applyRenderQuality?: (quality: RenderQualityConfig) => void;
  restartDesktopForGpuChange?: () => Promise<void> | void;
  previewArena?: (arenaId: ArenaId, venueId: VenueId) => Promise<void> | void;
  startSoloSession?: (params: {
    arenaId: ArenaId;
    venueId: VenueId;
    profileId: string;
    robotId: number;
    team: TeamSide;
    controlSource: ControlSource;
    initialCameraMode?: CameraMode;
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
  retryRoomConnection?: () => Promise<void> | void;
  setReady?: (ready: boolean) => Promise<void> | void;
  selectSeat?: (robotId: number, role: 0 | 1, controlSource?: ControlSource) => Promise<void> | void;
  setMemberAdmin?: (peerId: string, isAdmin: boolean) => Promise<void> | void;
  revokeAllAdmins?: () => boolean;
  transferHost?: (peerId: string) => boolean;
  kickMember?: (peerId: string) => Promise<void> | void;
  startMatch?: () => Promise<void> | void;
  updateLobbyRules?: (rules: LobbyRules) => Promise<void> | void;
  probeRelay?: (relayId: string, url: string) => Promise<{ ok: boolean; latencyMs: number | null }>;
  saveRelays?: (relays: RelayEndpointConfig[]) => void;
  saveTurnConfig?: (config: TurnConfig) => void;

  // Identity
  createIdentity?: (displayName: string) => Promise<PlayerIdentityRecord>;
  importIdentity?: (identityCode: string, displayNameOverride?: string) => Promise<PlayerIdentityRecord>;
  renameIdentity?: (displayName: string) => Promise<PlayerIdentityRecord | void> | void;

  // MCU, Sensors & Robot Params
  toggleMcuGdb?: (boardId: string, enabled: boolean) => Promise<void> | void;
  restartMcuBoard?: (boardId: string) => Promise<void> | void;
  updateSensorsConfig?: (
    patch: Partial<SensorsBridgeStatus>,
  ) => Promise<SensorsBridgeStatus | null | void> | void;
  updateRobotParams?: (patch: RobotPhysicsParamsPatch) => Promise<void> | void;
  onVt13Input?: (state: Vt13ControlState) => void;

  // Asset Cache, Logs & System
  refreshAssetManifest?: () => Promise<void> | void;
  clearAssetCache?: () => Promise<void> | void;
  setLogLevel?: (level: LogLevel) => void;
  syncLogPolicy?: (policy: { level?: LogLevel; maxBytes?: number; retentionDays?: number }) => void;
  exportDiagnosticLogsZip?: () => Promise<void> | void;
  syncKeyBindings?: (bindings: NativeKeyBindingsConfig) => void;
  syncAudioConfig?: (audio: AudioConfig) => void;
  syncLanguage?: (lang: LanguagePreference) => void;

  // In-Arena Official Referee, Props, Camera & Vehicle Controls
  selectCameraMode?: (mode: CameraMode) => void;
  sendPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
  selectPracticeRune?: (large: boolean) => void;
  setRobotPerformance?: (
    robotId: number,
    chassisPriority: 'health' | 'power',
    weaponPriority: 'cooling' | 'burst',
  ) => boolean;
  applyRefereeCommand?: (action: string, targetId?: number, value?: number) => void;
  applyPropOverride?: (patch: Partial<RenderPropState>) => void;
  locatePropCamera?: (prop: string, team: 'red' | 'blue') => void;
  launchDartTest?: (team: 'red' | 'blue', target: string) => void;
  editScoreboardField?: (field: string, team: 'red' | 'blue' | 'neutral', value: number) => void;
  switchPlayerRobot?: (config: {
    team: TeamSide;
    robotId: number;
    profileId: string;
    controlSource: ControlSource;
  }) => Promise<void> | void;
}

export type EngineCapabilityKey = keyof Pick<
  EngineCapabilities,
  | 'localEngineConnected'
  | 'isElectronShell'
  | 'canUseOpenOcd'
  | 'canBridgeWslSensors'
  | 'canUseNativeRender'
  | 'allowDirectControlInRoom'
  | 'hasWebGpu'
  | 'isSecureContext'
>;
