import type { ClientKind, ControlLeaseState, EngineCapabilities } from './EngineCapabilities';
import type { GpuAdapterInfo, QuatTuple, Vec3Tuple } from './IRenderBackend';
import type {
  CameraLiveSettings,
  MatchSnapshot,
  McuBoardTelemetry,
  SensorSerialPortConfig,
  SensorsBridgeStatus,
} from './ISimulationSession';

import type * as Mcu from './McuProtocol';

export type * from './McuProtocol';
export type { CameraLiveSettings };

export const LOCAL_ENGINE_DEFAULT_PORT = 18740;
export const LOCAL_ENGINE_PORT_RANGE = [18740, 18741, 18742, 18743, 18744] as const;
export const LOCAL_ENGINE_PROTOCOL_VERSION = 1;

/**
 * Binary header for Web and native industrial cameras -> SimMaster.Engine/Sensors bridge.
 * 32-byte little-endian header:
 *  0..3:   uint32 magic = 0x534D4943 ("SMIC")
 *  4..7:   uint32 codec (1 = MJPEG, 2 = H264 AnnexB, 3 = RGBA8, 4 = BayerRG8)
 *  8..11:  uint32 width
 * 12..15:  uint32 height
 * 16..23:  uint64 timestampNs
 * 24..27:  uint32 seq
 * 28..31:  uint32 payloadLength
 * 32..end: payload bytes
 */
export const SMIC_MAGIC = 0x534d4943;
export const SMIC_HEADER_BYTES = 32;
export const enum SmicCodec {
  Mjpeg = 1,
  H264 = 2,
  Rgba8 = 3,
  BayerRg8 = 4,
}

/**
 * Binary header for Web -> SimMaster.Engine MID-360 LiDAR point-cloud feed.
 * 32-byte little-endian header:
 *  0..3:   uint32 magic = 0x534D4C44 ("SMLD")
 *  4..7:   uint32 flags (0 = XYZ float32[3] 12B/pt, 1 = XYZ + reflectivity u8 + tag u8 + pad u16 16B/pt)
 *  8..11:  uint32 sensorIndex
 * 12..15:  uint32 pointCount
 * 16..23:  uint64 timestampNs
 * 24..27:  uint32 seq
 * 28..31:  uint32 payloadLength
 * 32..end: packed point bytes
 */
export const SMLD_MAGIC = 0x534d4c44;
export const SMLD_HEADER_BYTES = 32;
export const enum SmldFlags {
  XyzFloat32 = 0,
  XyzReflectivityTag = 1,
}

/**
 * Canonical client -> engine WebSocket message types.
 * Guarded for exact cross-end parity by scripts/engine-contract.mjs and scripts/engine-hil.mjs.
 */
export const LOCAL_ENGINE_CLIENT_MESSAGE_TYPES = [
  'engine.hello',
  'engine.ping',
  'control.takeover',
  'sim.startArena',
  'sim.playerAction',
  'sim.refereeCommand',
  'sim.refereeSync',
  'sim.propSync',
  'sim.remotePoses',
  'mcu.startHil',
  'mcu.stopHil',
  'mcu.updateConfig',
  'mcu.scopeSubscribe',
  'mcu.loadFirmware',
  'mcu.resetBoard',
  'mcu.openOcdToggle',
  'mcu.vt13',
  'mcu.triggerHit',
  'mcu.clearCustomUi',
  'sensors.mid360Frame',
  'sensors.configure',
  'sensors.wslList',
  'render.configure',
  'logs.bundleRequest',
  'logs.setPolicy',
] as const;

export type LocalEngineClientMessageType =
  (typeof LOCAL_ENGINE_CLIENT_MESSAGE_TYPES)[number];

/**
 * Canonical engine -> client WebSocket message types.
 * Guarded for exact cross-end parity by scripts/engine-contract.mjs and scripts/engine-hil.mjs.
 */
