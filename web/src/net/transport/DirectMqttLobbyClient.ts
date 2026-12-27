import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { ExponentialBackoffScheduler, OnlineNetworkWatcher } from './ReconnectBackoff';

export interface MqttLobbyWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
}

export type MqttLobbyWebSocketConstructorLike = new (
  url: string,
  protocols?: string | string[],
) => MqttLobbyWebSocketLike;

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function encodeMqttRemainingLength(len: number): number[] {
  const out: number[] = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function encodeMqttUtf8String(text: string): Uint8Array {
  const bytes = utf8ToBytes(text);
  const out = new Uint8Array(2 + bytes.byteLength);
  out[0] = (bytes.byteLength >> 8) & 0xff;
  out[1] = bytes.byteLength & 0xff;
  out.set(bytes, 2);
  return out;
}

export function buildMqttConnectPacket(clientId: string, keepAliveSec = 30): Uint8Array {
  const protoName = encodeMqttUtf8String('MQTT');
  const idBytes = encodeMqttUtf8String(clientId);
  const bodyLen = protoName.byteLength + 4 + idBytes.byteLength;
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x10; // CONNECT
  for (const b of rem) out[off++] = b;
  out.set(protoName, off);
  off += protoName.byteLength;
  out[off++] = 0x04; // Protocol level 4 (MQTT 3.1.1)
  out[off++] = 0x02; // Clean session
  out[off++] = (keepAliveSec >> 8) & 0xff;
  out[off++] = keepAliveSec & 0xff;
  out.set(idBytes, off);
  return out;
}

export function buildMqttSubscribePacket(packetId: number, topics: readonly string[]): Uint8Array {
  const encodedTopics = topics.map((t) => encodeMqttUtf8String(t));
  const bodyLen = 2 + encodedTopics.reduce((sum, b) => sum + b.byteLength + 1, 0);
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x82; // SUBSCRIBE (QoS 1 fixed flags)
  for (const b of rem) out[off++] = b;
  out[off++] = (packetId >> 8) & 0xff;
  out[off++] = packetId & 0xff;
  for (const tb of encodedTopics) {
    out.set(tb, off);
    off += tb.byteLength;
    out[off++] = 0x00; // Requested QoS 0
  }
  return out;
}

export function buildMqttPublishPacket(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = encodeMqttUtf8String(topic);
  const payloadBytes = utf8ToBytes(payloadUtf8);
  const bodyLen = topicBytes.byteLength + payloadBytes.byteLength;
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x30; // PUBLISH QoS 0
  for (const b of rem) out[off++] = b;
  out.set(topicBytes, off);
  off += topicBytes.byteLength;
  out.set(payloadBytes, off);
  return out;
}

export const MQTT_PINGREQ_PACKET = new Uint8Array([0xc0, 0x00]);
export const MQTT_DISCONNECT_PACKET = new Uint8Array([0xe0, 0x00]);
const MAX_MQTT_PACKET_REMAINING_BYTES = 256 * 1024;

export interface DirectMqttLobbyClientOptions {
  url: string;
  wsCtor: MqttLobbyWebSocketConstructorLike;
  clientId: string;
  subscribeTopics: readonly string[];
  onPublish: (topic: string, payloadUtf8: string) => void;
  onConnected: () => void;
  onDisconnected?: (reason: string) => void;
  /** A directory query must wait for a real SUBACK. */
  subackFallbackMs?: number | null;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  nowFn?: () => number;
}

/**
 * Self-healing zero-dependency MQTT 3.1.1-over-WebSocket pub/sub client for fast WAN room
 * directory discovery (<200ms):
 * - Enforces `PINGREQ` / `PINGRESP` dead-socket timeout detection (recovers half-open TCP drops)
 * - Auto-reconnects with bounded exponential backoff + jitter
 * - Immediately resets backoff and reconnects on browser `window` `'online'` events
 * - Cleans up all sockets, timers, and event listeners strictly on `close()`
 */
export class DirectMqttLobbyClient {
  readonly url: string;
  private readonly wsCtor: MqttLobbyWebSocketConstructorLike;
  private readonly clientId: string;
  private readonly subscribeTopics: readonly string[];
  private readonly onPublish: (topic: string, payloadUtf8: string) => void;
  private readonly onConnected: () => void;
  private readonly onDisconnected?: (reason: string) => void;
  private readonly subackFallbackMs: number | null;
  private readonly pingIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly nowFn: () => number;
  private readonly reconnectBackoff: ExponentialBackoffScheduler;
  private readonly networkWatcher: OnlineNetworkWatcher;

  private ws: MqttLobbyWebSocketLike | null = null;
  private connected = false;
  private subscribed = false;
  private readyNotified = false;
  private closed = false;
  private lastConnectAttemptMs = 0;
  private lastRxMs = 0;
  private lastTxMs = 0;
  private awaitingPingRespSinceMs: number | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private subackFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private rxBuf = new Uint8Array(0);

  constructor(params: DirectMqttLobbyClientOptions) {
    this.url = params.url;
    this.wsCtor = params.wsCtor;
    this.clientId = params.clientId;
    this.subscribeTopics = [...params.subscribeTopics];
    this.onPublish = params.onPublish;
    this.onConnected = params.onConnected;
    this.onDisconnected = params.onDisconnected;
    this.subackFallbackMs = params.subackFallbackMs === null ? null : Math.max(50, params.subackFallbackMs ?? 250);
    this.pingIntervalMs = Math.max(100, params.pingIntervalMs ?? 15_000);
    this.pingTimeoutMs = Math.max(100, params.pingTimeoutMs ?? Math.min(10_000, Math.max(2000, this.pingIntervalMs)));
    this.autoReconnect = params.autoReconnect !== false;
    this.nowFn = params.nowFn ?? (() => Date.now());
    this.reconnectBackoff = new ExponentialBackoffScheduler({
      baseDelayMs: params.reconnectBaseDelayMs ?? 1000,
      maxDelayMs: params.reconnectMaxDelayMs ?? 15_000,
      jitterRatio: 0.2,
    });
    this.networkWatcher = new OnlineNetworkWatcher({
      onOnline: () => {
        if (this.closed) return;
        this.reconnectBackoff.reset();
        if (!this.isConnected) {
          this.forceRecycleAndReconnect('browser-online');
        } else {
          // Verify socket is still alive immediately on network change.
          this.sendPingNow();
        }
      },
      onOffline: () => {
        if (this.closed) return;
        this.forceDisconnectCurrentSocket('browser-offline', false);
      },
    });
  }

  get isConnected(): boolean {
    return !this.closed && this.connected && this.ws?.readyState === 1;
  }

  get isReady(): boolean {
    return this.isConnected && this.readyNotified;
  }

  /** A speculative publish after the signaling timer does not prove we can receive peers. */
  get hasSubscriptionAck(): boolean {
    return this.isConnected && this.subscribed;
  }

  /** Includes the WebSocket, CONNACK and SUBACK handshakes, but not reconnect backoff. */
  get hasActiveSocket(): boolean {
    return !this.closed && (this.ws?.readyState === 0 || this.ws?.readyState === 1);
  }

  start(): void {
    if (this.closed || this.ws) return;
    this.reconnectBackoff.cancel();
    this.lastConnectAttemptMs = this.nowFn();
    this.awaitingPingRespSinceMs = null;

    try {
      const ws = new this.wsCtor(this.url, ['mqtt']);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        if (this.closed || this.ws !== ws) return;
        const now = this.nowFn();
        this.lastRxMs = now;
        this.lastTxMs = now;
        try {
          ws.send(buildMqttConnectPacket(this.clientId, Math.max(15, Math.ceil((this.pingIntervalMs * 2) / 1000))));
        } catch {
          this.handleSocketDrop(ws, 'connect-send-error');
        }
      };
      ws.onmessage = (ev) => {
        if (this.closed || this.ws !== ws) return;
        this.lastRxMs = this.nowFn();
        const chunk = toUint8Array(ev.data);
        if (chunk && chunk.byteLength > 0) {
          this.ingestBytes(chunk);
        }
      };
      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.handleSocketDrop(ws, 'ws-error');
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.handleSocketDrop(ws, 'ws-close');
      };
    } catch {
      this.ws = null;
      this.connected = false;
      this.subscribed = false;
      this.readyNotified = false;
      this.onDisconnected?.('ws-construction-error');
      this.scheduleReconnectIfEnabled();
    }
  }

  reconnectIfNeeded(minCooldownMs = 1500): void {
    if (this.closed) return;
    if (this.hasActiveSocket) {
      // Detect dead half-open socket even when readyState === 1.
      if (
        this.awaitingPingRespSinceMs !== null &&
        this.nowFn() - this.awaitingPingRespSinceMs >= this.pingTimeoutMs
      ) {
        this.forceRecycleAndReconnect('ping-timeout');
      }
      return;
    }
    if (this.ws && this.ws.readyState > 1) {
      this.forceDisconnectCurrentSocket('stale-socket', false);
    }
    if (this.nowFn() - this.lastConnectAttemptMs < minCooldownMs) return;
    this.start();
  }

  /**
   * Immediately triggers dead-socket verification or reconnect (e.g. after network recovery).
   */
  triggerOnlineRecovery(): void {
    if (this.closed) return;
    this.reconnectBackoff.reset();
    if (!this.isConnected) {
      this.forceRecycleAndReconnect('manual-recovery');
    } else {
      this.sendPingNow();
    }
  }

  publish(topic: string, payloadUtf8: string, options?: { allowBeforeSuback?: boolean }): boolean {
    const canSend = options?.allowBeforeSuback ? this.isConnected : this.isReady;
    if (!canSend || !this.ws) return false;
    try {
      this.ws.send(buildMqttPublishPacket(topic, payloadUtf8));
      this.lastTxMs = this.nowFn();
      return true;
    } catch {
      this.forceRecycleAndReconnect('publish-send-error');
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.networkWatcher.dispose();
    this.reconnectBackoff.cancel();
    this.clearPing();
    this.clearSubackFallback();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      if (this.connected && ws.readyState === 1) {
        try {
          ws.send(MQTT_DISCONNECT_PACKET);
        } catch {
          // ignore
        }
      }
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, 'lobby-close');
      } catch {
        // ignore
      }
    }
    this.connected = false;
    this.subscribed = false;
    this.readyNotified = false;
    this.lastRxMs = 0;
    this.lastTxMs = 0;
    this.awaitingPingRespSinceMs = null;
    this.rxBuf = new Uint8Array(0);
  }

  private handleSocketDrop(ws: MqttLobbyWebSocketLike, reason: string): void {
    if (this.ws !== ws) return;
    this.forceDisconnectCurrentSocket(reason, true);
  }

  private forceDisconnectCurrentSocket(reason: string, shouldScheduleReconnect: boolean): void {
    const ws = this.ws;
    const wasConnected = this.connected;
    this.ws = null;
    this.connected = false;
    this.subscribed = false;
    this.readyNotified = false;
    this.lastRxMs = 0;
    this.lastTxMs = 0;
    this.awaitingPingRespSinceMs = null;
    this.rxBuf = new Uint8Array(0);
    this.clearPing();
    this.clearSubackFallback();
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, reason);
      } catch {
        // ignore
      }
    }
    if (wasConnected || reason !== 'browser-offline') {
      this.onDisconnected?.(reason);
    }
    if (shouldScheduleReconnect) {
      this.scheduleReconnectIfEnabled();
    }
  }

  private forceRecycleAndReconnect(reason: string): void {
    this.forceDisconnectCurrentSocket(reason, false);
    if (!this.closed) {
      this.start();
    }
  }

  private scheduleReconnectIfEnabled(): void {
    if (this.closed || !this.autoReconnect || this.reconnectBackoff.isScheduled()) return;
    this.reconnectBackoff.schedule(() => {
      if (!this.closed && !this.ws) {
        this.start();
      }
    });
  }

  private sendPingNow(): void {
    if (!this.isConnected || !this.ws) return;
    const now = this.nowFn();
    if (this.awaitingPingRespSinceMs !== null && now - this.awaitingPingRespSinceMs >= this.pingTimeoutMs) {
      this.forceRecycleAndReconnect('ping-timeout');
      return;
    }
    if (this.awaitingPingRespSinceMs === null) {
      this.awaitingPingRespSinceMs = now;
    }
    try {
      this.ws.send(MQTT_PINGREQ_PACKET);
      this.lastTxMs = now;
    } catch {
      this.forceRecycleAndReconnect('ping-send-error');
    }
  }

  private clearPing(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearSubackFallback(): void {
    if (this.subackFallbackTimer !== null) {
      clearTimeout(this.subackFallbackTimer);
      this.subackFallbackTimer = null;
    }
  }

  private notifyReady(): void {
    if (this.closed || !this.connected || this.readyNotified) return;
    this.readyNotified = true;
    this.reconnectBackoff.reset();
    this.onConnected();
  }

  private ingestBytes(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.rxBuf.byteLength + chunk.byteLength);
    merged.set(this.rxBuf, 0);
    merged.set(chunk, this.rxBuf.byteLength);
    let offset = 0;

    while (offset + 2 <= merged.byteLength) {
      const header = merged[offset];
      let multiplier = 1;
      let remLen = 0;
      let pos = offset + 1;
      let lenComplete = false;
      while (pos < merged.byteLength) {
        const digit = merged[pos++];
        remLen += (digit & 0x7f) * multiplier;
        if (remLen > MAX_MQTT_PACKET_REMAINING_BYTES) {
          this.rxBuf = new Uint8Array(0);
          this.forceRecycleAndReconnect('oversized-packet');
          return;
        }
        if ((digit & 0x80) === 0) {
          lenComplete = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          this.rxBuf = new Uint8Array(0);
          this.forceRecycleAndReconnect('malformed-packet');
          return;
        }
      }
      if (!lenComplete || pos + remLen > merged.byteLength) break;

      const body = merged.subarray(pos, pos + remLen);
      this.handlePacket(header, body);
      if (!this.ws || this.closed) return;
      offset = pos + remLen;
    }

    this.rxBuf = offset < merged.byteLength ? merged.slice(offset) : new Uint8Array(0);
  }

  private handlePacket(header: number, body: Uint8Array): void {
    const packetType = (header >> 4) & 0x0f;
    if (packetType === 2) {
      // CONNACK
      if (body.byteLength >= 2 && body[1] !== 0 && this.ws) {
        this.handleSocketDrop(this.ws, 'connection-refused');
        return;
      }
      if (body.byteLength >= 2 && body[1] === 0 && !this.connected) {
        const now = this.nowFn();
        this.connected = true;
        this.subscribed = false;
        this.readyNotified = false;
        this.awaitingPingRespSinceMs = null;
        this.lastRxMs = now;
        try {
          this.ws?.send(buildMqttSubscribePacket(1, this.subscribeTopics));
          this.lastTxMs = now;
        } catch {
          this.forceRecycleAndReconnect('subscribe-send-error');
          return;
        }
        this.clearPing();
        const checkIntervalMs = Math.max(50, Math.min(this.pingIntervalMs, Math.floor(this.pingTimeoutMs / 2)));
        this.pingTimer = setInterval(() => {
          if (!this.isConnected) return;
          const nowTick = this.nowFn();
          if (this.awaitingPingRespSinceMs !== null) {
            if (nowTick - this.awaitingPingRespSinceMs >= this.pingTimeoutMs) {
              this.forceRecycleAndReconnect('ping-timeout');
            }
            return;
          }
          if (
            nowTick - this.lastTxMs >= this.pingIntervalMs ||
            nowTick - this.lastRxMs >= this.pingIntervalMs
          ) {
            this.sendPingNow();
          }
        }, checkIntervalMs);
        this.clearSubackFallback();
        if (this.subackFallbackMs !== null) this.subackFallbackTimer = setTimeout(() => {
          this.subackFallbackTimer = null;
          this.notifyReady();
        }, this.subackFallbackMs);
      }
      return;
    }

    if (packetType === 9) {
      // SUBACK — broker confirmed subscriptions are active.
      if (this.connected && body.byteLength === this.subscribeTopics.length + 2 && body[0] === 0 && body[1] === 1) {
        if (body.subarray(2).includes(0x80) && this.ws) {
          this.handleSocketDrop(this.ws, 'subscription-refused');
          return;
        }
        this.clearSubackFallback();
        this.subscribed = true;
        this.notifyReady();
      }
      return;
    }

    if (packetType === 13) {
      // PINGRESP — socket confirmed healthy!
      this.awaitingPingRespSinceMs = null;
      this.lastRxMs = this.nowFn();
      return;
    }

    if (packetType === 3) {
      // PUBLISH
      this.awaitingPingRespSinceMs = null;
      if (body.byteLength < 2) return;
      const topicLen = (body[0] << 8) | body[1];
      if (2 + topicLen > body.byteLength) return;
      const topic = bytesToUtf8(body.subarray(2, 2 + topicLen));
      const qos = (header >> 1) & 0x03;
      const payloadStart = 2 + topicLen + (qos > 0 ? 2 : 0);
      if (payloadStart > body.byteLength) return;
      const payloadText = bytesToUtf8(body.subarray(payloadStart));
      this.onPublish(topic, payloadText);
    }
  }
}
