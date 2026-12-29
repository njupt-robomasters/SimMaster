import { EngineHttpClient, pairedEndpoint, requestLocalSession } from './EngineHttpClient';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_DEFAULT_PORT,
  LOCAL_ENGINE_PORT_RANGE,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  minEngineApiVersion,
  type Mid360FrameBatch,
  type Vec3Tuple,
  type Mid360FramePoint,
  SMIC_HEADER_BYTES,
  SMIC_MAGIC,
  SMLD_HEADER_BYTES,
  SMLD_MAGIC,
  type ClientKind,
  type ControlLeaseState,
  type EngineAssetTransport,
  type EngineCapabilities,
  type EngineControlTakeoverReq,
  type EngineHelloPayload,
  type EngineLogsBundleResp,
  type EngineLogsSetPolicyPayload,
  type EngineRenderConfigurePayload,
  type EngineStatePushPayload,
  type EngineWelcomePayload,
  type GpuAdapterInfo,
  type LocalEngineEnvelope,
  type MatchSnapshot,
  type McuHilPosePayload,
  type McuBoardTelemetry,
  type McuHilStatusPayload,
  type McuLoadFirmwarePayload,
  type McuOpenOcdTogglePayload,
  type McuResetBoardPayload,
  type McuScopeSubscribePayload,
  type McuStartHilPayload,
  type McuUpdateConfigPayload,
  type McuTelemetryEventPayload,
  type McuTriggerHitPayload,
  type McuVt13Payload,
  type RenderProcessStatus,
  type SensorsBridgeStatus,
  type SensorsWslListResponse,
  type SimPropSyncPayload,
  type SimRemotePosesPayload,
} from '@/contracts';
import {
  bytesToBase64,
  bytesToHex,
  getRandomBytes,
} from '@/identity/cryptoPrimitives';
import { APP_BUILD_VERSION } from '@/version';

export const SMIC_CODEC = {
  Mjpeg: 1,
  H264: 2,
  Rgba8: 3,
  BayerRg8: 4,
} as const;
export type SmicCodecValue = (typeof SMIC_CODEC)[keyof typeof SMIC_CODEC];

export const MCU_LONG_REQUEST_TIMEOUT_MS = 35_000;

export const SMLD_FLAGS = {
  XyzFloat32: 0,
  XyzReflectivityTag: 1,
} as const;
export type SmldFlagsValue = (typeof SMLD_FLAGS)[keyof typeof SMLD_FLAGS];

export interface SmldFrameHeader {
  magic: number;
  flags: SmldFlagsValue;
  sensorIndex: number;
  pointCount: number;
  timestampNs: bigint;
  seq: number;
  payloadLength: number;
}

export type { Mid360FramePoint, Mid360ImuSample, Mid360FrameBatch } from '@/contracts';

/**
 * Encodes a binary SMLD frame (`32-byte little-endian header + packed points`)
 * matching `Mid360BinaryFrameParser` in `SimMaster.Sensors/Mid360Feed.cs`.
 */
export function encodeSmldFrame(
  sensorIndex: number,
  timestampNs: bigint,
  seq: number,
  points: readonly Mid360FramePoint[],
  includeReflectivity = true
): Uint8Array {
  const flags: SmldFlagsValue = includeReflectivity
    ? SMLD_FLAGS.XyzReflectivityTag
    : SMLD_FLAGS.XyzFloat32;
  const stride = includeReflectivity ? 16 : 12;
  const pointCount = points.length >>> 0;
  const payloadLength = pointCount * stride;
  const frame = new Uint8Array(SMLD_HEADER_BYTES + payloadLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, SMLD_MAGIC, true);
  view.setUint32(4, flags, true);
  view.setUint32(8, sensorIndex >>> 0, true);
  view.setUint32(12, pointCount, true);
  view.setBigUint64(16, timestampNs >= 0n ? timestampNs : 0n, true);
  view.setUint32(24, seq >>> 0, true);
  view.setUint32(28, payloadLength >>> 0, true);

  for (let i = 0; i < pointCount; i++) {
    const pt = points[i];
    const off = SMLD_HEADER_BYTES + i * stride;
    view.setFloat32(off, Number.isFinite(pt.x) ? pt.x : 0, true);
    view.setFloat32(off + 4, Number.isFinite(pt.y) ? pt.y : 0, true);
    view.setFloat32(off + 8, Number.isFinite(pt.z) ? pt.z : 0, true);
    if (includeReflectivity) {
      const refl = pt.reflectivity ?? (pt.x === 0 && pt.y === 0 && pt.z === 0 ? 0 : 100);
      frame[off + 12] = Math.max(0, Math.min(255, Math.round(refl)));
      frame[off + 13] = Math.max(0, Math.min(255, Math.round(pt.tag ?? 0)));
    }
  }
  return frame;
}

export function decodeSmldHeader(frame: Uint8Array): SmldFrameHeader | null {
  if (frame.byteLength < SMLD_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, SMLD_HEADER_BYTES);
  const magic = view.getUint32(0, true);
  if (magic !== SMLD_MAGIC) return null;
  const flags = view.getUint32(4, true);
  if (flags !== 0 && flags !== 1) return null;
  const sensorIndex = view.getUint32(8, true);
  const pointCount = view.getUint32(12, true);
  const timestampNs = view.getBigUint64(16, true);
  const seq = view.getUint32(24, true);
  const payloadLength = view.getUint32(28, true);
  const stride = flags === 1 ? 16 : 12;
  if (payloadLength < pointCount * stride) return null;
  if (frame.byteLength < SMLD_HEADER_BYTES + payloadLength) return null;
  return { magic, flags, sensorIndex, pointCount, timestampNs, seq, payloadLength };
}

export interface SmicFrameHeader {
  magic: number;
  codec: SmicCodecValue;
  width: number;
  height: number;
  timestampNs: bigint;
  seq: number;
  payloadLength: number;
}

