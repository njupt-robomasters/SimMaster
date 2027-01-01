import type { DataChannelIndex } from '@/contracts';
import { offlineLogger } from '@/logging';
import { DumbMqttBus, messageId, readUnique } from './DumbMqttBus';
import type { IRoomTransport, PeerLink, RoomTransportOptions } from './IRoomTransport';
import { APP_VERSION, VERSION_TOPIC } from './ProtoCodec';
import { CONNECT_TIMEOUT_MS, HOST_LOST_MS } from './netConstants';
import { samplePeerLink, connectionSummary } from './rtcDiagnostics';
import { turnCredentialResolver } from './TurnCredentialResolver';

type Host = { epoch: number; ownerUid: string };
type Signal = { t: 'who' } | ({ t: 'host' } & Host) | ({ to: string; epoch: number } & (
  { t: 'offer' | 'answer'; sdp: string } | { t: 'ice'; candidates: RTCIceCandidateInit[] }
));
type Message = Signal & { id: string; from: string; sid: string };
type Target = { from: string; sid: string; epoch: number };
type Timer = ReturnType<typeof setInterval>;
interface Peer {
  uid: string; sid: string; epoch: number;
  pc: RTCPeerConnection;
  dc: RTCDataChannel[];
  gathered: RTCIceCandidateInit[];
  remoteCands: RTCIceCandidateInit[];
  link: Omit<PeerLink, 'open'>;
  startedAt: number;
  selected?: string;
  offer?: string; answer?: string;
  checking?: boolean;
  retry?: Timer; expiry?: Timer;
}

async function sampleLink(p: Peer) {
  const info = await samplePeerLink(p.pc);
  if (!info) return;
  p.link.rttMs = info.rttMs;
  const types = info.localCandidateType + '/' + info.remoteCandidateType;
  if (types !== p.selected || info.path !== p.link.path) {
    p.selected = types;
    offlineLogger.info('NET', 'PC path ' + info.path, {
      epoch: p.epoch, rttMs: Math.round(info.rttMs), local: info.local, remote: info.remote,
      localCandidateType: info.localCandidateType, remoteCandidateType: info.remoteCandidateType,
    });
  }
  p.link.path = info.path;
}

function write(dc: RTCDataChannel | undefined, bytes: Uint8Array): boolean {
  if (dc?.readyState !== 'open' || (dc.maxRetransmits === 0 && dc.bufferedAmount > 16 * 1024)) return false;
  try { dc.send(bytes as Uint8Array<ArrayBuffer>); return true; }
  catch { return false; } // The queue may close or fill between sampling and enqueueing.
}

export class WebRtcMqttTransport implements IRoomTransport {
  get selfId(): string { return this.options.selfId; }
  private readonly bus: DumbMqttBus;
  private readonly peers = new Set<Peer>();
  private readonly waiting = new Map<string, Target>();
  private readonly active = new Map<string, Peer>();
  private readonly early = new Map<string, RTCIceCandidateInit[]>();
  private readonly seen = new Set<string>();
  private readonly pulse: Timer;
  private readonly stats: Timer;
  private serving?: Host;
  private lastForeignReply = -Infinity;
  private wasOffline = false;