export const LOCAL_ENGINE_SERVER_MESSAGE_TYPES = [
  'engine.welcome',
  'engine.pong',
  'engine.error',
  'engine.statePush',
  'control.leaseChanged',
  'control.rejected',
  'mcu.hilStatus',
  'mcu.hilPose',
  'mcu.telemetry',
  'sensors.status',
  'sensors.wslList',
  'render.status',
  'logs.bundleResponse',
] as const;

export type LocalEngineServerMessageType =
  (typeof LOCAL_ENGINE_SERVER_MESSAGE_TYPES)[number];

export type LocalEngineMessageType =
  | LocalEngineClientMessageType
  | LocalEngineServerMessageType;

export interface LocalEngineEnvelope<T = unknown, TType extends string = string> {
  id?: string;
  type: TType;
  payload: T;
}

export interface EngineHelloPayload {
  protocolVersion: number;
  appVersion: string;
  clientId: string;
  clientKind: ClientKind;
  clientLabel: string;
  token?: string;
}

export interface EnginePongPayload {
  serverTimeMs: number;
  uptimeMs: number;
}

export interface EngineErrorPayload {
  code: string;
  message: string;
  requestType?: string | null;
}

export interface RenderAdapterDetail {
  id: string;
  vendorId: number;
  deviceId: number;
  unifiedMemory?: boolean;
  index: number;
  name: string;
  type: string;
  vramMb: number;
  hwRtCapable: boolean;
}

export type RenderRayFallback = 'off';
export type RenderStartupStage = 'arenas' | 'shaders' | 'accel' | 'ready' | (string & {});

export interface RenderProcessStatus {
  available: boolean;
  running: boolean;
  width: number;
  height: number;
  adapterDetails?: RenderAdapterDetail[] | null;
  /** Single-use capability returned only by a successful launch request. Never persist it. */
  ticket?: string | null;
  error?: string | null;
}

/** Viewport status assembled by the render client from v2 session notifications. */
export interface RenderStatus extends Omit<RenderProcessStatus, 'ticket'> {
  shmName: string;
  backendName: string; // e.g. "Render · D3D12" or "Render · Vulkan"
  activeGpu: string;
  activeAdapterIndex?: number;
  activeAdapterId?: string;
  adapterFallback?: boolean;
  hwRtCapable?: boolean;
  supportsPlanarReflections?: boolean;
  /** Effective mode after hardware failure. The user's preference is retained for the next adapter. */
  rayFallback?: RenderRayFallback;
  /** Optional real GPU utilization percentage (0..100) reported by native render telemetry. */
  gpuUtilizationPct?: number | null;
  /** Optional real per-frame render work duration in ms reported by native render telemetry. */
  renderWorkMs?: number | null;
  /** Optional startup stage reported by native render during initialization. */
  startupStage?: RenderStartupStage | null;
  /** Optional normalized startup progress in [0, 1]. */
  startupProgress?: number | null;
  /** Optional current item index within the active startup stage (e.g. shader 4 of 9). */
  startupCurrent?: number | null;
  /** Optional total item count within the active startup stage (e.g. 9 shaders). */
  startupTotal?: number | null;
  /** Whether native render is performing a cold shader compilation pass. */
  startupColdCompile?: boolean | null;
  /** Optional startup stage label reported by native render. */
  startupMessage?: string | null;
}

export const minEngineApiVersion = 2;
export type EngineHostMode = 'desktop-embedded' | 'standalone';

export interface EngineWelcomePayload {
  /** The engine can read the official asset tree directly. Imported robots still need a plan. */
  assetsLocal?: boolean;
  /** The local tree still has a custom overlay from the previous controller. */
  assetsOverridden?: boolean;
  /** Per-socket authorization for asset publication. Keep out of snapshots and logs. */
  assetSession?: string;
  engineApiVersion: number;
  hostMode: EngineHostMode;
  protocolVersion: number;
  engineVersion: string;
  enginePid: number;
  osPlatform: 'windows' | 'linux' | 'macos';
  capabilities: EngineCapabilities;
  lease: ControlLeaseState;
  gpus: GpuAdapterInfo[];
  render: RenderProcessStatus;
  sensors: SensorsBridgeStatus;
  mcuBoards: McuBoardTelemetry[];
  systemUserName?: string;
}

