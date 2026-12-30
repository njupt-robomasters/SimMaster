import { describe, expect, it, vi } from 'vitest';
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
  it('deduplicates WebRTC public rooms strictly by roomId / roomCode and keeps lowest RTT & fresher metadata', () => {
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
        natSummary: { cone: 3 },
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
        source: 'webrtc-public',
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
        natSummary: { symmetric: 7, cone: 3, unknown: -1 },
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

    // Deduplicated shared room retains best RTT and fresher memberCount/rule
    const shared = merged.find((r) => r.roomId === 'room_shared_01');
    expect(shared).toBeDefined();
    expect(shared?.source).toBe('webrtc-public');
    expect(shared?.memberCount).toBe(4);
    expect(shared?.allowDirectControl).toBe(false);
    expect(shared?.rttMs).toBe(2);
    // A newer beacon must not inherit stale counts from another transport.
    expect(shared?.natSummary).toBeUndefined();
    expect(merged.find((r) => r.roomId === 'room_webrtc_only')?.natSummary).toEqual({ symmetric: 7, cone: 3 });
    const invalid = { ...entries[0], natSummary: { cone: 3, symmetric: 1 } };
    expect(mergeRoomDirectories([invalid], { nowMs: now })[0].natSummary).toBeUndefined();

    const fractional = { ...entries[0], natSummary: { cone: 0.25 } };
    expect(mergeRoomDirectories([fractional], { nowMs: now })[0].natSummary).toBeUndefined();

    // Stale room pruned
    expect(merged.some((r) => r.roomId === 'room_stale_expired')).toBe(false);
  });

  it('enforces allowDirectControl === false rule gate strictly from EngineCapabilities', () => {
    const webOnlyCaps: EngineCapabilities = {
      ...DEFAULT_WEB_CAPABILITIES,
      localEngineConnected: false,
      availableMcuBackends: [], canUseOpenOcd: false,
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
      availableMcuBackends: ['renode'], canUseOpenOcd: true,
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

  it('enforces allowJoin=false (preserving online members & cascading publicVisible off), supports explicit session takeover and reclaim, syncs/restores followHostRobotParams, and handles kick vs transient disconnect', async () => {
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
          const ep: PeerBusEndpoint = { selfId, roomId, receivers: new Map(), joinListeners: [], leaveListeners: [] };
          const list = roomsByTopic.get(roomId) ?? [];
          list.push(ep);
          roomsByTopic.set(roomId, list);
          return {
            makeAction: (ns: string) => {
              const send = async (data: unknown, target?: string | string[] | null) => {
                queueMicrotask(() => {
                  for (const other of roomsByTopic.get(roomId) ?? []) {
                    if (other.selfId === selfId) continue;
                    if (typeof target === 'string' && other.selfId !== target) continue;
                    other.receivers.get(ns)?.(data, selfId);
                  }
                });
                return [];
              };
              return [send, (cb: Receiver) => { ep.receivers.set(ns, cb); }, () => {}];
            },
            onPeerJoin: (cb: (peerId: string) => void) => {
              ep.joinListeners.push(cb);
              queueMicrotask(() => {
                for (const other of roomsByTopic.get(roomId) ?? []) {
                  if (other.selfId === selfId) continue;
                  cb(other.selfId);
                  for (const otherCb of other.joinListeners) otherCb(selfId);
                }
              });
            },
            onPeerLeave: (cb: (peerId: string) => void) => { ep.leaveListeners.push(cb); },
            getPeers: () => ({}),
            leave: async () => {
              roomsByTopic.set(roomId, (roomsByTopic.get(roomId) ?? []).filter((p) => p.selfId !== selfId));
            },
          } as unknown as import('trystero').Room;
        },
      };
    };

    const hostId = new IdentityService({ storage: new MemoryStorage() });
    await hostId.createIdentity('HostOne');
    const guestId = new IdentityService({ storage: new MemoryStorage() });
    await guestId.createIdentity('GuestOne');
    const lateId = new IdentityService({ storage: new MemoryStorage() });
    await lateId.createIdentity('LateComer');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostId, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-host'), hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestId, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-guest'), hostMigrationConfig: { enableTimers: false },
    });

    // Guest saves local robot params before joining
    guestMgr.updateRobotParameters({ directControlMoveSpeedMps: 3.1 });

    await hostMgr.hostRoom({
      roomName: 'Governance Room', arenaId: 'rmul2027_3v3', venueId: 'default_studio',
      roomCode: '515151', broadcastInLobby: false,
      rules: { followHostRobotParams: true },
      robotParameters: { directControlMoveSpeedMps: 4.8 },
    });
    await guestMgr.joinRoomByCode('515151');
    await new Promise((r) => setTimeout(r, 80));

    // followHostRobotParams=true syncs host params; toggling off restores guest's local params
    expect(guestMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBe(4.8);
    hostMgr.applyLobbyRules({ followHostRobotParams: false });
    await new Promise((r) => setTimeout(r, 40));
    expect(guestMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBe(3.1);

    // Mid-room arena update propagates to guest AND resets fairness rules to 7V7 online defaults (minimap = 1)
    hostMgr.applyLobbyRules({ minimapVisibility: 2, allowRobotUpright: true });
    await new Promise((r) => setTimeout(r, 40));
    hostMgr.updateArena('rmuc2027_7v7');
    await new Promise((r) => setTimeout(r, 40));
    expect(guestMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(guestMgr.getSnapshot().format).toBe('7V7');
    expect(guestMgr.getSnapshot().rules.minimapVisibility).toBe(1);
    expect(guestMgr.getSnapshot().rules.allowRobotUpright).toBe(false);

    // One verified membership follows the active session in either direction.
    const dupMgr = new UnifiedMultiplayerManager({
      identityService: guestId, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-dup'), hostMigrationConfig: { enableTimers: false },
    });
    await dupMgr.joinRoomByCode('515151');
    const assertTakeover = async (active: UnifiedMultiplayerManager, replaced: UnifiedMultiplayerManager, peer: string) => {
      await vi.waitFor(() => {
        expect(active.getSnapshot().status).toBe('connected');
        expect(replaced.getSnapshot()).toMatchObject({
          status: 'idle', lastError: 'MEMBERSHIP_ENDED_SESSION_REPLACED',
          connectionNotice: { reason: 'replaced', blocking: true },
        });
        const verified = hostMgr.getSnapshot().members.filter(m => m.isVerifiedIdentity && m.isOnline);
        expect(verified.map(m => m.peerId).sort()).toEqual(['peer-host', peer].sort());
      });
    };
    await assertTakeover(dupMgr, guestMgr, 'peer-dup');
    await guestMgr.retryRoomConnection();
    await assertTakeover(guestMgr, dupMgr, 'peer-guest');
    await dupMgr.dispose();

    // Toggling allowJoin=false cascades publicVisible=false, preserves online guest, and blocks new joiners
    const access = hostMgr.setRoomAccess({ allowJoin: false, publicVisible: true });
    expect(access).toEqual({ allowJoin: false, publicVisible: false });
    expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-guest')).toBe(true);

    const lateMgr = new UnifiedMultiplayerManager({
      identityService: lateId, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-late'), hostMigrationConfig: { enableTimers: false },
    });
    await lateMgr.joinRoomByCode('515151');
    await new Promise((r) => setTimeout(r, 60));
    expect(lateMgr.getSnapshot().status).toBe('error');
    expect(lateMgr.getSnapshot().lastError).toBe('JOIN_REJECTED_ROOM_LOCKED');
    await lateMgr.dispose();

    // Explicit kick sends MembershipEnded and cleanly exits the kicked guest (restoring local params)
    expect(hostMgr.kickPeer('peer-guest')).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(guestMgr.getSnapshot().status).toBe('idle');
    expect(guestMgr.getSnapshot().lastError).toBe('MEMBERSHIP_ENDED_KICKED');
    expect(guestMgr.getSnapshot().connectionNotice).toEqual({ reason: 'kicked', blocking: true });
    expect(guestMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBe(3.1);

    await guestMgr.dispose();
    await hostMgr.dispose();
  });
});