/**
 * Encodes a binary SMIC frame (`32-byte little-endian header + payload`) for the
 * Three.js secondary industrial camera -> `SimMaster.Engine` / Sensors bridge.
 */
export function encodeSmicFrame(
  codec: SmicCodecValue,
  width: number,
  height: number,
  timestampNs: bigint,
  seq: number,
  payload: Uint8Array
): Uint8Array {
  const frame = new Uint8Array(SMIC_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, SMIC_MAGIC, true);
  view.setUint32(4, codec, true);
  view.setUint32(8, width >>> 0, true);
  view.setUint32(12, height >>> 0, true);
  view.setBigUint64(16, timestampNs, true);
  view.setUint32(24, seq >>> 0, true);
  view.setUint32(28, payload.byteLength >>> 0, true);
  frame.set(payload, SMIC_HEADER_BYTES);
  return frame;
}

export function decodeSmicHeader(frame: Uint8Array): SmicFrameHeader | null {
  if (frame.byteLength < SMIC_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, SMIC_HEADER_BYTES);
  const magic = view.getUint32(0, true);
  if (magic !== SMIC_MAGIC) return null;
  const codec = view.getUint32(4, true);
  if (codec !== 1 && codec !== 2 && codec !== 3 && codec !== 4) return null;
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const timestampNs = view.getBigUint64(16, true);
  const seq = view.getUint32(24, true);
  const payloadLength = view.getUint32(28, true);
  if (frame.byteLength !== SMIC_HEADER_BYTES + payloadLength) return null;
  return { magic, codec, width, height, timestampNs, seq, payloadLength };
}

export interface EngineWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export type EngineWebSocketConstructor = new (url: string, protocols?: string[]) => EngineWebSocketLike;

const WS_OPEN = 1;

export type LocalEngineConnectionStatus =
  | 'disconnected'
  | 'probing'
  | 'handshaking'
  | 'connected';

export type { HilShotEvent, McuHilPosePayload, McuHilStatusPayload, McuMotorTelemetry } from '@/contracts';

export interface LocalEngineSnapshot {
  status: LocalEngineConnectionStatus;
  connectedPort: number | null;
  engineVersion: string | null;
  engineApiVersion: number | null;
  hostMode: EngineWelcomePayload['hostMode'] | null;
  enginePid: number | null;
  osPlatform: 'windows' | 'linux' | 'macos' | null;
  systemUserName: string | null;
  capabilities: EngineCapabilities;
  lease: ControlLeaseState;
  gpus: GpuAdapterInfo[];
  render: RenderProcessStatus | null;
  sensors: SensorsBridgeStatus | null;
  mcuBoards: McuBoardTelemetry[];
  mcuHilStatus: McuHilStatusPayload | null;
  lastError: string | null;
}

export interface LocalEngineClientOptions {
  clientId?: string;
  clientKind?: ClientKind;
  clientLabel?: string;
  token?: string;
  host?: string;
  wsPath?: string;
  ports?: readonly number[];
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
  WebSocketImpl?: EngineWebSocketConstructor;
}

export interface ProbeLocalEngineOptions {
  /**
   * - `'auto-silent'`: startup background detection. Skips probing entirely on non-Electron remote hosts,
   *   probes ONLY the default port (`18740`) once on browser `localhost`/`127.0.0.1`, and never scans in Electron.
   * - `'manual-full'` (default): explicit user-triggered connection/wakeup scanning all ports (`18740..18744`).
   */
  mode?: 'auto-silent' | 'manual-full';
  /** Optional page hostname override (defaults to `window.location.hostname`). */
  pageHostname?: string;
}

export function isLoopbackHostname(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const h = hostname.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

const DEFAULT_CONTROL_LEASE: ControlLeaseState = {
  activeControllerClientId: null,
  activeControllerKind: null,
  activeControllerLabel: null,
  isSelfActiveController: false,
  connectedClientsCount: 0,
  leaseEpoch: 0,
};

function detectDefaultClientKind(): ClientKind {
  if (
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as Record<string, unknown>).simmasterDesktop !== 'undefined'
  ) {
    return 'electron';
  }
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.userAgent === 'string' &&
    navigator.userAgent.includes('Electron')
  ) {
    return 'electron';
  }
  return 'browser';
}

function buildDefaultClientLabel(kind: ClientKind): string {
  if (kind === 'electron') return 'SimMaster Desktop';
  if (typeof navigator !== 'undefined' && navigator.userAgent) {
    if (navigator.userAgent.includes('Edg/')) return 'Browser · Edge';
    if (navigator.userAgent.includes('Chrome/')) return 'Browser · Chrome';
    if (navigator.userAgent.includes('Firefox/')) return 'Browser · Firefox';
    if (navigator.userAgent.includes('Safari/')) return 'Browser · Safari';
  }
  return 'Browser Client';
}

function buildDefaultCapabilities(isElectronShell: boolean): EngineCapabilities {
  return {
    ...DEFAULT_WEB_CAPABILITIES,
    isElectronShell,
    hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
    isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
  };
}

/**
 * Returns the plain zero-parameter `simmaster://launch` protocol URI used to open
 * an installed local desktop client directly to its home menu.
 */
export function buildDesktopLaunchUri(): string {
  return 'simmaster://launch';
}

/**
 * Triggers the plain `simmaster://launch` custom protocol wakeup on user click
 * without navigating away from the current web application.
 */
