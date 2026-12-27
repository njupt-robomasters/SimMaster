import type { DataChannelIndex } from '@/contracts';
import { isNatType, type NatType } from '@/contracts/NatTypes';
import { PeerIceExchange, type IceSignal } from './PeerIceExchange';
import { bytesToHex, getRandomBytes, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import {
  DirectMqttLobbyClient,
  type MqttLobbyWebSocketConstructorLike,
} from './DirectMqttLobbyClient';
import { ExponentialBackoffScheduler, OnlineNetworkWatcher } from './ReconnectBackoff';
import { NostrSignaling } from './NostrSignaling';
import {
  DATA_CHANNEL_SPECS,
  getQuietRtcPeerConnectionCtor,
  inspectPeerConnectionPath,
  markPeerConnectionClosing,
  registerQuietDataChannel,
  silenceAndDetachDataChannel,
  toUint8Array,
  type PeerPathDiagnosis,
} from './webRtcChannelHelpers';

const SIGNALING_TOPIC_ROOT = 'simmaster/v1/sig';
const DEFAULT_PRESENCE_INTERVAL_MS = 3_000;
export const ICE_ATTEMPT_MS = 8_000;
const DEFAULT_STATS_POLL_INTERVAL_MS = 2_000;
const OFFER_RESEND_COOLDOWN_MS = 2_500;
const PRESENCE_REPLY_COOLDOWN_MS = 500;
const MAX_PENDING_REMOTE_CANDIDATES = 128;
const MAX_SEEN_MSG_IDS_PER_PEER = 512;
const MAX_UNRELIABLE_BUFFERED_BYTES = 64 * 1024;

export interface DirectMqttSignalingDiagnostics {
  connectedBrokers: number;
  /** MQTT subscriptions acknowledged, presence announced. */
  readyBrokers: number;
  totalBrokers: number;
  connectedNostrRelays?: number;
  totalNostrRelays?: number;
  discoveredPeers: number;
  connectedPeers: number;
  failedIcePeers: number;
  localNatType: NatType;
  peers: Array<ReturnType<PeerIceExchange['diagnostics']> & { peerId: string; channels: string[]; createdAtMs: number }>;
  brokerStates: Array<{ url: string; connected: boolean }>;
}

export interface DirectMqttSignalingOptions {
  roomCode: string;
  password?: string;
  iceServers: RTCIceServer[];
  mqttRelayUrls: string[];
  nostrRelayUrls?: string[];
  /** A joining guest can reach a live MQTT broker that the host cannot reach. */
  awaitingHost?: () => boolean;
  selfId?: string;
  presenceIntervalMs?: number;
  handshakeTimeoutMs?: number;
  statsPollIntervalMs?: number;
  iceRestartBaseDelayMs?: number;
  iceRestartMaxDelayMs?: number;
  maxIceRestartAttempts?: number;
  wsCtor?: MqttLobbyWebSocketConstructorLike;
  rtcPeerConnectionCtor?: typeof RTCPeerConnection;
  nowFn?: () => number;
}

export interface DirectMqttSignalingCallbacks {
  onSelfIdReady?: (selfId: string) => void;
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onMessage?: (peerId: string, channel: DataChannelIndex, payload: Uint8Array) => void;
  onPeerPathUpdated?: (peerId: string, diagnosis: PeerPathDiagnosis) => void;
  onIceRestartScheduled?: (peerId: string, attempt: number, delayMs: number) => void;
  onBrokerStateChange?: (url: string, connected: boolean) => void;
  onWarning?: (message: string) => void;
}

type SignalingWireMessage =
  | { t: 'presence'; id: number; from: string; ts: number; reply?: boolean; natType?: NatType }
  | { t: 'offer'; id: number; from: string; to: string; gen: number; sdp: string }
  | { t: 'answer'; id: number; from: string; to: string; gen: number; sdp: string }
  | (IceSignal & { id: number; from: string; to: string })
  | { t: 'ice-restart-req'; id: number; from: string; to: string; gen: number }
  | { t: 'bye'; id: number; from: string; to?: string };

interface PeerSession {
  peerId: string;
  polite: boolean;
  pc: RTCPeerConnection;
  channels: Partial<Record<DataChannelIndex, RTCDataChannel>>;
  diagnosis: PeerPathDiagnosis;
  gen: number;
  remoteGen: number;
  remoteDescGen: number;
  makingOffer: boolean;
  ignoreOffer: boolean;
  offerInitiated: boolean;
  joinedNotified: boolean;
  lastOfferSentMs: number;
  createdAtMs: number;
  handshakeRetries: number;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  pendingRemoteCandidates: IceSignal[];
  ice: PeerIceExchange;
  iceRestartBackoff: ExponentialBackoffScheduler;
  signalChain: Promise<void>;
  detachPcListeners: () => void;
}

/**
 * Pure-JS SHA-256 room topic hash (works identically in HTTPS and plain HTTP without `crypto.subtle`).
 */
export function deriveDirectMqttRoomHash(roomCode: string, password = ''): string {
  return bytesToHex(sha256Sync(utf8ToBytes('simmaster-v1:' + roomCode.trim() + ':' + password)));
}

/**
 * Zero-dependency Direct MQTT-over-WebSocket WebRTC signaling transport implementing:
 * - Concurrent multi-broker MQTT 3.1.1 pub/sub with message deduplication
 * - 1-RTT presence discovery (`presence` + immediate unicast `presence` reply)
 * - W3C Perfect Negotiation (`selfId < peerId` polite, glare rollback)
 * - Real-time Trickle ICE (immediate SDP send, zero 5s gathering wait, remote candidate buffering)
 * - 4 pre-negotiated native `RTCDataChannel`s (`ch0-pose`..`ch3-control`, IDs 10..13)
 * - Bounded candidate replay and ICE restart before the room join deadline
 */
export class DirectMqttSignalingTransport {
  readonly selfId: string;
  readonly roomHash: string;
  readonly presenceTopic: string;
  readonly selfInboxTopic: string;

  private readonly options: DirectMqttSignalingOptions;
  private readonly callbacks: DirectMqttSignalingCallbacks;
  private readonly nowFn: () => number;
  private readonly presenceIntervalMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxIceRestartAttempts: number;
  private readonly mqttClients: DirectMqttLobbyClient[] = [];
  private nostr?: NostrSignaling;
  private readonly nostrPeers = new Set<string>();
  private mqttGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMqttDeliveryMs = -Infinity;
  private readonly sessions = new Map<string, PeerSession>();
  private localNatType: NatType = 'unknown';
  private iceServers: RTCIceServer[];
  private readonly discoveredPeers = new Set<string>();
  private readonly failedIcePeers = new Set<string>();
  private readonly seenMsgIdsByPeer = new Map<string, Set<number>>();
  private readonly lastPresenceReplyByPeer = new Map<string, number>();

  private pcCtor: typeof RTCPeerConnection | undefined;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private networkWatcher: OnlineNetworkWatcher | null = null;
  private pageHideListener: (() => void) | null = null;
  private nextMsgId = 1;
  private started = false;
  private closed = false;

  constructor(
    options: DirectMqttSignalingOptions,
    callbacks: DirectMqttSignalingCallbacks = {},
  ) {
    this.options = options;
    this.callbacks = callbacks;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.presenceIntervalMs = Math.max(250, options.presenceIntervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS);
    this.handshakeTimeoutMs = Math.max(500, options.handshakeTimeoutMs ?? ICE_ATTEMPT_MS);
    this.iceServers = options.iceServers;
    this.maxIceRestartAttempts = Math.max(1, options.maxIceRestartAttempts ?? 5);

    const rb = getRandomBytes(3);
    const prefix = ((rb[0] << 16) | (rb[1] << 8) | rb[2]) >>> 0;
    this.nextMsgId = prefix * 1024 + 1;

    const cleanSelf = options.selfId?.trim().replace(/[^a-zA-Z0-9_-]/g, '');
    this.selfId = cleanSelf && cleanSelf.length > 0 ? cleanSelf : `sm_${bytesToHex(getRandomBytes(8))}`;
    this.roomHash = deriveDirectMqttRoomHash(options.roomCode, options.password);
    this.presenceTopic = `${SIGNALING_TOPIC_ROOT}/${this.roomHash}/presence`;
    this.selfInboxTopic = `${SIGNALING_TOPIC_ROOT}/${this.roomHash}/peer/${this.selfId}`;
  }

  peerInboxTopic(peerId: string): string {
    return `${SIGNALING_TOPIC_ROOT}/${this.roomHash}/peer/${peerId}`;
  }

  getPeerIds(): string[] {
    const joined: string[] = [];
    for (const [peerId, session] of this.sessions.entries()) {
      if (session.joinedNotified) joined.push(peerId);
    }
    return joined;
  }

  getPeerDiagnosis(peerId: string): PeerPathDiagnosis | null {
    return this.sessions.get(peerId)?.diagnosis ?? null;
  }

  getAllPeerDiagnoses(): Record<string, PeerPathDiagnosis> {
    const out: Record<string, PeerPathDiagnosis> = {};
    for (const [peerId, session] of this.sessions.entries()) {
      if (session.joinedNotified) {
        out[peerId] = session.diagnosis;
      }
    }
    return out;
  }

  getConnectedPeerRtts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [peerId, session] of this.sessions.entries()) {
      if (!session.joinedNotified) continue;
      const pcState = session.pc.connectionState;
      if (pcState === 'failed' || pcState === 'closed' || pcState === 'disconnected') continue;
      out[peerId] = session.diagnosis.rttMs;
    }
    return out;
  }

  getDiagnostics(): DirectMqttSignalingDiagnostics {
    const brokerStates = this.mqttClients.map((c) => ({
      url: c.url,
      connected: c.isConnected,
    }));
    let connectedBrokers = 0;
    for (const b of brokerStates) {
      if (b.connected) connectedBrokers += 1;
    }
    return {
      connectedBrokers,
      readyBrokers: this.mqttClients.filter((client) => client.hasSubscriptionAck).length,
      totalBrokers: brokerStates.length,
      connectedNostrRelays: this.nostr?.connected ?? 0,
      totalNostrRelays: this.nostr?.total ?? 0,
      discoveredPeers: this.discoveredPeers.size,
      connectedPeers: this.getPeerIds().length,
      failedIcePeers: this.failedIcePeers.size,
      localNatType: this.localNatType,
      peers: [...this.sessions.values()].map(({ peerId, ice, channels, createdAtMs }) => ({
        peerId, createdAtMs, ...ice.diagnostics(), channels: Object.values(channels).map((ch) => ch.readyState),
      })),
      brokerStates,
    };
  }

  setLocalNatType(natType: NatType): void {
    if (this.localNatType === natType) return;
    this.localNatType = natType;
    if (this.started && !this.closed) this.broadcastPresence();
  }

  updateIceServers(iceServers: RTCIceServer[]): void {
    this.iceServers = iceServers;
    const restart: string[] = [];
    for (const session of this.sessions.values()) {
      if (!this.configureIce(session, session.ice.relayOnly)) continue;
      if (session.ice.relayOnly || session.diagnosis.path === 'turn-relay' || !session.joinedNotified) {
        restart.push(session.peerId);
      }
    }
    this.requestIceRestart(restart);
  }

  private configureIce(session: PeerSession, preferRelay: boolean): boolean {
    const hasTurn = this.iceServers.some((server) =>
      [server.urls].flat().some((url) => /^turns?:/i.test(url)),
    );
    if (typeof session.pc.setConfiguration !== 'function') return false;
    const relayOnly = preferRelay && hasTurn;
    try {
      session.pc.setConfiguration({ iceServers: this.iceServers, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
      session.ice.relayOnly = relayOnly;
      return true;
    } catch (error) {
      this.callbacks.onWarning?.('ICE configuration rejected: ' + (error as Error).name);
      return false;
    }
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('DirectMqttSignalingTransport has been closed');
    }
    if (this.started) return;

    const wsCtor =
      this.options.wsCtor ??
      (typeof WebSocket !== 'undefined'
        ? (WebSocket as unknown as MqttLobbyWebSocketConstructorLike)
        : undefined);
    if (!wsCtor) {
      throw new Error('WebSocket unavailable for DirectMqttSignalingTransport');
    }

    const pcCtor = getQuietRtcPeerConnectionCtor(this.options.rtcPeerConnectionCtor);
    if (!pcCtor) {
      throw new Error('RTCPeerConnection unavailable for DirectMqttSignalingTransport');
    }
    this.pcCtor = pcCtor;

    const uniqueUrls = Array.from(
      new Set(
        this.options.mqttRelayUrls
          .map((u) => (typeof u === 'string' ? u.trim() : ''))
          .filter((u) => u.startsWith('wss://') || u.startsWith('ws://')),
      ),
    );
    const nostrUrls = this.options.nostrRelayUrls ?? [];
    if (uniqueUrls.length === 0 && (!nostrUrls.length || !globalThis.crypto?.subtle)) {
      throw new Error('No valid MQTT relay URLs configured for DirectMqttSignalingTransport');
    }

    this.started = true;
    this.callbacks.onSelfIdReady?.(this.selfId);

    for (const url of uniqueUrls) {
      const client = new DirectMqttLobbyClient({
        url,
        wsCtor,
        clientId: `sg_${bytesToHex(getRandomBytes(8))}`,
        subscribeTopics: [this.presenceTopic, this.selfInboxTopic],
        onPublish: (topic, payloadUtf8) => {
          if (topic !== this.presenceTopic && topic !== this.selfInboxTopic) return;
          this.lastMqttDeliveryMs = this.nowFn();
          this.handleInboundPayload(payloadUtf8);
        },
        onConnected: () => {
          this.callbacks.onBrokerStateChange?.(url, true);
          client.publish(this.presenceTopic, this.presencePayload());
        },
        onDisconnected: () => {
          this.callbacks.onBrokerStateChange?.(url, false);
        },
        nowFn: this.nowFn,
      });
      this.mqttClients.push(client);
      client.start();
    }

    // Both ends listen. Only the end missing MQTT sends a discovery probe. A healthy
    // host must be able to reply to that probe without opening a second WebRTC room.
    if (uniqueUrls.length && nostrUrls.length) {
      this.mqttGraceTimer = setTimeout(() => {
        this.mqttGraceTimer = null;
        this.announceNostrIfNeeded();
      }, 1_000);
    }
    this.setNostrRelays(nostrUrls);

    this.presenceTimer = setInterval(() => {
      if (this.closed) return;
      this.broadcastPresence();
    }, this.presenceIntervalMs);

    const statsPollMs = Math.max(500, this.options.statsPollIntervalMs ?? DEFAULT_STATS_POLL_INTERVAL_MS);
    this.statsTimer = setInterval(() => {
      void this.refreshAllPeerStats();
    }, statsPollMs);

    this.networkWatcher = new OnlineNetworkWatcher({
      onOnline: () => {
        this.triggerSelfHeal();
      },
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.pageHideListener = () => {
        if (this.closed) return;
        this.publishToAllBrokers(
          this.presenceTopic,
          JSON.stringify({
            t: 'bye',
            id: this.nextMsgId++,
            from: this.selfId,
          } satisfies SignalingWireMessage),
          true,
        );
      };
      window.addEventListener('pagehide', this.pageHideListener);
    }
  }

  get activeStrategies(): ('mqtt' | 'nostr')[] {
    const active: ('mqtt' | 'nostr')[] = [];
    if (this.mqttClients.length) active.push('mqtt');
    if (this.nostr?.total) active.push('nostr');
    return active;
  }

  setNostrRelays(urls: string[]): void {
    if (this.closed || !this.started || !globalThis.crypto?.subtle) return;
    if (!urls.length) {
      this.nostr?.setRelays([]);
      this.nostrPeers.clear();
      return;
    }
    this.nostr ??= new NostrSignaling({
      wsCtor: this.options.wsCtor ?? (WebSocket as unknown as MqttLobbyWebSocketConstructorLike),
      presenceTopic: this.presenceTopic,
      inboxTopic: this.selfInboxTopic,
      onReady: () => this.announceNostrIfNeeded(),
      onSignal: (payload) => this.handleInboundPayload(payload, true),
      onWarning: this.callbacks.onWarning,
    }, this.options.roomCode, this.options.password);
    this.nostr.setRelays(urls);
  }

  private announceNostrIfNeeded(): void {
    if (this.closed || this.mqttGraceTimer !== null || !this.nostr?.total) return;
    // A broker may accept CONNECT but silently drop SUBSCRIBE or PUBLISH. The
    // subscribed MQTT 3.1.1 presence echo confirms both directions even in an empty room.
    const recentDelivery = this.nowFn() - this.lastMqttDeliveryMs < 2 * this.presenceIntervalMs;
    if (recentDelivery && this.mqttClients.some((client) => client.isReady) && !this.options.awaitingHost?.()) return;
    void this.nostr.publish(this.presenceTopic, this.presencePayload());
  }

  send(channel: DataChannelIndex, payload: Uint8Array, targetPeerId?: string): void {
    if (this.closed) return;
    if (targetPeerId) {
      this.sendToPeer(targetPeerId, channel, payload);
      return;
    }
    for (const peerId of this.sessions.keys()) {
      this.sendToPeer(peerId, channel, payload);
    }
  }

  private sendToPeer(peerId: string, channel: DataChannelIndex, payload: Uint8Array): void {
    const session = this.sessions.get(peerId);
    if (!session || !session.joinedNotified) return;
    const dc = session.channels[channel];
    if (!dc || dc.readyState !== 'open') return;
    if (
      (channel === 0 || channel === 1) &&
      typeof dc.bufferedAmount === 'number' &&
      dc.bufferedAmount > MAX_UNRELIABLE_BUFFERED_BYTES
    ) {
      return;
    }
    try {
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);
      dc.send(copy);
    } catch {
      // Peer DataChannel may have closed mid-send.
    }
  }

  /**
   * Cleanly closes and removes a single peer session (e.g. on eviction/kick).
   */
  disconnectPeer(peerId: string): void {
    if (this.closed || !peerId) return;
    const session = this.sessions.get(peerId);
    if (!session) return;
    this.sendPeerSignal(peerId, { t: 'bye' });
    this.nostrPeers.delete(peerId);
    this.discoveredPeers.delete(peerId);
    this.failedIcePeers.delete(peerId);
    this.lastPresenceReplyByPeer.delete(peerId);
    this.teardownAndNotifyPeerLeave(peerId);
  }

  reannouncePresence(): void {
    if (this.closed) return;
    for (const client of this.mqttClients) {
      client.reconnectIfNeeded(0);
    }
    this.broadcastPresence();
  }

  requestIceRestart(peerIds: readonly string[]): string[] {
    if (this.closed) return [];
    const restarted: string[] = [];
    for (const peerId of peerIds) {
      const session = this.sessions.get(peerId);
      if (!session) continue;
      if (!session.polite) {
        session.lastOfferSentMs = this.nowFn();
        this.enqueuePeerSignal(session, () => this.createAndSendOffer(session, true));
        restarted.push(peerId);
      } else {
        if (typeof session.pc.restartIce === 'function') {
          try {
            session.pc.restartIce();
          } catch {
            // ignore
          }
        }
        const activeGen = session.remoteGen || session.gen;
        this.sendPeerSignal(peerId, { t: 'ice-restart-req', gen: activeGen });
        this.sendPresenceReply(peerId, true);
        restarted.push(peerId);
      }
    }
    return restarted;
  }

  triggerSelfHeal(): string[] {
    if (this.closed) return [];
    for (const client of this.mqttClients) {
      client.triggerOnlineRecovery();
    }
    this.broadcastPresence();

    const degradedIds: string[] = [];
    for (const [peerId, session] of this.sessions.entries()) {
      const connState = session.pc.connectionState;
      const iceState = session.pc.iceConnectionState;
      if (
        !session.joinedNotified ||
        connState === 'disconnected' ||
        connState === 'failed' ||
        iceState === 'disconnected' ||
        iceState === 'failed'
      ) {
        session.iceRestartBackoff.reset();
        degradedIds.push(peerId);
      }
    }
    return degradedIds.length > 0 ? this.requestIceRestart(degradedIds) : [];
  }

  async refreshAllPeerStats(): Promise<void> {
    if (this.closed) return;
    await Promise.all(
      Array.from(this.sessions.values()).map(async (session) => {
        if (!session.joinedNotified) return;
        const diagnosis = await inspectPeerConnectionPath(session.pc);
        if (!this.closed && this.sessions.get(session.peerId) === session) {
          session.diagnosis = diagnosis;
          this.callbacks.onPeerPathUpdated?.(session.peerId, diagnosis);
        }
      }),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.mqttGraceTimer !== null) clearTimeout(this.mqttGraceTimer);

    if (this.presenceTimer !== null) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.networkWatcher?.dispose();
    this.networkWatcher = null;
    if (
      this.pageHideListener &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('pagehide', this.pageHideListener);
      this.pageHideListener = null;
    }

    // Best-effort bye notification so remote peers close cleanly without waiting for timeout.
    const bye = JSON.stringify({ t: 'bye', id: this.nextMsgId++, from: this.selfId } satisfies SignalingWireMessage);
    this.publishToAllBrokers(this.presenceTopic, bye, true);
    const notify = this.nostrPeers.size ? this.nostr?.publish(this.presenceTopic, bye) : undefined;

    const activeSessions = Array.from(this.sessions.values());
    this.sessions.clear();
    for (const session of activeSessions) {
      this.disposePeerSession(session, false);
    }

    for (const client of this.mqttClients) {
      client.close();
    }
    this.mqttClients.length = 0;
    this.discoveredPeers.clear();
    this.failedIcePeers.clear();
    this.seenMsgIdsByPeer.clear();
    this.lastPresenceReplyByPeer.clear();
    this.nostrPeers.clear();
    if (notify) await notify;
    this.nostr?.setRelays([]);
    this.nostr = undefined;
  }

  private presencePayload(): string {
    return JSON.stringify({
      t: 'presence',
      id: this.nextMsgId++,
      from: this.selfId,
      ts: this.nowFn(),
      natType: this.localNatType,
    } satisfies SignalingWireMessage);
  }

  private broadcastPresence(): void {
    this.publishToAllBrokers(this.presenceTopic, this.presencePayload());
    this.announceNostrIfNeeded();
  }

  private sendPresenceReply(peerId: string, force = false): void {
    const now = this.nowFn();
    const last = this.lastPresenceReplyByPeer.get(peerId) ?? 0;
    if (!force && now - last < PRESENCE_REPLY_COOLDOWN_MS) return;
    this.lastPresenceReplyByPeer.set(peerId, now);
    this.sendPeerSignal(peerId, {
      t: 'presence',
      ts: now,
      reply: true,
    });
  }

  private sendPeerSignal(
    peerId: string,
    body:
      | { t: 'presence'; ts: number; reply?: boolean }
      | { t: 'offer'; gen: number; sdp: string }
      | { t: 'answer'; gen: number; sdp: string }
      | IceSignal
      | { t: 'ice-restart-req'; gen: number }
      | { t: 'bye' },
  ): void {
    if (this.closed) return;
    const exchange = this.sessions.get(peerId)?.ice;
    if (exchange && body.t === 'offer') exchange.offersSent++;
    if (exchange && body.t === 'answer') exchange.answersSent++;
    const header = { id: this.nextMsgId++, from: this.selfId };
    const msg: SignalingWireMessage = body.t === 'presence'
      ? { ...header, ...body, natType: this.localNatType }
      : { ...header, to: peerId, ...body };
    const topic = this.peerInboxTopic(peerId);
    const payload = JSON.stringify(msg);
    const viaNostr = this.nostrPeers.has(peerId);
    if (this.nostr?.connected && (viaNostr || !this.mqttClients.some((client) => client.isReady))) {
      void this.nostr.publish(topic, payload);
      return;
    }
    this.publishToAllBrokers(topic, payload);
  }

  private publishToAllBrokers(topic: string, payloadUtf8: string, allowBeforeSuback = false): void {
    for (const client of this.mqttClients) {
      if (!client.isConnected) {
        client.reconnectIfNeeded();
        continue;
      }
      client.publish(topic, payloadUtf8, { allowBeforeSuback });
    }
  }

  private isDuplicateMessage(from: string, id: number): boolean {
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    let seen = this.seenMsgIdsByPeer.get(from);
    if (!seen) {
      if (this.seenMsgIdsByPeer.size >= 256) {
        const oldestPeer = this.seenMsgIdsByPeer.keys().next().value;
        if (oldestPeer !== undefined) this.seenMsgIdsByPeer.delete(oldestPeer);
      }
      seen = new Set<number>();
      this.seenMsgIdsByPeer.set(from, seen);
    }
    if (seen.has(id)) return true;
    if (seen.size >= MAX_SEEN_MSG_IDS_PER_PEER) {
      const keepFrom = Math.floor(MAX_SEEN_MSG_IDS_PER_PEER / 2);
      const arr = Array.from(seen).slice(keepFrom);
      seen = new Set<number>(arr);
      this.seenMsgIdsByPeer.set(from, seen);
    }
    seen.add(id);
    return false;
  }

  private handleInboundPayload(payloadUtf8: string, viaNostr = false): void {
    if (this.closed) return;
    let parsed: SignalingWireMessage;
    try {
      parsed = JSON.parse(payloadUtf8) as SignalingWireMessage;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.from !== 'string') return;
    const from = parsed.from.trim();
    if (!from || from === this.selfId) return;
    if ('to' in parsed && parsed.to && parsed.to !== this.selfId) return;
    if (this.isDuplicateMessage(from, parsed.id)) return;
    // A peer that comes back over MQTT can use it immediately, even during ICE restart.
    if (viaNostr) this.nostrPeers.add(from);
    else if (parsed.t === 'presence' && !parsed.reply) this.nostrPeers.delete(from);

    switch (parsed.t) {
      case 'presence': {
        this.handlePresence(from, Boolean(parsed.reply));
        const session = this.sessions.get(from);
        if (session && isNatType(parsed.natType)) session.ice.remoteNatType = parsed.natType;
        return;
      }
      case 'offer':
        if (typeof parsed.sdp === 'string' && typeof parsed.gen === 'number') {
          this.discoveredPeers.add(from);
          const session = this.ensurePeerSession(from);
          if (session) {
            session.ice.offersReceived++;
            this.enqueuePeerSignal(session, () => this.handleOffer(session, parsed));
          }
        }
        return;
      case 'answer':
        if (typeof parsed.sdp === 'string' && typeof parsed.gen === 'number') {
          this.discoveredPeers.add(from);
          const session = this.sessions.get(from);
          if (session) {
            session.ice.answersReceived++;
            this.enqueuePeerSignal(session, () => this.handleAnswer(session, parsed));
          }
        }
        return;
      case 'ice':
      case 'ice-complete':
      case 'ice-complete-ack':
        if (parsed.t === 'ice-complete' && !Array.isArray(parsed.candidates)) return;
        if (parsed.t === 'ice' && !parsed.candidate) return;
        if (Number.isSafeInteger(parsed.gen) && parsed.gen > 0) {
          this.discoveredPeers.add(from);
          const session = this.sessions.get(from) ?? (this.selfId < from ? this.ensurePeerSession(from) : null);
          if (session) {
            this.enqueuePeerSignal(session, () => this.handleIce(session, parsed));
          }
        }
        return;
      case 'ice-restart-req':
        if (typeof parsed.gen === 'number') {
          this.handleIceRestartRequest(from, parsed.gen);
        }
        return;
      case 'bye':
        this.handlePeerBye(from);
        return;
    }
  }

  private isSessionTransportHealthy(session: PeerSession): boolean {
    const pcState = session.pc.connectionState;
    const iceState = session.pc.iceConnectionState;
    const ch3Open = session.channels[3]?.readyState === 'open';
    return (
      session.joinedNotified &&
      ch3Open &&
      pcState !== 'disconnected' &&
      pcState !== 'failed' &&
      pcState !== 'closed' &&
      iceState !== 'disconnected' &&
      iceState !== 'failed' &&
      iceState !== 'closed'
    );
  }

  private handleIceRestartRequest(peerId: string, requestedGen: number): void {
    this.discoveredPeers.add(peerId);
    const existing = this.sessions.get(peerId);
    if (!existing) {
      const session = this.ensurePeerSession(peerId);
      if (session && !session.polite && !session.offerInitiated) {
        session.offerInitiated = true;
        session.lastOfferSentMs = this.nowFn();
        this.enqueuePeerSignal(session, () => this.createAndSendOffer(session, false));
      }
      return;
    }
    if (existing.polite || requestedGen < existing.gen) return;

    const pcState = existing.pc.connectionState;
    const iceState = existing.pc.iceConnectionState;
    if (pcState === 'closed' || iceState === 'closed') {
      this.teardownAndNotifyPeerLeave(peerId);
      const rebuilt = this.ensurePeerSession(peerId);
      if (rebuilt && !rebuilt.polite) {
        rebuilt.offerInitiated = true;
        rebuilt.lastOfferSentMs = this.nowFn();
        this.enqueuePeerSignal(rebuilt, () => this.createAndSendOffer(rebuilt, false));
      }
      return;
    }

    const now = this.nowFn();
    if (now - existing.lastOfferSentMs < OFFER_RESEND_COOLDOWN_MS) return;
    existing.offerInitiated = true;
    existing.lastOfferSentMs = now;
    this.enqueuePeerSignal(existing, () => this.createAndSendOffer(existing, true));
  }

  private handlePresence(peerId: string, isReply: boolean): void {
    this.discoveredPeers.add(peerId);
    const existingBeforeReply = this.sessions.get(peerId);
    if (!isReply && (!existingBeforeReply || !this.isSessionTransportHealthy(existingBeforeReply))) {
      // Reply immediately to the remote peer's unicast inbox for 1-RTT discovery.
      this.sendPresenceReply(peerId);
    }

    const existing = this.sessions.get(peerId);
    if (existing) {
      const pcState = existing.pc.connectionState;
      const iceState = existing.pc.iceConnectionState;
      if (pcState === 'closed' || iceState === 'closed') {
        this.teardownAndNotifyPeerLeave(peerId);
      } else {
        const now = this.nowFn();
        if (!existing.polite) {
          if (
            !existing.joinedNotified &&
            (!existing.offerInitiated || pcState === 'failed' || iceState === 'failed')
          ) {
            existing.offerInitiated = true;
            existing.lastOfferSentMs = now;
            this.enqueuePeerSignal(existing, () =>
              this.createAndSendOffer(existing, pcState === 'failed' || iceState === 'failed'),
            );
          } else if (
            existing.pc.signalingState === 'have-local-offer' &&
            existing.remoteDescGen < existing.gen &&
            existing.pc.localDescription?.sdp &&
            now - existing.lastOfferSentMs >= OFFER_RESEND_COOLDOWN_MS
          ) {
            // Re-transmit unacknowledged offer + cached ICE candidates to recover dropped signaling packets
            // (covers both initial handshake and post-join ICE restart offers awaiting answer).
            existing.lastOfferSentMs = now;
            this.sendPeerSignal(peerId, {
              t: 'offer',
              gen: existing.gen,
              sdp: existing.pc.localDescription.sdp,
            });
            existing.ice.replay();
          } else if (
            existing.joinedNotified &&
            now - existing.lastOfferSentMs >= OFFER_RESEND_COOLDOWN_MS &&
            (isReply || pcState === 'failed' || iceState === 'failed')
          ) {
            existing.lastOfferSentMs = now;
            this.enqueuePeerSignal(existing, () => this.createAndSendOffer(existing, true));
          }
        }
        return;
      }
    }

    const session = this.ensurePeerSession(peerId);
    if (!session) return;
    if (!session.polite && !session.offerInitiated) {
      session.offerInitiated = true;
      session.lastOfferSentMs = this.nowFn();
      this.enqueuePeerSignal(session, () => this.createAndSendOffer(session, false));
    }
  }

  private handlePeerBye(peerId: string): void {
    this.nostrPeers.delete(peerId);
    this.discoveredPeers.delete(peerId);
    this.failedIcePeers.delete(peerId);
    this.lastPresenceReplyByPeer.delete(peerId);
    this.teardownAndNotifyPeerLeave(peerId);
  }

  private ensurePeerSession(peerId: string): PeerSession | null {
    const existing = this.sessions.get(peerId);
    if (existing) return existing;
    if (this.closed || !this.pcCtor) return null;

    const pc = new this.pcCtor({ iceServers: this.iceServers });
    const polite = this.selfId < peerId;
    const channels: Partial<Record<DataChannelIndex, RTCDataChannel>> = {};
    const iceRestartBackoff = new ExponentialBackoffScheduler({
      baseDelayMs: this.options.iceRestartBaseDelayMs ?? 1500,
      maxDelayMs: this.options.iceRestartMaxDelayMs ?? 10_000,
      jitterRatio: 0.2,
    });

    const session: PeerSession = {
      peerId,
      polite,
      pc,
      channels,
      diagnosis: { path: 'connecting', rttMs: -1, inspectedAtMs: this.nowFn() },
      gen: 1,
      remoteGen: 0,
      remoteDescGen: 0,
      makingOffer: false,
      ignoreOffer: false,
      offerInitiated: false,
      joinedNotified: false,
      lastOfferSentMs: 0,
      createdAtMs: this.nowFn(),
      handshakeRetries: 0,
      handshakeTimer: null,
      pendingRemoteCandidates: [],
      ice: new PeerIceExchange(pc, (signal) => this.sendPeerSignal(peerId, signal)),
      iceRestartBackoff,
      signalChain: Promise.resolve(),
      detachPcListeners: () => {},
    };

    // Pre-create ALL 4 pre-negotiated native RTCDataChannels (IDs 10..13) on BOTH sides
    // BEFORE createOffer / createAnswer so SDP immediately negotiates SCTP and all 4 open together!
    const indices: DataChannelIndex[] = [0, 1, 2, 3];
    for (const ch of indices) {
      const spec = DATA_CHANNEL_SPECS[ch];
      const dcInit: RTCDataChannelInit = {
        negotiated: true,
        id: spec.negotiatedId,
        ordered: spec.ordered,
        ...(spec.maxRetransmits !== undefined ? { maxRetransmits: spec.maxRetransmits } : {}),
      };
      const dc = pc.createDataChannel(spec.label, dcInit);
      dc.binaryType = 'arraybuffer';
      registerQuietDataChannel(pc, dc);
      dc.onerror = () => {};
      dc.onmessage = (ev: MessageEvent) => {
        if (this.closed || this.sessions.get(peerId) !== session) return;
        const bytes = toUint8Array(ev.data);
        if (bytes) {
          this.callbacks.onMessage?.(peerId, ch, bytes);
        }
      };
      if (ch === 3) {
        dc.onopen = () => {
          if (this.closed || this.sessions.get(peerId) !== session) return;
          this.markPeerJoined(session);
        };
        dc.onclose = () => {
          if (this.closed || this.sessions.get(peerId) !== session) return;
          if (session.joinedNotified) {
            this.teardownAndNotifyPeerLeave(peerId);
          }
        };
      }
      channels[ch] = dc;
    }

    const handleStateChange = () => {
      if (this.closed || this.sessions.get(peerId) !== session) return;
      const connState = pc.connectionState;
      const iceState = pc.iceConnectionState;

      if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
        this.failedIcePeers.delete(peerId);
        session.iceRestartBackoff.reset();
        if (session.channels[3]?.readyState === 'open') {
          this.markPeerJoined(session);
        }
        void inspectPeerConnectionPath(pc).then((diagnosis) => {
          if (!this.closed && this.sessions.get(peerId) === session) {
            session.diagnosis = diagnosis;
            this.callbacks.onPeerPathUpdated?.(peerId, diagnosis);
          }
        });
        return;
      }

      if (connState === 'closed' || iceState === 'closed') {
        session.iceRestartBackoff.cancel();
        this.teardownAndNotifyPeerLeave(peerId);
        return;
      }

      if (connState === 'failed' || iceState === 'failed') {
        this.failedIcePeers.add(peerId);
        if (session.iceRestartBackoff.getAttemptCount() >= this.maxIceRestartAttempts) {
          if (session.joinedNotified) {
            this.teardownAndNotifyPeerLeave(peerId);
          }
          return;
        }
      }

      if (
        (connState === 'disconnected' ||
          connState === 'failed' ||
          iceState === 'disconnected' ||
          iceState === 'failed') &&
        !session.iceRestartBackoff.isScheduled() &&
        session.iceRestartBackoff.getAttemptCount() < this.maxIceRestartAttempts
      ) {
        const attempt = session.iceRestartBackoff.getAttemptCount() + 1;
        const delayMs = session.iceRestartBackoff.schedule(() => {
          if (this.closed || this.sessions.get(peerId) !== session) return;
          const curConn = pc.connectionState;
          const curIce = pc.iceConnectionState;
          if (
            curConn === 'disconnected' ||
            curConn === 'failed' ||
            curIce === 'disconnected' ||
            curIce === 'failed'
          ) {
            this.requestIceRestart([peerId]);
          }
        });
        this.callbacks.onIceRestartScheduled?.(peerId, attempt, delayMs);
      }
    };

    if (typeof pc.addEventListener === 'function') {
      pc.addEventListener('iceconnectionstatechange', handleStateChange);
      pc.addEventListener('connectionstatechange', handleStateChange);
      session.detachPcListeners = () => {
        try {
          pc.removeEventListener('iceconnectionstatechange', handleStateChange);
          pc.removeEventListener('connectionstatechange', handleStateChange);
        } catch {
          // ignore
        }
      };
    } else {
      pc.oniceconnectionstatechange = handleStateChange;
      pc.onconnectionstatechange = handleStateChange;
      session.detachPcListeners = () => {
        pc.oniceconnectionstatechange = null;
        pc.onconnectionstatechange = null;
      };
    }

    this.sessions.set(peerId, session);
    this.armHandshakeTimeout(session);

    // If a mock/synchronous RTCDataChannel opened immediately upon creation:
    if (channels[3]?.readyState === 'open') {
      this.markPeerJoined(session);
    }

    return session;
  }

  private armHandshakeTimeout(session: PeerSession): void {
    if (session.handshakeTimer !== null) {
      clearTimeout(session.handshakeTimer);
      session.handshakeTimer = null;
    }
    if (session.joinedNotified || this.closed) return;
    session.handshakeTimer = setTimeout(() => {
      session.handshakeTimer = null;
      if (this.closed || this.sessions.get(session.peerId) !== session || session.joinedNotified) return;
      this.failedIcePeers.add(session.peerId);
      this.callbacks.onWarning?.(
        `WebRTC Trickle-ICE handshake timed out for peer ${session.peerId} (${this.handshakeTimeoutMs}ms).`,
      );
      // The offerer owns the retry clock. Two simultaneous restarts can skip the relay generation.
      if (!session.polite && session.handshakeRetries < 2) {
        session.handshakeRetries += 1;
        this.requestIceRestart([session.peerId]);
        this.armHandshakeTimeout(session);
      }
    }, this.handshakeTimeoutMs);
  }

  private markPeerJoined(session: PeerSession): void {
    if (session.joinedNotified || this.closed || this.sessions.get(session.peerId) !== session) return;
    session.joinedNotified = true;
    this.failedIcePeers.delete(session.peerId);
    session.iceRestartBackoff.reset();
    if (session.handshakeTimer !== null) {
      clearTimeout(session.handshakeTimer);
      session.handshakeTimer = null;
    }
    this.callbacks.onPeerJoin?.(session.peerId);

    void inspectPeerConnectionPath(session.pc).then((diagnosis) => {
      if (!this.closed && this.sessions.get(session.peerId) === session) {
        session.diagnosis = diagnosis;
        this.callbacks.onPeerPathUpdated?.(session.peerId, diagnosis);
      }
    });
  }

  private enqueuePeerSignal(session: PeerSession, task: () => Promise<void>): void {
    session.signalChain = session.signalChain
      .then(async () => {
        if (this.closed || this.sessions.get(session.peerId) !== session) return;
        await task();
      })
      .catch((err) => {
        session.ice.signalErrors++;
        this.callbacks.onWarning?.(
          `DirectMQTT signaling error for peer ${session.peerId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  private async createAndSendOffer(session: PeerSession, iceRestart: boolean): Promise<void> {
    const pc = session.pc;
    if (pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') return;
    if (iceRestart) {
      // A direct attempt already exchanged SDP. Try an allocated relay on the next generation.
      // If TURN also fails, reopen direct candidates on the following restart.
      if (!this.isSessionTransportHealthy(session) && session.remoteDescGen > 0) {
        this.configureIce(session, !session.ice.relayOnly);
      }
      session.gen += 1;
      session.ice.reset(session.gen);
    }
    session.ignoreOffer = false;
    session.makingOffer = true;
    try {
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (this.closed || this.sessions.get(session.peerId) !== session) return;
      await pc.setLocalDescription(offer);
      if (this.closed || this.sessions.get(session.peerId) !== session) return;
      const sdp = pc.localDescription?.sdp ?? offer.sdp;
      if (sdp) {
        session.lastOfferSentMs = this.nowFn();
        this.sendPeerSignal(session.peerId, { t: 'offer', gen: session.gen, sdp });
      }
    } finally {
      session.makingOffer = false;
    }
  }

  private async handleOffer(
    session: PeerSession,
    msg: { from: string; gen: number; sdp: string },
  ): Promise<void> {
    const pc = session.pc;
    if (pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') return;
    if (msg.gen < session.remoteGen) return;
    if (msg.gen === session.remoteDescGen && pc.signalingState === 'stable' && pc.localDescription?.type === 'answer') {
      this.sendPeerSignal(session.peerId, { t: 'answer', gen: msg.gen, sdp: pc.localDescription.sdp });
      session.ice.replay();
      return;
    }

    const offerCollision = session.makingOffer || pc.signalingState !== 'stable';
    session.ignoreOffer = !session.polite && offerCollision;
    if (session.ignoreOffer) return;

    const prevRemoteGen = session.remoteGen;
    if (msg.gen > prevRemoteGen) {
      session.remoteGen = msg.gen;
      if (prevRemoteGen > 0 && !this.isSessionTransportHealthy(session)) {
        this.configureIce(session, !session.ice.relayOnly);
      }
      session.ice.reset(msg.gen);
      session.pendingRemoteCandidates = session.pendingRemoteCandidates.filter(
        (entry) => entry.gen === msg.gen,
      );
    }

    if (offerCollision && session.polite && pc.signalingState !== 'stable') {
      session.ice.reset(msg.gen);
      await pc.setLocalDescription({ type: 'rollback' } as RTCSessionDescriptionInit);
      if (this.closed || this.sessions.get(session.peerId) !== session) return;
    }

    await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    if (this.closed || this.sessions.get(session.peerId) !== session) return;
    session.remoteDescGen = msg.gen;

    await this.flushPendingCandidates(session, msg.gen);

    const answer = await pc.createAnswer();
    if (this.closed || this.sessions.get(session.peerId) !== session) return;

    await pc.setLocalDescription(answer);
    if (this.closed || this.sessions.get(session.peerId) !== session) return;

    const answerSdp = pc.localDescription?.sdp ?? answer.sdp;
    if (answerSdp) {
      this.sendPeerSignal(session.peerId, { t: 'answer', gen: msg.gen, sdp: answerSdp });
    }
  }

  private async handleAnswer(
    session: PeerSession,
    msg: { from: string; gen: number; sdp: string },
  ): Promise<void> {
    const pc = session.pc;
    if (pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') return;
    if (msg.gen !== session.gen) return;
    if (pc.signalingState !== 'have-local-offer') return;

    session.ignoreOffer = false;
    await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    if (this.closed || this.sessions.get(session.peerId) !== session) return;
    session.remoteDescGen = msg.gen;

    await this.flushPendingCandidates(session, msg.gen);
  }

  private async handleIce(
    session: PeerSession,
    msg: IceSignal,
  ): Promise<void> {
    const pc = session.pc;
    if (pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') return;
    if (session.ignoreOffer) return;
    if (session.polite) {
      if (session.remoteGen > 0 && msg.gen < session.remoteGen) return;
    } else if (msg.gen !== session.gen) {
      return;
    }

    if (!pc.remoteDescription || session.remoteDescGen !== msg.gen) {
      if (session.pendingRemoteCandidates.length < MAX_PENDING_REMOTE_CANDIDATES) {
        session.pendingRemoteCandidates.push(msg);
      }
      return;
    }

    await session.ice.receive(msg);
  }

  private async flushPendingCandidates(session: PeerSession, expectedGen: number): Promise<void> {
    if (session.pendingRemoteCandidates.length === 0) return;
    const queued = session.pendingRemoteCandidates.splice(0, session.pendingRemoteCandidates.length);
    for (const entry of queued) {
      if (entry.gen !== expectedGen) continue;
      if (this.closed || this.sessions.get(session.peerId) !== session) return;
      await session.ice.receive(entry);
    }
  }

  private teardownAndNotifyPeerLeave(peerId: string): void {
    const session = this.sessions.get(peerId);
    if (!session) return;
    this.sessions.delete(peerId);
    const wasJoined = session.joinedNotified;
    this.disposePeerSession(session, false);
    if (wasJoined && !this.closed) {
      this.callbacks.onPeerLeave?.(peerId);
    }
  }

  private disposePeerSession(session: PeerSession, _sendBye: boolean): void {
    if (session.handshakeTimer !== null) {
      clearTimeout(session.handshakeTimer);
      session.handshakeTimer = null;
    }
    session.iceRestartBackoff.cancel();
    session.ice.dispose();
    session.detachPcListeners();
    markPeerConnectionClosing(session.pc);
    for (const dc of Object.values(session.channels)) {
      silenceAndDetachDataChannel(dc, true);
    }
    try {
      if (session.pc.connectionState !== 'closed') {
        session.pc.close();
      }
    } catch {
      // Ignore close errors.
    }
  }
}
