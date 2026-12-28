import { hashes, schnorr } from '@noble/secp256k1';
import { bytesToHex, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { ExponentialBackoffScheduler } from './ReconnectBackoff';
import type {
  SignalingReceiver, SignalingSocket, SignalingSocketConstructor, SignalingTopic, SignalingTransportAdapter,
} from './SignalingTransportAdapter';

const SUBSCRIPTION = 'sm-sig';
const MAX_EVENT_LENGTH = 256 * 1024;

interface Relay {
  socket?: SignalingSocket;
  retry: ExponentialBackoffScheduler;
  handshake?: ReturnType<typeof setTimeout>;
  subscribed: boolean;
}

interface Options {
  roomHash: string;
  wsCtor: SignalingSocketConstructor;
  onReady: () => void;
  onWarning?: (message: string) => void;
}

// NIP-01 event IDs and BIP-340 signing must both work without WebCrypto's subtle API.
hashes.sha256 = (data) => new Uint8Array(sha256Sync(data));

function eventTag(roomHash: string, topic: SignalingTopic): string {
  return bytesToHex(sha256Sync(utf8ToBytes(`simmaster:nostr:topic:v1:${roomHash}/${topic}`)));
}

/** Live-only NIP-01 subscriptions and ephemeral events. Content is sealed by the room. */
export class NostrSignalingAdapter implements SignalingTransportAdapter {
  private readonly relays = new Map<string, Relay>();
  private readonly subscriptions = new Map<string, (payload: string) => void>();
  private signingKey?: ReturnType<typeof schnorr.keygen>;

  constructor(private readonly options: Options) {}

  subscribe(topic: SignalingTopic, receive: SignalingReceiver): void {
    this.subscriptions.set(eventTag(this.options.roomHash, topic), payload => receive(topic, payload));
  }

  getStatus() {
    return [...this.relays].map(([url, relay]) => ({
      url, connected: relay.socket?.readyState === 1, subscribed: relay.subscribed,
    }));
  }

  connect(urls: readonly string[]): void {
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
      this.open(url, relay);
    }
  }

  private open(url: string, relay: Relay): void {
    const reconnect = () => {
      this.disconnect(relay);
      relay.retry.schedule(() => this.open(url, relay));
    };
    try {
      const socket = new this.options.wsCtor(url);
      relay.socket = socket;
      relay.handshake = setTimeout(reconnect, 10_000);
      socket.onerror = socket.onclose = reconnect;
      socket.onopen = () => {
        try {
          socket.send(JSON.stringify(['REQ', SUBSCRIPTION, { '#x': [...this.subscriptions.keys()], limit: 0 }]));
        } catch {
          reconnect();
        }
      };
      socket.onmessage = ({ data }) => {
        if (typeof data !== 'string' || data.length > MAX_EVENT_LENGTH) return;
        let frame: unknown;
        try { frame = JSON.parse(data); } catch { return; }
        if (!Array.isArray(frame) || frame[1] !== SUBSCRIPTION) return;
        if (frame[0] === 'CLOSED') return reconnect();
        if (frame[0] !== 'EVENT' && frame[0] !== 'EOSE') return;
        if (!relay.subscribed) {
          relay.subscribed = true;
          clearTimeout(relay.handshake);
          relay.retry.reset();
          if (this.getStatus().filter(endpoint => endpoint.subscribed).length === 1) this.options.onReady();
        }
        if (frame[0] === 'EVENT') {
          const event = frame[2];
          const tag = event?.tags?.[0];
          if (tag?.[0] !== 'x' || typeof event.content !== 'string') return;
          this.subscriptions.get(tag[1])?.(event.content);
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

  private createEvent(tag: string, content: string): string {
    const { secretKey, publicKey } = this.signingKey ??= schnorr.keygen();
    const pubkey = bytesToHex(publicKey);
    const created_at = Math.floor(Date.now() / 1000);
    const kind = 20_000 + parseInt(tag.slice(0, 4), 16) % 10_000;
    const tags = [['x', tag]];
    const digest = sha256Sync(utf8ToBytes(JSON.stringify([0, pubkey, created_at, kind, tags, content])));
    const id = bytesToHex(digest);
    const sig = bytesToHex(schnorr.sign(digest, secretKey));
    return JSON.stringify(['EVENT', { kind, tags, created_at, content, pubkey, id, sig }]);
  }

  publish(topic: SignalingTopic, payload: string): void {
    if (!this.relays.size) return;
    let wire: string;
    try {
      wire = this.createEvent(eventTag(this.options.roomHash, topic), payload);
    } catch {
      this.options.onWarning?.('Nostr signaling event could not be signed');
      return;
    }
    for (const { socket } of this.relays.values()) {
      if (socket?.readyState === 1) {
        try { socket.send(wire); } catch { socket.close(); }
      }
    }
  }

  close(): void {
    this.connect([]);
    this.subscriptions.clear();
    this.signingKey?.secretKey.fill(0);
    this.signingKey = undefined;
  }
}
