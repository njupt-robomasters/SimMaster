import type { DataChannelIndex } from '@/contracts';
import type { NatType } from '@/contracts/NatTypes';
import type { SignalBody } from './RoomSignaling';
import { PeerIceExchange, type IceSignal } from './PeerIceExchange';
import { ExponentialBackoffScheduler } from './ReconnectBackoff';
import {
  DATA_CHANNEL_SPECS, inspectPeerConnectionPath, markPeerConnectionClosing,
  registerQuietDataChannel, silenceAndDetachDataChannel, toUint8Array, type PeerPathDiagnosis,
} from './webRtcChannelHelpers';

const MAX_PENDING_REMOTE_CANDIDATES = 128;
const MAX_UNRELIABLE_BUFFERED_BYTES = 64 * 1024;
const OFFER_RESEND_COOLDOWN_MS = 2_500;
/**
 * When either side is behind Symmetric NAT and TURN servers are configured, direct
 * UDP hole-punching rarely succeeds. Keep a short 3s window so same-LAN `host` pairs
 * and Full-Cone pairs still connect directly, then switch promptly to `relayOnly`.
 */
export const SYMMETRIC_DIRECT_PROBE_MS = 3_000;

export interface RtcPeerCallbacks {
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onMessage?: (peerId: string, channel: DataChannelIndex, payload: Uint8Array) => void;
  onPeerPathUpdated?: (peerId: string, diagnosis: PeerPathDiagnosis) => void;
  onIceRestartScheduled?: (peerId: string, attempt: number, delayMs: number) => void;
  onWarning?: (message: string) => void;
}

interface Options {
  pc: RTCPeerConnection;
  peerId: string;
  polite: boolean;
  generation?: number;
  forceRelay?: boolean;
  localNatType?: () => NatType;
  now: () => number;
  iceServers: RTCIceServer[];
  handshakeTimeoutMs: number;
  maxIceRestartAttempts: number;
  iceRestartBaseDelayMs?: number;
  iceRestartMaxDelayMs?: number;
  callbacks: RtcPeerCallbacks;
  sendSignal: (signal: SignalBody) => void;
  replyToPresence: () => void;
  failedIce: (failed: boolean) => void;
  onClose: () => void;
}

/** One Perfect Negotiation and ICE lifecycle, independent of the signaling drivers. */
export class RtcPeerSession {
  private readonly pc: RTCPeerConnection;
  readonly peerId: string;
  private readonly polite: boolean;
  private readonly createdAtMs: number;
  private readonly channels: Partial<Record<DataChannelIndex, RTCDataChannel>> = {};
  private readonly backoff: ExponentialBackoffScheduler;
  private readonly ice: PeerIceExchange;
  private iceServers: RTCIceServer[];
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private handshakeRetries = 0;
  private pendingRemoteCandidates: IceSignal[] = [];
  private signalChain = Promise.resolve();
  private gen = 1;
  private remoteGen = 0;
  private remoteDescGen = 0;
  private makingOffer = false;
  private ignoreOffer = false;
  private offerInitiated = false;
  private lastOfferSentMs = -Infinity;
  private disposed = false;
  joined = false;
  joinedAtMs = 0;
  diagnosis: PeerPathDiagnosis;

  constructor(private readonly options: Options) {
    this.pc = options.pc;
    this.peerId = options.peerId;
    this.polite = options.polite;
    this.createdAtMs = options.now();
    this.iceServers = options.iceServers;
    this.diagnosis = { path: 'connecting', rttMs: -1, inspectedAtMs: this.createdAtMs };
    this.ice = new PeerIceExchange(this.pc, options.sendSignal);
    this.gen = options.generation ?? 1;
    this.ice.reset(this.gen);
    this.ice.relayOnly = Boolean(options.forceRelay);
    this.backoff = new ExponentialBackoffScheduler({
      baseDelayMs: options.iceRestartBaseDelayMs ?? 1500,
      maxDelayMs: options.iceRestartMaxDelayMs ?? 10_000,
    });
  }