export interface EngineAssetEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface EngineAssetPlan {
  files: EngineAssetEntry[];
  /** Profile IDs whose local ECU and firmware this controller explicitly needs. Omitted means bodies only. */
  localRobotIds?: string[];
}

export interface EngineAssetDelta {
  missing: string[];
  local: boolean;
  ready: boolean;
}

export interface EngineAssetTransport {
  planAssets(plan: EngineAssetPlan, signal: AbortSignal): Promise<EngineAssetDelta>;
  putAsset(sha256: string, blob: Blob, signal: AbortSignal): Promise<void>;
  commitAssets(plan: EngineAssetPlan, signal: AbortSignal): Promise<void>;
}

export interface EngineControlTakeoverReq {
  clientId: string;
  reason?: string;
}

export interface ControlRejectedPayload {
  requestType: string;
  reason: string;
  activeControllerClientId: string | null;
  leaseEpoch: number;
}

export interface SimStartArenaPayload {
  arenaId: string;
  venueId?: string | null;
  profileId?: string | null;
  robotId: number;
}

export interface SimPlayerActionPayload {
  action: string;
  amount?: number | null;
  robotId?: number | null;
}

export interface SimRefereeCommandPayload {
  action: string;
  targetId?: number | null;
  value?: number | null;
  spawnPosition?: Vec3Tuple | null;
  spawnYawRad?: number | null;
}

export interface SimPropSyncPayload {
  redBaseOpening?: number;
  blueBaseOpening?: number;
  redBaseCrownOffsetMm?: number;
  blueBaseCrownOffsetMm?: number;
  redOutpostAngleRad?: number;
  blueOutpostAngleRad?: number;
  powerRuneAngleRad?: number;
  stationDoorOpenRed?: number;
  stationDoorOpenBlue?: number;
  redCoreJointDegrees?: number[] | null;
  blueCoreJointDegrees?: number[] | null;
  redCoreTracks?: number[] | null;
  blueCoreTracks?: number[] | null;
}

export interface RemoteRobotPosePayload {
  robotId: number;
  position: Vec3Tuple;
  orientation?: QuatTuple | null;
  radiusM?: number | null;
  halfHeightM?: number | null;
}

export interface SimRemotePosesPayload {
  robots: RemoteRobotPosePayload[];
}

export interface SensorsConfigurePayload {
  enabled?: boolean | null;
  cameraMode?: 'uvc-mjpeg' | 'hikvision-u3v' | null;
  cameraWidth?: number | null;
  cameraHeight?: number | null;
  cameraFps?: number | null;
  selectedWslDistro?: string | null;
  mid360UdpEnabled?: boolean | null;
  mid360SourceHost?: string | null;
  mid360TargetHost?: string | null;
  mid360TargetPort?: number | null;
  cdcSerialEnabled?: boolean | null;
  usbipPort?: number | null;
  cameraExposureMs?: number | null;
  cameraGainDb?: number | null;
  cameraVendorProduct?: string | null;
  cameraModelName?: string | null;
  cameraSerialNumber?: string | null;
  cameraCustomName?: string | null;
  cameraDeviceName?: string | null;
  cameraSymlink?: string | null;
  serialVendorProduct?: string | null;
  serialDeviceName?: string | null;
  serialSerialNumber?: string | null;
  serialSymlink?: string | null;
  serialConfigs?: Record<string, SensorSerialPortConfig | null> | null;
  lidarSourceIp?: string | null;
  lidarPointHz?: number | null;
  lidarImuHz?: number | null;
  lidarNoiseMm?: number | null;
}

export interface SensorsWslListResponse {
  distros: string[];
  selectedDistro: string;
}

export interface Mid360FramePoint {
  x: number;
  y: number;
  z: number;
  reflectivity?: number;
  tag?: number;
}

export interface Mid360ImuSample {
  timestampNs?: number;
  angularVelocity: Vec3Tuple;
  specificForce: Vec3Tuple;
}

