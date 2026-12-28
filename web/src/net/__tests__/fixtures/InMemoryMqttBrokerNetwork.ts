import type {
  MqttLobbyWebSocketConstructorLike,
  MqttLobbyWebSocketLike,
} from '../../transport/DirectMqttLobbyClient';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';

// ============================================================================
// Real MQTT 3.1.1 In-Memory Broker over WebSocket
// ============================================================================

function encodeRemainingLength(len: number): number[] {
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

function buildBrokerPublishPacket(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = utf8ToBytes(topic);
  const payloadBytes = utf8ToBytes(payloadUtf8);
  const bodyLen = 2 + topicBytes.byteLength + payloadBytes.byteLength;
  const rem = encodeRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x30;
  for (const b of rem) out[off++] = b;
  out[off++] = (topicBytes.byteLength >> 8) & 0xff;
  out[off++] = topicBytes.byteLength & 0xff;
  out.set(topicBytes, off);
  off += topicBytes.byteLength;
  out.set(payloadBytes, off);
  return out;
}

interface MockMqttClientSocket {
  url: string;
  ws: MqttLobbyWebSocketLike;
  subscriptions: Set<string>;
}

export class InMemoryMqttBrokerNetwork {
  deferSuback?: (send: () => void) => void;
  dropMessage?: (topic: string, payload: string) => boolean;
  rejectSubscription?: (url: string) => boolean;
  private readonly brokers = new Map<string, Set<MockMqttClientSocket>>();
  private readonly offlineBrokers = new Set<string>();
  public readonly publishedMessages: Array<{ url: string; topic: string; payload: string }> = [];

  setBrokerOffline(url: string, offline: boolean): void {
    if (offline) this.offlineBrokers.add(url);
    else this.offlineBrokers.delete(url);
  }

  createWebSocketCtor(): MqttLobbyWebSocketConstructorLike {
    const net = this;
    return class FakeMqttWebSocket implements MqttLobbyWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      private readonly url: string;
      private readonly record: MockMqttClientSocket;

      constructor(url: string) {
        this.url = url;
        this.record = { url, ws: this, subscriptions: new Set() };
        queueMicrotask(() => {
          if (this.readyState === 3) return;
          if (net.offlineBrokers.has(url)) {
            this.readyState = 3;
            this.onerror?.(new Error('ECONNREFUSED'));
            this.onclose?.({});
            return;
          }
          let set = net.brokers.get(url);
          if (!set) {
            set = new Set();
            net.brokers.set(url, set);
          }
          set.add(this.record);
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: Uint8Array | ArrayBuffer | string): void {
        if (this.readyState !== 1) return;
        const bytes =
          data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : utf8ToBytes(data);
        if (bytes.byteLength < 2) return;
        const type = (bytes[0] >> 4) & 0x0f;
        let pos = 1;
        let mult = 1;
        let remLen = 0;
        while (pos < bytes.byteLength) {
          const d = bytes[pos++];
          remLen += (d & 0x7f) * mult;
          if ((d & 0x80) === 0) break;
          mult *= 128;
        }
        const body = bytes.subarray(pos, pos + remLen);

        if (type === 1) {
          // CONNECT -> CONNACK
          queueMicrotask(() => {
            if (this.readyState === 1) {
              this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) });
            }
          });
        } else if (type === 8) {
          // SUBSCRIBE -> SUBACK
          const packetIdHi = body[0];
          const packetIdLo = body[1];
          let cursor = 2;
          const returnCodes: number[] = [];
          while (cursor + 2 <= body.byteLength) {
            const len = (body[cursor] << 8) | body[cursor + 1];
            const topic = bytesToUtf8(body.subarray(cursor + 2, cursor + 2 + len));
            const rejected = net.rejectSubscription?.(this.url);
            if (!rejected) this.record.subscriptions.add(topic);
            returnCodes.push(rejected ? 0x80 : 0x00);
            cursor += 2 + len + 1;
          }
          const suback = new Uint8Array([0x90, 2 + returnCodes.length, packetIdHi, packetIdLo, ...returnCodes]);
          (net.deferSuback ?? queueMicrotask)(() => {
            if (this.readyState === 1) this.onmessage?.({ data: suback });
          });
        } else if (type === 3) {
          // PUBLISH -> fan out to all matching subscribers on this broker URL
          const tLen = (body[0] << 8) | body[1];
          const topic = bytesToUtf8(body.subarray(2, 2 + tLen));
          const payload = bytesToUtf8(body.subarray(2 + tLen));
          net.publishedMessages.push({ url: this.url, topic, payload });
          if (net.dropMessage?.(topic, payload)) return;
          const pkt = buildBrokerPublishPacket(topic, payload);
          const peers = net.brokers.get(this.url);
          if (peers) {
            for (const sub of peers) {
              const wildcard = topic.slice(0, topic.lastIndexOf('/') + 1) + '+';
              if ((sub.subscriptions.has(topic) || sub.subscriptions.has(wildcard)) && sub.ws.readyState === 1) {
                queueMicrotask(() => {
                  if (sub.ws.readyState === 1) {
                    sub.ws.onmessage?.({ data: pkt.slice() });
                  }
                });
              }
            }
          }
        } else if (type === 12) {
          // PINGREQ -> PINGRESP
          queueMicrotask(() => {
            if (this.readyState === 1) this.onmessage?.({ data: new Uint8Array([0xd0, 0x00]) });
          });
        } else if (type === 14) {
          this.close();
        }
      }

      close(): void {
        if (this.readyState === 3) return;
        this.readyState = 3;
        net.brokers.get(this.url)?.delete(this.record);
        this.onclose?.({});
      }
    };
  }
}
