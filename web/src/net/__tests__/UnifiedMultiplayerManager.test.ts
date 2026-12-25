import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  type EngineCapabilities,
  type RoomDirectoryEntry,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import {
  UnifiedMultiplayerManager,
  encodeRoomShareCode,
  evaluateSeatEligibility,
  mergeRoomDirectories,
  parseRoomShareCode,
} from '../UnifiedMultiplayerManager';
import { LocalEngineClient } from '../LocalEngineClient';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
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

describe('UnifiedMultiplayerManager helpers', () => {
  it('deduplicates WebRTC public + mDNS offline + LAN WS rooms strictly by roomId', () => {
    const now = 1_760_000_100_000;
    const entries: RoomDirectoryEntry[] = [
      {
        roomId: 'room_shared_01',
        roomCode: '482913',
        roomName: 'Campus 3V3 Scrim',
        hostName: 'HostA',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 3,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'webrtc-public',
        rttMs: 28,
        lastSeenMs: now - 1000,
      },
      {
        roomId: 'room_shared_01',
        roomCode: '482913',
        roomName: 'Campus 3V3 Scrim',
        hostName: 'HostA',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        format: '3V3',
        memberCount: 4,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: false,
        source: 'mdns-offline',
        lanAddress: '192.168.10.22',
        lanPort: 7777,
        rttMs: 2,
        lastSeenMs: now - 500,
      },
      {
        roomId: 'room_webrtc_only',
        roomCode: '991122',
        roomName: 'Public 7V7',
        hostName: 'HostB',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        format: '7V7',
        memberCount: 10,
        maxMembers: 14,
        hasPassword: true,
        allowDirectControl: true,
        source: 'webrtc-public',
        rttMs: 35,
        lastSeenMs: now - 2000,
      },
      {
        roomId: 'room_stale_expired',
        roomCode: '123456',
        roomName: 'Expired Room',
        hostName: 'OldHost',
        arenaId: 'lab_flat',
        venueId: 'none',
        format: 'LAB',
        memberCount: 1,
        maxMembers: 2,
        hasPassword: false,
        allowDirectControl: true,
        source: 'webrtc-public',
        lastSeenMs: now - 30_000,
      },
    ];

    const merged = mergeRoomDirectories(entries, { nowMs: now, staleMs: 15_000 });
    expect(merged).toHaveLength(2);

    // Deduplicated shared room retains LAN address, best RTT, fresher memberCount/rule, and local source priority
    const shared = merged.find((r) => r.roomId === 'room_shared_01');
    expect(shared).toBeDefined();
    expect(shared?.source).toBe('mdns-offline');
    expect(shared?.lanAddress).toBe('192.168.10.22');
    expect(shared?.lanPort).toBe(7777);
    expect(shared?.memberCount).toBe(4);
    expect(shared?.allowDirectControl).toBe(false);
    expect(shared?.rttMs).toBe(2);

    // Stale room pruned
    expect(merged.some((r) => r.roomId === 'room_stale_expired')).toBe(false);
  });

  it('enforces allowDirectControl === false rule gate strictly from EngineCapabilities', () => {
    const webOnlyCaps: EngineCapabilities = {
      ...DEFAULT_WEB_CAPABILITIES,
      localEngineConnected: false,
      canRunRenodeMcu: false,
    };

    const locked = evaluateSeatEligibility({ allowDirectControl: false }, webOnlyCaps);
    expect(locked.canJoinCombatSeat).toBe(false);
    expect(locked.forcedRole).toBe(1);
    expect(locked.lockReason).toBe('DIRECT_CONTROL_DISABLED');
    expect(locked.guidanceAction).toBe('connect-local-engine-or-download-desktop');
    expect(locked.guidanceMessage).toBeTruthy();

    const localMcuCaps: EngineCapabilities = {
      ...DEFAULT_WEB_CAPABILITIES,
      localEngineConnected: true,
      canRunRenodeMcu: true,
    };
    const allowedMcu = evaluateSeatEligibility({ allowDirectControl: false }, localMcuCaps);
    expect(allowedMcu.canJoinCombatSeat).toBe(true);
    expect(allowedMcu.forcedRole).toBe(0);
    expect(allowedMcu.lockReason).toBeNull();

    const allowedDirect = evaluateSeatEligibility({ allowDirectControl: true }, webOnlyCaps);
    expect(allowedDirect.canJoinCombatSeat).toBe(true);
    expect(allowedDirect.forcedRole).toBe(0);
  });

  it('encodes and parses 1-click room share codes with optional custom relay hints', () => {
    const plainCode = encodeRoomShareCode('482913');
    expect(plainCode).toBe('SMROOM-482913');
    expect(parseRoomShareCode(plainCode)?.roomCode).toBe('482913');
    expect(parseRoomShareCode('482913')?.rawShareCode).toBe('SMROOM-482913');

    const withRelays = encodeRoomShareCode('739104', {
      mqtt: ['wss://relay.team-rm.cn:8084/mqtt'],
      nostr: ['wss://nostr.team-rm.cn'],
    });
    expect(withRelays.startsWith('SMROOM-739104-')).toBe(true);

    const parsed = parseRoomShareCode(withRelays);
    expect(parsed).not.toBeNull();
    expect(parsed?.roomCode).toBe('739104');
    expect(parsed?.customMqttRelays).toEqual(['wss://relay.team-rm.cn:8084/mqtt']);
    expect(parsed?.customNostrRelays).toEqual(['wss://nostr.team-rm.cn']);

    expect(parseRoomShareCode('SMROOM-12')).toBeNull();
    expect(parseRoomShareCode('INVALID')).toBeNull();
  });

  it('requires lazy identity creation before hosting/joining multiplayer rooms', async () => {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    const engine = new LocalEngineClient();
    const manager = new UnifiedMultiplayerManager({
      identityService: identity,
      localEngineClient: engine,
    });

    expect(manager.getActiveIdentity()).toBeNull();
    await expect(
      manager.hostRoom({
        roomName: 'Test Room',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
      })
    ).rejects.toThrow('PLAYER_IDENTITY_REQUIRED');

    const eligibility = manager.applyLobbyRules({ allowDirectControl: false });
    expect(eligibility.canJoinCombatSeat).toBe(false);
    expect(eligibility.forcedRole).toBe(1);

    await manager.dispose();
  });

  it('completes end-to-end Host <-> Client 0.13.0 Hello + cryptographic challenge verification over 4-channel WebRTC', async () => {
    // In-memory bus simulating two peers joining the same Trystero room topic
    type Receiver = (data: unknown, peerId: string) => void;
    interface PeerBusEndpoint {
      selfId: string;
      roomId: string;
      receivers: Map<string, Receiver>;
      joinListeners: Array<(peerId: string) => void>;
      leaveListeners: Array<(peerId: string) => void>;
    }
    const roomsByTopic = new Map<string, PeerBusEndpoint[]>();

    const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
      if (kind !== 'mqtt') return null;
      return {
        kind,
        selfId,
        joinRoom: (_cfg: unknown, roomId: string) => {
          const ep: PeerBusEndpoint = {
            selfId,
            roomId,
            receivers: new Map(),
            joinListeners: [],
            leaveListeners: [],
          };
          const list = roomsByTopic.get(roomId) ?? [];
          list.push(ep);
          roomsByTopic.set(roomId, list);

          return {
            makeAction: (ns: string) => {
              const send = async (data: unknown, target?: string | string[] | null) => {
                queueMicrotask(() => {
                  const peers = roomsByTopic.get(roomId) ?? [];
                  for (const other of peers) {
                    if (other.selfId === selfId) continue;
                    if (typeof target === 'string' && other.selfId !== target) continue;
                    other.receivers.get(ns)?.(data, selfId);
                  }
                });
                return [];
              };
              const receive = (cb: Receiver) => {
                ep.receivers.set(ns, cb);
              };
              return [send, receive, () => {}];
            },
            onPeerJoin: (cb: (peerId: string) => void) => {
              ep.joinListeners.push(cb);
              // Notify existing peers in both directions on next microtask
              queueMicrotask(() => {
                const peers = roomsByTopic.get(roomId) ?? [];
                for (const other of peers) {
                  if (other.selfId === selfId) continue;
                  cb(other.selfId);
                  for (const otherCb of other.joinListeners) {
                    otherCb(selfId);
                  }
                }
              });
            },
            onPeerLeave: (cb: (peerId: string) => void) => {
              ep.leaveListeners.push(cb);
            },
            getPeers: () => ({}),
            leave: async () => {
              const peers = roomsByTopic.get(roomId) ?? [];
              roomsByTopic.set(
                roomId,
                peers.filter((p) => p.selfId !== selfId)
              );
            },
          } as unknown as import('trystero').Room;
        },
      };
    };

    const hostIdentity = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdentity.createIdentity('HostCommander');
    const clientIdentity = new IdentityService({ storage: new MemoryStorage() });
    const clientId = await clientIdentity.createIdentity('ClientInfantry');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdentity,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-host'),
    });
    const clientMgr = new UnifiedMultiplayerManager({
      identityService: clientIdentity,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-client'),
    });

    await hostMgr.hostRoom({
      roomName: 'Auth Verified Match',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '654321',
      broadcastInLobby: false,
    });

    await clientMgr.joinRoomByCode('SMROOM-654321');

    // Wait for async WebCrypto sign + verify round-trip
    await new Promise((r) => setTimeout(r, 80));

    const hostSnap = hostMgr.getSnapshot();
    const verifiedPeer = hostSnap.members.find((m) => m.peerId === 'peer-client');
    expect(hostSnap.members.find((m) => m.isOwner)?.publicPlayerId).toBe(hostId.publicPlayerId);
    expect(verifiedPeer).toBeDefined();
    expect(verifiedPeer?.isVerifiedIdentity).toBe(true);
    expect(verifiedPeer?.publicPlayerId).toBe(clientId.publicPlayerId);
    expect(verifiedPeer?.displayName).toBe('ClientInfantry');

    await clientMgr.dispose();
    await hostMgr.dispose();
  });
});
