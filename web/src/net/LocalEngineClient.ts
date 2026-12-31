import {
  LOCAL_ENGINE_DEFAULT_PORT,
  type ClientKind, type ControlLeaseState, type EngineAssetTransport, type EngineCapabilities,
  type EngineControlTakeoverReq, type EngineLogsBundleResp, type EngineLogsSetPolicyPayload,
  type EngineRenderConfigurePayload, type EngineStatePushPayload, type EngineWelcomePayload,
  type LocalEngineEnvelope, type MatchSnapshot, type McuHilPosePayload, type McuHilStatusPayload,
  type McuLoadFirmwarePayload, type McuOpenOcdTogglePayload, type McuResetBoardPayload,
  type McuScopeSubscribePayload, type McuStartHilPayload, type McuTelemetryEventPayload,
  type McuTriggerHitPayload, type McuUpdateConfigPayload, type McuVt13Payload, type Mid360FrameBatch,
  type RenderProcessStatus, type SensorsWslListResponse, type SimPropSyncPayload, type SimRemotePosesPayload,
  type Vec3Tuple,
} from '@/contracts';
import type { EngineHttpClient } from './EngineHttpClient';
import { EngineChannel, MCU_LONG_REQUEST_TIMEOUT_MS } from './engine/EngineChannel';
import {
  createEngineIdentity, EngineConnection, type LocalEngineClientOptions, type ProbeLocalEngineOptions,
} from './engine/EngineConnection';
import { EngineState, type LocalEngineSnapshot } from './engine/EngineState';
import { buildMid360Payload } from './engine/sensorFrames';

export type { HilShotEvent, McuHilPosePayload, McuHilStatusPayload, McuMotorTelemetry } from '@/contracts';
export { MCU_LONG_REQUEST_TIMEOUT_MS, type EngineWebSocketLike, type EngineWebSocketConstructor } from './engine/EngineChannel';
export { isLoopbackHostname, type LocalEngineClientOptions, type ProbeLocalEngineOptions } from './engine/EngineConnection';
export type { LocalEngineConnectionStatus, LocalEngineSnapshot } from './engine/EngineState';
export {
  SMIC_CODEC, SMLD_FLAGS, decodeSmicHeader, decodeSmldHeader, encodeSmicFrame, encodeSmldFrame,
  type SmicCodecValue, type SmicFrameHeader, type SmldFlagsValue, type SmldFrameHeader,
  type Mid360FramePoint, type Mid360ImuSample, type Mid360FrameBatch,
} from './engine/sensorFrames';

type AssetPreparer = (
  transport: EngineAssetTransport, mode: { local: boolean; overridden: boolean },
  signal: AbortSignal, onCommitted: () => void,
) => Promise<void>;

export class LocalEngineClient {
  readonly clientId: string;
  readonly clientKind: ClientKind;
  readonly clientLabel: string;
  private readonly connection: EngineConnection;
  private readonly channel: EngineChannel;
  private readonly state: EngineState;
  private assetPreparer: AssetPreparer | null = null;
  private assetLease: AbortController | null = null;
  private hilRequest = 0;
  private readonly assetListeners = new Set<() => void>();

  constructor(options: LocalEngineClientOptions = {}) {
    const identity = createEngineIdentity(options);
    this.clientId = identity.clientId;
    this.clientKind = identity.clientKind;
    this.clientLabel = identity.clientLabel;
    this.state = new EngineState(this.clientKind, () => {
      this.assetLease?.abort();
      this.assetLease = null;
      this.hilRequest++;
    });
    this.channel = new EngineChannel(options.requestTimeoutMs, (type, payload) => this.state.receive(type, payload));
    this.connection = new EngineConnection(identity, options, this.state, this.channel);
  }

  getSnapshot(): LocalEngineSnapshot {
    return this.state.getSnapshot();
  }

  getLatestMcuHilPose(): McuHilPosePayload | null {
    return this.state.getLatestMcuHilPose();
  }

  clearLatestMcuHilPose(): void {
    this.state.clearLatestMcuHilPose();
  }

  getCapabilities(): EngineCapabilities {
    return this.state.getCapabilities();
  }

  getControlLease(): ControlLeaseState {
    return this.state.getControlLease();
  }

  isConnected(): boolean {
    return this.connection.isConnected();
  }

  isConnecting(): boolean {
    return this.connection.isConnecting();
  }

  openRenderSocket(ticket: string): WebSocket {
    return this.connection.openRenderSocket(ticket);
  }

