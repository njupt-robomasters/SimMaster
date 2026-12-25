import type { ClientKind, ControlLeaseState, EngineCapabilities } from './EngineCapabilities';
import type { GpuAdapterInfo, RenderQualityConfig } from './IRenderBackend';
import type { DirectControlInput, MatchSnapshot, McuBoardTelemetry, SensorsBridgeStatus } from './ISimulationSession';
import type { RoomDirectoryEntry } from './NetworkTypes';

export const LOCAL_ENGINE_DEFAULT_PORT = 18740;
export const LOCAL_ENGINE_PORT_RANGE = [18740, 18741, 18742, 18743, 18744] as const;
export const LOCAL_ENGINE_PROTOCOL_VERSION = 1;

/**
 * Binary header for Three.js secondary industrial camera -> SimMaster.Engine/Sensors bridge.
 * 32-byte little-endian header:
 *  0..3:   uint32 magic = 0x534D4943 ("SMIC")
 *  4..7:   uint32 codec (1 = MJPEG, 2 = H264 AnnexB, 3 = RGBA8)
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
}

export interface LocalEngineEnvelope<T = unknown> {
  id?: string;
  type: string;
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

export interface LanWebServerStatus {
  enabled: boolean;
  port: number;
  urls: string[];
  connectedClients: number;
}

export interface SimRenderStatus {
  available: boolean;
  running: boolean;
  shmName: string;
  width: number;
  height: number;
  backendName: string; // e.g. "SimRender · D3D12" or "SimRender · Vulkan"
  activeGpu: string;
}

export interface EngineWelcomePayload {
  protocolVersion: number;
  engineVersion: string;
  enginePid: number;
  osPlatform: 'windows' | 'linux' | 'macos';
  capabilities: EngineCapabilities;
  lease: ControlLeaseState;
  gpus: GpuAdapterInfo[];
  lanWebServer: LanWebServerStatus;
  simRender: SimRenderStatus;
  sensors: SensorsBridgeStatus;
  mcuBoards: McuBoardTelemetry[];
}

export interface EngineControlTakeoverReq {
  clientId: string;
  reason?: string;
}

export interface EngineSimInputPayload {
  input: DirectControlInput;
  seq: number;
}

export interface EngineNetRelayPayload {
  peerId: string;
  channel: 0 | 1 | 2 | 3;
  dataBase64: string;
}

export interface EngineLogsBundleResp {
  engineLogText: string;
  renodeLogText: string;
  simRenderLogText: string;
  generatedAtIso: string;
}

export interface EngineSimRenderConfigurePayload {
  enabled: boolean;
  width: number;
  height: number;
  adapterId?: string | null;
  quality?: RenderQualityConfig;
}

export interface EngineLanDiscoverPayload {
  rooms: RoomDirectoryEntry[];
}

export interface EngineStatePushPayload {
  match?: MatchSnapshot;
  mcuBoards?: McuBoardTelemetry[];
  sensors?: SensorsBridgeStatus;
  lanWebServer?: LanWebServerStatus;
  simRender?: SimRenderStatus;
}
