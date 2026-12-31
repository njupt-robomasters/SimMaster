import { bytesToHex, bytesToUtf8, getRandomBytes, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { RtcPeerSession } from './RtcPeerSession';
import type { SignalBody } from './RoomSignaling';

const RETRY_MS = 30_000;
const PROBE_MS = 8_000;
const CHANGE_COOLDOWN_MS = 3_000;
const MAGIC = [0x53, 0x4d, 0x55, 0x31]; // SMU1
type IceExchange = Exclude<SignalBody, { t: 'presence' | 'bye' }>;
interface Message {
  id: string;
  t: 'nudge' | 'start' | 'signal' | 'ping' | 'pong' | 'accept';
  generation?: number;
  signal?: IceExchange;
}

interface Probe {
  id: string;
  original: RtcPeerSession;
  candidate: RtcPeerSession;
  timer: ReturnType<typeof setTimeout>;
  pingSent: boolean;
  pingReceived: boolean;
  ack: boolean;
  accepted: boolean;
}

interface Options {
  self: string;
  now: () => number;
  trusted: (peerId: string) => boolean;
  create: (peerId: string, generation: number) => RtcPeerSession;
  promote: (original: RtcPeerSession, candidate: RtcPeerSession) => void;
}

function send(session: RtcPeerSession, msg: Message): void {
  const body = utf8ToBytes(JSON.stringify(msg));
  const frame = new Uint8Array(4 + body.length);
  frame.set(MAGIC);
  frame.set(body, 4);
  session.send(3, frame);
}

/**
 * Make-before-break for a healthy TURN pair. Only one trial per device, negotiated
 * inside the existing authenticated reliable channel. Neither MQTT nor the room
 * sees a second join, and no trial packets reach the simulation.
 */
export class DirectPathUpgrade {
  private probe?: Probe;
  private readonly lastAttempt = new WeakMap<RtcPeerSession, number>();
  private readonly retiring = new Map<RtcPeerSession, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: Options) {}

  private allowed(session: RtcPeerSession) {
    return session.healthy && session.canUpgrade && this.options.trusted(session.peerId);
  }

  tick(sessions: Iterable<RtcPeerSession>, networkChanged = false): void {
    if (this.probe) {
      if (!this.allowed(this.probe.original)) this.cancel();
      else void this.probe.candidate.refreshPath();
      return;
    }
    const now = this.options.now();
    let selected: RtcPeerSession | undefined;
    let oldest = Infinity;
    for (const session of sessions) {
      if (!this.allowed(session)) continue;
      const id = session.peerId;
      const last = this.lastAttempt.get(session);
      if (last !== undefined && now - last < CHANGE_COOLDOWN_MS) continue;
      if (!networkChanged) {
        if (session.symmetricPair) continue;
        if (this.options.self < id) continue;
        // Stagger the first attempt across the room, even on simultaneous reconnect.
        const jitter = [...id].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) % 15_000, 0);
        if (now - (last ?? session.joinedAtMs) < RETRY_MS + jitter) continue;
      }
      // A busy room can spend longer probing a prefix than that prefix's cooldown.
      if ((last ?? -Infinity) < oldest) {
        selected = session;
        oldest = last ?? -Infinity;
      }
    }
    if (!selected) return;
    if (this.options.self < selected.peerId) {
      this.lastAttempt.set(selected, now);
      send(selected, { t: 'nudge', id: '' });
    } else this.begin(selected);
  }

  private begin(original: RtcPeerSession, start?: Message): void {
    const peerId = original.peerId;
    if (this.probe || !this.allowed(original)) return;
    const now = this.options.now();
    if (now - (this.lastAttempt.get(original) ?? -Infinity) < CHANGE_COOLDOWN_MS && !start) return;
    const generation = start?.generation ?? original.generation + 1;
    if (!Number.isSafeInteger(generation) || generation <= original.generation) return;
    this.lastAttempt.set(original, now);
    const id = start?.id ?? bytesToHex(getRandomBytes(8));
    const candidate = this.options.create(peerId, generation);
    this.probe = {
      id, original, candidate, timer: setTimeout(() => this.cancel(), PROBE_MS),
      pingSent: false, pingReceived: false, ack: false, accepted: false,
    };
    candidate.start();
    if (!start) {
      send(original, { id, t: 'start', generation });
      candidate.onPresence(false);
    }
  }

  signal(session: RtcPeerSession, signal: SignalBody): void {
    const p = this.probe;
    if (!p || p.candidate !== session || signal.t === 'presence' || signal.t === 'bye') return;
    send(p.original, { id: p.id, t: 'signal', signal });
  }

  inspect(session: RtcPeerSession): void {
    const p = this.probe;
    if (!p || p.candidate !== session || p.pingSent || !session.directReady) return;
    p.pingSent = true;
    send(session, { id: p.id, t: 'ping' });
  }

  consume(session: RtcPeerSession, bytes: Uint8Array): boolean {
    if (bytes.length < 4 || !MAGIC.every((v, i) => bytes[i] === v)) return false;
    if (bytes.length > 128 * 1024 || this.retiring.has(session)) return true;
    let msg: Message;
    try { msg = JSON.parse(bytesToUtf8(bytes.subarray(4))); } catch { return true; }
    if (!msg || typeof msg.id !== 'string' || msg.id.length > 32) return true;
    if (!this.probe) {
      if (msg.t === 'nudge' && this.options.self > session.peerId) this.begin(session);
      if (msg.t === 'start' && this.options.self < session.peerId && msg.id) this.begin(session, msg);
      return true;
    }
    const p = this.probe;
    if (p.id !== msg.id) return true;
    if (session === p.original && msg.t === 'signal' && msg.signal?.gen === p.candidate.generation) {
      p.candidate.receive(msg.signal);
    }
    if (session !== p.candidate) return true;
    // Both endpoints must see a successful round trip on the candidate before retiring TURN.
    if (msg.t === 'ping') {
      p.pingReceived = true;
      send(session, { id: p.id, t: 'pong' });
    }
    if (msg.t === 'pong' && p.pingSent) p.ack = true;
    if (msg.t === 'accept') p.accepted = true;
    if (!p.ack || !p.pingReceived || !session.directReady) return true;
    if (msg.t !== 'accept') send(session, { id: p.id, t: 'accept' });
    if (p.accepted && this.allowed(p.original)) {
      clearTimeout(p.timer);
      this.probe = undefined;
      // Drain already queued reliable frames before closing the former SCTP association.
      this.retiring.set(p.original, setTimeout(() => this.retire(p.original), 2_000));
      this.options.promote(p.original, p.candidate);
    }
    return true;
  }

  isDraining(session: RtcPeerSession): boolean { return this.retiring.has(session); }

  private retire(session: RtcPeerSession): void {
    clearTimeout(this.retiring.get(session));
    this.retiring.delete(session);
    session.close();
  }

  private cancel(): void {
    const p = this.probe;
    if (!p) return;
    clearTimeout(p.timer);
    this.probe = undefined;
    p.candidate.close();
  }

  closed(session: RtcPeerSession): void {
    if (session === this.probe?.candidate || session === this.probe?.original) this.cancel();
    if (this.retiring.has(session)) this.retire(session);
  }

  dispose(): void {
    this.cancel();
    for (const session of this.retiring.keys()) this.retire(session);
  }
}
