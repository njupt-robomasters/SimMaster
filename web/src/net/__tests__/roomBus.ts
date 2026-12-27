import type { StorageLike } from '@/identity/IdentityService';
import { PUBLIC_LOBBY_ROOM_ID } from '../WebRtcRoomTransport';

export class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

type BusReceiver = (data: unknown, peerId: string) => void;
interface MeshBusEndpoint {
  selfId: string;
  receivers: Map<string, BusReceiver>;
  joinListeners: Array<(peerId: string) => void>;
  leaveListeners: Array<(peerId: string) => void>;
}

interface SentWireRecord {
  from: string;
  to: string;
  ns: string;
  targetArg: string | string[] | null | undefined;
  bytes: Uint8Array;
}

export function createFullMeshWebRtcBus() {
  const endpoints = new Map<string, MeshBusEndpoint>();
  // Lobby discovery and room traffic have separate subscriptions, even for the
  // same peer. A public beacon must never displace an in-flight room handshake.
  const lobby = new Map<string, MeshBusEndpoint>();
  const sentWire: SentWireRecord[] = [];

  const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
    if (kind !== 'mqtt') return null;
    return {
      kind,
      selfId,
      joinRoom: (_config: unknown, roomId: string) => {
        const peers = roomId === PUBLIC_LOBBY_ROOM_ID ? lobby : endpoints;
        const ep: MeshBusEndpoint = {
          selfId,
          receivers: new Map(),
          joinListeners: [],
          leaveListeners: [],
        };
        peers.set(selfId, ep);
        return {
          makeAction: (ns: string) => {
            const send = async (data: unknown, target?: string | string[] | null) => {
              const bytes =
                data instanceof Uint8Array
                  ? new Uint8Array(data)
                  : data instanceof ArrayBuffer
                    ? new Uint8Array(data.slice(0))
                    : new Uint8Array(0);
              queueMicrotask(() => {
                for (const [id, other] of peers.entries()) {
                  if (id === selfId) continue;
                  if (typeof target === 'string' && id !== target) continue;
                  sentWire.push({ from: selfId, to: id, ns, targetArg: target, bytes });
                  other.receivers.get(ns)?.(bytes, selfId);
                }
              });
              return [];
            };
            const receive = (cb: BusReceiver) => {
              ep.receivers.set(ns, cb);
            };
            return [send, receive, () => {}];
          },
          onPeerJoin: (cb: (peerId: string) => void) => {
            ep.joinListeners.push(cb);
            queueMicrotask(() => {
              for (const [id, other] of peers.entries()) {
                if (id === selfId) continue;
                cb(id);
                for (const otherCb of other.joinListeners) otherCb(selfId);
              }
            });
          },
          onPeerLeave: (cb: (peerId: string) => void) => {
            ep.leaveListeners.push(cb);
          },
          getPeers: () => ({}),
          leave: async () => {
            peers.delete(selfId);
            for (const other of peers.values()) {
              for (const cb of other.leaveListeners) cb(selfId);
            }
          },
        } as unknown as import('trystero').Room;
      },
    };
  };

  return { endpoints, sentWire, makeLoader };
}
