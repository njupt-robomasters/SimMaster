import type { DataChannelIndex, PeerConnectionPath, RoomDirectoryEntry } from '@/contracts';
import { base64UrlToBytes, bytesToBase64Url } from '@/identity/cryptoPrimitives';
import {
  decodeEnvelope,
  encodeEnvelope,
  getChannelForEnvelope,
  getEnvelopePayloadKind,
  type DecodedNetEnvelope,
  type NetEnvelopePayload,
} from './ProtoCodec';
import type { EngineWebSocketConstructor, EngineWebSocketLike } from './LocalEngineClient';
import { ExponentialBackoffScheduler, OnlineNetworkWatcher } from './transport/ReconnectBackoff';

const WS_OPEN = 1;
const LAN_FRAME_HEADER_BYTES = 2;

export type LanWsConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface LanWsControlMessage {
  type: string;
  payload?: unknown;
}

export interface LanWsClientOptions {
  wsPath?: string;
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
  /** Closes a silent half-open LAN socket if no frame/pong arrives within this window (ms). */
  pongTimeoutMs?: number;
  /** Enables bounded exponential-backoff auto-reconnect after unexpected transport drops. */
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  WebSocketImpl?: EngineWebSocketConstructor;
}

export interface LanWsCallbacks {
  onStateChange?: (state: LanWsConnectionState, error?: string) => void;
  onReconnected?: () => void;
  onChannelFrame?: (channel: DataChannelIndex, payload: Uint8Array, senderPeerId?: string) => void;
  onEnvelope?: (channel: DataChannelIndex, envelope: DecodedNetEnvelope, senderPeerId?: string) => void;
  onControlMessage?: (message: LanWsControlMessage) => void;
  onRoomInfo?: (entry: RoomDirectoryEntry) => void;
  onRttUpdate?: (rttMs: number) => void;
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
}

export interface LanServerProbeResult {
  reachable: boolean;
  url: string;
  rttMs: number | null;
  roomEntry?: RoomDirectoryEntry;
}

export function buildLanWsUrl(
  lanAddress: string,
  lanPort: number,
  wsPath = '/ws'
): string {
  const trimmedHost = lanAddress.trim();
  if (!trimmedHost) {
    throw new Error('LAN address cannot be empty');
  }
  const normalizedPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  // Wrap bare IPv6 addresses in brackets.
  const hostPart =
    trimmedHost.includes(':') && !trimmedHost.startsWith('[')
      ? `[${trimmedHost}]`
      : trimmedHost;
  return `ws://${hostPart}:${lanPort}${normalizedPath}`;
}

export function encodeLanChannelFrame(
  channel: DataChannelIndex,
  payload: Uint8Array,
  flags = 0
): Uint8Array {
  const frame = new Uint8Array(LAN_FRAME_HEADER_BYTES + payload.byteLength);
  frame[0] = channel & 0x03;
  frame[1] = flags & 0xff;
  frame.set(payload, LAN_FRAME_HEADER_BYTES);
  return frame;
}

export function decodeLanChannelFrame(
  raw: Uint8Array | ArrayBuffer
): { channel: DataChannelIndex; flags: number; payload: Uint8Array } | null {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < LAN_FRAME_HEADER_BYTES) return null;
  const ch = bytes[0];
  if (ch !== 0 && ch !== 1 && ch !== 2 && ch !== 3) return null;
  const flags = bytes[1];
  const payload = bytes.slice(LAN_FRAME_HEADER_BYTES);
  return { channel: ch, flags, payload };
}

/**
 * Probes a desktop host's manually-enabled LAN Web Server (`ws://<lan-ip>:<port>/ws`).
 */
