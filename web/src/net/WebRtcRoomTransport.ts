import type { ActionSender, Room as TrysteroRoom } from 'trystero';
import type { NatType } from '@/contracts/NatTypes';
import type {
  DataChannelIndex,
} from '@/contracts';
import { bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import type { MqttLobbyWebSocketConstructorLike } from './transport/DirectMqttLobbyClient';
export { WebRtcLobbyDirectory, type WebRtcLobbyDirectoryOptions } from './WebRtcLobbyDirectory';
import {
  DirectMqttSignalingTransport,
  deriveDirectMqttRoomHash,
  type DirectMqttSignalingDiagnostics,
  type DirectMqttSignalingOptions,
} from './transport/DirectMqttSignalingTransport';
import { ExponentialBackoffScheduler, OnlineNetworkWatcher } from './transport/ReconnectBackoff';
import {
  DATA_CHANNEL_SPECS,
  classifyCandidatePair,
  createQuietRtcPeerConnectionClass,
  getQuietRtcPeerConnectionCtor,
  inspectPeerConnectionPath,
  isBenignRtcCloseError,
  isGlobalIpv6,
  isIpv4Address,
  isMdnsHostname,
  isPrivateOrLinkLocalIpv4,
  isPrivateOrLinkLocalIpv6,
  markPeerConnectionClosing,
  registerQuietDataChannel,
  silenceAndDetachDataChannel,
  toUint8Array,
  type CandidatePairStatsLike,
  type DataChannelSpec,
  type IceCandidateStatsLike,
  type PeerPathDiagnosis,
} from './transport/webRtcChannelHelpers';

export {
  DirectMqttLobbyClient,
  type MqttLobbyWebSocketConstructorLike,
  type MqttLobbyWebSocketLike,
} from './transport/DirectMqttLobbyClient';

export {
  DirectMqttSignalingTransport,
  deriveDirectMqttRoomHash,
  type DirectMqttSignalingDiagnostics,
  type DirectMqttSignalingOptions,
} from './transport/DirectMqttSignalingTransport';

export {
  DATA_CHANNEL_SPECS,
  classifyCandidatePair,
  createQuietRtcPeerConnectionClass,
  inspectPeerConnectionPath,
  isBenignRtcCloseError,
  isGlobalIpv6,
  isIpv4Address,
  isMdnsHostname,
  isPrivateOrLinkLocalIpv4,
  isPrivateOrLinkLocalIpv6,
  type CandidatePairStatsLike,
  type DataChannelSpec,
  type IceCandidateStatsLike,
  type PeerPathDiagnosis,
} from './transport/webRtcChannelHelpers';

export function isWebCryptoSubtleAvailable(): boolean {
  return (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.subtle !== 'undefined' &&
    typeof globalThis.crypto.subtle.digest === 'function'
  );
}

export const TRYSTERO_APP_ID = 'simmaster-v1';
export const ROOM_TOPIC_PREFIX = 'simmaster-v1-';

export function formatRoomTopic(roomCode: string): string {
  const digits = roomCode.trim();
  return digits.startsWith(ROOM_TOPIC_PREFIX) ? digits : `${ROOM_TOPIC_PREFIX}${digits}`;
}

/**
 * Generates a cryptographically random 6-digit numeric room code (`100000`..`999999`).
 */
export function generateRoomCode(): string {
  const bytes = getRandomBytes(4);
  const value =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return String(100000 + (value % 900000));
}

// ============================================================================
// Trystero Dynamic Strategy Loader & 4-Channel WebRTC Room Transport
// ============================================================================

type SignalingStrategyKind = 'mqtt' | 'nostr';

// An omitted relay list retains the legacy strategy defaults. An explicitly empty
// list comes from user settings and must never reactivate third-party defaults.
function enabledStrategies(
  options: WebRtcRoomTransportOptions,
  kinds: SignalingStrategyKind[],
): SignalingStrategyKind[] {
  if (options.strategyLoader) return kinds;
  return kinds.filter((kind) => {
    const urls = kind === 'mqtt' ? options.mqttRelayUrls : options.nostrRelayUrls;
    return urls === undefined || urls.length > 0;
  });
}

interface LoadedStrategy {
  kind: SignalingStrategyKind;
  selfId: string;
  joinRoom: (
    config: {
      appId: string;
      password?: string;
      rtcConfig?: RTCConfiguration;
      rtcPolyfill?: typeof RTCPeerConnection;
      relayUrls?: string[];
      relayRedundancy?: number;
    },
    roomId: string,
    onJoinError?: (details: { error: string; appId: string; roomId: string; peerId: string }) => void
  ) => TrysteroRoom;
}

async function loadSignalingStrategy(kind: SignalingStrategyKind): Promise<LoadedStrategy | null> {
  try {
    if (kind === 'mqtt') {
      const mod = await import('trystero/mqtt');
      return {
        kind: 'mqtt',
        selfId: mod.selfId,
        joinRoom: mod.joinRoom as LoadedStrategy['joinRoom'],
      };
    }
    const mod = await import('trystero/nostr');
    return {
      kind: 'nostr',
      selfId: mod.selfId,
      joinRoom: mod.joinRoom as LoadedStrategy['joinRoom'],
    };
  } catch {
    return null;
  }
}

export interface WebRtcRoomTransportOptions {
  roomCode: string;
  password?: string;
  iceServers: RTCIceServer[];
  mqttRelayUrls?: string[];
  nostrRelayUrls?: string[];
  awaitingHost?: () => boolean;
  /** Strategies to activate in parallel for signaling redundancy. Default: ['mqtt', 'nostr']. */
  strategies?: SignalingStrategyKind[];
  statsPollIntervalMs?: number;
  /** Base delay (ms) for automatic ICE restart exponential backoff on disconnected/failed peers. */
  iceRestartBaseDelayMs?: number;
  /** Max delay (ms) for automatic ICE restart exponential backoff. */
  iceRestartMaxDelayMs?: number;
  /** Max automatic ICE restart attempts per disconnect episode before awaiting signaling reconnect. */
  maxIceRestartAttempts?: number;
  appId?: string;
  /** Optional custom strategy loader for tests. */
  strategyLoader?: (kind: SignalingStrategyKind) => Promise<LoadedStrategy | null>;
  /** Optional WebSocket constructor override for Direct MQTT Trickle-ICE signaling. */
  mqttWebSocketImpl?: MqttLobbyWebSocketConstructorLike;
  /** Optional RTCPeerConnection constructor override for Direct MQTT Trickle-ICE tests. */
  rtcPeerConnectionCtor?: typeof RTCPeerConnection;
  /** Optional explicit selfId for Direct MQTT Trickle-ICE signaling. */
  selfId?: string;
  /** Generous Trickle-ICE handshake timeout in ms (default 25000). */
  handshakeTimeoutMs?: number;
  /** Optional broker health callback for Direct MQTT Trickle-ICE signaling. */
  onMqttRelayHealthChange?: (url: string, healthy: boolean) => void;
}

interface AttachedStrategyRoom {
  kind: SignalingStrategyKind;
  room: TrysteroRoom;
  senders: Record<DataChannelIndex, ActionSender<Uint8Array>>;
}

interface PeerChannelBundle {
  peerId: string;
  strategy: SignalingStrategyKind;
  pc?: RTCPeerConnection;
  channels: Partial<Record<DataChannelIndex, RTCDataChannel>>;
  diagnosis: PeerPathDiagnosis;
  iceRestartBackoff: ExponentialBackoffScheduler;
  detachStateListeners: () => void;
}

export interface WebRtcRoomCallbacks {
  onSelfIdReady?: (selfId: string) => void;
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onMessage?: (peerId: string, channel: DataChannelIndex, payload: Uint8Array) => void;
  onPeerPathUpdated?: (peerId: string, diagnosis: PeerPathDiagnosis) => void;
  onIceRestartScheduled?: (peerId: string, attempt: number, delayMs: number) => void;
  onWarning?: (message: string) => void;
}

export class WebRtcRoomTransport {
  private readonly options: WebRtcRoomTransportOptions;
  private readonly callbacks: WebRtcRoomCallbacks;
  private readonly attachedRooms: AttachedStrategyRoom[] = [];
  private readonly peers = new Map<string, PeerChannelBundle>();
  private readonly maxIceRestartAttempts: number;
  private directMqttTransport: DirectMqttSignalingTransport | null = null;
  private networkWatcher: OnlineNetworkWatcher | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private localSelfId = '';
  private closed = false;

  constructor(options: WebRtcRoomTransportOptions, callbacks: WebRtcRoomCallbacks = {}) {
    this.options = options;
    this.callbacks = callbacks;
    this.maxIceRestartAttempts = Math.max(1, options.maxIceRestartAttempts ?? 5);
  }

  get selfId(): string {
    return this.localSelfId;
  }

  get roomTopic(): string {
    return formatRoomTopic(this.options.roomCode);
  }

  get activeStrategies(): SignalingStrategyKind[] {
    if (this.directMqttTransport) return this.directMqttTransport.activeStrategies;
    return this.attachedRooms.map((r) => r.kind);
  }

  getPeerIds(): string[] {
    if (this.directMqttTransport) return this.directMqttTransport.getPeerIds();
    return Array.from(this.peers.keys());
  }

  getPeerDiagnosis(peerId: string): PeerPathDiagnosis | null {
    if (this.directMqttTransport) return this.directMqttTransport.getPeerDiagnosis(peerId);
    return this.peers.get(peerId)?.diagnosis ?? null;
  }

  getAllPeerDiagnoses(): Record<string, PeerPathDiagnosis> {
    if (this.directMqttTransport) return this.directMqttTransport.getAllPeerDiagnoses();
    const out: Record<string, PeerPathDiagnosis> = {};
    for (const [peerId, bundle] of this.peers.entries()) {
      out[peerId] = bundle.diagnosis;
    }
    return out;
  }

  /**
   * Exposes real-time MQTT signaling & ICE diagnostics when Direct MQTT Trickle-ICE
   * transport is active (used by `UnifiedMultiplayerManager` join watchdog).
   */
  getSignalingDiagnostics(): DirectMqttSignalingDiagnostics | null {
    return this.directMqttTransport?.getDiagnostics() ?? null;
  }

  setLocalNatType(natType: NatType): void {
    this.directMqttTransport?.setLocalNatType(natType);
  }

  updateIceServers(iceServers: RTCIceServer[]): void {
    this.directMqttTransport?.updateIceServers(iceServers);
  }

  /**
   * Immediately re-announces room presence and recycles stalled MQTT brokers.
   */
  reannouncePresence(): void {
    this.directMqttTransport?.reannouncePresence();
  }

  setNostrRelays(urls: string[]): void {
    if (this.options.strategies && !this.options.strategies.includes('nostr')) return;
    this.directMqttTransport?.setNostrRelays(urls);
  }

  /**
   * Returns a lightweight direct reachability map (`peerId -> rttMs`) of all currently
   * connected WebRTC peers for full-mesh host migration gossip.
   */
  getConnectedPeerRtts(): Record<string, number> {
    if (this.directMqttTransport) return this.directMqttTransport.getConnectedPeerRtts();
    const out: Record<string, number> = {};
    for (const [peerId, bundle] of this.peers.entries()) {
      const pcState = bundle.pc?.connectionState;
      if (pcState === 'failed' || pcState === 'closed' || pcState === 'disconnected') {
        continue;
      }
      out[peerId] = bundle.diagnosis.rttMs;
    }
    return out;
  }

  /**
   * Requests WebRTC ICE restart (`RTCPeerConnection.restartIce()`) for specified peers
   * (typically `unreachablePeerIds` under degraded partial-mesh host migration) to
   * promote P2P / TURN reconnect recovery. Returns peer IDs where restart was requested.
   */
  requestIceRestart(peerIds: readonly string[]): string[] {
    if (this.directMqttTransport) {
      return this.directMqttTransport.requestIceRestart(peerIds);
    }
    const restarted: string[] = [];
    for (const peerId of peerIds) {
      const bundle = this.peers.get(peerId);
      if (bundle?.pc && typeof bundle.pc.restartIce === 'function') {
        try {
          bundle.pc.restartIce();
          restarted.push(peerId);
        } catch {
          this.callbacks.onWarning?.(
            `ICE restart failed for peer ${peerId}; peer may require TURN reconnect.`
          );
        }
      } else {
        this.callbacks.onWarning?.(
          `Peer ${peerId} has no active RTCPeerConnection for ICE restart; awaiting signaling/TURN reconnect.`
        );
      }
    }
    return restarted;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('WebRtcRoomTransport has been closed');
    }

    const strategyKinds = this.options.strategies ?? ['mqtt', 'nostr'];
    const topic = this.roomTopic;
    const appId = this.options.appId ?? TRYSTERO_APP_ID;

    // Primary production runtime path: native Direct-MQTT W3C Perfect Negotiation + real-time Trickle ICE
    // (works in BOTH HTTPS and plain HTTP LAN without `crypto.subtle`, eliminates Trystero's 4.8s prune bug
    // and 20-RTCPeerConnection offer pool spam).
    const relayUrls = (kind: SignalingStrategyKind, urls?: string[]) =>
      strategyKinds.includes(kind) ? (urls ?? []).filter((url) => /^wss?:\/\//.test(url)) : [];
    const mqttUrls = relayUrls('mqtt', this.options.mqttRelayUrls);
    const nostrUrls = isWebCryptoSubtleAvailable() ? relayUrls('nostr', this.options.nostrRelayUrls) : [];
    const hasCustomStrategyLoader = this.options.strategyLoader !== undefined;
    const wsCtor =
      this.options.mqttWebSocketImpl ??
      (typeof WebSocket !== 'undefined'
        ? (WebSocket as unknown as MqttLobbyWebSocketConstructorLike)
        : undefined);
    const pcCtor =
      this.options.rtcPeerConnectionCtor ??
      (typeof globalThis !== 'undefined' && typeof globalThis.RTCPeerConnection === 'function'
        ? globalThis.RTCPeerConnection
        : undefined);

    if (!hasCustomStrategyLoader && (mqttUrls.length || nostrUrls.length) && wsCtor && pcCtor) {
      const direct = new DirectMqttSignalingTransport(
        {
          roomCode: this.options.roomCode,
          password: this.options.password,
          iceServers: this.options.iceServers,
          mqttRelayUrls: mqttUrls,
          nostrRelayUrls: nostrUrls,
          awaitingHost: this.options.awaitingHost,
          selfId: this.options.selfId,
          handshakeTimeoutMs: this.options.handshakeTimeoutMs,
          statsPollIntervalMs: this.options.statsPollIntervalMs,
          iceRestartBaseDelayMs: this.options.iceRestartBaseDelayMs,
          iceRestartMaxDelayMs: this.options.iceRestartMaxDelayMs,
          maxIceRestartAttempts: this.maxIceRestartAttempts,
          wsCtor,
          rtcPeerConnectionCtor: pcCtor,
        },
        {
          onSelfIdReady: (selfId) => {
            this.localSelfId = selfId;
            this.callbacks.onSelfIdReady?.(selfId);
          },
          onPeerJoin: (peerId) => this.callbacks.onPeerJoin?.(peerId),
          onPeerLeave: (peerId) => this.callbacks.onPeerLeave?.(peerId),
          onMessage: (peerId, ch, payload) => this.callbacks.onMessage?.(peerId, ch, payload),
          onPeerPathUpdated: (peerId, diag) => this.callbacks.onPeerPathUpdated?.(peerId, diag),
          onIceRestartScheduled: (peerId, attempt, delayMs) =>
            this.callbacks.onIceRestartScheduled?.(peerId, attempt, delayMs),
          onBrokerStateChange: (url, connected) =>
            this.options.onMqttRelayHealthChange?.(url, connected),
          onWarning: (msg) => this.callbacks.onWarning?.(msg),
        },
      );
      this.directMqttTransport = direct;
      await direct.connect();
      if (this.closed) return;
      if (!this.localSelfId) {
        this.localSelfId = direct.selfId;
        this.callbacks.onSelfIdReady?.(this.localSelfId);
      }
      return;
    }

    if (!hasCustomStrategyLoader && !pcCtor) {
      throw new Error('RTCPeerConnection unavailable in this environment');
    }

    if (!isWebCryptoSubtleAvailable()) {
      if (!this.localSelfId) {
        this.localSelfId = `lan_${bytesToHex(getRandomBytes(8))}`;
        this.callbacks.onSelfIdReady?.(this.localSelfId);
      }
      this.callbacks.onWarning?.(
        'WebCrypto crypto.subtle unavailable (plain HTTP context); skipping Trystero WebRTC signaling and falling back to BroadcastChannel.'
      );
      return;
    }

    const loader = this.options.strategyLoader ?? loadSignalingStrategy;
    const loaded = await Promise.all(enabledStrategies(this.options, strategyKinds).map((kind) => loader(kind)));
    if (this.closed) return;

    const rtcConfig: RTCConfiguration = {
      iceServers: this.options.iceServers,
    };
    const rtcPolyfill = getQuietRtcPeerConnectionCtor(this.options.rtcPeerConnectionCtor);

    for (const strat of loaded) {
      if (!strat) continue;
      if (!this.localSelfId) {
        this.localSelfId = strat.selfId;
        this.callbacks.onSelfIdReady?.(this.localSelfId);
      }

      const relayUrls =
        strat.kind === 'mqtt' ? this.options.mqttRelayUrls : this.options.nostrRelayUrls;

      try {
        const room = strat.joinRoom(
          {
            appId,
            ...(this.options.password ? { password: this.options.password } : {}),
            rtcConfig,
            ...(rtcPolyfill ? { rtcPolyfill } : {}),
            ...(relayUrls && relayUrls.length > 0 ? { relayUrls } : {}),
            relayRedundancy: Math.min(4, Math.max(2, relayUrls?.length ?? 3)),
          },
          topic,
          (details) => {
            this.callbacks.onWarning?.(
              `Signaling (${strat.kind}) join error for room ${details.roomId}: ${details.error}`
            );
          }
        );

        const senders = this.bindTrysteroActions(room);
        this.attachedRooms.push({ kind: strat.kind, room, senders });

        room.onPeerJoin((peerId) => {
          this.handlePeerJoin(peerId, strat.kind, room);
        });
        room.onPeerLeave((peerId) => {
          this.handlePeerLeave(peerId, strat.kind);
        });
      } catch (err) {
        this.callbacks.onWarning?.(
          `Failed to initialize ${strat.kind} signaling strategy: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    if (this.attachedRooms.length === 0) {
      throw new Error('No WebRTC signaling strategy could be initialized');
    }

    this.networkWatcher = new OnlineNetworkWatcher({
      onOnline: () => {
        this.triggerSelfHeal();
      },
    });

    const pollMs = Math.max(500, this.options.statsPollIntervalMs ?? 2000);
    this.statsTimer = setInterval(() => {
      void this.refreshAllPeerStats();
    }, pollMs);
  }

  /**
   * Immediately triggers ICE restart recovery on all peers whose RTCPeerConnection is
   * degraded (`disconnected` / `failed`), resetting their backoff schedules.
   * Called automatically on browser `'online'` events and usable by higher layers.
   */
  triggerSelfHeal(): string[] {
    if (this.closed) return [];
    if (this.directMqttTransport) {
      return this.directMqttTransport.triggerSelfHeal();
    }
    const degradedIds: string[] = [];
    for (const [peerId, bundle] of this.peers.entries()) {
      const pc = bundle.pc;
      if (!pc) continue;
      const connState = pc.connectionState;
      const iceState = pc.iceConnectionState;
      if (
        connState === 'disconnected' ||
        connState === 'failed' ||
        iceState === 'disconnected' ||
        iceState === 'failed'
      ) {
        bundle.iceRestartBackoff.reset();
        degradedIds.push(peerId);
      }
    }
    return degradedIds.length > 0 ? this.requestIceRestart(degradedIds) : [];
  }

  /**
   * Cleanly closes and removes a single peer session (e.g. on eviction/kick).
   */
  disconnectPeer(peerId: string): void {
    if (this.closed || !peerId) return;
    if (this.directMqttTransport) {
      this.directMqttTransport.disconnectPeer(peerId);
      return;
    }
    const bundle = this.peers.get(peerId);
    if (!bundle) return;
    this.peers.delete(peerId);
    bundle.iceRestartBackoff.cancel();
    bundle.detachStateListeners();
    markPeerConnectionClosing(bundle.pc);
    for (const dc of Object.values(bundle.channels)) {
      silenceAndDetachDataChannel(dc, true);
    }
    try {
      if (bundle.pc && bundle.pc.connectionState !== 'closed') {
        bundle.pc.close();
      }
    } catch {
      // Ignore close errors.
    }
    if (!this.closed) {
      this.callbacks.onPeerLeave?.(peerId);
    }
  }

  /**
   * Sends a binary payload on logical channel 0..3.
   * Uses the native pre-negotiated `RTCDataChannel` (`ordered`/`maxRetransmits` exact match)
   * when open, falling back seamlessly to Trystero's channel action if still opening.
   */
  send(channel: DataChannelIndex, payload: Uint8Array, targetPeerId?: string): void {
    if (this.closed) return;
    if (this.directMqttTransport) {
      this.directMqttTransport.send(channel, payload, targetPeerId);
      return;
    }

    if (targetPeerId) {
      this.sendToPeer(targetPeerId, channel, payload);
      return;
    }

    for (const peerId of this.peers.keys()) {
      this.sendToPeer(peerId, channel, payload);
    }
  }

  private sendToPeer(peerId: string, channel: DataChannelIndex, payload: Uint8Array): void {
    const bundle = this.peers.get(peerId);
    if (!bundle) return;

    const nativeDc = bundle.channels[channel];
    if (nativeDc && nativeDc.readyState === 'open') {
      if (
        (channel === 0 || channel === 1) &&
        typeof nativeDc.bufferedAmount === 'number' &&
        nativeDc.bufferedAmount > 64 * 1024
      ) {
        return;
      }
      try {
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        nativeDc.send(copy);
        return;
      } catch {
        // Fall through to Trystero action transport if the negotiated DC closed unexpectedly.
      }
    }

    const attached = this.attachedRooms.find((r) => r.kind === bundle.strategy);
    if (attached) {
      void attached.senders[channel](payload, peerId).catch(() => {
        // Peer may disconnect mid-send.
      });
    }
  }

  async refreshAllPeerStats(): Promise<void> {
    if (this.closed) return;
    if (this.directMqttTransport) {
      await this.directMqttTransport.refreshAllPeerStats();
      return;
    }
    await Promise.all(
      Array.from(this.peers.values()).map(async (bundle) => {
        if (!bundle.pc) return;
        const diagnosis = await inspectPeerConnectionPath(bundle.pc);
        bundle.diagnosis = diagnosis;
        this.callbacks.onPeerPathUpdated?.(bundle.peerId, diagnosis);
      })
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.directMqttTransport) {
      const dt = this.directMqttTransport;
      this.directMqttTransport = null;
      await dt.close();
    }

    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.networkWatcher?.dispose();
    this.networkWatcher = null;

    // Mark every active RTCPeerConnection across all signaling strategies as intentionally
    // closing BEFORE closing channels or calling room.leave() so benign SCTP abort errors
    // never leak to console.error.
    for (const attached of this.attachedRooms) {
      try {
        const peers = attached.room.getPeers?.();
        if (peers) {
          for (const pc of Object.values(peers)) {
            markPeerConnectionClosing(pc);
          }
        }
      } catch {
        // Ignore peer inspection errors during teardown.
      }
    }

    for (const bundle of this.peers.values()) {
      bundle.iceRestartBackoff.cancel();
      bundle.detachStateListeners();
      markPeerConnectionClosing(bundle.pc);
      for (const dc of Object.values(bundle.channels)) {
        silenceAndDetachDataChannel(dc, true);
      }
    }
    this.peers.clear();

    const roomsToLeave = this.attachedRooms.splice(0, this.attachedRooms.length);
    await Promise.all(
      roomsToLeave.map(async (attached) => {
        try {
          await attached.room.leave();
        } catch {
          // Ignore strategy leave errors.
        }
      })
    );
  }

  private bindTrysteroActions(
    room: TrysteroRoom
  ): Record<DataChannelIndex, ActionSender<Uint8Array>> {
    const senders = {} as Record<DataChannelIndex, ActionSender<Uint8Array>>;
    const indices: DataChannelIndex[] = [0, 1, 2, 3];

    for (const ch of indices) {
      const spec = DATA_CHANNEL_SPECS[ch];
      const [sendAction, receiveAction] = room.makeAction<Uint8Array>(spec.label);
      senders[ch] = sendAction;
      receiveAction((rawData, peerId) => {
        if (this.closed) return;
        const bytes = toUint8Array(rawData);
        if (bytes) {
          this.callbacks.onMessage?.(peerId, ch, bytes);
        }
      });
    }
    return senders;
  }

  private createPeerBundle(
    peerId: string,
    strategy: SignalingStrategyKind,
    pc: RTCPeerConnection | undefined,
  ): PeerChannelBundle {
    const channels: Partial<Record<DataChannelIndex, RTCDataChannel>> = {};

    if (pc && typeof pc.createDataChannel === 'function') {
      const indices: DataChannelIndex[] = [0, 1, 2, 3];
      for (const ch of indices) {
        const spec = DATA_CHANNEL_SPECS[ch];
        try {
          const dcInit: RTCDataChannelInit = {
            negotiated: true,
            id: spec.negotiatedId,
            ordered: spec.ordered,
            ...(spec.maxRetransmits !== undefined
              ? { maxRetransmits: spec.maxRetransmits }
              : {}),
          };
          const dc = pc.createDataChannel(spec.label, dcInit);
          dc.binaryType = 'arraybuffer';
          registerQuietDataChannel(pc, dc);
          dc.onerror = () => {};
          dc.onmessage = (ev: MessageEvent) => {
            if (this.closed) return;
            const bytes = toUint8Array(ev.data);
            if (bytes) {
              this.callbacks.onMessage?.(peerId, ch, bytes);
            }
          };
          channels[ch] = dc;
        } catch {
          // Negotiated DataChannel creation is optional; Trystero action fallback remains active.
        }
      }
    }

    const iceRestartBackoff = new ExponentialBackoffScheduler({
      baseDelayMs: this.options.iceRestartBaseDelayMs ?? 1000,
      maxDelayMs: this.options.iceRestartMaxDelayMs ?? 8000,
      jitterRatio: 0.2,
    });

    const bundle: PeerChannelBundle = {
      peerId,
      strategy,
      pc,
      channels,
      diagnosis: { path: 'connecting', rttMs: -1, inspectedAtMs: Date.now() },
      iceRestartBackoff,
      detachStateListeners: () => {},
    };

    if (pc && typeof pc.addEventListener === 'function') {
      const handleStateChange = () => {
        if (this.closed || this.peers.get(peerId) !== bundle) return;
        const connState = pc.connectionState;
        const iceState = pc.iceConnectionState;

        if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
          bundle.iceRestartBackoff.reset();
          void inspectPeerConnectionPath(pc).then((diagnosis) => {
            if (!this.closed && this.peers.get(peerId) === bundle) {
              bundle.diagnosis = diagnosis;
              this.callbacks.onPeerPathUpdated?.(peerId, diagnosis);
            }
          });
          return;
        }

        if (connState === 'closed' || iceState === 'closed') {
          bundle.iceRestartBackoff.cancel();
          return;
        }

        if (
          (connState === 'disconnected' ||
            connState === 'failed' ||
            iceState === 'disconnected' ||
            iceState === 'failed') &&
          !bundle.iceRestartBackoff.isScheduled() &&
          bundle.iceRestartBackoff.getAttemptCount() < this.maxIceRestartAttempts
        ) {
          const attempt = bundle.iceRestartBackoff.getAttemptCount() + 1;
          const delayMs = bundle.iceRestartBackoff.schedule(() => {
            if (this.closed || this.peers.get(peerId) !== bundle) return;
            const curConn = pc.connectionState;
            const curIce = pc.iceConnectionState;
            if (
              curConn === 'disconnected' ||
              curConn === 'failed' ||
              curIce === 'disconnected' ||
              curIce === 'failed'
            ) {
              if (typeof pc.restartIce === 'function') {
                try {
                  pc.restartIce();
                } catch {
                  // Ignore host restartIce errors; next backoff or signaling reconnect will handle it.
                }
              }
            }
          });
          this.callbacks.onIceRestartScheduled?.(peerId, attempt, delayMs);
        }
      };

      pc.addEventListener('iceconnectionstatechange', handleStateChange);
      pc.addEventListener('connectionstatechange', handleStateChange);
      bundle.detachStateListeners = () => {
        try {
          pc.removeEventListener('iceconnectionstatechange', handleStateChange);
          pc.removeEventListener('connectionstatechange', handleStateChange);
        } catch {
          // Ignore detach errors on torn-down PeerConnections.
        }
      };
    }

    return bundle;
  }

  private handlePeerJoin(
    peerId: string,
    strategy: SignalingStrategyKind,
    room: TrysteroRoom
  ): void {
    if (this.closed) return;
    // Deduplicate peers discovered simultaneously across MQTT and Nostr strategies.
    if (this.peers.has(peerId)) {
      return;
    }

    const pc = room.getPeers?.()[peerId];
    const bundle = this.createPeerBundle(peerId, strategy, pc);
    this.peers.set(peerId, bundle);
    this.callbacks.onPeerJoin?.(peerId);

    if (pc) {
      void inspectPeerConnectionPath(pc).then((diagnosis) => {
        if (!this.closed && this.peers.get(peerId) === bundle) {
          bundle.diagnosis = diagnosis;
          this.callbacks.onPeerPathUpdated?.(peerId, diagnosis);
        }
      });
    }
  }

  private handlePeerLeave(peerId: string, strategy: SignalingStrategyKind): void {
    const bundle = this.peers.get(peerId);
    if (!bundle || bundle.strategy !== strategy) return;

    bundle.iceRestartBackoff.cancel();
    bundle.detachStateListeners();
    markPeerConnectionClosing(bundle.pc);
    for (const dc of Object.values(bundle.channels)) {
      silenceAndDetachDataChannel(dc, true);
    }

    // Failover seamlessly if another active signaling strategy still holds a healthy RTCPeerConnection
    // for this peer (e.g. MQTT broker outage while Nostr P2P DataChannel remains open).
    if (!this.closed) {
      for (const alt of this.attachedRooms) {
        if (alt.kind === strategy) continue;
        const altPc = alt.room.getPeers?.()[peerId];
        if (
          altPc &&
          altPc.connectionState !== 'closed' &&
          altPc.connectionState !== 'failed' &&
          altPc.iceConnectionState !== 'closed' &&
          altPc.iceConnectionState !== 'failed'
        ) {
          const promoted = this.createPeerBundle(peerId, alt.kind, altPc);
          this.peers.set(peerId, promoted);
          void inspectPeerConnectionPath(altPc).then((diagnosis) => {
            if (!this.closed && this.peers.get(peerId) === promoted) {
              promoted.diagnosis = diagnosis;
              this.callbacks.onPeerPathUpdated?.(peerId, diagnosis);
            }
          });
          return;
        }
      }
    }

    this.peers.delete(peerId);
    if (!this.closed) {
      this.callbacks.onPeerLeave?.(peerId);
    }
  }
}
