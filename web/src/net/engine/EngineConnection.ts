import {
  LOCAL_ENGINE_DEFAULT_PORT, LOCAL_ENGINE_PORT_RANGE, LOCAL_ENGINE_PROTOCOL_VERSION, minEngineApiVersion,
  type ClientKind, type EngineHelloPayload, type EngineWelcomePayload,
} from '@/contracts';
import { bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import { offlineLogger } from '@/logging';
import { APP_BUILD_VERSION } from '@/version';
import {
  EngineHttpClient, isEnginePort, MANUAL_ENGINE_DIAL_TIMEOUT_MS, pairedEndpoint, requestLocalSession,
} from '../EngineHttpClient';
import {
  dialEngineSocket, type EngineChannel, type EngineWebSocketConstructor, type EngineWebSocketLike,
} from './EngineChannel';
import type { EngineState } from './EngineState';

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
  /** Last authenticated browser loopback port, for explicit discovery only. */
  preferredLoopbackPort?: number;
  /** Optional page hostname override (defaults to `window.location.hostname`). */
  pageHostname?: string;
}

export function isLoopbackHostname(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const h = hostname.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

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

type EngineIdentity = Pick<EngineHelloPayload, 'clientId' | 'clientKind' | 'clientLabel'>;

/** Raw dial and server errors may contain endpoints or credentials. */
function failureReason(error: unknown, phase: 'dial' | 'handshake') {
  if (error instanceof Error) {
    if (error.message === 'ENGINE_UPGRADE_REQUIRED') return 'upgrade-required';
    if (error.message === 'ENGINE_HOST_MISMATCH') return 'host-mismatch';
    if (error.name === 'TimeoutError' || /timed?\s*out/i.test(error.message)) return 'timeout';
    if (error.message === 'Private engine credential required') return 'credential-required';
    if (error.message === 'Invalid engine session') return 'invalid-session';
  }
  return phase === 'dial' ? 'dial-failed' : 'handshake-failed';
}

export function createEngineIdentity(options: LocalEngineClientOptions): EngineIdentity {
  const clientKind = options.clientKind ?? detectDefaultClientKind();
  return {
    clientKind,
    clientId: options.clientId ?? `cli_${bytesToHex(getRandomBytes(8))}`,
    clientLabel: options.clientLabel ?? buildDefaultClientLabel(clientKind),
  };
}

/** Coordinates discovery, explicit pairing, a single in-flight connection, and the negotiated HTTP endpoint. */
export class EngineConnection {
  private host: string;
  private http: EngineHttpClient | null = null;
  private paired = false;
  private readonly wsPath: string;
  private readonly ports: readonly number[];
  private readonly probeTimeoutMs: number;
  private readonly wsCtor?: EngineWebSocketConstructor;
  private token?: string;
  private activeProbePromise: Promise<EngineWelcomePayload | null> | null = null;
  private probingActive = false;
  private probeGeneration = 0;
  private pendingDial: AbortController | null = null;
  private activeConnectPromise: Promise<EngineWelcomePayload> | null = null;
  private activeConnectPort: number | null = null;
  private lastWelcome: EngineWelcomePayload | null = null;
  private connectEpoch = 0;
  private silentProbeAttempted = false;

  constructor(
    private readonly identity: EngineIdentity,
    options: LocalEngineClientOptions,
    private readonly state: EngineState,
    private readonly channel: EngineChannel,
  ) {
    this.token = options.token;
    this.host = options.host ?? '127.0.0.1';
    this.wsPath = options.wsPath ?? '/ws';
    this.ports = options.ports ?? LOCAL_ENGINE_PORT_RANGE;
    this.probeTimeoutMs = Math.max(250, options.probeTimeoutMs ?? 1200);
    this.wsCtor = options.WebSocketImpl;
  }

  isConnected(): boolean {
    return this.state.status === 'connected' && this.channel.open;
  }

  private log(phase: 'probing' | 'handshaking' | 'connected' | 'disconnected', reason: string) {
    const mode = this.paired ? 'paired' : this.identity.clientKind === 'electron' ? 'desktop-embedded' : 'standalone';
    offlineLogger.info('ENGINE', 'Engine connection', { mode, phase, reason });
  }

  isConnecting(): boolean {
    return (
      this.activeConnectPromise !== null ||
      this.activeProbePromise !== null ||
      this.probingActive ||
      this.state.status === 'probing' ||
      this.state.status === 'handshaking'
    );
  }

  openRenderSocket(ticket: string): WebSocket {
    const { connectedPort } = this.state;
    if (!this.isConnected() || !connectedPort || !ticket) throw new Error('Render session unavailable');
    return new WebSocket(`ws://${this.host}:${connectedPort}/render`, ['simmaster-render-v2', 'ticket.' + ticket]);
  }

  getHttpClient(): EngineHttpClient | null {
    return this.http;
  }

  assetSource() {
    const welcome = this.lastWelcome!;
    return {
      local: welcome.assetsLocal,
      overridden: !!welcome.assetsOverridden,
      leaseEpoch: welcome.lease.leaseEpoch,
    };
  }

  isPaired(): boolean {
    return this.paired;
  }

  async connectPaired(address: string, pairingCode: string): Promise<EngineWelcomePayload> {
    if (this.identity.clientKind === 'electron' || this.isConnected() || this.isConnecting()) {
      throw new Error('Engine already in use');
    }
    const endpoint = pairedEndpoint(address, pairingCode.trim());
    this.host = endpoint.host;
    this.token = endpoint.token;
    this.paired = true;
    try {
      return await this.connectToPort(endpoint.port, MANUAL_ENGINE_DIAL_TIMEOUT_MS);
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }

  setToken(token: string | undefined): void {
    this.token = token;
  }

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
      } catch { /* intentionally ignored: fall through to port-range probe if targeted connect failed */ }
      if (generation !== this.probeGeneration || this.isConnected()) return null;
    }
    if (this.activeProbePromise) {
      return this.activeProbePromise;
    }

    if (this.identity.clientKind === 'electron' || this.paired) return null;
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
    } else if (this.host === '127.0.0.1' && !this.token && isEnginePort(options.preferredLoopbackPort)) {
      const preferred = options.preferredLoopbackPort;
      portsToProbe = [preferred, ...this.ports.filter(port => port !== preferred)];
    }

    this.probingActive = true;
    this.log('probing', mode);
    const probe = this.probePorts(portsToProbe, generation).finally(() => {
      if (this.activeProbePromise !== probe) return;
      this.probingActive = false;
      this.activeProbePromise = null;
    });
    this.activeProbePromise = probe;
    return probe;
  }

  private async probePorts(portsToProbe: readonly number[], generation: number): Promise<EngineWelcomePayload | null> {
    if (this.isConnected()) {
      return this.lastWelcome;
    }
    this.state.reportStatus('probing', null);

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
          if (this.state.status !== 'disconnected') this.log('disconnected', 'upgrade-required');
          this.state.reportStatus('disconnected', error.message);
          return null;
        }
        // Continue probing next candidate port.
      }
    }

    if (this.isConnected()) {
      return this.lastWelcome;
    }

    this.log('disconnected', 'unavailable');
    this.state.probeFailed(`${this.host}:${portsToProbe.join(',')}`);
    return null;
  }

  async connectToPort(
    port = LOCAL_ENGINE_DEFAULT_PORT,
    timeoutMs = this.channel.requestTimeoutMs
  ): Promise<EngineWelcomePayload> {
    if (this.isConnected() && this.state.connectedPort === port && this.lastWelcome) {
      return this.lastWelcome;
    }

    if (this.activeConnectPromise) {
      if (this.activeConnectPort === port) {
        return this.activeConnectPromise;
      }
      const generation = this.probeGeneration;
      await this.activeConnectPromise.catch(() => {});
      if (generation !== this.probeGeneration) throw new Error('Engine connection cancelled');
      if (this.isConnected() && this.state.connectedPort === port && this.lastWelcome) {
        return this.lastWelcome;
      }
    }

    this.activeConnectPort = port;
    const promise = this.openConnection(port, timeoutMs).finally(() => {
      if (this.activeConnectPromise === promise) {
        this.activeConnectPromise = null;
        this.activeConnectPort = null;
        this.pendingDial = null;
      }
    });
    this.activeConnectPromise = promise;
    return promise;
  }

  private async openConnection(port: number, timeoutMs: number): Promise<EngineWelcomePayload> {
    if (this.channel.attached || this.state.status === 'connected') {
      this.closeConnection('switch');
    }
    const myEpoch = ++this.connectEpoch;
    const dial = this.pendingDial = new AbortController();

    const WsCtor =
      this.wsCtor ??
      (typeof WebSocket !== 'undefined'
        ? (WebSocket as unknown as EngineWebSocketConstructor)
        : undefined);
    if (!WsCtor) {
      if (!this.probingActive) this.log('disconnected', 'socket-unavailable');
      throw new Error('WebSocket API unavailable');
    }

    const url = `ws://${this.host}:${port}${this.wsPath}`;
    if (!this.probingActive) this.log('handshaking', 'requested');
    this.state.reportStatus('handshaking', null);

    let socket: EngineWebSocketLike;
    let token = this.token;
    let protocolRegistered: boolean | undefined;
    try {
      if (!this.wsCtor && !token) {
        if (this.identity.clientKind === 'electron' || this.host !== '127.0.0.1') {
          throw new Error('Private engine credential required');
        }
        ({ token, protocolRegistered } = await requestLocalSession(port, timeoutMs, dial.signal));
        if (myEpoch !== this.connectEpoch) throw new Error('Engine connection superseded');
      }
      socket = await dialEngineSocket(WsCtor, url, token, timeoutMs, dial.signal);
    } catch (err) {
      if (myEpoch === this.connectEpoch && !this.channel.attached) {
        if (!this.probingActive) this.log('disconnected', failureReason(err, 'dial'));
        this.state.reportStatus(this.probingActive ? 'probing' : 'disconnected', err instanceof Error ? err.message : String(err));
      }
      throw err;
    }

    if (myEpoch !== this.connectEpoch) {
      try {
        socket.close(1000, 'superseded_connect');
      } catch { /* intentionally ignored: superseded socket may already be closed */ }
      throw new Error(`Connection to ${url} aborted`);
    }

    let socketFailed = false;
    this.channel.attach(
      socket,
      () => {
        socketFailed = true;
        this.state.reportError(`Local engine socket error on port ${port}`);
      },
      () => this.closeConnection(socketFailed ? 'socket-error' : 'remote-close'),
    );

    const helloPayload: EngineHelloPayload = {
      protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
      appVersion: APP_BUILD_VERSION,
      clientId: this.identity.clientId,
      clientKind: this.identity.clientKind,
      clientLabel: this.identity.clientLabel,
      ...(token ? { token } : {}),
    };

    try {
      const welcome = await this.channel.sendRequest<EngineHelloPayload, EngineWelcomePayload>(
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
      if (welcome.hostMode !== (this.identity.clientKind === 'electron' ? 'desktop-embedded' : 'standalone')) {
        throw new Error('ENGINE_HOST_MISMATCH');
      }
      if (token) this.http = new EngineHttpClient(this.host + ':' + port, token, welcome.assetSession);
      if (welcome.render && 'ticket' in welcome.render) {
        const { ticket, ...render } = welcome.render;
        welcome.render = render;
      }
      this.lastWelcome = welcome;
      this.log('connected', 'welcome');
      if (this.state.status !== 'connected') {
        this.state.applyWelcome(welcome, port, protocolRegistered);
      }
      return welcome;
    } catch (err) {
      if (myEpoch === this.connectEpoch) {
        this.closeConnection(failureReason(err, 'handshake'));
        this.state.reportError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }

  cancelProbe(): void {
    if (this.probingActive && (this.state.status === 'probing' || this.state.status === 'handshaking'))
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
    this.closeConnection(this.isConnected() ? 'requested' : 'cancelled');
  }

  private closeConnection(reason: string): void {
    if (this.channel.attached || this.state.status !== 'disconnected') this.log('disconnected', reason);
    this.http = null;
    if (this.paired) {
      this.paired = false;
      this.token = undefined;
      this.host = '127.0.0.1';
    }
    this.connectEpoch += 1;
    this.lastWelcome = null;
    this.channel.close();
    this.state.disconnect();
  }
}
