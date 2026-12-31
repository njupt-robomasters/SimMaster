import { SIGNAL_OFFLINE_MS } from './netConstants';

export const messageId = () => Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('');

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const word = (n: number) => Uint8Array.of(n >>> 8, n);
const field = (value: string) => {
  const bytes = encoder.encode(value);
  return [word(bytes.length), bytes];
};

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function packet(header: number, ...parts: Uint8Array[]) {
  let n = parts.reduce((sum, part) => sum + part.length, 0);
  const prefix = [header];
  do { prefix.push((n & 127) | (n > 127 ? 128 : 0)); } while (n >>>= 7);
  return concat(Uint8Array.from(prefix), ...parts);
}

interface Broker {
  socket: WebSocket;
  phase: 'connect' | 'subscribe' | 'ready';
  lastRx: number;
  pending: Uint8Array;
}

/** MQTT 3.1.1 clean sessions over WebSocket, one QoS 0 subscription set per broker. */
export class DumbMqttBus {
  private readonly brokers = new Map<string, Broker>();
  private readonly pulse: ReturnType<typeof setInterval>;
  constructor(
    private readonly urls: readonly string[],
    private readonly topics: readonly string[],
    private readonly receive: (topic: string, bytes: Uint8Array) => void,
    private readonly onReady: (ready: boolean, silentMs?: number) => void,
  ) {
    this.pulse = setInterval(this.poll, SIGNAL_OFFLINE_MS / 12);
    globalThis.addEventListener?.('online', this.poll);
    globalThis.addEventListener?.('offline', this.disconnect);
    this.poll();
  }

  publish(topic: string, payload: string): void {
    const bytes = packet(0x30, ...field(topic), encoder.encode(payload));
    for (const b of this.brokers.values()) {
      if (b.phase === 'ready' && b.socket.readyState === 1) b.socket.send(bytes);
    }
  }

  close(): void {
    clearInterval(this.pulse);
    globalThis.removeEventListener?.('online', this.poll);
    globalThis.removeEventListener?.('offline', this.disconnect);
    for (const [url, b] of this.brokers) {
      if (b.socket.readyState === 1) b.socket.send(Uint8Array.of(0xe0, 0));
      this.drop(url, b, null);
    }
  }

  private readonly disconnect = () => this.brokers.forEach((b, url) => this.drop(url, b));

  private readonly poll = () => {
    if (globalThis.navigator?.onLine === false) return;
    for (const url of this.urls) {
      const b = this.brokers.get(url);
      if (b) {
        const silent = performance.now() - b.lastRx;
        if (silent >= (b.phase === 'ready' ? SIGNAL_OFFLINE_MS / 3 : SIGNAL_OFFLINE_MS)) this.drop(url, b, silent);
      }
      if (!this.brokers.has(url)) this.connect(url);
      else if (b?.phase === 'ready' && b.socket.readyState === 1) b.socket.send(Uint8Array.of(0xc0, 0));
    }
  };

  private drop(url: string, b: Broker, silent: number | null = 0): void {
    if (this.brokers.get(url) !== b) return;
    this.brokers.delete(url);
    b.socket.onopen = b.socket.onmessage = b.socket.onclose = b.socket.onerror = null;
    b.socket.close();
    if (silent === null || b.phase !== 'ready') return;
    if (![...this.brokers.values()].some(x => x.phase === 'ready')) this.onReady(false, silent);
  }

  private connect(url: string): void {
    let socket: WebSocket;
    try { socket = new WebSocket(url, 'mqtt'); }
    catch { return; } // An unavailable broker must not block the other subscriptions.
    const b: Broker = { socket, phase: 'connect', lastRx: performance.now(), pending: new Uint8Array() };
    this.brokers.set(url, b);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => socket.send(packet(0x10, ...field('MQTT'), Uint8Array.of(4, 2),
      word(SIGNAL_OFFLINE_MS / 1000), ...field('sm' + messageId())));
    socket.onclose = socket.onerror = () => this.drop(url, b);
    socket.onmessage = ({ data }) => {
      if (!this.read(b, new Uint8Array(data))) this.drop(url, b);
    };
  }

  // A WebSocket message may contain part of a packet or several MQTT packets.
  private read(b: Broker, bytes: Uint8Array): boolean {
    if (b.pending.length) bytes = concat(b.pending, bytes);
    while (bytes.length >= 2) {
      let length = 0, offset = 1;
      do {
        if (offset > 4) return false;
        if (offset >= bytes.length) { b.pending = bytes; return true; }
        length += (bytes[offset] & 127) * 128 ** (offset - 1);
      } while (bytes[offset++] & 128);
      if (length > 256 * 1024) return false;
      if (offset + length > bytes.length) break;
      if (!this.handle(b, bytes[0], bytes.subarray(offset, offset + length))) return false;
      bytes = bytes.subarray(offset + length);
    }
    b.pending = bytes;
    return true;
  }

  private handle(b: Broker, header: number, body: Uint8Array): boolean {
    if (b.phase === 'connect') {
      if (header !== 0x20 || body.length !== 2 || body[1] !== 0) return false;
      b.phase = 'subscribe';
      b.socket.send(packet(0x82, word(1), ...this.topics.flatMap(t => [...field(t), Uint8Array.of(0)])));
    } else if (header === 0x90 && b.phase === 'subscribe') {
      if (body.length !== this.topics.length + 2 || body[0] !== 0 || body[1] !== 1 ||
        body.subarray(2).some(code => code > 2)) return false;
      b.phase = 'ready';
      this.onReady(true);
    } else if (b.phase === 'ready' && (header & 0xf6) === 0x30) {
      const end = 2 + (body[0] << 8 | body[1]);
      if (end <= 2 || end > body.length) return false;
      this.receive(decoder.decode(body.subarray(2, end)), body.subarray(end));
    }
    if (b.phase === 'ready') b.lastRx = performance.now();
    return true;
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
