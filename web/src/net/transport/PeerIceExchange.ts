import type { NatType } from '@/contracts/NatTypes';

export type IceSignal =
  | { t: 'ice'; gen: number; candidate: RTCIceCandidateInit }
  | { t: 'ice-complete-ack'; gen: number }
  | { t: 'ice-complete'; gen: number; candidates: RTCIceCandidateInit[] };

const MAX_CANDIDATES = 128;
const REPLAY_DELAYS_MS = [400, 1200, 3000];

function keyOf(candidate: RTCIceCandidateInit): string {
  return [candidate.sdpMid ?? candidate.sdpMLineIndex, candidate.candidate].join('|');
}

function counts(candidates: Iterable<RTCIceCandidateInit>) {
  const result = { host: 0, srflx: 0, relay: 0 };
  for (const entry of candidates) {
    const type = entry.candidate?.match(/\btyp (host|srflx|relay)\b/)?.[1];
    if (type === 'host' || type === 'srflx' || type === 'relay') result[type]++;
  }
  return result;
}

/** One ICE generation. QoS 0 messages can be lost or reordered across MQTT brokers. */
export class PeerIceExchange {
  private readonly local = new Map<string, RTCIceCandidateInit>();
  private readonly remote = new Map<string, RTCIceCandidateInit>();
  private localComplete = false;
  private completionAcked = false;
  private remoteComplete = false;
  private replayTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private generation = 1;
  private readonly errors: Array<{ url: string; code: number; text: string }> = [];
  private rejected = 0;
  private disposed = false;
  remoteNatType: NatType = 'unknown';
  offersSent = 0;
  answersSent = 0;
  offersReceived = 0;
  answersReceived = 0;
  signalErrors = 0;
  relayOnly = false;

  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly send: (signal: IceSignal) => void,
  ) {
    pc.onicecandidate = (event) => this.gather(event.candidate);
    pc.onicecandidateerror = (event) => {
      if (this.errors.length >= 12) return;
      const url = (event.url || '').split('?')[0].replace(/:[^/]*@/, ':');
      this.errors.push({ url, code: event.errorCode, text: (event.errorText || '').slice(0, 160) });
    };
  }

  reset(gen: number): void {
    this.stopReplay();
    this.generation = gen;
    this.local.clear();
    this.remote.clear();
    this.localComplete = false;
    this.completionAcked = false;
    this.remoteComplete = false;
    this.attempt = 0;
  }

  private gather(candidate: RTCIceCandidate | null): void {
    if (this.disposed) return;
    if (!candidate?.candidate) {
      if (this.localComplete) return;
      this.localComplete = true;
      this.sendCompletion();
    } else {
      const entry = candidate.toJSON?.() ?? {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment,
      };
      const ufrag = this.pc.localDescription?.sdp?.match(/^a=ice-ufrag:(\S+)/m)?.[1];
      if (ufrag && entry.usernameFragment && entry.usernameFragment !== ufrag) return;
      const key = keyOf(entry);
      if (this.local.has(key)) return;
      if (this.local.size < MAX_CANDIDATES) this.local.set(key, entry);
      this.send({ t: 'ice', gen: this.generation, candidate: entry });
    }
    this.attempt = 0;
    this.scheduleReplay();
  }

  private sendCompletion(): void {
    // Apply the whole list before end-of-candidates even if a faster broker delivered it first.
    this.send({ t: 'ice-complete', gen: this.generation, candidates: [...this.local.values()] });
  }

  replay(): void {
    // Older peers only understand individual 'ice' messages.
    for (const candidate of this.local.values()) this.send({ t: 'ice', gen: this.generation, candidate });
    if (this.localComplete) this.sendCompletion();
  }

  private scheduleReplay(): void {
    if (this.replayTimer !== null || this.attempt >= REPLAY_DELAYS_MS.length) return;
    if (this.pc.connectionState === 'closed' || this.completionAcked) return;
    this.replayTimer = setTimeout(() => {
      this.replayTimer = null;
      if (this.disposed) return;
      if (this.pc.connectionState === 'connected' && this.pc.iceConnectionState !== 'checking') {
        if (!this.localComplete) return;
        this.sendCompletion();
      } else {
        this.replay();
      }
      this.scheduleReplay();
    }, REPLAY_DELAYS_MS[this.attempt++]);
  }

  stopReplay(): void {
    if (this.replayTimer !== null) clearTimeout(this.replayTimer);
    this.replayTimer = null;
  }

  async receive(signal: IceSignal): Promise<void> {
    if (signal.gen !== this.generation || this.disposed) return;
    if (signal.t === 'ice-complete-ack') {
      if (this.localComplete) {
        this.completionAcked = true;
        this.stopReplay();
      }
      return;
    }
    if (this.remoteComplete) {
      if (signal.t === 'ice-complete') this.send({ t: 'ice-complete-ack', gen: signal.gen });
      return;
    }
    const entries = signal.t === 'ice' ? [signal.candidate] : signal.candidates;
    if (entries.length > MAX_CANDIDATES) return;
    for (const candidate of entries) {
      if (this.disposed) return;
      if (!candidate || typeof candidate.candidate !== 'string' || !candidate.candidate) continue;
      const key = keyOf(candidate);
      if (this.remote.has(key) || this.remote.size >= MAX_CANDIDATES) continue;
      try {
        await this.pc.addIceCandidate(candidate);
        this.remote.set(key, candidate);
      } catch {
        this.rejected++;
      }
    }
    if (signal.t === 'ice-complete' && !this.disposed) {
      try {
        await this.pc.addIceCandidate({ candidate: '' });
        this.remoteComplete = true;
        if (!this.disposed) this.send({ t: 'ice-complete-ack', gen: signal.gen });
      } catch {
        this.rejected++;
      }
    }
  }

  diagnostics() {
    return {
      generation: this.generation,
      offersSent: this.offersSent, answersSent: this.answersSent,
      offersReceived: this.offersReceived, answersReceived: this.answersReceived,
      localCandidates: counts(this.local.values()), remoteCandidates: counts(this.remote.values()),
      localComplete: this.localComplete, remoteComplete: this.remoteComplete, completionAcked: this.completionAcked,
      iceGatheringState: this.pc.iceGatheringState, iceConnectionState: this.pc.iceConnectionState,
      connectionState: this.pc.connectionState, signalingState: this.pc.signalingState,
      iceCandidateErrors: this.errors.map((entry) => ({ ...entry })), rejectedCandidates: this.rejected,
      remoteNatType: this.remoteNatType, relayOnly: this.relayOnly, signalErrors: this.signalErrors,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopReplay();
    this.pc.onicecandidate = null;
    this.pc.onicecandidateerror = null;
  }
}