export async function probeLanServer(
  lanAddress: string,
  lanPort: number,
  options: {
    wsPath?: string;
    timeoutMs?: number;
    WebSocketImpl?: EngineWebSocketConstructor;
  } = {}
): Promise<LanServerProbeResult> {
  const url = buildLanWsUrl(lanAddress, lanPort, options.wsPath ?? '/ws');
  const timeoutMs = Math.max(400, options.timeoutMs ?? 2500);
  const WsCtor =
    options.WebSocketImpl ??
    (typeof WebSocket !== 'undefined'
      ? (WebSocket as unknown as EngineWebSocketConstructor)
      : undefined);

  if (!WsCtor) {
    return { reachable: false, url, rttMs: null };
  }

  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();

  return new Promise<LanServerProbeResult>((resolve) => {
    let settled = false;
    let ws: EngineWebSocketLike | null = null;

    const finish = (reachable: boolean, rttMs: number | null, roomEntry?: RoomDirectoryEntry) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close(1000, 'probe');
        } catch {
          // ignore
        }
      }
      resolve({ reachable, url, rttMs, roomEntry });
    };

    const timer = setTimeout(() => finish(false, null), timeoutMs);

    try {
      ws = new WsCtor(url);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        const rtt = Math.max(
          1,
          Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs)
        );
        try {
          ws?.send(JSON.stringify({ type: 'lan.probe' }));
        } catch {
          // ignore
        }
        // Wait briefly for optional room metadata before returning reachable status.
        setTimeout(() => finish(true, rtt), 300);
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data) as LanWsControlMessage;
            if (msg.type === 'lan.roomInfo' && msg.payload && typeof msg.payload === 'object') {
              const rtt = Math.max(
                1,
                Math.round(
                  (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs
                )
              );
              const entry = {
                ...(msg.payload as RoomDirectoryEntry),
                source: 'lan-ws' as const,
                lanAddress,
                lanPort,
                rttMs: rtt,
                lastSeenMs: Date.now(),
              };
              finish(true, rtt, entry);
            }
          } catch {
            // ignore
          }
        }
      };
      ws.onerror = () => finish(false, null);
      ws.onclose = () => finish(false, null);
    } catch {
      finish(false, null);
    }
  });
}

/**
 * WebSocket transport client for connecting directly to a desktop host's manually-enabled
 * LAN Web Server (`ws://<lan-ip>:<port>/ws`) in pure non-HTTPS LAN environments.
 */
export class LanWsClient {
  readonly connectionPath: PeerConnectionPath = 'offline-lan';

  private readonly wsPath: string;
  private readonly connectTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly wsCtor?: EngineWebSocketConstructor;
  private readonly callbacks: LanWsCallbacks;
  private readonly reconnectBackoff: ExponentialBackoffScheduler;

  private ws: EngineWebSocketLike | null = null;
  private state: LanWsConnectionState = 'disconnected';
  private activeUrl: string | null = null;
  private intentionalDisconnect = false;
  private everConnected = false;
  private reconnecting = false;
  private networkWatcher: OnlineNetworkWatcher | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pingSeq = 0;
  private pendingPings = new Map<number, number>();
  private lastRxMs = 0;
  private latestRttMs = -1;

  constructor(options: LanWsClientOptions = {}, callbacks: LanWsCallbacks = {}) {
    this.wsPath = options.wsPath ?? '/ws';
    this.connectTimeoutMs = Math.max(500, options.connectTimeoutMs ?? 4000);
    this.pingIntervalMs = Math.max(200, options.pingIntervalMs ?? 3000);
    this.pongTimeoutMs = Math.max(this.pingIntervalMs * 2, options.pongTimeoutMs ?? 9000);
    this.autoReconnect = Boolean(options.autoReconnect);
    this.wsCtor = options.WebSocketImpl;
    this.callbacks = callbacks;
    this.reconnectBackoff = new ExponentialBackoffScheduler({
      baseDelayMs: options.reconnectBaseDelayMs ?? 1000,
      maxDelayMs: options.reconnectMaxDelayMs ?? 12_000,
      jitterRatio: 0.2,
    });
  }

  getState(): LanWsConnectionState {
    return this.state;
  }

  getRttMs(): number {
    return this.latestRttMs;
  }

  getActiveUrl(): string | null {
    return this.activeUrl;
  }

  isConnected(): boolean {
    return this.state === 'connected' && this.ws?.readyState === WS_OPEN;
  }

  async connect(lanAddress: string, lanPort: number): Promise<void> {
    const url = buildLanWsUrl(lanAddress, lanPort, this.wsPath);
    return this.connectUrl(url);
  }

  async connectUrl(wsUrl: string): Promise<void> {
    this.disconnect();
    this.intentionalDisconnect = false;
    this.activeUrl = wsUrl;
    await this.openSocketUrl(wsUrl, false);
    if (this.autoReconnect) {
      this.networkWatcher = new OnlineNetworkWatcher({
        onOnline: () => {
          if (this.intentionalDisconnect || !this.activeUrl || this.isConnected()) return;
          this.reconnectBackoff.reset();
          this.scheduleAutoReconnect(0);
        },
      });
    }
  }