  start(): void {
    // Open the entire negotiated SCTP channel set before creating either description.
    for (const channel of [0, 1, 2, 3] as const) {
      const spec = DATA_CHANNEL_SPECS[channel];
      const dc = this.pc.createDataChannel(spec.label, {
        negotiated: true, id: spec.negotiatedId, ordered: spec.ordered,
        ...(spec.maxRetransmits !== undefined ? { maxRetransmits: spec.maxRetransmits } : {}),
      });
      this.channels[channel] = dc;
      dc.binaryType = 'arraybuffer';
      registerQuietDataChannel(this.pc, dc);
      dc.onerror = () => {};
      dc.onmessage = (event) => {
        if (this.disposed) return;
        const bytes = toUint8Array(event.data);
        if (bytes) this.options.callbacks.onMessage?.(this.peerId, channel, bytes);
      };
      if (channel === 3) {
        dc.onopen = () => this.notifyJoined();
        dc.onclose = () => {
          if (!this.disposed && this.joined) this.options.onClose();
        };
      }
    }
    if (typeof this.pc.addEventListener === 'function') {
      this.pc.addEventListener('iceconnectionstatechange', this.stateChanged);
      this.pc.addEventListener('connectionstatechange', this.stateChanged);
    } else {
      this.pc.oniceconnectionstatechange = this.pc.onconnectionstatechange = this.stateChanged;
    }
    if (this.channels[3]?.readyState === 'open') this.notifyJoined();
    else this.armHandshakeTimeout();
  }

  get closed(): boolean {
    return this.disposed || this.pc.connectionState === 'closed' || this.pc.iceConnectionState === 'closed';
  }

  private get failed(): boolean {
    return this.pc.connectionState === 'failed' || this.pc.iceConnectionState === 'failed';
  }

  private get degraded(): boolean {
    return this.failed || this.pc.connectionState === 'disconnected' || this.pc.iceConnectionState === 'disconnected';
  }

  get healthy(): boolean {
    return this.joined && !this.closed && !this.degraded && this.channels[3]?.readyState === 'open';
  }

  get generation(): number {
    return this.polite ? this.remoteGen || this.gen : this.gen;
  }

  get canUpgrade(): boolean {
    return !this.options.forceRelay && (this.ice.relayOnly || this.diagnosis.path === 'turn-relay');
  }

  get symmetricPair(): boolean {
    return this.isSymmetricPair();
  }

  get directReady(): boolean {
    return this.healthy && !this.canUpgrade && this.diagnosis.path !== 'connecting' &&
      Object.values(this.channels).every(dc => dc.readyState === 'open');
  }

  diagnostics() {
    return {
      peerId: this.peerId, createdAtMs: this.createdAtMs, ...this.ice.diagnostics(),
      channels: Object.values(this.channels).map(dc => dc.readyState),
    };
  }

  send(channel: DataChannelIndex, payload: Uint8Array): void {
    const dc = this.channels[channel];
    if (!this.joined || !dc || dc.readyState !== 'open') return;
    if ((channel === 0 || channel === 1) && dc.bufferedAmount > MAX_UNRELIABLE_BUFFERED_BYTES) return;
    try { dc.send(new Uint8Array(payload)); } catch { /* Channel closed mid-send. */ }
  }

  async refreshPath(): Promise<void> {
    const diagnosis = await inspectPeerConnectionPath(this.pc);
    if (this.disposed) return;
    this.diagnosis = diagnosis;
    this.options.callbacks.onPeerPathUpdated?.(this.peerId, diagnosis);
  }

