import type { DataChannelIndex } from '@/contracts';
import { isNatType, type NatType } from '@/contracts/NatTypes';
import { bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import type { SignalingSocketConstructor } from './SignalingTransportAdapter';
import { OnlineNetworkWatcher } from './ReconnectBackoff';
import { RoomSignaling, type RoomSignal } from './RoomSignaling';
import { RtcPeerSession, type RtcPeerCallbacks } from './RtcPeerSession';
import { getQuietRtcPeerConnectionCtor, type PeerPathDiagnosis } from './webRtcChannelHelpers';

export { deriveDirectMqttRoomHash } from './SignalingEnvelope';

export const ICE_ATTEMPT_MS = 8_000;
const DEFAULT_STATS_POLL_INTERVAL_MS = 2_000;
const PRESENCE_REPLY_COOLDOWN_MS = 500;

export interface DirectMqttSignalingDiagnostics {
  connectedBrokers: number;
  /** Real MQTT subscription acknowledgements, independent of speculative publishes. */
  readyBrokers: number;
  totalBrokers: number;
  connectedNostrRelays?: number;
  totalNostrRelays?: number;
  discoveredPeers: number;
  connectedPeers: number;
  failedIcePeers: number;
  localNatType: NatType;
  peers: Array<ReturnType<RtcPeerSession['diagnostics']>>;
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
  wsCtor?: SignalingSocketConstructor;
  rtcPeerConnectionCtor?: typeof RTCPeerConnection;
  nowFn?: () => number;
}

export interface DirectMqttSignalingCallbacks extends RtcPeerCallbacks {
  onSelfIdReady?: (selfId: string) => void;
  onBrokerStateChange?: (url: string, connected: boolean) => void;
}

/** One peer set and one negotiation lifecycle regardless of how a room signal arrived. */
export class DirectMqttSignalingTransport {
  readonly selfId: string;
  private readonly signaling: RoomSignaling;
  private readonly now: () => number;
  private readonly sessions = new Map<string, RtcPeerSession>();
  private readonly discoveredPeers = new Set<string>();
  private readonly failedIcePeers = new Set<string>();
  private readonly lastPresenceReplyByPeer = new Map<string, number>();
  private localNatType: NatType = 'unknown';
  private iceServers: RTCIceServer[];
  private pcCtor?: typeof RTCPeerConnection;
  private statsTimer?: ReturnType<typeof setInterval>;
  private networkWatcher?: OnlineNetworkWatcher;
  private started = false;
  private closed = false;

  constructor(
    private readonly options: DirectMqttSignalingOptions,
    private readonly callbacks: DirectMqttSignalingCallbacks = {},
  ) {
    this.now = options.nowFn ?? Date.now;
    this.iceServers = options.iceServers;
    const cleanSelf = options.selfId?.trim().replace(/[^a-zA-Z0-9_-]/g, '');
    this.selfId = cleanSelf || `sm_${bytesToHex(getRandomBytes(8))}`;
    this.signaling = new RoomSignaling({
      ...options,
      selfId: this.selfId,
      now: this.now,
      localNatType: () => this.localNatType,
      isStable: () => {
        if (!this.discoveredPeers.size) return false;
        for (const id of this.discoveredPeers) {
          if (!this.sessions.get(id)?.healthy) return false;
        }
        return true;
      },
      onBrokerStateChange: callbacks.onBrokerStateChange,
      onWarning: callbacks.onWarning,
      onSignal: signal => this.handleSignal(signal),
    });
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('Signaling transport has been closed');
    if (this.started) return;
    const wsCtor = this.options.wsCtor ?? globalThis.WebSocket as unknown as SignalingSocketConstructor;
    if (!wsCtor) throw new Error('WebSocket unavailable for room signaling');
    this.pcCtor = getQuietRtcPeerConnectionCtor(this.options.rtcPeerConnectionCtor);
    if (!this.pcCtor) throw new Error('RTCPeerConnection unavailable for room signaling');
    this.signaling.connect(wsCtor);
    this.started = true;
    this.callbacks.onSelfIdReady?.(this.selfId);
    if (this.closed) return;
    const interval = Math.max(500, this.options.statsPollIntervalMs ?? DEFAULT_STATS_POLL_INTERVAL_MS);
    this.statsTimer = setInterval(() => { void this.refreshAllPeerStats(); }, interval);
    this.networkWatcher = new OnlineNetworkWatcher({ onOnline: () => this.triggerSelfHeal() });
    if (typeof window !== 'undefined') window.addEventListener?.('pagehide', this.pageHide);
  }

  private readonly pageHide = () => {
    if (!this.closed) this.signaling.goodbye();
  };

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.statsTimer);
    this.networkWatcher?.dispose();
    if (typeof window !== 'undefined') window.removeEventListener?.('pagehide', this.pageHide);
    this.signaling.close();
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    this.discoveredPeers.clear();
    this.failedIcePeers.clear();
    this.lastPresenceReplyByPeer.clear();
  }

  get activeStrategies(): ('mqtt' | 'nostr')[] {
    return this.signaling.activeStrategies;
  }

  getPeerIds(): string[] {
    const joined: string[] = [];
    for (const [peerId, session] of this.sessions) if (session.joined) joined.push(peerId);
    return joined;
  }

  getPeerDiagnosis(peerId: string): PeerPathDiagnosis | null {
    return this.sessions.get(peerId)?.diagnosis ?? null;
  }

  getAllPeerDiagnoses(): Record<string, PeerPathDiagnosis> {
    const result: Record<string, PeerPathDiagnosis> = {};
    for (const [id, session] of this.sessions) if (session.joined) result[id] = session.diagnosis;
    return result;
  }

  getConnectedPeerRtts(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const [id, session] of this.sessions) if (session.healthy) result[id] = session.diagnosis.rttMs;
    return result;
  }

  getDiagnostics(): DirectMqttSignalingDiagnostics {
    return {
      ...this.signaling.diagnostics(),
      discoveredPeers: this.discoveredPeers.size,
      connectedPeers: this.getPeerIds().length,
      failedIcePeers: this.failedIcePeers.size,
      localNatType: this.localNatType,
      peers: [...this.sessions.values()].map(session => session.diagnostics()),
    };
  }

  async refreshAllPeerStats(): Promise<void> {
    await Promise.all([...this.sessions.values()].filter(session => session.joined).map(session => session.refreshPath()));
  }

  setLocalNatType(natType: NatType): void {
    if (this.localNatType === natType) return;
    this.localNatType = natType;
    if (this.started && !this.closed) this.signaling.announce();
  }

  setNostrRelays(urls: string[]): void {
    if (!this.closed && this.started) this.signaling.setFallbackRelays(urls);
  }

  updateIceServers(iceServers: RTCIceServer[]): void {
    this.iceServers = iceServers;
    for (const session of this.sessions.values()) {
      if (session.updateIceServers(iceServers)) session.restartIce();
    }
  }

  reannouncePresence(): void {
    if (!this.closed) this.signaling.recover(false);
  }

  requestIceRestart(peerIds: readonly string[]): string[] {
    if (this.closed) return [];
    const restarted: string[] = [];
    for (const peerId of peerIds) {
      const session = this.sessions.get(peerId);
      if (!session) continue;
      session.restartIce();
      restarted.push(peerId);
    }
    return restarted;
  }

  triggerSelfHeal(): string[] {
    if (this.closed) return [];
    this.signaling.recover(true);
    const restarted: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.healthy) continue;
      session.restartIce(true);
      restarted.push(id);
    }
    return restarted;
  }

  send(channel: DataChannelIndex, payload: Uint8Array, targetPeerId?: string): void {
    if (this.closed) return;
    if (targetPeerId) this.sessions.get(targetPeerId)?.send(channel, payload);
    else for (const session of this.sessions.values()) session.send(channel, payload);
  }

  disconnectPeer(peerId: string): void {
    if (this.closed || !this.sessions.has(peerId)) return;
    this.signaling.send(peerId, { t: 'bye' });
    this.forgetPeer(peerId);
  }

  private forgetPeer(peerId: string): void {
    this.signaling.forgetPeer(peerId);
    this.discoveredPeers.delete(peerId);
    this.failedIcePeers.delete(peerId);
    this.lastPresenceReplyByPeer.delete(peerId);
    this.dropSession(peerId);
  }

  private dropSession(peerId: string): void {
    const session = this.sessions.get(peerId);
    if (!session) return;
    this.sessions.delete(peerId);
    session.close();
    if (session.joined && !this.closed) this.callbacks.onPeerLeave?.(peerId);
  }

  private sendPresenceReply(peerId: string, force = false): void {
    const now = this.now();
    const last = this.lastPresenceReplyByPeer.get(peerId) ?? -Infinity;
    if (!force && now - last < PRESENCE_REPLY_COOLDOWN_MS) return;
    this.lastPresenceReplyByPeer.set(peerId, now);
    this.signaling.send(peerId, { t: 'presence', natType: this.localNatType, reply: true });
  }

  private handleSignal(signal: RoomSignal): void {
    if (this.closed) return;
    const peerId = signal.from;
    if (signal.t === 'bye') return this.forgetPeer(peerId);

    const existing = this.sessions.get(peerId);
    if (signal.t === 'presence' && !signal.reply && !existing?.healthy) this.sendPresenceReply(peerId);
    // ICE may precede the offer on the polite end. Answers require an outstanding local offer.
    if (!existing && (signal.t === 'answer' || (signal.t.startsWith('ice') &&
      signal.t !== 'ice-restart-req' && this.selfId >= peerId))) return;
    this.discoveredPeers.add(peerId);
    const session = this.ensurePeerSession(peerId);
    if (!session) return;
    if (signal.t === 'presence') {
      session.onPresence(Boolean(signal.reply), isNatType(signal.natType) ? signal.natType : undefined);
    } else {
      session.receive(signal);
    }
  }

  private ensurePeerSession(peerId: string): RtcPeerSession | undefined {
    const existing = this.sessions.get(peerId);
    if (existing && !existing.closed) return existing;
    if (existing) this.dropSession(peerId);
    if (this.closed || !this.pcCtor) return;
    const session = new RtcPeerSession({
      peerId, polite: this.selfId < peerId,
      pc: new this.pcCtor({ iceServers: this.iceServers }),
      now: this.now,
      iceServers: this.iceServers,
      handshakeTimeoutMs: Math.max(500, this.options.handshakeTimeoutMs ?? ICE_ATTEMPT_MS),
      maxIceRestartAttempts: Math.max(1, this.options.maxIceRestartAttempts ?? 5),
      iceRestartBaseDelayMs: this.options.iceRestartBaseDelayMs,
      iceRestartMaxDelayMs: this.options.iceRestartMaxDelayMs,
      callbacks: this.callbacks,
      sendSignal: signal => this.signaling.send(peerId, signal),
      replyToPresence: () => this.sendPresenceReply(peerId, true),
      failedIce: failed => {
        if (failed) this.failedIcePeers.add(peerId);
        else this.failedIcePeers.delete(peerId);
      },
      onClose: () => this.dropSession(peerId),
    });
    this.sessions.set(peerId, session);
    session.start();
    return session;
  }
}