export interface Mid360FrameBatch {
  sensorIndex?: number;
  timestampNs?: bigint | number;
  seq?: number;
  smldBase64?: string;
  points?: readonly Mid360FramePoint[];
  imu?: Mid360ImuSample | readonly Mid360ImuSample[];
}

export interface EngineLogsBundleResp {
  engineLogText: string;
  mcuLogText: string;
  renderLogText: string;
  generatedAtIso: string;
  desktopLogText?: string;
  /** Per-source capture limits and I/O failures, without filenames or host paths. */
  capture?: {
    truncated: Array<'engine' | 'mcu' | 'render' | 'desktop'>;
    desktopReadErrors: number;
    engineWriteErrors: number;
  };
}

export interface EngineLogsSetPolicyPayload {
  level?: 'Error' | 'Warn' | 'Info' | 'Debug';
  maxTotalBytes?: number;
  retentionDays?: number;
}

export interface EngineRenderConfigurePayload {
  enabled: boolean;
  width: number;
  height: number;
  adapterId?: string | null;
  arenaId?: string;
}

export interface EngineStatePushPayload {
  match?: MatchSnapshot;
  mcuBoards?: McuBoardTelemetry[];
  sensors?: SensorsBridgeStatus;
  render?: RenderProcessStatus;
  systemUserName?: string;
}

export interface LocalEngineClientPayloadMap {
  'engine.hello': EngineHelloPayload;
  'engine.ping': Record<string, never>;
  'control.takeover': EngineControlTakeoverReq;
  'sim.startArena': SimStartArenaPayload;
  'sim.playerAction': SimPlayerActionPayload;
  'sim.refereeCommand': SimRefereeCommandPayload;
  'sim.refereeSync': MatchSnapshot;
  'sim.propSync': SimPropSyncPayload;
  'sim.remotePoses': SimRemotePosesPayload;
  'mcu.startHil': Mcu.McuStartHilPayload;
  'mcu.stopHil': Mcu.McuStopHilPayload;
  'mcu.updateConfig': Mcu.McuUpdateConfigPayload;
  'mcu.scopeSubscribe': Mcu.McuScopeSubscribePayload;
  'mcu.loadFirmware': Mcu.McuLoadFirmwarePayload;
  'mcu.resetBoard': Mcu.McuResetBoardPayload;
  'mcu.openOcdToggle': Mcu.McuOpenOcdTogglePayload;
  'mcu.vt13': Mcu.McuVt13Payload;
  'mcu.triggerHit': Mcu.McuTriggerHitPayload;
  'mcu.clearCustomUi': Mcu.McuClearCustomUiPayload;
  'sensors.mid360Frame': Mid360FrameBatch;
  'sensors.configure': SensorsConfigurePayload;
  'sensors.wslList': Record<string, never>;
  'render.configure': EngineRenderConfigurePayload;
  'logs.bundleRequest': Record<string, never>;
  'logs.setPolicy': EngineLogsSetPolicyPayload;
}

export interface LocalEngineServerPayloadMap {
  'engine.welcome': EngineWelcomePayload;
  'engine.pong': EnginePongPayload;
  'engine.error': EngineErrorPayload;
  'engine.statePush': EngineStatePushPayload;
  'control.leaseChanged': ControlLeaseState;
  'control.rejected': ControlRejectedPayload;
  'mcu.hilStatus': Mcu.McuHilStatusPayload;
  'mcu.hilPose': Mcu.McuHilPosePayload;
  'mcu.telemetry': Mcu.McuTelemetryEventPayload;
  'sensors.status': SensorsBridgeStatus;
  'sensors.wslList': SensorsWslListResponse;
  'render.status': RenderProcessStatus;
  'logs.bundleResponse': EngineLogsBundleResp;
}

export type LocalEngineClientEnvelope = {
  [K in LocalEngineClientMessageType]: LocalEngineEnvelope<LocalEngineClientPayloadMap[K], K>;
}[LocalEngineClientMessageType];

export type LocalEngineServerEnvelope = {
  [K in LocalEngineServerMessageType]: LocalEngineEnvelope<LocalEngineServerPayloadMap[K], K>;
}[LocalEngineServerMessageType];
