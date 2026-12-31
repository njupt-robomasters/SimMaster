import type { NatType } from '@/contracts/NatTypes';
import { getRandomBytes } from '@/identity/cryptoPrimitives';
import type { IceSignal } from './PeerIceExchange';
import { MqttSignalingAdapter } from './MqttSignalingAdapter';
import { NostrSignalingAdapter } from './NostrSignalingAdapter';
import { deriveDirectMqttRoomHash, SignalingEnvelope, SignalReplayWindow } from './SignalingEnvelope';
import type { SignalingSocketConstructor, SignalingTopic, SignalingTransportAdapter } from './SignalingTransportAdapter';

const DISCOVERY_INTERVAL_MS = 3_000;
const STABLE_INTERVAL_MS = 12_000;
const PRIMARY_GRACE_MS = 1_000;

export type SignalBody =
  | { t: 'presence'; reply?: boolean; natType?: NatType }
  | { t: 'offer'; gen: number; sdp: string }
  | { t: 'answer'; gen: number; sdp: string }
  | IceSignal
  | { t: 'ice-restart-req'; gen: number }
  | { t: 'bye' };

interface SignalHeader { from: string; to?: string; id: number }
type RoomControlBody = { t: 'control'; payload: string };
export type RoomSignal = SignalBody & SignalHeader;
type IncomingSignal = RoomSignal | (RoomControlBody & SignalHeader);
const MAX_CONTROL_LENGTH = 8192;

interface Options {
  roomCode: string;
  password?: string;
  selfId: string;
  now: () => number;
  presenceIntervalMs?: number;
  mqttRelayUrls: string[];
  nostrRelayUrls?: string[];
  awaitingHost?: () => boolean;
  isStable: () => boolean;
  localNatType: () => NatType;
  onSignal: (signal: RoomSignal) => void;
  onRoomControl?: (peerId: string, payload: string) => void;
  onBrokerStateChange?: (url: string, connected: boolean) => void;
  onWarning?: (message: string) => void;
}

