import type { DataChannelIndex, RoomDirectoryEntry } from '@/contracts';
import type { StorageLike } from '@/identity/IdentityService';
import type { IRoomTransport, PeerLink, PendingPeer } from '../IRoomTransport';
import type { NetworkProvider } from '../multiplayer/roomShareAndDirectory';

export class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}

interface Packet {
  from: string;
  to: string;
  ch: DataChannelIndex;
  bytes: Uint8Array;
}

type Options = Parameters<NetworkProvider['room']>[0];
type Listener = (entries: RoomDirectoryEntry[]) => void;

let queued = 0;
function post(task: () => void) {
  queued++;
  queueMicrotask(() => {
    try { task(); } finally { queued--; }
  });
}

/** Drain cascaded transport callbacks without advancing the simulated clock. */
export async function flushBus() {
  do { await Promise.resolve(); } while (queued);
}

/** A deterministic star transport. It forwards bytes only. All authority and JOIN decisions live in the manager. */
export function createRoomBus() {
  const sessions = new Set<Endpoint>();
  const sentWire: Packet[] = [];
  const links = new Map<string, Omit<PeerLink, 'open'>>();
  const listeners = new Set<Listener>();
  const entries = new Map<symbol, RoomDirectoryEntry>();

  function directory() {
    const key = Symbol();
    let listener: Listener | undefined;
    const notify = () => listeners.forEach(callback => callback([...entries.values()]));
    return {
      startDiscovery(callback: Listener) {
        if (listener) listeners.delete(listener);
        listeners.add(listener = callback);
        callback([...entries.values()]);
      },
      refreshNow() { listener?.([...entries.values()]); },
      publishRoom(entry: RoomDirectoryEntry | null) {
        if (entry) entries.set(key, entry);
        else if (!entries.delete(key)) return;
        notify();
      },
      stop() {
        if (listener) listeners.delete(listener);
        listener = undefined;
        this.publishRoom(null);
      },
    };
  }

  class Endpoint implements IRoomTransport {
    readonly selfId: string;
    readonly peers = new Map<string, Endpoint>();
    host?: { epoch: number; ownerUid: string };
    private epoch = 0;
    online = true;
    muted = false;
    constructor(readonly opt: Options) {
      this.selfId = opt.selfId;
      sessions.add(this);
      post(() => { if (sessions.has(this)) this.ready(); });
    }

    ready() {
      this.opt.events.onReady(this.online);
      if (!this.online) return;
      if (this.host) this.announceHost(this.host.epoch, this.host.ownerUid);
      else if (!this.peers.size) this.queryHost();
    }

    announceHost(epoch: number, ownerUid: string) {
      if (this.host?.epoch !== epoch) this.dropPeers();
      this.host = { epoch, ownerUid };
      for (const other of sessions) other.discover(this);
    }

    queryHost() {
      for (const other of sessions) this.discover(other);
    }

    retrySignal() { this.ready(); }
    retryHost() { this.dropPeers(); }

    private discover(other: Endpoint) {
      if (!other.host || other === this || this.opt.roomCode !== other.opt.roomCode) return;
      post(() => {
        if (!this.online || !other.online || !other.host || !sessions.has(this) || !sessions.has(other)) return;
        const { epoch, ownerUid } = other.host;
        if (this.host && this.host.epoch > epoch) return this.announceHost(this.host.epoch, this.host.ownerUid);
        if (!this.opt.events.onHost(other.selfId, other.opt.sid, epoch, ownerUid)) return;
        if (!this.host && this.epoch === epoch && this.peers.get(other.selfId) === other) return;
        this.epoch = epoch;
        this.host = undefined;
        this.dropPeers();
        this.peers.set(other.selfId, other);
        this.opt.events.onOpen(other.selfId, other.opt.sid);
      });
    }

    getPeerLink(uid: string): PeerLink {
      if (!this.peers.has(uid)) return { open: false, path: 'connecting', rttMs: -1 };
      return { open: true, ...(links.get(this.selfId + '/' + uid) ?? { path: 'lan', rttMs: 2 }) };
    }

    private deliver(to: Endpoint, ch: DataChannelIndex, bytes: Uint8Array, pending?: PendingPeer) {
      const data = bytes.slice();
      sentWire.push({ from: this.selfId, to: to.selfId, ch, bytes: data });
      if (this.muted || to.muted) return;
      // Enqueue before disconnecting. The remote channel drains already sent control messages first.
      post(() => {
        if (sessions.has(to)) to.opt.events.onMessage(this.selfId, this.opt.sid, ch, data, pending);
      });
    }

    send(uid: string, ch: DataChannelIndex, bytes: Uint8Array) {
      const peer = this.peers.get(uid);
      if (!peer) return false;
      if (peer.peers.get(this.selfId) === this) {
        this.deliver(peer, ch, bytes);
      } else if (ch === 3 && !this.host && peer.host) {
        this.deliver(peer, ch, bytes, {
          accept: () => {
            if (!sessions.has(this) || this.peers.get(uid) !== peer || !peer.host) return false;
            peer.disconnectPeer(this.selfId);
            peer.peers.set(this.selfId, this);
            return true;
          },
          reject: reply => {
            peer.deliver(this, 3, reply);
            this.remoteClosed(peer);
          },
        });
      } else return false;
      return true;
    }

    private remoteClosed(source: Endpoint) {
      if (this.muted || source.muted) return;
      post(() => {
        if (this.peers.get(source.selfId) !== source) return;
        this.peers.delete(source.selfId);
        this.opt.events.onClose(source.selfId, source.opt.sid, true);
      });
    }

    disconnectPeer(uid: string) {
      const other = this.peers.get(uid);
      this.peers.delete(uid);
      other?.remoteClosed(this);
    }

    private dropPeers() {
      for (const uid of this.peers.keys()) this.disconnectPeer(uid);
    }

    close() {
      sessions.delete(this);
      this.dropPeers();
    }
  }

  const find = (uid: string) => [...sessions].filter(endpoint => endpoint.selfId === uid);
  return {
    directory, room: (options: Options) => new Endpoint(options), prefetch() {},
    sentWire,
    endpoint(uid: string) { return find(uid)[0]; },
    failLink(uid: string, host: string) {
      const guest = find(uid)[0];
      const peer = guest.peers.get(host)!;
      guest.peers.delete(host);
      peer.peers.delete(uid);
      guest.opt.events.onClose(host, peer.opt.sid, false);
    },
    setLink(from: string, to: string, path: PeerLink['path'], rttMs: number) {
      links.set(from + '/' + to, { path, rttMs });
    },
    setOnline(uid: string, online: boolean) {
      for (const peer of find(uid)) {
        peer.online = online;
        peer.ready();
      }
    },
    silence(uid: string, muted: boolean) {
      for (const peer of find(uid)) peer.muted = muted;
      this.setOnline(uid, !muted);
    },
    announce() {
      for (const peer of sessions) if (peer.host) peer.announceHost(peer.host.epoch, peer.host.ownerUid);
    },
    foreignHost(uid: string, version: string) {
      for (const peer of find(uid)) peer.opt.events.onVersion(version);
    },
    inject(from: string, to: string, ch: DataChannelIndex, bytes: Uint8Array) {
      for (const peer of find(to)) {
        const sid = peer.peers.get(from)?.opt.sid ?? '';
        peer.opt.events.onMessage(from, sid, ch, bytes);
      }
    },
  };
}
