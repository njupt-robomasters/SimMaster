import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import type { RobotParameters } from '@/sim/types';
import type {
  ArenaId,
  AssetCacheSummary,
  CameraMode,
  ControlLeaseState,
  ControlSource,
  EngineCapabilities,
  GpuAdapterInfo,
  LobbyRules,
  LogLevel,
  LogStorageStats,
  MatchSnapshot,
  McuBoardTelemetry,
  MinimapRobotPose,
  NativeKeyBindingsConfig,
  OscilloscopeSample,
  PlayerIdentityRecord,
  RelayEndpointConfig,
  RenderBackendId,
  RenderQualityConfig,
  RenderStats,
  RenderStatus,
  RoomDirectoryEntry,
  RoomMemberView,
  SensorsBridgeStatus,
  SimPerformanceStats,
  TeamSide,
  VenueId,
} from '@/contracts';
import type { BootRestoreDecision } from '@/app/SessionPersistence';
import type { LanguagePreference } from '@/i18n';
import type {
  AppCommandBus,
  AppScreen,
  ArenaCatalogEntry,
  AudioConfig,
  DesktopHandoffState,
  DesktopUpdateState,
  McuRuntimeTelemetry,
  RobotCatalogEntry,
  SensorPendingTransitions,
  SettingsOverlayMode,
  SettingsTabId,
  SystemPreferencesTabId,
  ToastItem,
  VenueCatalogEntry,
  Vt13ControlState,
} from './types';
import type { StoreApi } from 'zustand';
import type { NavigationActions } from './navigationActions';
import type { EngineActions } from './engineActions';
import type { RenderActions } from './renderActions';
import type { SelectionActions } from './selectionActions';
import type { TelemetryActions } from './telemetryActions';
import type { RoomActions } from './roomActions';
import type { PreferenceActions } from './preferenceActions';
import type { NotificationActions } from './notificationActions';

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

export interface AppStoreData {
  // Navigation & Overlays
  screen: AppScreen;
  openOverlays: OpenOverlaysState;
  settingsTab: SettingsTabId;
  systemPreferencesTab: SystemPreferencesTabId;
  settingsOverlayMode: SettingsOverlayMode;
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
  activeRenderBackendId: RenderBackendId;
  renderContextRevision: number;
  renderStarting: boolean;
  renderStats: RenderStats;
  availableGpus: GpuAdapterInfo[];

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
  hostUid: string | null;
  ownerUid: string | null;
  roomConnectionNotice: RoomConnectionNotice | null;
  lobbyRules: LobbyRules;
  relays: RelayEndpointConfig[];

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
}

export interface AppStoreState extends AppStoreData,
  NavigationActions,
  EngineActions,
  RenderActions,
  SelectionActions,
  TelemetryActions,
  RoomActions,
  PreferenceActions,
  NotificationActions {
  resetStore: () => void;
}

export type CreateActions<T> = (
  set: StoreApi<AppStoreState>['setState'],
  get: StoreApi<AppStoreState>['getState'],
) => T;