  getHttpClient(): EngineHttpClient | null {
    return this.connection.getHttpClient();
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
    const controller = this.state.getControlLease();
    if (!this.isConnected() || !controller.isSelfActiveController) {
      throw new Error('Engine controller lease required');
    }
    const source = this.connection.assetSource();
    const http = this.connection.getHttpClient();
    if (!this.assetPreparer || !http) {
      if (source.local === false || source.overridden) throw new Error('Engine asset synchronization unavailable');
      return;
    }
    const lease = this.assetLease ??= new AbortController();
    // A follower can take control after the previous writer changed the overlay.
    const overridden = source.overridden || controller.leaseEpoch !== source.leaseEpoch;
    await this.assetPreparer(http, { local: source.local === true, overridden }, lease.signal, () => {
      lease.signal.throwIfAborted();
      for (const listener of this.assetListeners) listener();
    });
    lease.signal.throwIfAborted();
  }

  isPaired(): boolean {
    return this.connection.isPaired();
  }

  connectPaired(address: string, pairingCode: string): Promise<EngineWelcomePayload> {
    return this.connection.connectPaired(address, pairingCode);
  }

  setToken(token: string | undefined): void {
    this.connection.setToken(token);
  }

  subscribe(listener: (snap: LocalEngineSnapshot) => void): () => void {
    return this.state.subscribe(listener);
  }

  onStatePush(listener: (push: EngineStatePushPayload) => void): () => void {
    return this.state.onStatePush(listener);
  }

  onMcuHilStatus(listener: (status: McuHilStatusPayload) => void): () => void {
    return this.state.onMcuHilStatus(listener);
  }

  onMcuHilPose(listener: (pose: McuHilPosePayload) => void): () => void {
    return this.state.onMcuHilPose(listener);
  }

  /**
   * Probes local `SimMaster.Engine` instance(s) and completes `engine.hello` -> `engine.welcome`.
   * - `mode: 'auto-silent'`: silent startup check; avoids console red-error floods on pure web origins
   *   (skips on remote domains, tries only default port `18740` once on `localhost/127.0.0.1`, Electron receives its endpoint over IPC).
   * - `mode: 'manual-full'` (default): scans full port range `18740..18744` on explicit user request.
   */
  probeAndConnect(options: ProbeLocalEngineOptions = {}): Promise<EngineWelcomePayload | null> {
    return this.connection.probeAndConnect(options);
  }

  connectToPort(port = LOCAL_ENGINE_DEFAULT_PORT, timeoutMs?: number): Promise<EngineWelcomePayload> {
    return this.connection.connectToPort(port, timeoutMs);
  }

  cancelProbe(): void {
    this.connection.cancelProbe();
  }

  disconnect(): void {
    this.connection.disconnect();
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
      this.state.applyLease(resp);
      return resp;
    }
    return this.getControlLease();
  }

  /**
   * Sends a raw binary 32-byte SMIC industrial camera frame to `SimMaster.Engine` / Sensors bridge.
   */
  sendSmicFrame(frame: Uint8Array): boolean {
    return this.channel.sendSensorFrame('SMIC', frame);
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

  /** Fire-and-forget live MCU HIL electrical/power/ballistic parameter update. */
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
    if (this.channel.isBackpressured()) return false;
    return this.sendEnvelope({ type: 'sim.propSync', payload });
  }

  /** Fire-and-forget authoritative referee state sync for native MCU HIL UART/CAN referee link. */
  sendRefereeSync(snapshot: MatchSnapshot): boolean {
    return this.sendEnvelope({ type: 'sim.refereeSync', payload: snapshot });
  }

  /** Fire-and-forget remote robot pose sync for native MCU HIL collision obstacles. */
  sendRemotePoses(payload: SimRemotePosesPayload): boolean {
    if (this.channel.isBackpressured()) return false;
    return this.sendEnvelope({ type: 'sim.remotePoses', payload });
  }

  sendPlayerAction(action: string, amount?: number, robotId?: number): boolean {
    return this.sendEnvelope({
      type: 'sim.playerAction',
      payload: {
        action,
        ...(amount !== undefined ? { amount } : {}),
        ...(robotId !== undefined ? { robotId } : {}),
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
    return this.channel.sendSensorFrame('SMLD', frame);
  }

  /**
   * Fire-and-forget MID-360 point-cloud / IMU frame push.
   * Accepts either raw SMLD binary bytes or a structured point/IMU batch (encoded into `smldBase64`).
   */
  sendMid360Frame(frame: Uint8Array | Mid360FrameBatch): boolean {
    if (!this.channel.open) return false;
    if (frame instanceof Uint8Array) return this.sendSmldFrame(frame);
    const payload = buildMid360Payload(frame);
    return !!payload && this.sendEnvelope({ type: 'sensors.mid360Frame', payload });
  }

  sendRequest<TReq, TResp>(type: string, payload: TReq, timeoutMs?: number): Promise<TResp> {
    return this.channel.sendRequest<TReq, TResp>(type, payload, timeoutMs);
  }

  sendEnvelope<T>(envelope: LocalEngineEnvelope<T>): boolean {
    return this.channel.sendEnvelope(envelope);
  }
}

export const localEngineClient = new LocalEngineClient();