  constructor(private readonly options: RoomTransportOptions) {
    this.bus = new DumbMqttBus(options.urls, ['simmaster/v1/room/+/' + options.roomCode], this.receive, (ready, silent) => {
      const recovered = ready && this.wasOffline;
      this.wasOffline = !ready;
      this.options.events.onReady(ready, silent);
      if (ready) { this.discover(); if (recovered) this.probeDirect(); }
    });
    globalThis.addEventListener?.('online', this.probeDirect);
    (globalThis.navigator as { connection?: EventTarget } | undefined)?.connection?.addEventListener?.('change', this.probeDirect);
    this.pulse = setInterval(this.discover, HOST_LOST_MS);
    this.stats = setInterval(() => this.active.forEach(sampleLink), HOST_LOST_MS / 3);
  }
  send(uid: string, ch: DataChannelIndex, bytes: Uint8Array): boolean { return write(this.active.get(uid)?.dc[ch], bytes); }
  disconnectPeer(uid: string): void { const p = this.active.get(uid); if (p) this.drop(p, undefined, 'removed'); }
  getPeerLink(uid: string): PeerLink {
    const p = this.active.get(uid);
    return p ? { ...p.link, open: p.dc[3].readyState === 'open' } : { open: false, path: 'connecting', rttMs: -1 };
  }
  announceHost(epoch: number, ownerUid: string): void {
    if (this.serving?.epoch !== epoch) this.reset('promote');
    this.serving = { epoch, ownerUid };
    this.discover();
  }
  queryHost(): void { this.publish({ t: 'who' }); }
  retrySignal(): void { this.bus.retry(); }
  retryHost(): void { this.reset('retry'); void turnCredentialResolver.prefetch(); }
  close(): void {
    clearInterval(this.pulse); clearInterval(this.stats);
    globalThis.removeEventListener?.('online', this.probeDirect);
    (globalThis.navigator as { connection?: EventTarget } | undefined)?.connection?.removeEventListener?.('change', this.probeDirect);
    this.bus.close(); this.reset('shutdown');
  }
  private readonly probeDirect = () => {
    if (this.serving || this.wasOffline || this.peers.size !== 1 || this.waiting.size) return;
    const [cur] = this.active.values();
    if (cur?.link.path === 'relay' && cur.dc[3].readyState === 'open') void this.connect({ from: cur.uid, sid: cur.sid, epoch: cur.epoch });
  };

  private readonly discover = () => {
    if (this.serving) this.publish({ t: 'host', ...this.serving });
    else if (!this.peers.size && !this.waiting.size) this.queryHost();
  };

  private reset(reason: 'promote' | 'retry' | 'shutdown' | 'follow'): void {
    this.serving = undefined;
    this.waiting.clear();
    for (const p of this.peers) this.drop(p, undefined, reason);
    this.early.clear();
  }

  private publish(signal: Signal, targetSid?: string): void {
    // Two tabs can have the same UID during admission. Address one session without adding a wire field.
    const id = (targetSid ? targetSid + '/' : '') + messageId();
    this.bus.publish(`simmaster/v1/room/${VERSION_TOPIC}/${this.options.roomCode}`,
      JSON.stringify({ id, from: this.selfId, sid: this.options.sid, ...signal }));
  }

  private readonly receive = (topic: string, bytes: Uint8Array) => {
    const path = topic.match(/^simmaster\/v1\/room\/((?:[\w.+-]|%2[Bb])+)\/(\d{6})$/);
    if (!path || path[2] !== this.options.roomCode) return;
    path[1] = decodeURIComponent(path[1]);
    if (path[1] !== APP_VERSION) {
      if (!this.serving && !this.peers.size && !this.waiting.size) this.options.events.onVersion(path[1]);
      if (this.serving && performance.now() - this.lastForeignReply >= HOST_LOST_MS / 6) {
        this.lastForeignReply = performance.now();
        this.discover();
      }
      return;
    }
    const m = readUnique<Message>(bytes, this.seen);
    if (!m || !m.sid || typeof m.sid !== 'string' || m.sid === this.options.sid || typeof m.from !== 'string') return;
    if (m.t === 'who') return this.serving ? this.discover() : undefined;
    if (!Number.isSafeInteger(m.epoch) || m.epoch < 0) return;
    const p = [...this.peers].reverse().find(x => x.sid === m.sid && x.uid === m.from && x.epoch === m.epoch);
    const target = this.waiting.get(m.sid);
    const waiting = target?.epoch === m.epoch && target.from === m.from;
    if (m.t === 'host') {
      if (this.serving && m.epoch < this.serving.epoch) return this.discover();
      if (typeof m.ownerUid !== 'string' || !this.options.events.onHost(m.from, m.sid, m.epoch, m.ownerUid)) return;
      if (!this.serving && (p || waiting)) return;
      this.reset('follow');
      return void this.connect(m);
    }
    if (m.to !== this.selfId || !m.id.startsWith(this.options.sid + '/')) return;
    if (m.t === 'ice' && Array.isArray(m.candidates)) {
      if (!waiting && p?.pc.remoteDescription) this.addIce(p, m.candidates);
      else if (waiting || p || this.serving?.epoch === m.epoch) {
        if (this.early.size >= 256) this.early.delete(this.early.keys().next().value!);
        this.early.set(m.sid, [...(this.early.get(m.sid) ?? []), ...m.candidates].slice(-128));
      }
    } else if (m.t === 'offer' && this.serving?.epoch === m.epoch && typeof m.sdp === 'string') {
      if (p?.offer === m.sdp) {
        if (p.answer) this.resend(p, 'answer', p.answer);
      } else {
        if (p && this.active.get(p.uid) !== p) this.drop(p, undefined, 'new-offer');
        void this.connect(m, m.sdp);
      }
    } else if (m.t === 'answer' && !this.serving && p && !p.answer && typeof m.sdp === 'string') {
      clearInterval(p.retry);
      p.answer = m.sdp;
      void this.remote(p, 'answer', m.sdp).catch(() => this.drop(p, false, 'answer'));
    }
  };