export function triggerDesktopEngineLaunch(): string {
  const uri = buildDesktopLaunchUri();
  if (typeof document !== 'undefined' && document.body) {
    const anchor = document.createElement('a');
    anchor.href = uri;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }
  return uri;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type AssetPreparer = (
  transport: EngineAssetTransport, mode: { local: boolean; overridden: boolean },
  signal: AbortSignal, onCommitted: () => void,
) => Promise<void>;

export class LocalEngineClient {
  readonly clientId: string;
  readonly clientKind: ClientKind;
  readonly clientLabel: string;
  private host: string;
  private http: EngineHttpClient | null = null;
  private assetPreparer: AssetPreparer | null = null;
  private assetLease: AbortController | null = null;
  private hilRequest = 0;
  private paired = false;
  private readonly wsPath: string;
  private readonly ports: readonly number[];
  private readonly probeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly wsCtor?: EngineWebSocketConstructor;
  private token?: string;

  private ws: EngineWebSocketLike | null = null;
  private seqCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private activeProbePromise: Promise<EngineWelcomePayload | null> | null = null;
  private probingActive = false;
  private probeGeneration = 0;
  private pendingDial: AbortController | null = null;
  private activeConnectPromise: Promise<EngineWelcomePayload> | null = null;
  private activeConnectPort: number | null = null;
  private lastWelcome: EngineWelcomePayload | null = null;
  private connectEpoch = 0;
  private silentProbeAttempted = false;

  private snapshot: LocalEngineSnapshot;
  private latestMcuHilPose: McuHilPosePayload | null = null;
  private readonly assetListeners = new Set<() => void>();
  private readonly stateListeners = new Set<(snap: LocalEngineSnapshot) => void>();
  private readonly statePushListeners = new Set<(push: EngineStatePushPayload) => void>();
  private readonly mcuHilStatusListeners = new Set<(status: McuHilStatusPayload) => void>();
  private readonly mcuHilPoseListeners = new Set<(pose: McuHilPosePayload) => void>();

  constructor(options: LocalEngineClientOptions = {}) {
    this.clientKind = options.clientKind ?? detectDefaultClientKind();
    this.clientId = options.clientId ?? `cli_${bytesToHex(getRandomBytes(8))}`;
    this.clientLabel = options.clientLabel ?? buildDefaultClientLabel(this.clientKind);
    this.token = options.token;
    this.host = options.host ?? '127.0.0.1';
    this.wsPath = options.wsPath ?? '/ws';
    this.ports = options.ports ?? LOCAL_ENGINE_PORT_RANGE;
    this.probeTimeoutMs = Math.max(250, options.probeTimeoutMs ?? 1200);
    this.requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? 5000);
    this.wsCtor = options.WebSocketImpl;

    this.snapshot = {
      status: 'disconnected',
      connectedPort: null,
      engineVersion: null,
      engineApiVersion: null,
      hostMode: null,
      enginePid: null,
      osPlatform: null,
      systemUserName: null,
      capabilities: buildDefaultCapabilities(this.clientKind === 'electron'),
      lease: { ...DEFAULT_CONTROL_LEASE },
      gpus: [],
      render: null,
      sensors: null,
      mcuBoards: [],
      mcuHilStatus: null,
      lastError: null,
    };
  }

  getSnapshot(): LocalEngineSnapshot {
    return {
      ...this.snapshot,
      capabilities: { ...this.snapshot.capabilities },
      lease: { ...this.snapshot.lease },
      gpus: [...this.snapshot.gpus],
      mcuBoards: [...this.snapshot.mcuBoards],
      mcuHilStatus: this.snapshot.mcuHilStatus
        ? { ...this.snapshot.mcuHilStatus, boards: [...this.snapshot.mcuHilStatus.boards] }
        : null,
    };
  }

  getLatestMcuHilPose(): McuHilPosePayload | null {
    return this.latestMcuHilPose;
  }

  public clearLatestMcuHilPose(): void {
    this.latestMcuHilPose = null;
  }

  getCapabilities(): EngineCapabilities {
    return { ...this.snapshot.capabilities };
  }

  getControlLease(): ControlLeaseState {
    return { ...this.snapshot.lease };
  }

  isConnected(): boolean {
    return this.snapshot.status === 'connected' && this.ws?.readyState === WS_OPEN;
  }

  isConnecting(): boolean {
    return (
      this.activeConnectPromise !== null ||
      this.activeProbePromise !== null ||
      this.probingActive ||
      this.snapshot.status === 'probing' ||
      this.snapshot.status === 'handshaking'
    );
  }

  openRenderSocket(ticket: string): WebSocket {
    const { connectedPort } = this.snapshot;
    if (!this.isConnected() || !connectedPort || !ticket) throw new Error('Render session unavailable');
    return new WebSocket(`ws://${this.host}:${connectedPort}/render`, ['simmaster-render-v2', 'ticket.' + ticket]);
  }

  getHttpClient(): EngineHttpClient | null {
    return this.http;
  }

  setAssetPreparer(prepare: AssetPreparer | null): void {
    this.assetLease?.abort();
    this.assetLease = null;
    this.assetPreparer = prepare;
  }

  /** A successful commit changes the asset root used by a running native renderer. */
  onAssetsCommitted(listener: () => void): () => void {
    this.assetListeners.add(listener);
    return () => { this.assetListeners.delete(listener); };
  }

  /** Wait for the current scene before starting native services under this controller lease. */
  async prepareAssets(): Promise<void> {
    if (!this.isConnected() || !this.snapshot.lease.isSelfActiveController) {
      throw new Error('Engine controller lease required');
    }
    const welcome = this.lastWelcome!;
    const local = welcome.assetsLocal;
    if (!this.assetPreparer || !this.http) {
      if (local === false || welcome.assetsOverridden) throw new Error('Engine asset synchronization unavailable');
      return;
    }
    const lease = this.assetLease ??= new AbortController();
    // A follower can take control after the previous writer changed the overlay.
    const overridden = !!welcome.assetsOverridden || this.snapshot.lease.leaseEpoch !== welcome.lease.leaseEpoch;
    await this.assetPreparer(this.http, { local: local === true, overridden }, lease.signal, () => {
      lease.signal.throwIfAborted();
      for (const listener of this.assetListeners) listener();
    });
    lease.signal.throwIfAborted();
  }

  isPaired(): boolean {
    return this.paired;
  }

  async connectPaired(address: string, pairingCode: string): Promise<EngineWelcomePayload> {
    if (this.clientKind === 'electron' || this.isConnected() || this.isConnecting()) {
      throw new Error('Engine already in use');
    }
    const endpoint = pairedEndpoint(address, pairingCode.trim());
    this.host = endpoint.host;
    this.token = endpoint.token;
    this.paired = true;
    try {
      return await this.connectToPort(endpoint.port, 4000);
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

  subscribe(listener: (snap: LocalEngineSnapshot) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onStatePush(listener: (push: EngineStatePushPayload) => void): () => void {
    this.statePushListeners.add(listener);
    return () => {
      this.statePushListeners.delete(listener);
    };
  }

  onMcuHilStatus(listener: (status: McuHilStatusPayload) => void): () => void {
    this.mcuHilStatusListeners.add(listener);
    return () => {
      this.mcuHilStatusListeners.delete(listener);
    };
  }

  onMcuHilPose(listener: (pose: McuHilPosePayload) => void): () => void {
    this.mcuHilPoseListeners.add(listener);
    return () => {
      this.mcuHilPoseListeners.delete(listener);
    };
  }

  /**
   * Probes local `SimMaster.Engine` instance(s) and completes `engine.hello` -> `engine.welcome`.
   * - `mode: 'auto-silent'`: silent startup check; avoids console red-error floods on pure web origins
   *   (skips on remote domains, tries only default port `18740` once on `localhost/127.0.0.1`, Electron receives its endpoint over IPC).
   * - `mode: 'manual-full'` (default): scans full port range `18740..18744` on explicit user request.
   */
  async probeAndConnect(options: ProbeLocalEngineOptions = {}): Promise<EngineWelcomePayload | null> {
    if (this.isConnected()) {
      return null;
    }
    const generation = this.probeGeneration;
    if (this.activeProbePromise) return this.activeProbePromise;
    if (this.activeConnectPromise) {
      try {
        const welcome = await this.activeConnectPromise;
        if (welcome) return welcome;
      } catch {
        // Fall through to port-range probe if targeted connect failed.
      }
      if (generation !== this.probeGeneration || this.isConnected()) return null;
    }
    if (this.activeProbePromise) {
      return this.activeProbePromise;
    }

    if (this.clientKind === 'electron' || this.paired) return null;
    const mode = options.mode ?? 'manual-full';
    let portsToProbe: readonly number[] = this.ports;

    if (mode === 'auto-silent') {
      if (this.silentProbeAttempted) {
        return null;
      }
      this.silentProbeAttempted = true;

      const hostname =
        options.pageHostname ??
        (typeof window !== 'undefined' && window.location ? window.location.hostname : '');
      if (!isLoopbackHostname(hostname)) {
        return null;
      }
      const defaultPort = this.ports[0] ?? LOCAL_ENGINE_DEFAULT_PORT;
      portsToProbe = [defaultPort];
    }

    const runProbe = async (): Promise<EngineWelcomePayload | null> => {
      if (this.isConnected()) {
        return this.lastWelcome;
      }
      this.updateSnapshot({ status: 'probing', lastError: null });

      for (const port of portsToProbe) {
        if (generation !== this.probeGeneration) return null;
        if (this.isConnected()) {
          return this.lastWelcome;
        }
        try {
          const welcome = await this.connectToPort(port, this.probeTimeoutMs);
          return welcome;
        } catch (error) {
          if (generation !== this.probeGeneration) return null;
          if (error instanceof Error && error.message === 'ENGINE_UPGRADE_REQUIRED') {
            this.updateSnapshot({ status: 'disconnected', lastError: error.message });
            return null;
          }
          // Continue probing next candidate port.
        }
      }

      if (this.isConnected()) {
        return this.lastWelcome;
      }

      const rangeDesc =
        portsToProbe.length === 1
          ? `${this.host}:${portsToProbe[0]}`
          : `${this.host}:${portsToProbe[0]}..${portsToProbe[portsToProbe.length - 1]}`;
      this.updateSnapshot({
        status: 'disconnected',
        connectedPort: null,
        capabilities: buildDefaultCapabilities(this.clientKind === 'electron'),
        lease: { ...DEFAULT_CONTROL_LEASE },
        lastError: `No local SimMaster.Engine detected on ${rangeDesc}`,
      });
      return null;
    };

    this.probingActive = true;
    const probe = runProbe().finally(() => {
      if (this.activeProbePromise !== probe) return;
      this.probingActive = false;
      this.activeProbePromise = null;
    });
    this.activeProbePromise = probe;
    return probe;
  }

  async connectToPort(
    port = LOCAL_ENGINE_DEFAULT_PORT,
    timeoutMs = this.requestTimeoutMs
  ): Promise<EngineWelcomePayload> {
    if (this.isConnected() && this.snapshot.connectedPort === port && this.lastWelcome) {
      return this.lastWelcome;
    }

    if (this.activeConnectPromise) {
      if (this.activeConnectPort === port) {
        return this.activeConnectPromise;
      }
      const generation = this.probeGeneration;
      await this.activeConnectPromise.catch(() => {});
      if (generation !== this.probeGeneration) throw new Error('Engine connection cancelled');
      if (this.isConnected() && this.snapshot.connectedPort === port && this.lastWelcome) {
        return this.lastWelcome;
      }
    }

    const runConnect = async (): Promise<EngineWelcomePayload> => {
      if (this.ws || this.snapshot.status === 'connected') {
        this.closeConnection();
      }
      const myEpoch = ++this.connectEpoch;
      const dial = this.pendingDial = new AbortController();

      const WsCtor =
        this.wsCtor ??
        (typeof WebSocket !== 'undefined'
          ? (WebSocket as unknown as EngineWebSocketConstructor)
          : undefined);
      if (!WsCtor) {
        throw new Error('WebSocket API unavailable');
      }

      const url = `ws://${this.host}:${port}${this.wsPath}`;
      this.updateSnapshot({ status: 'handshaking', lastError: null });

      let socket: EngineWebSocketLike;
      let token = this.token;
      try {
        if (!this.wsCtor && !token) {
          if (this.clientKind === 'electron' || this.host !== '127.0.0.1') {
            throw new Error('Private engine credential required');
          }
          token = await requestLocalSession(port, timeoutMs, dial.signal);
          if (myEpoch !== this.connectEpoch) throw new Error('Engine connection superseded');
        }
        socket = await new Promise<EngineWebSocketLike>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                ws.close();
              } catch {
                // ignore
              }
              reject(new Error(`Timeout connecting to ${url}`));
            }
          }, timeoutMs);

          let ws: EngineWebSocketLike;
          try {
            ws = new WsCtor(url, token ? ['simmaster', 'auth.' + token] : undefined);
            ws.binaryType = 'arraybuffer';
          } catch (err) {
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
            return;
          }

          const abort = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            ws.close();
            reject(new Error('Engine connection cancelled'));
          };
          if (dial.signal.aborted) return abort();
          dial.signal.addEventListener('abort', abort, { once: true });
          ws.onopen = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(ws);
            }
          };
          ws.onerror = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(`Failed to connect to ${url}`));
            }
          };
          ws.onclose = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(`Connection closed before open on ${url}`));
            }
          };
        });
      } catch (err) {
        if (myEpoch === this.connectEpoch && !this.ws) {
          this.updateSnapshot({
            status: this.probingActive ? 'probing' : 'disconnected',
            lastError: err instanceof Error ? err.message : String(err),
          });
        }
        throw err;
      }

      if (myEpoch !== this.connectEpoch) {
        try {
          socket.close(1000, 'superseded_connect');
        } catch {
          // ignore
        }
        throw new Error(`Connection to ${url} aborted`);
      }

      this.attachSocket(socket, port);

      const helloPayload: EngineHelloPayload = {
        protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
        appVersion: APP_BUILD_VERSION,
        clientId: this.clientId,
        clientKind: this.clientKind,
        clientLabel: this.clientLabel,
        ...(token ? { token } : {}),
      };

      try {
        const welcome = await this.sendRequest<EngineHelloPayload, EngineWelcomePayload>(
          'engine.hello',
          helloPayload,
          timeoutMs
        );
        if (myEpoch !== this.connectEpoch) {
          throw new Error(`Handshake on ${url} aborted`);
        }
        if (!Number.isInteger(welcome.engineApiVersion) || welcome.engineApiVersion < minEngineApiVersion ||
            welcome.protocolVersion !== LOCAL_ENGINE_PROTOCOL_VERSION) {
          throw new Error('ENGINE_UPGRADE_REQUIRED');
        }
        if (welcome.hostMode !== (this.clientKind === 'electron' ? 'desktop-embedded' : 'standalone')) {
          throw new Error('ENGINE_HOST_MISMATCH');
        }
        if (token) this.http = new EngineHttpClient(this.host + ':' + port, token, welcome.assetSession);
        if (welcome.render && 'ticket' in welcome.render) {
          const { ticket, ...render } = welcome.render;
          welcome.render = render;
        }
        this.lastWelcome = welcome;
        if (this.snapshot.status !== 'connected') {
          this.applyWelcome(welcome, port);
        }
        return welcome;
      } catch (err) {
        if (myEpoch === this.connectEpoch) {
          this.closeConnection();
          this.updateSnapshot({ lastError: err instanceof Error ? err.message : String(err) });
        }
        throw err;
      }
    };

    this.activeConnectPort = port;
    const promise = runConnect().finally(() => {
      if (this.activeConnectPromise === promise) {
        this.activeConnectPromise = null;
        this.activeConnectPort = null;
        this.pendingDial = null;
      }
    });
    this.activeConnectPromise = promise;
    return promise;
  }

  cancelProbe(): void {
    if (this.probingActive && (this.snapshot.status === 'probing' || this.snapshot.status === 'handshaking'))
      this.disconnect();
  }

  disconnect(): void {
    this.probeGeneration++;
    this.activeProbePromise = null;
    this.probingActive = false;
    this.activeConnectPromise = null;
    this.activeConnectPort = null;
    this.pendingDial?.abort();
    this.pendingDial = null;
    this.closeConnection();
  }

  private closeConnection(): void {
    this.http = null;
    if (this.paired) {
      this.paired = false;
      this.token = undefined;
      this.host = '127.0.0.1';
    }
    this.connectEpoch += 1;
    this.lastWelcome = null;
    const socket = this.ws;
    this.ws = null;

    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, 'client_disconnect');
      } catch {
        // Ignore close errors.
      }
    }

    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Request ${id} aborted: disconnected from local engine`));
    }
    this.pending.clear();

    this.latestMcuHilPose = null;
    this.updateSnapshot({
      status: 'disconnected',
      connectedPort: null,
      engineVersion: null,
      engineApiVersion: null,
      hostMode: null,
      enginePid: null,
      osPlatform: null,
      systemUserName: null,
      capabilities: buildDefaultCapabilities(this.clientKind === 'electron'),
      lease: { ...DEFAULT_CONTROL_LEASE },
      gpus: [],
      render: null,
      sensors: null,
      mcuBoards: [],
      mcuHilStatus: null,
    });
  }

  /**
   * Atomically requests single-controller lease takeover without interrupting MCU/WSL/multiplayer.
   */
  async requestTakeover(reason?: string): Promise<ControlLeaseState> {
    const req: EngineControlTakeoverReq = {
      clientId: this.clientId,
      ...(reason ? { reason } : {}),
    };
    const resp = await this.sendRequest<
      EngineControlTakeoverReq,
      ControlLeaseState | EngineStatePushPayload
    >('control.takeover', req);
    if (resp && typeof resp === 'object' && 'leaseEpoch' in resp) {
      this.updateSnapshot({ lease: resp });
      return resp;
    }
    return this.getControlLease();
  }

  /**
   * Sends a raw binary 32-byte SMIC industrial camera frame to `SimMaster.Engine` / Sensors bridge.
   */
  sendSmicFrame(frame: Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    if (!decodeSmicHeader(frame)) {
      throw new Error('Invalid SMIC binary frame header or length');
    }
    const buffered = (this.ws as unknown as { bufferedAmount?: number }).bufferedAmount;
    if (typeof buffered === 'number' && buffered > 16 * 1024 * 1024) {
      return false;
    }
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  async configureRender(
    config: EngineRenderConfigurePayload
  ): Promise<RenderProcessStatus> {
    return this.sendRequest<EngineRenderConfigurePayload, RenderProcessStatus>(
      'render.configure',
      config,
      config.enabled ? 30_000 : 10_000
    );
  }

  async requestLogsBundle(): Promise<EngineLogsBundleResp> {
    return this.sendRequest<Record<string, never>, EngineLogsBundleResp>('logs.bundleRequest', {});
  }

  setLogsPolicy(policy: EngineLogsSetPolicyPayload): boolean {
    return this.sendEnvelope({ type: 'logs.setPolicy', payload: policy });
  }

  async sensorsWslList(): Promise<SensorsWslListResponse> {
    return this.sendRequest<Record<string, never>, SensorsWslListResponse>('sensors.wslList', {});
  }

  async mcuStartHil(payload: McuStartHilPayload = {}): Promise<McuHilStatusPayload> {
    const request = ++this.hilRequest;
    await this.prepareAssets();
    if (request !== this.hilRequest) throw new Error('MCU start superseded');
    return this.sendRequest<McuStartHilPayload, McuHilStatusPayload>(
      'mcu.startHil',
      payload,
      MCU_LONG_REQUEST_TIMEOUT_MS
    );
  }

  async mcuStopHil(reason?: string): Promise<McuHilStatusPayload> {
    this.hilRequest++;
    return this.sendRequest<{ reason?: string }, McuHilStatusPayload>(
      'mcu.stopHil',
      reason ? { reason } : {}
    );
  }

  /** Fire-and-forget live MCU HIL electrical/power/ballistic parameter update (zero Renode reboot). */
  sendMcuUpdateConfig(payload: McuUpdateConfigPayload): boolean {
    return this.sendEnvelope({ type: 'mcu.updateConfig', payload });
  }

  /** Both the controller and read-only followers can request 100 Hz samples. */
  sendMcuScopeSubscription(enabled: boolean): boolean {
    return this.sendEnvelope<McuScopeSubscribePayload>({ type: 'mcu.scopeSubscribe', payload: { enabled } });
  }

  async mcuLoadFirmware(payload: McuLoadFirmwarePayload): Promise<McuTelemetryEventPayload> {
    return this.sendRequest<McuLoadFirmwarePayload, McuTelemetryEventPayload>(
      'mcu.loadFirmware',
      payload,
      MCU_LONG_REQUEST_TIMEOUT_MS
    );
  }

  async mcuResetBoard(
    boardId: string,
    action: 'Restart' | 'Restore' | 'Clear' = 'Restart'
  ): Promise<McuTelemetryEventPayload> {
    return this.sendRequest<McuResetBoardPayload, McuTelemetryEventPayload>('mcu.resetBoard', {
      boardId,
      action,
    });
  }

  async mcuRestoreDefaultFirmware(boardId: string): Promise<McuTelemetryEventPayload> {
    return this.mcuResetBoard(boardId, 'Restore');
  }

  async mcuClearStorage(boardId: string): Promise<McuTelemetryEventPayload> {
    return this.mcuResetBoard(boardId, 'Clear');
  }

  async mcuOpenOcdToggle(payload: McuOpenOcdTogglePayload): Promise<McuTelemetryEventPayload> {
    return this.sendRequest<McuOpenOcdTogglePayload, McuTelemetryEventPayload>(
      'mcu.openOcdToggle',
      payload
    );
  }

  /** Fire-and-forget VT13 remote/keyboard/mouse frame (no request ID or timeout timer). */
  sendVt13(payload: McuVt13Payload): boolean {
    return this.sendEnvelope({ type: 'mcu.vt13', payload });
  }

  /** Fire-and-forget 0x0206 hurt_data trigger into native MCU RefereeLink. */
  sendMcuTriggerHit(payload: McuTriggerHitPayload): boolean {
    return this.sendEnvelope({ type: 'mcu.triggerHit', payload });
  }

  /** Fire-and-forget 0x0301 Custom UI clear command into native MCU RefereeLink. */
  sendMcuClearCustomUi(): boolean {
    return this.sendEnvelope({ type: 'mcu.clearCustomUi', payload: {} });
  }

  /** Fire-and-forget dynamic arena prop sync for native MCU HIL physics. */
  sendPropSync(payload: SimPropSyncPayload): boolean {
    return this.sendEnvelope({ type: 'sim.propSync', payload });
  }

  /** Fire-and-forget authoritative referee state sync for native MCU HIL UART/CAN referee link. */
  sendRefereeSync(snapshot: MatchSnapshot): boolean {
    return this.sendEnvelope({ type: 'sim.refereeSync', payload: snapshot });
  }

  /** Fire-and-forget remote robot pose sync for native MCU HIL collision obstacles. */
  sendRemotePoses(payload: SimRemotePosesPayload): boolean {
    return this.sendEnvelope({ type: 'sim.remotePoses', payload });
  }

  /** Fire-and-forget player action forwarding (e.g. upright-robot / return-to-spawn in HIL). */
  sendPlayerAction(
    action: string,
    amount?: number,
    robotId?: number,
    spawn?: { position: Vec3Tuple; yawRad: number } | null
  ): boolean {
    return this.sendEnvelope({
      type: 'sim.playerAction',
      payload: {
        action,
        ...(amount !== undefined ? { amount } : {}),
        ...(robotId !== undefined ? { robotId } : {}),
        ...(spawn ? { spawnPosition: spawn.position, spawnYawRad: spawn.yawRad } : {}),
      },
    });
  }

  /** Fire-and-forget referee command forwarding (e.g. reset_match / reset_robot / teleport_spawn in HIL). */
  sendRefereeCommand(
    action: string,
    targetId?: number,
    value?: number,
    spawn?: { position: Vec3Tuple; yawRad: number } | null
  ): boolean {
    return this.sendEnvelope({
      type: 'sim.refereeCommand',
      payload: {
        action,
        ...(targetId !== undefined ? { targetId } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(spawn ? { spawnPosition: spawn.position, spawnYawRad: spawn.yawRad } : {}),
      },
    });
  }

  /** Sends a raw binary 32-byte SMLD LiDAR frame to `SimMaster.Engine` / MID-360 bridge. */
  sendSmldFrame(frame: Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    if (!decodeSmldHeader(frame)) {
      throw new Error('Invalid SMLD binary frame header or length');
    }
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fire-and-forget MID-360 point-cloud / IMU frame push.
   * Accepts either raw SMLD binary bytes or a structured point/IMU batch (encoded into `smldBase64`).
   */
  sendMid360Frame(frame: Uint8Array | Mid360FrameBatch): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    if (frame instanceof Uint8Array) {
      return this.sendSmldFrame(frame);
    }
    const sensorIndex = frame.sensorIndex ?? 0;
    const seq = frame.seq ?? 0;
    const tsBig =
      typeof frame.timestampNs === 'bigint'
        ? frame.timestampNs
        : BigInt(Math.max(0, Math.round(frame.timestampNs ?? Date.now() * 1_000_000)));
    const smldBase64 =
      frame.smldBase64 ??
      (frame.points && frame.points.length > 0
        ? bytesToBase64(encodeSmldFrame(sensorIndex, tsBig, seq, frame.points, true))
        : undefined);
    if (!smldBase64 && !frame.imu) return false;
    return this.sendEnvelope({
      type: 'sensors.mid360Frame',
      payload: {
        sensorIndex,
        timestampNs: Number(tsBig),
        seq,
        ...(smldBase64 ? { smldBase64 } : {}),
        ...(frame.imu ? { imu: frame.imu } : {}),
      },
    });
  }

  /**
   * Triggers user-level `simmaster://launch` wakeup on user click.
   */
  launchDesktopEngine(): string {
    return triggerDesktopEngineLaunch();
  }

  sendRequest<TReq, TResp>(
    type: string,
    payload: TReq,
    timeoutMs?: number
  ): Promise<TResp> {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return Promise.reject(new Error(`Cannot send "${type}": local engine not connected`));
    }

    const effectiveTimeoutMs =
      timeoutMs ??
      (type === 'mcu.startHil' || type === 'mcu.loadFirmware'
        ? MCU_LONG_REQUEST_TIMEOUT_MS
        : this.requestTimeoutMs);

    const id = `req_${++this.seqCounter}`;
    return new Promise<TResp>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Local engine request "${type}" timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      const ok = this.sendEnvelope({ id, type, payload });
      if (!ok) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Failed to send local engine request "${type}"`));
      }
    });
  }

  sendEnvelope<T>(envelope: LocalEngineEnvelope<T>): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(JSON.stringify(envelope));
      return true;
    } catch {
      return false;
    }
  }

  private attachSocket(socket: EngineWebSocketLike, port: number): void {
    this.ws = socket;
    socket.onmessage = (ev) => {
      this.handleMessage(ev.data);
    };
    socket.onerror = () => {
      this.updateSnapshot({ lastError: `Local engine socket error on port ${port}` });
    };
    socket.onclose = () => {
      if (this.ws === socket) {
        this.closeConnection();
      }
    };
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== 'string') {
      return;
    }

    let env: LocalEngineEnvelope<unknown>;
    try {
      env = JSON.parse(rawData) as LocalEngineEnvelope<unknown>;
    } catch {
      return;
    }

    // Handle correlated request responses first.
    if (env.id && this.pending.has(env.id)) {
      const pending = this.pending.get(env.id)!;
      this.pending.delete(env.id);
      clearTimeout(pending.timer);
      if (env.type === 'engine.error') {
        const errPayload = env.payload as { message?: string; code?: string } | null;
        pending.reject(new Error(errPayload?.message || errPayload?.code || 'Engine error'));
        return;
      }
      if (env.type === 'control.rejected') {
        const rejPayload = env.payload as { reason?: string; requestType?: string } | null;
        pending.reject(
          new Error(rejPayload?.reason || `Control rejected for ${rejPayload?.requestType ?? 'request'}`),
        );
        return;
      }
      this.applyTypedEnvelope(env.type, env.payload);
      pending.resolve(env.payload);
      return;
    }

    this.applyTypedEnvelope(env.type, env.payload);
  }

  private applyTypedEnvelope(type: string, payload: unknown): void {
    switch (type) {
      case 'control.leaseChanged':
        if (payload && typeof payload === 'object') {
          this.updateSnapshot({ lease: payload as ControlLeaseState });
        }
        break;
      case 'engine.statePush':
        this.applyStatePush(payload as EngineStatePushPayload);
        break;
      case 'mcu.hilStatus':
        this.applyMcuHilStatus(payload as McuHilStatusPayload);
        break;
      case 'mcu.hilPose':
        this.applyMcuHilPose(payload as McuHilPosePayload);
        break;
      case 'mcu.telemetry': {
        const telemetry = payload as { boards?: McuBoardTelemetry[] } | null;
        if (telemetry && Array.isArray(telemetry.boards)) {
          this.applyStatePush({ mcuBoards: telemetry.boards });
        }
        break;
      }
      case 'sensors.status': {
        if (payload && typeof payload === 'object') {
          this.applyStatePush({ sensors: payload as SensorsBridgeStatus });
        }
        break;
      }
      case 'sensors.wslList': {
        const wsl = payload as SensorsWslListResponse | null;
        if (wsl && Array.isArray(wsl.distros) && this.snapshot.sensors) {
          const selectedDistro =
            typeof wsl.selectedDistro === 'string' && wsl.selectedDistro.trim().length > 0
              ? wsl.selectedDistro.trim()
              : this.snapshot.sensors.selectedWslDistro || wsl.distros[0] || '';
          this.applyStatePush({
            sensors: {
              ...this.snapshot.sensors,
              availableWslDistros: [...wsl.distros],
              selectedWslDistro: selectedDistro,
            },
          });
        }
        break;
      }
      case 'render.status': {
        if (payload && typeof payload === 'object') {
          this.applyStatePush({ render: payload as RenderProcessStatus });
        }
        break;
      }
      default:
        break;
    }
  }

  private applyStatePush(push: EngineStatePushPayload | null | undefined): void {
    if (!push || typeof push !== 'object') return;
    // A correlated render.status is also a state push. Only its caller receives the capability.
    if (push.render && 'ticket' in push.render) {
      const { ticket, ...render } = push.render;
      push = { ...push, render };
    }
    const nextSystemUserName =
      typeof push.systemUserName === 'string' && push.systemUserName.trim().length > 0
        ? push.systemUserName.trim()
        : undefined;
    this.updateSnapshot({
      ...(push.mcuBoards ? { mcuBoards: push.mcuBoards } : {}),
      ...(push.sensors ? { sensors: push.sensors } : {}),
      ...(push.render ? { render: push.render } : {}),
      ...(nextSystemUserName ? { systemUserName: nextSystemUserName } : {}),
    });
    for (const listener of this.statePushListeners) {
      try {
        listener(push);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private applyMcuHilStatus(status: McuHilStatusPayload | null | undefined): void {
    if (!status || typeof status !== 'object') return;
    const active = this.snapshot.mcuHilStatus;
    // A previous emulator can finish stopping after its replacement has started.
    // Keep the new status as the source for the pose filter below.
    if (!status.running && status.phase !== 'starting' && status.phase !== 'error' &&
        active?.backend && status.backend && status.backend !== active.backend &&
        (active.running || active.phase === 'starting')) return;
    const pose = this.latestMcuHilPose;
    const sameSeat = pose && status.arenaId === pose.arenaId &&
      status.profileId === pose.profileId && status.robotId === pose.robotId &&
      (!pose.backend || status.backend === pose.backend);
    if (status.phase === 'starting' || (!status.running && sameSeat)) {
      this.latestMcuHilPose = null;
    }
    const boards = Array.isArray(status.boards) ? status.boards : undefined;
    this.updateSnapshot({
      mcuHilStatus: status,
      ...(boards ? { mcuBoards: boards } : {}),
    });
    for (const listener of this.mcuHilStatusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private applyMcuHilPose(pose: McuHilPosePayload | null | undefined): void {
    if (!pose || typeof pose !== 'object') return;
    // A queued packet from the previous emulator must not seed a new viewport.
    const active = this.snapshot.mcuHilStatus;
    if (active?.backend && pose.backend && active.backend !== pose.backend) return;
    this.latestMcuHilPose = pose;
    if (Array.isArray(pose.boards)) {
      this.snapshot = { ...this.snapshot, mcuBoards: pose.boards };
    }
    for (const listener of this.mcuHilPoseListeners) {
      try {
        listener(pose);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private applyWelcome(welcome: EngineWelcomePayload, port: number): void {
    const mergedCaps: EngineCapabilities = {
      ...welcome.capabilities,
      localEngineConnected: true,
      isElectronShell: this.clientKind === 'electron' || welcome.capabilities.isElectronShell,
      hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
      isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
    };

    const systemUserName =
      typeof welcome.systemUserName === 'string' && welcome.systemUserName.trim().length > 0
        ? welcome.systemUserName.trim()
        : null;

    this.updateSnapshot({
      status: 'connected',
      connectedPort: port,
      engineVersion: welcome.engineVersion,
      engineApiVersion: welcome.engineApiVersion,
      hostMode: welcome.hostMode,
      enginePid: welcome.enginePid,
      osPlatform: welcome.osPlatform,
      systemUserName,
      capabilities: mergedCaps,
      lease: welcome.lease,
      gpus: Array.isArray(welcome.gpus) ? welcome.gpus : [],
      render: welcome.render ?? null,
      sensors: welcome.sensors ?? null,
      mcuBoards: Array.isArray(welcome.mcuBoards) ? welcome.mcuBoards : [],
      lastError: null,
    });
  }

  private updateSnapshot(patch: Partial<LocalEngineSnapshot>): void {
    if (patch.lease && (!patch.lease.isSelfActiveController || patch.lease.leaseEpoch !== this.snapshot.lease.leaseEpoch)) {
      this.assetLease?.abort();
      this.assetLease = null;
      this.hilRequest++;
    }
    this.snapshot = { ...this.snapshot, ...patch };
    const snap = this.getSnapshot();
    for (const listener of this.stateListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export const localEngineClient = new LocalEngineClient();
