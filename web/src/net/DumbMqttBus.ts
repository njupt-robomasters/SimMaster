import { offlineLogger } from '@/logging';
import { SIGNAL_OFFLINE_MS } from './netConstants';
import {
  MqttPacketReader, acceptedConnack, acceptedSuback, mqttConnect, mqttDisconnect,
  mqttPing, mqttPublish, mqttSubscribe, type MqttProtocolFailure,
} from './MqttPackets';

export { messageId } from './MqttPackets';

const decoder = new TextDecoder();

type DropReason = MqttProtocolFailure | 'timeout' | 'socket-open' | 'socket-close' | 'socket-error' | 'offline';

interface Broker {
  socket: WebSocket;
  phase: 'connect' | 'subscribe' | 'ready';
  silentSince: number;
  pingPending: boolean;
  reader: MqttPacketReader;
}

/** MQTT 3.1.1 clean sessions over WebSocket, one QoS 0 subscription set per broker. */
export class DumbMqttBus {
  private readonly brokers = new Map<string, Broker>();
  private readonly retries = new Map<string, { delay: number; timer: ReturnType<typeof setTimeout> }>();
  private pulse?: ReturnType<typeof setInterval>;
  private lastPoll = performance.now();
  constructor(
    private readonly urls: readonly string[],
    private readonly topics: readonly string[],
    private readonly receive: (topic: string, bytes: Uint8Array) => void,
    private readonly onReady: (ready: boolean, silentMs?: number) => void,
  ) {
    this.pulse = setInterval(this.poll, SIGNAL_OFFLINE_MS / 12);
    globalThis.addEventListener?.('online', this.retry);
    globalThis.addEventListener?.('offline', this.disconnect);
    this.retry();
  }

  publish(topic: string, payload: string): void {
    const bytes = mqttPublish(topic, payload);
    for (const b of this.brokers.values()) {
      if (b.phase === 'ready' && b.socket.readyState === 1) b.socket.send(bytes);
    }
  }

  close(): void {
    clearInterval(this.pulse);
    this.pulse = undefined;
    this.clearRetries();
    globalThis.removeEventListener?.('online', this.retry);
    globalThis.removeEventListener?.('offline', this.disconnect);
    for (const [url, b] of this.brokers) {
      if (b.socket.readyState === 1) b.socket.send(mqttDisconnect());
      this.drop(url, b, null);
    }
  }

  private readonly disconnect = () => this.brokers.forEach((b, url) => this.drop(url, b, 'offline'));

  private clearRetries(): void {
    for (const { timer } of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  readonly retry = () => {
    if (this.pulse === undefined) return;
    this.clearRetries();
    for (const url of new Set(this.urls)) {
      const b = this.brokers.get(url);
      if (b?.phase === 'ready') continue;
      if (b) this.drop(url, b, null);
      this.connect(url);
    }
  };

  private backoff(url: string, phase: Broker['phase'], reason: DropReason, silentMs: number): void {
    const previous = this.retries.get(url);
    if (!previous) offlineLogger.warn('NET', `MQTT #${this.urls.indexOf(url) + 1} offline`, { phase, reason, silentMs });
    const delay = previous ? Math.min(previous.delay * 2, SIGNAL_OFFLINE_MS * 2 / 3) : SIGNAL_OFFLINE_MS / 12;
    this.retries.set(url, { delay, timer: setTimeout(() => this.connect(url), delay) });
  }

  private readonly poll = () => {
    const now = performance.now();
    const stalled = now - this.lastPoll >= SIGNAL_OFFLINE_MS / 4;
    this.lastPoll = now;
    for (const [url, b] of this.brokers) {
      // The timer can run before queued WebSocket messages after a main-thread stall.
      if (stalled) {
        b.silentSince = Math.max(b.silentSince, now - SIGNAL_OFFLINE_MS / 4);
        b.pingPending = false;
      }
      const silent = now - b.silentSince;
      if (silent >= (b.phase === 'ready' ? SIGNAL_OFFLINE_MS * 3 / 4 : SIGNAL_OFFLINE_MS)) {
        this.drop(url, b, 'timeout', silent);
      } else if (b.phase === 'ready' && !b.pingPending && silent >= SIGNAL_OFFLINE_MS / 4 && b.socket.readyState === 1) {
        b.socket.send(mqttPing());
        b.pingPending = true;
      }
    }
  };

  private drop(url: string, b: Broker, reason: DropReason | null, silent = 0): void {
    if (this.brokers.get(url) !== b) return;
    this.brokers.delete(url);
    b.socket.onopen = b.socket.onmessage = b.socket.onclose = b.socket.onerror = null;
    b.socket.close();
    if (reason === null) return;
    this.backoff(url, b.phase, reason, silent);
    if (b.phase !== 'ready') return;
    if (![...this.brokers.values()].some(x => x.phase === 'ready')) this.onReady(false, silent);
  }

  private connect(url: string): void {
    if (globalThis.navigator?.onLine === false) return;
    let socket: WebSocket;
    try { socket = new WebSocket(url, 'mqtt'); }
    catch { return this.backoff(url, 'connect', 'socket-open', 0); }
    const b: Broker = { socket, phase: 'connect', silentSince: performance.now(), pingPending: false, reader: new MqttPacketReader() };
    this.brokers.set(url, b);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => socket.send(mqttConnect());
    socket.onclose = () => this.drop(url, b, 'socket-close');
    socket.onerror = () => this.drop(url, b, 'socket-error');
    socket.onmessage = ({ data }) => {
      if (this.brokers.get(url) !== b) return;
      const failure = b.reader.read(data, (header, body) => this.handle(url, b, header, body));
      if (failure) this.drop(url, b, failure);
    };
  }

  private handle(url: string, b: Broker, header: number, body: Uint8Array): MqttProtocolFailure | void {
    if (b.phase === 'connect') {
      if (!acceptedConnack(header, body)) return 'connack';
      b.phase = 'subscribe';
      b.socket.send(mqttSubscribe(this.topics));
    } else if (header === 0x90 && b.phase === 'subscribe') {
      if (!acceptedSuback(header, body, this.topics.length)) return 'suback';
      b.phase = 'ready';
      this.retries.delete(url);
      offlineLogger.info('NET', `MQTT #${this.urls.indexOf(url) + 1} ready`);
      this.onReady(true);
    } else if (b.phase === 'ready' && (header & 0xf6) === 0x30) {
      const end = 2 + (body[0] << 8 | body[1]);
      if (end <= 2 || end > body.length) return 'malformed-packet';
      this.receive(decoder.decode(body.subarray(2, end)), body.subarray(end));
    }
    if (b.phase === 'ready') {
      b.silentSince = performance.now();
      b.pingPending = false;
    }
  }
}

/** Room signals and lobby queries have IDs. Beacons instead use their topic as the key. */
export function readUnique<T extends { id: string }>(bytes: Uint8Array, seen: Set<string>): T | undefined {
  let data: T;
  try { data = JSON.parse(decoder.decode(bytes)); }
  catch { return; }
  if (!data || typeof data.id !== 'string' || !data.id || seen.has(data.id)) return;
  seen.add(data.id);
  if (seen.size > 1024) seen.delete(seen.values().next().value!);
  return data;
}