  private readonly stateChanged = () => {
    if (this.disposed) return;
    if (this.closed) return this.options.onClose();
    const { connectionState, iceConnectionState } = this.pc;
    if (!this.degraded) {
      if (connectionState === 'connected' || iceConnectionState === 'connected' || iceConnectionState === 'completed') {
        this.options.failedIce(false);
        this.backoff.reset();
        if (this.channels[3]?.readyState === 'open' && !this.joined) this.notifyJoined();
        else void this.refreshPath();
      }
      return;
    }
    if (this.failed) this.options.failedIce(true);
    const attempt = this.backoff.getAttemptCount() + 1;
    if (attempt > this.options.maxIceRestartAttempts) {
      if (this.failed && this.joined) this.options.onClose();
      return;
    }
    if (this.backoff.isScheduled()) return;
    const delay = this.backoff.schedule(() => {
      if (!this.closed && this.degraded) this.restartIce();
    });
    this.options.callbacks.onIceRestartScheduled?.(this.peerId, attempt, delay);
  };

  private hasTurnServers(): boolean {
    return this.iceServers.some(server =>
      [server.urls].flat().some(url => /^turns?:/i.test(url)));
  }

  private isSymmetricPair(): boolean {
    return this.ice.remoteNatType === 'symmetric' || this.options.localNatType?.() === 'symmetric';
  }

  private directProbeTimeoutMs(): number {
    const base = this.options.handshakeTimeoutMs;
    if (!this.ice.relayOnly && this.handshakeRetries === 0 && this.hasTurnServers() && this.isSymmetricPair()) {
      return Math.min(base, SYMMETRIC_DIRECT_PROBE_MS);
    }
    return base;
  }

  private armHandshakeTimeout(delayOverrideMs?: number): void {
    clearTimeout(this.handshakeTimer);
    const timeout = delayOverrideMs !== undefined ? Math.max(0, delayOverrideMs) : this.directProbeTimeoutMs();
    this.handshakeTimer = setTimeout(() => {
      if (this.disposed || this.joined) return;
      this.options.failedIce(true);
      this.options.callbacks.onWarning?.(`WebRTC Trickle-ICE handshake timed out for peer ${this.peerId} (${timeout}ms).`);
      // Only the offerer owns the retry clock, so simultaneous restarts cannot skip a generation.
      if (!this.polite && this.handshakeRetries < 2) {
        this.handshakeRetries++;
        this.restartIce();
        this.armHandshakeTimeout();
      }
    }, timeout);
  }

  notifyLocalNatUpdated(): void {
    this.maybeAccelerateSymmetricRelay();
  }

  private maybeAccelerateSymmetricRelay(): void {
    if (this.disposed || this.joined || this.polite || this.ice.relayOnly ||
        this.handshakeRetries > 0 || !this.hasTurnServers() || !this.isSymmetricPair()) return;
    const targetMs = Math.min(this.options.handshakeTimeoutMs, SYMMETRIC_DIRECT_PROBE_MS);
    if (targetMs >= this.options.handshakeTimeoutMs) return;
    const elapsedMs = Math.max(0, this.options.now() - this.createdAtMs);
    this.armHandshakeTimeout(Math.max(0, targetMs - elapsedMs));
  }

  private notifyJoined(): void {
    if (this.joined || this.disposed) return;
    this.joined = true;
    this.joinedAtMs = this.options.now();
    if (this.ice.relayOnly && this.diagnosis.path === 'connecting') {
      this.diagnosis = { ...this.diagnosis, path: 'turn-relay', inspectedAtMs: this.joinedAtMs };
    }
    this.options.failedIce(false);
    this.backoff.reset();
    clearTimeout(this.handshakeTimer);
    this.options.callbacks.onPeerJoin?.(this.peerId);
    void this.refreshPath();
  }

  /** Return whether the updated servers require renegotiation on this particular connection. */
  updateIceServers(servers: RTCIceServer[]): boolean {
    this.iceServers = servers;
    const usedRelay = this.ice.relayOnly || this.diagnosis.path === 'turn-relay';
    return this.configureIce(this.ice.relayOnly) && (usedRelay || !this.healthy);
  }

