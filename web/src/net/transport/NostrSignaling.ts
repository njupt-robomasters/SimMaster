import {
  base64ToBytes, bytesToBase64, bytesToHex, bytesToUtf8, concatBytes, getRandomBytes,
  sha256Sync, toArrayBuffer, utf8ToBytes,
} from '@/identity/cryptoPrimitives';
import type { MqttLobbyWebSocketConstructorLike, MqttLobbyWebSocketLike } from './DirectMqttLobbyClient';
import { ExponentialBackoffScheduler } from './ReconnectBackoff';

const SUBSCRIPTION = 'sm-sig';
const MAX_EVENT_BYTES = 256 * 1024;
const MAX_AGE_MS = 120_000;

interface Relay {
  socket?: MqttLobbyWebSocketLike;
  retry: ExponentialBackoffScheduler;
  handshake?: ReturnType<typeof setTimeout>;
  subscribed: boolean;
}

interface Options {
  wsCtor: MqttLobbyWebSocketConstructorLike;
  presenceTopic: string;
  inboxTopic: string;
  onReady: () => void;
  onSignal: (payload: string) => void;
  onWarning?: (message: string) => void;
}

// Relay-visible tags reveal neither the MQTT topic nor a peer's identifier.
function eventTag(topic: string): string {
  return bytesToHex(sha256Sync(utf8ToBytes('simmaster:nostr:topic:v1:' + topic)));
}

/** NIP-01 transport for the same ephemeral discovery and trickle messages as MQTT. */
export class NostrSignaling {
  private readonly relays = new Map<string, Relay>();
  private readonly tags: string[];
  private readonly ready: Promise<{ key: CryptoKey; createEvent: typeof import('trystero/nostr').createEvent } | null>;

  constructor(private readonly options: Options, roomCode: string, password = '') {
    this.tags = [eventTag(options.presenceTopic), eventTag(options.inboxTopic)];
    // Separate the WebCrypto key from the publicly routed MQTT digest.
    const secret = utf8ToBytes(JSON.stringify(['simmaster:nostr:signal:v1', roomCode.trim(), password]));
    this.ready = Promise.all([
      crypto.subtle.importKey('raw', toArrayBuffer(sha256Sync(secret)), 'AES-GCM', false, ['encrypt', 'decrypt']),
      import('trystero/nostr'),
    ]).then(([key, { createEvent }]) => ({ key, createEvent })).catch(() => {
      options.onWarning?.('Nostr signaling unavailable');
      return null;
    });
  }

  get connected(): number {
    let count = 0;
    for (const relay of this.relays.values()) if (relay.subscribed) count++;
    return count;
  }

  get total(): number { return this.relays.size; }

  setRelays(urls: string[]): void {
    const selected = new Set(urls);
    for (const [url, relay] of this.relays) {
      if (selected.has(url)) continue;
      this.relays.delete(url);
      relay.retry.cancel();
      this.disconnect(relay);
    }
    for (const url of selected) {
      if (this.relays.has(url)) continue;
      const relay = { retry: new ExponentialBackoffScheduler(), subscribed: false };
      this.relays.set(url, relay);
      void this.ready.then((codec) => {
        if (codec && this.relays.get(url) === relay) this.connect(url, relay);
      });
    }
  }

  private connect(url: string, relay: Relay): void {
    const reconnect = () => {
      this.disconnect(relay);
      relay.retry.schedule(() => this.connect(url, relay));
    };
    try {
      const socket = new this.options.wsCtor(url);
      relay.socket = socket;
      relay.handshake = setTimeout(reconnect, 10_000);
      socket.onerror = socket.onclose = reconnect;
      socket.onopen = () => {
        try {
          // One subscription per socket. limit=0 requests live events only.
          socket.send(JSON.stringify(['REQ', SUBSCRIPTION, { '#x': this.tags, limit: 0 }]));
        } catch {
          reconnect();
        }
      };
      socket.onmessage = ({ data }) => {
        if (typeof data !== 'string' || data.length > MAX_EVENT_BYTES) return;
        let frame: unknown;
        try { frame = JSON.parse(data); } catch { return; }
        if (!Array.isArray(frame) || frame[1] !== SUBSCRIPTION) return;
        if (frame[0] === 'CLOSED') return reconnect();
        if (frame[0] !== 'EVENT' && frame[0] !== 'EOSE') return;
        if (!relay.subscribed) {
          relay.subscribed = true;
          clearTimeout(relay.handshake);
          relay.retry.reset();
          if (this.connected === 1) this.options.onReady();
        }
        if (frame[0] === 'EVENT') {
          const event = frame[2];
          const tag = event?.tags?.[0];
          if (tag?.[0] !== 'x' || !this.tags.includes(tag[1]) || typeof event.content !== 'string') return;
          void this.receive(relay, socket, tag[1], event.content);
        }
      };
    } catch {
      reconnect();
    }
  }

  private disconnect(relay: Relay): void {
    clearTimeout(relay.handshake);
    const socket = relay.socket;
    relay.socket = undefined;
    relay.subscribed = false;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    if (socket.readyState === 1) {
      try { socket.send(JSON.stringify(['CLOSE', SUBSCRIPTION])); } catch { /* socket dropped */ }
    }
    socket.close();
  }

  async publish(topic: string, payload: string): Promise<void> {
    if (!this.relays.size) return;
    const codec = await this.ready;
    if (!codec) return;
    const tag = eventTag(topic);
    const iv = getRandomBytes(12);
    try {
      const data = utf8ToBytes(JSON.stringify([Date.now(), payload]));
      const encrypted = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(utf8ToBytes(tag)),
      }, codec.key, toArrayBuffer(data));
      const content = bytesToBase64(concatBytes(iv, new Uint8Array(encrypted)));
      const wire = await codec.createEvent(tag, content);
      for (const { socket } of this.relays.values()) {
        if (socket?.readyState === 1) {
          try { socket.send(wire); } catch { socket.close(); }
        }
      }
    } catch {
      this.options.onWarning?.('Nostr signaling event could not be sent');
    }
  }

  private async receive(relay: Relay, socket: MqttLobbyWebSocketLike, tag: string, content: string): Promise<void> {
    const codec = await this.ready;
    if (!codec) return;
    let record: unknown;
    try {
      const bytes = base64ToBytes(content);
      const plain = await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: toArrayBuffer(bytes.subarray(0, 12)), additionalData: toArrayBuffer(utf8ToBytes(tag)),
      }, codec.key, toArrayBuffer(bytes.subarray(12)));
      record = JSON.parse(bytesToUtf8(new Uint8Array(plain)));
    } catch {
      // A public relay can return unrelated, malformed or unauthenticated events.
      return;
    }
    if (relay.socket !== socket || !Array.isArray(record) || !Number.isSafeInteger(record[0])) return;
    if (Math.abs(Date.now() - record[0]) > MAX_AGE_MS || typeof record[1] !== 'string') return;
    this.options.onSignal(record[1]);
  }
}