  private addIce(p: Peer, candidates: RTCIceCandidateInit[]): void {
    for (const c of candidates) {
      if (typeof c?.candidate === 'string') {
        if (p.remoteCands.length < 128) p.remoteCands.push(c);
        void p.pc.addIceCandidate(c).catch(() => {}); // stale ICE generation
      }
    }
  }

  private async remote(p: Peer, type: 'offer' | 'answer', sdp: string) {
    await p.pc.setRemoteDescription({ type, sdp });
    if (!this.peers.has(p)) return;
    this.addIce(p, this.early.get(p.sid) ?? []);
    this.early.delete(p.sid);
  }

  private async connect(target: Target, offer?: string): Promise<void> {
    const { from: uid, sid, epoch } = target;
    // A reset, role change or newer offer invalidates this attempt while TURN is pending.
    this.waiting.set(sid, target);
    await turnCredentialResolver.prefetch();
    if (this.waiting.get(sid) !== target) return;
    this.waiting.delete(sid);
    const iceServers = turnCredentialResolver.iceServers();
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'all' });
    const p: Peer = { uid, sid, epoch, pc, offer, dc: [], gathered: [], remoteCands: [], link: { path: 'connecting', rttMs: -1 }, startedAt: performance.now() };
    this.peers.add(p);
    offlineLogger.info('NET', 'PC start', { epoch, role: offer ? 'answerer' : 'offerer', turn: iceServers.some(server => !!server.username) });
    p.expiry = setTimeout(() => { this.drop(p, undefined, 'timeout'); this.discover(); }, CONNECT_TIMEOUT_MS);
    pc.onicecandidate = ({ candidate }) => {
      if (!this.peers.has(p)) return;
      const candidates = candidate ? [candidate.toJSON()] : p.gathered;
      if (candidate) p.gathered.push(...candidates);
      if (candidates.length) this.publish({ t: 'ice', candidates, to: uid, epoch }, sid);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.drop(p, false, pc.connectionState);
    };
    let opened = 0;
    for (const ch of [0, 1, 2, 3] as const) {
      const dc = pc.createDataChannel('ch' + ch, {
        negotiated: true, id: ch, ordered: ch === 3, maxRetransmits: ch < 2 ? 0 : undefined,
      });
      p.dc.push(dc);
      dc.binaryType = 'arraybuffer';
      if (ch === 3) dc.onclose = () => {
        const broken = (s?: string) => s === 'failed' || s === 'disconnected' || s === 'closed';
        this.drop(p, !broken(pc.connectionState) && !broken(pc.iceConnectionState), 'control-closed');
      };
      dc.onopen = () => {
        if (++opened !== 4 || this.serving) return;
        const previous = this.active.get(uid);
        if (!this.activate(p, false)) return;
        this.options.events.onOpen(uid, sid);
        if (previous && previous !== p) this.drop(previous, undefined, 'replaced');
      };
      dc.onmessage = ({ data }) => {
        if (!this.peers.has(p)) return;
        const bytes = new Uint8Array(data);
        if (this.active.get(uid) === p) this.options.events.onMessage(uid, sid, ch, bytes);
        else if (this.serving && ch === 3 && !p.checking) {
          p.checking = true;
          this.options.events.onMessage(uid, sid, ch, bytes, {
            accept: () => this.activate(p),
            reject: reason => { write(dc, reason); this.drop(p, undefined, 'rejected'); },
          });
        }
      };
    }
    void this.negotiate(p).catch(() => this.drop(p, false, 'negotiate'));
  }

  private resend(p: Peer, t: 'offer' | 'answer', sdp: string): void {
    this.publish({ t, sdp, epoch: p.epoch, to: p.uid }, p.sid);
    if (p.gathered.length) this.publish({ t: 'ice', candidates: p.gathered, epoch: p.epoch, to: p.uid }, p.sid);
  }

  private async negotiate(p: Peer): Promise<void> {
    if (p.offer !== undefined) await this.remote(p, 'offer', p.offer);
    if (!this.peers.has(p)) return;
    await p.pc.setLocalDescription();
    if (!this.peers.has(p)) return;
    const { type, sdp } = p.pc.localDescription!;
    if (type === 'offer') { p.offer = sdp; p.retry = setInterval(() => this.resend(p, 'offer', sdp), HOST_LOST_MS); }
    else {
      p.answer = sdp;
      // Re-deliver late-gathered relay candidates over QoS-0 MQTT until the data channel opens.
      p.retry = setInterval(() => { if (p.gathered.length) this.publish({ t: 'ice', candidates: p.gathered, epoch: p.epoch, to: p.uid }, p.sid); }, HOST_LOST_MS);
    }
    this.publish({ t: type as 'offer' | 'answer', sdp, epoch: p.epoch, to: p.uid }, p.sid);
  }

  private activate(p: Peer, replace = true): boolean {
    if (!this.peers.has(p) || this.active.get(p.uid) === p || p.dc[3].readyState !== 'open') return false;
    if (replace) this.disconnectPeer(p.uid);
    clearInterval(p.retry);
    clearTimeout(p.expiry);
    this.active.set(p.uid, p);
    offlineLogger.info('NET', 'PC open', connectionSummary(p));
    void sampleLink(p);
    return true;
  }

  private drop(p: Peer, graceful: boolean | undefined, reason: string): void {
    if (!this.peers.delete(p)) return;
    const active = this.active.get(p.uid) === p;
    const diag = { ...connectionSummary(p), reason, ice: p.pc.iceConnectionState, conn: p.pc.connectionState,
      ...(active ? { path: p.link.path } : { sig: p.pc.signalingState, hasAnswer: !!p.answer }) };
    if (graceful === false || reason === 'timeout') offlineLogger.warn('NET', reason === 'timeout' ? 'PC timeout' : 'PC failed', diag);
    else offlineLogger.info('NET', 'PC closed', diag);
    clearInterval(p.retry); clearTimeout(p.expiry);
    if (!this.waiting.has(p.sid)) this.early.delete(p.sid);
    p.pc.onicecandidate = p.pc.onconnectionstatechange = null;
    for (const dc of p.dc) dc.onmessage = dc.onopen = dc.onclose = null;
    const open = p.dc.filter(dc => dc.readyState === 'open');
    if (open.length && graceful !== false && p.pc.connectionState !== 'closed') {
      // Drain END/REJECT and reset each SCTP stream before shutting down DTLS.
      const timer = setTimeout(() => p.pc.close(), HOST_LOST_MS);
      let remaining = open.length;
      for (const dc of open) { dc.onclose = () => { if (!--remaining) { clearTimeout(timer); p.pc.close(); } }; dc.close(); }
    } else p.pc.close();
    if (active) this.active.delete(p.uid);
    if (graceful !== undefined && (active || (!this.serving && !this.active.has(p.uid)))) {
      this.options.events.onClose(p.uid, p.sid, active && graceful);
    }
  }
}