  private configureIce(preferRelay: boolean): boolean {
    if (typeof this.pc.setConfiguration !== 'function') return false;
    const relayOnly = this.options.forceRelay || preferRelay && this.iceServers.some(server =>
      [server.urls].flat().some(url => /^turns?:/i.test(url)));
    try {
      this.pc.setConfiguration({ iceServers: this.iceServers, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
      this.ice.relayOnly = relayOnly;
      return true;
    } catch (error) {
      this.options.callbacks.onWarning?.('ICE configuration rejected: ' + (error as Error).name);
      return false;
    }
  }

  restartIce(resetBackoff = false): void {
    if (resetBackoff) this.backoff.reset();
    if (!this.polite) return this.offer(true);
    try { this.pc.restartIce?.(); } catch { /* The remote offerer can still initiate the restart. */ }
    this.options.sendSignal({ t: 'ice-restart-req', gen: this.remoteGen || this.gen });
    this.options.replyToPresence();
  }

  onPresence(isReply: boolean, natType?: NatType): void {
    if (natType) {
      const prev = this.ice.remoteNatType;
      this.ice.remoteNatType = natType;
      if (prev !== 'symmetric' && natType === 'symmetric') {
        this.maybeAccelerateSymmetricRelay();
      }
    }
    if (this.polite) return;
    if (!this.joined && (!this.offerInitiated || this.failed)) return this.offer(this.failed);
    const now = this.options.now();
    if (now - this.lastOfferSentMs < OFFER_RESEND_COOLDOWN_MS) return;
    if (this.pc.signalingState === 'have-local-offer' && this.remoteDescGen < this.gen && this.pc.localDescription?.sdp) {
      // Repeat the outstanding offer and any gathered candidates on a dropped initial or restart exchange.
      this.lastOfferSentMs = now;
      this.sendDescription('offer', this.gen, this.pc.localDescription.sdp);
      this.ice.replay();
    } else if (this.joined && (isReply || this.failed)) {
      this.offer(true);
    }
  }

  receive(signal: Exclude<SignalBody, { t: 'presence' | 'bye' }>): void {
    switch (signal.t) {
      case 'offer':
        this.ice.offersReceived++;
        this.enqueue(() => this.handleOffer(signal));
        return;
      case 'answer':
        this.ice.answersReceived++;
        this.enqueue(() => this.handleAnswer(signal));
        return;
      case 'ice-restart-req':
        if (this.polite || signal.gen < this.gen) return;
        if (!this.offerInitiated || this.options.now() - this.lastOfferSentMs >= OFFER_RESEND_COOLDOWN_MS) {
          this.offer(this.offerInitiated);
        }
        return;
      default:
        this.enqueue(() => this.handleIce(signal));
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.signalChain = this.signalChain.then(async () => {
      if (!this.closed) await task();
    }).catch((error) => {
      if (this.disposed) return;
      this.ice.signalErrors++;
      const reason = error instanceof Error ? error.message : String(error);
      this.options.callbacks.onWarning?.(`WebRTC signaling error for peer ${this.peerId}: ${reason}`);
    });
  }

  private sendDescription(t: 'offer' | 'answer', gen: number, sdp: string): void {
    if (t === 'offer') this.ice.offersSent++;
    else this.ice.answersSent++;
    this.options.sendSignal({ t, gen, sdp });
  }

  private offer(restart: boolean): void {
    this.offerInitiated = true;
    this.lastOfferSentMs = this.options.now();
    this.enqueue(() => this.createAndSendOffer(restart));
  }

  private async createAndSendOffer(iceRestart: boolean): Promise<void> {
    if (iceRestart) {
      // Alternate relay-only and direct attempts after SDP was exchanged without a healthy path.
      if (!this.healthy && this.remoteDescGen > 0) this.configureIce(!this.ice.relayOnly);
      this.ice.reset(++this.gen);
    }
    this.ignoreOffer = false;
    this.makingOffer = true;
    try {
      const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (this.disposed) return;
      await this.pc.setLocalDescription(offer);
      if (this.disposed) return;
      const sdp = this.pc.localDescription?.sdp ?? offer.sdp;
      if (sdp) {
        this.lastOfferSentMs = this.options.now();
        this.sendDescription('offer', this.gen, sdp);
      }
    } finally {
      this.makingOffer = false;
    }
  }

  private async handleOffer(msg: { gen: number; sdp: string }): Promise<void> {
    const pc = this.pc;
    if (msg.gen < this.remoteGen || msg.gen < (this.options.generation ?? 1)) return;
    if (msg.gen === this.remoteDescGen && pc.signalingState === 'stable' && pc.localDescription?.type === 'answer') {
      this.sendDescription('answer', msg.gen, pc.localDescription.sdp);
      this.ice.replay();
      return;
    }

    const collision = this.makingOffer || pc.signalingState !== 'stable';
    this.ignoreOffer = !this.polite && collision;
    if (this.ignoreOffer) return;
    if (msg.gen > this.remoteGen) {
      if (this.remoteGen > 0 && !this.healthy) this.configureIce(!this.ice.relayOnly);
      this.remoteGen = msg.gen;
      this.ice.reset(msg.gen);
      this.pendingRemoteCandidates = this.pendingRemoteCandidates.filter(entry => entry.gen === msg.gen);
    }
    if (collision && this.polite && pc.signalingState !== 'stable') {
      this.ice.reset(msg.gen);
      await pc.setLocalDescription({ type: 'rollback' });
      if (this.disposed) return;
    }
    await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    if (this.disposed) return;
    await this.flushPendingCandidates(msg.gen);
    if (this.disposed) return;
    const answer = await pc.createAnswer();
    if (this.disposed) return;
    await pc.setLocalDescription(answer);
    if (this.disposed) return;
    const sdp = pc.localDescription?.sdp ?? answer.sdp;
    if (sdp) this.sendDescription('answer', msg.gen, sdp);
  }

  private async handleAnswer(msg: { gen: number; sdp: string }): Promise<void> {
    if (msg.gen !== this.gen || this.pc.signalingState !== 'have-local-offer') return;
    this.ignoreOffer = false;
    await this.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    if (!this.disposed) await this.flushPendingCandidates(msg.gen);
  }

  private async handleIce(msg: IceSignal): Promise<void> {
    if (this.ignoreOffer || (this.polite ? msg.gen < this.remoteGen : msg.gen !== this.gen)) return;
    if (!this.pc.remoteDescription || this.remoteDescGen !== msg.gen) {
      if (this.pendingRemoteCandidates.length < MAX_PENDING_REMOTE_CANDIDATES) this.pendingRemoteCandidates.push(msg);
      return;
    }
    await this.ice.receive(msg);
  }

  private async flushPendingCandidates(gen: number): Promise<void> {
    this.remoteDescGen = gen;
    for (const signal of this.pendingRemoteCandidates.splice(0)) {
      if (this.disposed) return;
      if (signal.gen === gen) await this.ice.receive(signal);
    }
  }

  close(): void {
    this.disposed = true;
    clearTimeout(this.handshakeTimer);
    this.backoff.cancel();
    this.ice.dispose();
    this.pc.removeEventListener?.('iceconnectionstatechange', this.stateChanged);
    this.pc.removeEventListener?.('connectionstatechange', this.stateChanged);
    this.pc.oniceconnectionstatechange = this.pc.onconnectionstatechange = null;
    markPeerConnectionClosing(this.pc);
    for (const dc of Object.values(this.channels)) silenceAndDetachDataChannel(dc, true);
    if (this.pc.connectionState !== 'closed') this.pc.close();
  }
}