function endpoints(urls: readonly string[] = []): string[] {
  return urls.map(url => url.trim()).filter(url => /^wss?:\/\//.test(url));
}

function parseSignal(json: string): IncomingSignal | null {
  let s: IncomingSignal;
  try { s = JSON.parse(json); } catch { return null; }
  if (!s || typeof s.from !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(s.from)) return null;
  if (s.t === 'control') return typeof s.payload === 'string' && s.payload.length <= MAX_CONTROL_LENGTH ? s : null;
  if (s.t === 'bye') return s;
  if (s.t === 'presence') return s.reply === undefined || typeof s.reply === 'boolean' ? s : null;
  if (!Number.isSafeInteger(s.gen) || s.gen < 1) return null;
  switch (s.t) {
    case 'offer':
    case 'answer':
      return typeof s.sdp === 'string' && s.sdp ? s : null;
    case 'ice':
      return typeof s.candidate?.candidate === 'string' ? s : null;
    case 'ice-complete':
      return Array.isArray(s.candidates) && s.candidates.every(c => typeof c?.candidate === 'string') ? s : null;
    case 'ice-complete-ack':
    case 'ice-restart-req':
      return s;
    default:
      return null;
  }
}

/** Logical room signaling over two interchangeable drivers sharing a single replay window. */
export class RoomSignaling {
  private envelope: SignalingEnvelope;
  private readonly seen = new SignalReplayWindow();
  private readonly fallbackPeers = new Set<string>();
  private readonly discoveryInterval: number;
  private primary?: SignalingTransportAdapter;
  private fallback?: SignalingTransportAdapter;
  private grace?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private lastPrimaryDelivery = -Infinity;
  private lastPresence = -Infinity;
  private nextId: number;

  constructor(private readonly options: Options) {
    this.envelope = new SignalingEnvelope(options.roomCode, options.password, options.now);
    this.discoveryInterval = Math.max(250, options.presenceIntervalMs ?? DISCOVERY_INTERVAL_MS);
    // A fresh range prevents a reconnect with the same peer ID from replaying old message IDs.
    this.nextId = new DataView(getRandomBytes(4).buffer).getUint32(0) * 65_536 + 1;
  }

  connect(wsCtor: SignalingSocketConstructor): void {
    const primaryUrls = endpoints(this.options.mqttRelayUrls);
    const fallbackUrls = endpoints(this.options.nostrRelayUrls);
    if (!this.primary && !primaryUrls.length && !fallbackUrls.length) throw new Error('No valid signaling relay URLs configured');
    // An existing Nostr-only session may temporarily have no relays selected.
    // Rebuild its subscriptions so restoring those relays uses the new key.
    if (this.primary) this.stopAdapters();
    const roomHash = deriveDirectMqttRoomHash(this.options.roomCode, this.options.password);
    this.primary = new MqttSignalingAdapter({
      roomHash, wsCtor, now: this.options.now,
      onStateChange: (url, connected) => {
        this.options.onBrokerStateChange?.(url, connected);
        if (connected && this.primary) this.sendPresence(this.primary, url);
      },
    });
    this.fallback = new NostrSignalingAdapter({
      roomHash, wsCtor, onReady: () => this.discoverViaFallback(), onWarning: this.options.onWarning,
    });
    for (const driver of [this.primary, this.fallback]) {
      const receive = (topic: SignalingTopic, payload: string) => this.receive(driver, topic, payload);
      driver.subscribe('presence', receive);
      driver.subscribe(`peer/${this.options.selfId}`, receive);
    }
    if (primaryUrls.length && fallbackUrls.length) {
      this.grace = setTimeout(() => {
        this.grace = undefined;
        this.discoverViaFallback();
      }, PRIMARY_GRACE_MS);
    }
    this.primary.connect(primaryUrls);
    this.fallback.connect(fallbackUrls);
    this.timer = setInterval(() => {
      // Check at discovery cadence so that a newly disconnected peer never waits 12s.
      if (!this.isStable() || this.options.now() - this.lastPresence >= STABLE_INTERVAL_MS) this.announce();
    }, this.discoveryInterval);
  }

  get activeStrategies(): ('mqtt' | 'nostr')[] {
    const active: ('mqtt' | 'nostr')[] = [];
    if (this.primary?.getStatus().length) active.push('mqtt');
    if (this.fallback?.getStatus().length) active.push('nostr');
    return active;
  }

  diagnostics() {
    const brokers = this.primary?.getStatus() ?? [];
    const relays = this.fallback?.getStatus() ?? [];
    return {
      connectedBrokers: brokers.filter(endpoint => endpoint.connected).length,
      readyBrokers: brokers.filter(endpoint => endpoint.subscribed).length,
      totalBrokers: brokers.length,
      connectedNostrRelays: relays.filter(endpoint => endpoint.subscribed).length,
      totalNostrRelays: relays.length,
      brokerStates: brokers.map(({ url, connected }) => ({ url, connected })),
    };
  }

  /** Change only the route and AEAD. A bye would tear down the existing RTC sessions. */
  rotatePassword(password: string, wsCtor: SignalingSocketConstructor): void {
    if (password === (this.options.password ?? '')) return;
    this.options.password = password;
    this.envelope = new SignalingEnvelope(this.options.roomCode, password, this.options.now);
    this.lastPrimaryDelivery = this.lastPresence = -Infinity;
    this.connect(wsCtor);
  }

  setFallbackRelays(urls: string[]): void {
    this.options.nostrRelayUrls = urls;
    this.fallback?.connect(endpoints(urls));
    if (!this.fallback?.getStatus().length) this.fallbackPeers.clear();
  }

  private isStable(): boolean {
    return !this.options.awaitingHost?.() && this.options.isStable();
  }

  private seal(topic: SignalingTopic, body: SignalBody | RoomControlBody): string {
    const header = { id: this.nextId++, from: this.options.selfId };
    const message: IncomingSignal = topic === 'presence'
      ? { ...header, ...body }
      : { ...header, ...body, to: topic.slice('peer/'.length) };
    return this.envelope.seal(topic, JSON.stringify(message));
  }

  private sendPresence(driver: SignalingTransportAdapter, endpoint?: string): void {
    this.lastPresence = this.options.now();
    const payload = this.seal('presence', { t: 'presence', natType: this.options.localNatType() });
    driver.publish('presence', payload, { endpoint });
  }

  private discoverViaFallback(): void {
    if (this.grace !== undefined || !this.fallback?.getStatus().some(endpoint => endpoint.subscribed)) return;
    // A SUBACK alone does not establish bidirectional delivery. A valid presence echo does.
    const interval = this.isStable() ? STABLE_INTERVAL_MS : this.discoveryInterval;
    const fresh = this.options.now() - this.lastPrimaryDelivery < 2 * interval;
    if (fresh && this.primary?.getStatus().some(e => e.subscribed) && !this.options.awaitingHost?.()) return;
    this.sendPresence(this.fallback);
  }

  announce(): void {
    if (this.primary?.getStatus().length) this.sendPresence(this.primary);
    this.discoverViaFallback();
  }

  recover(networkChanged: boolean): void {
    this.primary?.recover?.(networkChanged);
    this.announce();
  }

  send(peerId: string, body: SignalBody): void {
    const preferFallback = this.fallbackPeers.has(peerId) || !this.primary?.getStatus().some(e => e.subscribed);
    const driver = preferFallback && this.fallback?.getStatus().some(e => e.subscribed) ? this.fallback : this.primary;
    const topic: SignalingTopic = `peer/${peerId}`;
    driver?.publish(topic, this.seal(topic, body));
  }

  /** A signed authority summary or departure must still traverse a partitioned RTC mesh. */
  sendControl(payload: string, peerId?: string): void {
    if (!payload || payload.length > MAX_CONTROL_LENGTH) return;
    const topic: SignalingTopic = peerId ? `peer/${peerId}` : 'presence';
    const sealed = this.seal(topic, { t: 'control', payload });
    for (const driver of [this.primary, this.fallback]) {
      if (driver?.getStatus().some(endpoint => endpoint.subscribed)) driver.publish(topic, sealed, { immediate: true });
    }
  }

  private receive(driver: SignalingTransportAdapter, topic: SignalingTopic, payload: string): void {
    const json = this.envelope.open(topic, payload);
    if (json === null) return;
    const signal = parseSignal(json);
    if (!signal) return;
    if (topic === 'presence') {
      if (signal.to !== undefined || (signal.t !== 'presence' && signal.t !== 'bye' && signal.t !== 'control')) return;
    } else if (signal.to !== this.options.selfId) return;
    const now = this.options.now();
    if (!this.seen.accept(signal.from, signal.id, now)) return;
    if (driver === this.primary) this.lastPrimaryDelivery = now;
    if (signal.from === this.options.selfId) return;
    if (signal.t === 'control') return this.options.onRoomControl?.(signal.from, signal.payload);
    if (driver === this.fallback) this.fallbackPeers.add(signal.from);
    else if (signal.t === 'presence' && !signal.reply) this.fallbackPeers.delete(signal.from);
    this.options.onSignal(signal);
  }

  forgetPeer(peerId: string): void {
    this.fallbackPeers.delete(peerId);
  }

  goodbye(): void {
    if (!this.primary && !this.fallback) return;
    const bye = this.seal('presence', { t: 'bye' });
    this.primary?.publish('presence', bye, { immediate: true });
    if (this.fallbackPeers.size) this.fallback?.publish('presence', bye);
  }

  close(): void {
    this.goodbye();
    this.stopAdapters();
  }

  private stopAdapters(): void {
    clearTimeout(this.grace);
    clearInterval(this.timer);
    this.grace = this.timer = undefined;
    this.primary?.close();
    this.fallback?.close();
    this.primary = this.fallback = undefined;
    this.fallbackPeers.clear();
  }
}
