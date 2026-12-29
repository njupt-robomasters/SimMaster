import type { ClientKind, ControlLeaseState, EngineCapabilities, McuBackend } from './EngineCapabilities';
import type { GpuAdapterInfo, QuatTuple, Vec3Tuple } from './IRenderBackend';
import type {
  CameraLiveSettings,
  MatchSnapshot,
  McuBoardTelemetry,
  SensorsBridgeStatus,
  SensorSerialNodeInfo,
  SightGraphicPrimitive,
} from './ISimulationSession';

export type { CameraLiveSettings };

export const LOCAL_ENGINE_DEFAULT_PORT = 18740;
export const LOCAL_ENGINE_PORT_RANGE = [18740, 18741, 18742, 18743, 18744] as const;
export const LOCAL_ENGINE_PROTOCOL_VERSION = 1;

/**
 * Binary header for Three.js secondary industrial camera -> SimMaster.Engine/Sensors bridge.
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
 * Guarded for exact cross-end parity by backend/SimMaster.Engine.Tests/LocalEngineProtocolParityTests.cs.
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
  'mcu.setGdb',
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
 * Guarded for exact cross-end parity by backend/SimMaster.Engine.Tests/LocalEngineProtocolParityTests.cs.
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

export type RenderRayFallback = 'simulated' | 'off';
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
  supportsSimulatedRayTracing?: boolean;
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
  spawnPosition?: Vec3Tuple | null;
  spawnYawRad?: number | null;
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

export interface McuStartHilPayload {
  poseShmVersion?: number;
  backend?: McuBackend | null;
  gdbEnabled?: boolean | null;
  gdbPort?: number | null;
  tclPort?: number | null;
  arenaId?: string | null;
  profileId?: string | null;
  robotId?: number | null;
  boardId?: string | null;
  firmwarePath?: string | null;
  mips?: number | null;
  wheelFriction?: number | null;
  supplyVoltage?: number | null;
  batteryResistanceMilliOhm?: number | null;
  publishHz?: number | null;
  spawnPosition?: Vec3Tuple | null;
  spawnYawRad?: number | null;
  chassisUnlimitedPower?: boolean | null;
  superCapEnabled?: boolean | null;
  muzzleSpeedRangeMps?: number | null;
  ballisticDispersionDistM?: number | null;
}

export interface McuScopeSubscribePayload {
  enabled: boolean;
}

export interface McuUpdateConfigPayload {
  wheelFriction?: number | null;
  supplyVoltage?: number | null;
  batteryResistanceMilliOhm?: number | null;
  chassisUnlimitedPower?: boolean | null;
  superCapEnabled?: boolean | null;
  muzzleSpeedRangeMps?: number | null;
  ballisticDispersionDistM?: number | null;
}

export interface McuStopHilPayload {
  reason?: string | null;
}

export interface McuLoadFirmwarePayload {
  profileId?: string | null;
  boardId: string;
  firmwarePath: string;
  mips?: number | null;
}

export interface McuResetBoardPayload {
  boardId: string;
  action?: string | null;
}

export interface McuOpenOcdTogglePayload {
  enabled: boolean;
  boardId?: string | null;
  gdbPort?: number | null;
  tclPort?: number | null;
}

export interface McuVt13Payload {
  mode?: number;
  leftX?: number;
  leftY?: number;
  rightX?: number;
  rightY?: number;
  wheel?: number;
  pause?: boolean;
  fn1?: boolean;
  fn2?: boolean;
  trigger?: boolean;
  mouseX?: number;
  mouseY?: number;
  mouseZ?: number;
  mouseLeft?: boolean;
  mouseRight?: boolean;
  mouseMiddle?: boolean;
  keys?: number;
  disconnected?: boolean;
}

export interface McuTelemetryEventPayload {
  boards: McuBoardTelemetry[];
}

export interface McuMotorTelemetry {
  name: string;
  boardId: string;
  canBus: string;
  online: boolean;
  powered: boolean;
  angleRad: number;
  speedRadS: number;
  torqueNm: number;
  targetTorqueNm: number;
  commandHz: number;
  feedbackHz: number;
}

export interface HilShotEvent {
  speedMps: number;
  origin: Vec3Tuple;
  velocity: Vec3Tuple;
}

export interface McuTriggerHitPayload {
  armorId: number;
  reason?: number;
  hitPosXMm?: number;
  hitPosYMm?: number;
}

export type McuClearCustomUiPayload = Record<string, never>;

export interface McuEnergyTelemetry {
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  thrustScale: number;
  cutSeconds: number;
  capacitorEnabled: boolean;
  limitEnabled: boolean;
  limitW: number;
}

export interface McuBatteryTelemetry {
  openCircuitV: number;
  resistanceMilliOhm: number;
  voltageV: number;
  currentA: number;
  dropV: number;
  powerW: number;
}

export interface McuCapacitorTelemetry {
  connected: boolean;
  converterEnabled: boolean;
  busVoltageV: number;
  busCurrentA: number;
  outputCurrentA: number;
  terminalV: number;
  openCircuitV: number;
  currentA: number;
  energyJ: number;
  capacityJ: number;
  virtualBufferJ: number;
  targetPowerW: number;
}

export interface McuScopeSample {
  mcuTimeUs: number;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalYawRad: number;
  gimbalPitchRad: number;
  motors: McuMotorTelemetry[];
  energy: McuEnergyTelemetry;
  battery: McuBatteryTelemetry;
  capacitor: McuCapacitorTelemetry;
  launcherRateHz: number;
  lastShotSpeedMps?: number | null;
  shotCount: number;
}

export interface McuHilPosePayload {
  phase?: McuHilStatusPayload['phase'];
  rtf?: number;
  loadPct?: number;
  hostCpuPct?: number;
  cpuUsagePct?: number;
  gdbEnabled?: boolean;
  gdbBoardId?: string | null;
  gdbPort?: number;
  backend?: McuBackend | null;
  scopeSamples?: McuScopeSample[] | null;
  running: boolean;
  robotId: number;
  profileId: string;
  arenaId: string;
  simTimeSec: number;
  mcuTimeUs: number;
  localRobotTimeScale: number;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
  isGrounded: boolean;
  physicsStepMs: number;
  cpuLoadPct: number;
  systemCpuPct?: number;
  memoryMb: number;
  circuitBreakerTrips: number;
  boards: McuBoardTelemetry[];
  motors?: McuMotorTelemetry[] | null;
  shots?: HilShotEvent[] | null;
  error?: string | null;
  customUiGraphics?: SightGraphicPrimitive[] | null;
  energy?: McuEnergyTelemetry | null;
  battery?: McuBatteryTelemetry | null;
  capacitor?: McuCapacitorTelemetry | null;
  launcherSpeedMps?: number | null;
  launcherRateHz?: number | null;
  lastShotSpeedMps?: number | null;
}

export interface McuPoseShmDescriptor {
  name: string;
  version: number;
  joints: string[];
}

export interface McuPoseBridge {
  openMcuPoseShm?(descriptor: McuPoseShmDescriptor): boolean;
  pollMcuPoseShm?(): Float64Array | null;
  closeMcuPoseShm?(): void;
}

export interface McuHilStatusPayload {
  poseShm?: McuPoseShmDescriptor | null;
  running: boolean;
  arenaId: string;
  profileId: string;
  robotId: number;
  localRobotTimeScale: number;
  publishHz: number;
  backend: McuBackend | null;
  phase?: 'idle' | 'starting' | 'running' | 'stopping' | 'error';
  cpuLoadPct?: number;
  loadPct?: number;
  hostCpuPct?: number;
  cpuUsagePct?: number;
  rtf?: number;
  gdbEnabled?: boolean;
  gdbBoardId?: string | null;
  gdbPort?: number;
  tclPort?: number;
  propJointCount: number;
  activeRemoteCount: number;
  systemCpuPct?: number;
  boards: McuBoardTelemetry[];
  error?: string | null;
}

export interface SensorsConfigurePayload {
  enabled?: boolean | null;
  cameraMode?: 'uvc-mjpeg' | 'hikvision-u3v' | null;
  cameraWidth?: number | null;
  cameraHeight?: number | null;
  cameraFps?: number | null;
  cameraSource?: 'threejs-stream' | 'render-shm' | null;
  selectedWslDistro?: string | null;
  mid360UdpEnabled?: boolean | null;
  mid360TargetHost?: string | null;
  mid360TargetPort?: number | null;
  cdcSerialEnabled?: boolean | null;
  usbipPort?: number | null;
  cameraExposureMs?: number | null;
  cameraGainDb?: number | null;
  cameraNodes?: string[] | null;
  cameraVendorProduct?: string | null;
  cameraModelName?: string | null;
  cameraSerialNumber?: string | null;
  cameraCustomName?: string | null;
  cameraDeviceName?: string | null;
  cameraSymlink?: string | null;
  serialNodes?: SensorSerialNodeInfo[] | null;
  serialVendorProduct?: string | null;
  serialDeviceName?: string | null;
  serialSerialNumber?: string | null;
  serialSymlink?: string | null;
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
  'mcu.startHil': McuStartHilPayload;
  'mcu.stopHil': McuStopHilPayload;
  'mcu.updateConfig': McuUpdateConfigPayload;
  'mcu.scopeSubscribe': McuScopeSubscribePayload;
  'mcu.loadFirmware': McuLoadFirmwarePayload;
  'mcu.resetBoard': McuResetBoardPayload;
  'mcu.setGdb': McuOpenOcdTogglePayload;
  'mcu.openOcdToggle': McuOpenOcdTogglePayload;
  'mcu.vt13': McuVt13Payload;
  'mcu.triggerHit': McuTriggerHitPayload;
  'mcu.clearCustomUi': McuClearCustomUiPayload;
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
  'mcu.hilStatus': McuHilStatusPayload;
  'mcu.hilPose': McuHilPosePayload;
  'mcu.telemetry': McuTelemetryEventPayload;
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