  private async openSocketUrl(wsUrl: string, isReconnectAttempt: boolean): Promise<void> {
    const WsCtor =
      this.wsCtor ??
      (typeof WebSocket !== 'undefined'
        ? (WebSocket as unknown as EngineWebSocketConstructor)
        : undefined);
    if (!WsCtor) {
      throw new Error('WebSocket API unavailable');
    }

    this.activeUrl = wsUrl;
    this.setState('connecting');

    const socket = await new Promise<EngineWebSocketLike>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timeout connecting to LAN WebSocket ${wsUrl}`));
        }
      }, this.connectTimeoutMs);

      let ws: EngineWebSocketLike;
      try {
        ws = new WsCtor(wsUrl);
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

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
          reject(new Error(`Failed to connect to LAN WebSocket ${wsUrl}`));
        }
      };
      ws.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`LAN WebSocket closed before open: ${wsUrl}`));
        }
      };
    });

    if (this.intentionalDisconnect) {
      try {
        socket.close(1000, 'disconnect');
      } catch {
        // ignore
      }
      return;
    }

    this.ws = socket;
    this.lastRxMs = Date.now();
    this.reconnectBackoff.reset();
    const wasEverConnected = this.everConnected;
    this.everConnected = true;
    this.setState('connected');

    socket.onmessage = (ev) => {
      this.lastRxMs = Date.now();
      this.handleMessage(ev.data);
    };
    socket.onerror = () => {
      this.callbacks.onStateChange?.(this.state, 'LAN WebSocket transport error');
    };
    socket.onclose = () => {
      if (this.ws === socket) {
        this.handleUnexpectedDrop('LAN_WS_CLOSED');
      }
    };

    this.startPingLoop();
    if (isReconnectAttempt && wasEverConnected) {
      this.callbacks.onReconnected?.();
    }
  }

  sendChannel(channel: DataChannelIndex, payload: Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(encodeLanChannelFrame(channel, payload));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends a peer-addressed frame over LAN relay when targeting a specific peer ID,
   * while remaining compatible with direct 2-byte binary LAN relays.
   */
  sendChannelToPeer(
    channel: DataChannelIndex,
    payload: Uint8Array,
    targetPeerId?: string,
  ): boolean {
    if (!targetPeerId) return this.sendChannel(channel, payload);
    return this.sendControl('lan.relayFrame', {
      targetPeerId,
      channel,
      dataB64: bytesToBase64Url(payload),
    }) || this.sendChannel(channel, payload);
  }

  sendEnvelope(payload: NetEnvelopePayload, channelOverride?: DataChannelIndex): boolean {
    const bytes = encodeEnvelope(payload);
    const kind = getEnvelopePayloadKind(payload);
    const ch = channelOverride ?? getChannelForEnvelope(kind);
    return this.sendChannel(ch, bytes);
  }

  sendControl(type: string, payload?: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ type, payload }));
      return true;
    } catch {
      return false;
    }
  }

  disconnect(): void {
    this.intentionalDisconnect = true;
    this.reconnecting = false;
    this.reconnectBackoff.cancel();
    this.networkWatcher?.dispose();
    this.networkWatcher = null;
    this.teardownSocketOnly();

    if (this.state !== 'disconnected') {
      this.setState('disconnected');
    }
  }

  private teardownSocketOnly(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.pendingPings.clear();

    const socket = this.ws;
    this.ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, 'disconnect');
      } catch {
        // ignore
      }
    }
  }

  private handleUnexpectedDrop(reason: string): void {
    this.teardownSocketOnly();
    if (this.state !== 'disconnected') {
      this.setState('disconnected', reason);
    }
    if (this.autoReconnect && !this.intentionalDisconnect && this.activeUrl) {
      this.scheduleAutoReconnect();
    }
  }

  private scheduleAutoReconnect(overrideDelayMs?: number): void {
    if (this.intentionalDisconnect || !this.activeUrl || this.reconnecting) return;
    this.reconnectBackoff.schedule(() => {
      if (this.intentionalDisconnect || !this.activeUrl || this.isConnected() || this.reconnecting) {
        return;
      }
      this.reconnecting = true;
      const targetUrl = this.activeUrl;
      void this.openSocketUrl(targetUrl, true)
        .catch(() => {
          this.reconnecting = false;
          if (!this.intentionalDisconnect) {
            this.setState('disconnected', 'LAN_WS_RECONNECT_FAILED');
            this.scheduleAutoReconnect();
          }
        })
        .then(() => {
          this.reconnecting = false;
        });
    }, overrideDelayMs);
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
    }
    const sendPing = () => {
      if (!this.isConnected()) return;
      const now = Date.now();
      if (this.pendingPings.size > 0 && now - this.lastRxMs >= this.pongTimeoutMs) {
        this.handleUnexpectedDrop('LAN_WS_PONG_TIMEOUT');
        return;
      }
      const seq = ++this.pingSeq;
      this.pendingPings.set(seq, now);
      if (this.pendingPings.size > 16) {
        const oldest = this.pendingPings.keys().next().value;
        if (oldest !== undefined) this.pendingPings.delete(oldest);
      }
      this.sendControl('lan.ping', { timestampMs: now });
      this.sendEnvelope(
        {
          roomPing: {
            timestampMs: now,
            pingSeq: seq,
            lastRttMs: this.latestRttMs > 0 ? this.latestRttMs : 0,
          },
        },
        1
      );
    };
    sendPing();
    this.pingTimer = setInterval(sendPing, this.pingIntervalMs);
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData === 'string') {
      try {
        const msg = JSON.parse(rawData) as LanWsControlMessage;
        if (msg.type === 'lan.pong' && msg.payload && typeof msg.payload === 'object') {
          const ts = (msg.payload as { timestampMs?: number }).timestampMs;
          if (typeof ts === 'number') {
            this.recordRtt(Math.max(0.5, Date.now() - ts));
          }
          return;
        }
        if (msg.type === 'lan.roomInfo' && msg.payload && typeof msg.payload === 'object') {
          this.callbacks.onRoomInfo?.({
            ...(msg.payload as RoomDirectoryEntry),
            source: 'lan-ws',
            lastSeenMs: Date.now(),
          });
        }
        if (msg.type === 'lan.peerJoin' && msg.payload && typeof msg.payload === 'object') {
          const pid = (msg.payload as { peerId?: unknown }).peerId;
          if (typeof pid === 'string' && pid.trim().length > 0) {
            this.callbacks.onPeerJoin?.(pid.trim());
          }
        }
        if (msg.type === 'lan.peerLeave' && msg.payload && typeof msg.payload === 'object') {
          const pid = (msg.payload as { peerId?: unknown }).peerId;
          if (typeof pid === 'string' && pid.trim().length > 0) {
            this.callbacks.onPeerLeave?.(pid.trim());
          }
        }
        if (msg.type === 'lan.relayFrame' && msg.payload && typeof msg.payload === 'object') {
          const rel = msg.payload as { peerId?: unknown; channel?: unknown; dataB64?: unknown };
          const ch = rel.channel;
          if (
            typeof rel.peerId === 'string' &&
            rel.peerId.trim().length > 0 &&
            (ch === 0 || ch === 1 || ch === 2 || ch === 3) &&
            typeof rel.dataB64 === 'string' &&
            rel.dataB64.length > 0
          ) {
            try {
              const payload = base64UrlToBytes(rel.dataB64);
              this.dispatchDecodedChannelPayload(ch, payload, rel.peerId.trim());
            } catch {
              // Ignore malformed base64 payload.
            }
          }
          return;
        }
        this.callbacks.onControlMessage?.(msg);
      } catch {
        // Ignore malformed control JSON.
      }
      return;
    }

    let bytes: Uint8Array | null = null;
    if (rawData instanceof Uint8Array) {
      bytes = rawData;
    } else if (rawData instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawData);
    } else if (ArrayBuffer.isView(rawData)) {
      bytes = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    }
    if (!bytes) return;

    const decodedFrame = decodeLanChannelFrame(bytes);
    if (!decodedFrame) return;

    this.dispatchDecodedChannelPayload(decodedFrame.channel, decodedFrame.payload, undefined);
  }

  private dispatchDecodedChannelPayload(
    channel: DataChannelIndex,
    payload: Uint8Array,
    senderPeerId: string | undefined,
  ): void {
    this.callbacks.onChannelFrame?.(channel, payload, senderPeerId);

    try {
      const env = decodeEnvelope(payload);
      if (env.roomPing && typeof env.roomPing.pingSeq === 'number') {
        // Automatically reply to native desktop server RoomPing on channel 1
        this.sendEnvelope(
          {
            roomPong: {
              timestampMs: env.roomPing.timestampMs ?? Date.now(),
              pingSeq: env.roomPing.pingSeq,
            },
          },
          1
        );
      }
      if (env.roomPong && typeof env.roomPong.pingSeq === 'number') {
        const sentAt = this.pendingPings.get(env.roomPong.pingSeq);
        if (sentAt !== undefined) {
          this.pendingPings.delete(env.roomPong.pingSeq);
          this.recordRtt(Math.max(0.5, Date.now() - sentAt));
        }
      }
      this.callbacks.onEnvelope?.(channel, env, senderPeerId);
    } catch {
      // Raw non-envelope channel payload already delivered via onChannelFrame.
    }
  }

  private recordRtt(rttMs: number): void {
    this.latestRttMs = Math.round(rttMs * 100) / 100;
    this.callbacks.onRttUpdate?.(this.latestRttMs);
  }

  private setState(next: LanWsConnectionState, error?: string): void {
    this.state = next;
    this.callbacks.onStateChange?.(next, error);
  }
}
