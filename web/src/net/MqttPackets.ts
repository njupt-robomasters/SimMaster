import { SIGNAL_OFFLINE_MS } from './netConstants';

export const messageId = () => Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join('');

const encoder = new TextEncoder();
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

/** Both signaling and diagnostics use clean MQTT 3.1.1 sessions and one QoS 0 subscription set. */
export function mqttConnect() {
  return packet(0x10, ...field('MQTT'), Uint8Array.of(4, 2),
    word(SIGNAL_OFFLINE_MS * 2 / 1000), ...field('sm' + messageId()));
}

export function mqttSubscribe(topics: readonly string[]) {
  return packet(0x82, word(1), ...topics.flatMap(t => [...field(t), Uint8Array.of(0)]));
}

export function mqttPublish(topic: string, payload: string) {
  return packet(0x30, ...field(topic), encoder.encode(payload));
}

export const mqttPing = () => Uint8Array.of(0xc0, 0);
export const mqttDisconnect = () => Uint8Array.of(0xe0, 0);

export function acceptedConnack(header: number, body: Uint8Array) {
  return header === 0x20 && body.length === 2 && body[0] === 0 && body[1] === 0;
}

export function acceptedSuback(header: number, body: Uint8Array, count: number) {
  return header === 0x90 && body.length === count + 2 && body[0] === 0 && body[1] === 1 &&
    body.subarray(2).every(code => code <= 2);
}

export type MqttProtocolFailure = 'malformed-packet' | 'connack' | 'suback';
type PacketHandler = (header: number, body: Uint8Array) => MqttProtocolFailure | void;

/** A binary WebSocket message can contain a partial MQTT packet or multiple packets. */
export class MqttPacketReader {
  private pending: Uint8Array = new Uint8Array();

  /** A request/response exchange allows fragments, but no bytes from an unrequested reply. */
  readReply(data: unknown) {
    let reply: { header: number; body: Uint8Array } | undefined;
    const failure = this.read(data, (header, body) => {
      if (reply) return 'malformed-packet';
      reply = { header, body };
    });
    if (failure || (reply && this.pending.length)) return 'malformed-packet' as const;
    return reply;
  }

  read(data: unknown, handle: PacketHandler): MqttProtocolFailure | void {
    if (!(data instanceof ArrayBuffer)) return 'malformed-packet';
    let bytes = new Uint8Array(data);
    if (this.pending.length) bytes = concat(this.pending, bytes);
    while (bytes.length >= 2) {
      let length = 0, offset = 1;
      do {
        if (offset > 4) return 'malformed-packet';
        if (offset >= bytes.length) { this.pending = bytes; return; }
        length += (bytes[offset] & 127) * 128 ** (offset - 1);
      } while (bytes[offset++] & 128);
      if (length > 256 * 1024) return 'malformed-packet';
      if (offset + length > bytes.length) break;
      const failure = handle(bytes[0], bytes.subarray(offset, offset + length));
      if (failure) return failure;
      bytes = bytes.subarray(offset + length);
    }
    this.pending = bytes;
  }
}
