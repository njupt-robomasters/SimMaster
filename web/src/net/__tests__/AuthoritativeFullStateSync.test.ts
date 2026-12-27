// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  DEFAULT_WEB_CAPABILITIES,
  MatchStage,
  createDefaultMatchFormations,
  get3v3FormationSlotPose,
  getFormationSlotPose,
  type DataChannelIndex,
  type RoomDirectoryEntry,
  type RoomMemberView,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import type { NatReport, NatType } from '@/contracts/NatTypes';
import { utf8ToBytes } from '@/identity/cryptoPrimitives';
import {
  APP_VERSION,
  AmmoType,
  FieldDevice,
  FieldOperation,
  HitTargetType,
  PlayerActionType,
  encodeEnvelope,
  type MatchTickMsg,
} from '../ProtoCodec';
import {
  type BroadcastChannelConstructorLike,
  type BroadcastChannelLike,
} from '../BroadcastChannelRoomTransport';
import {
  WebRtcLobbyDirectory,
  type MqttLobbyWebSocketConstructorLike,
  type MqttLobbyWebSocketLike,
} from '../WebRtcRoomTransport';
import { LocalEngineClient } from '../LocalEngineClient';
import { TurnCredentialResolver } from '../TurnCredentialResolver';
import {
  DEFAULT_HOST_TIMEOUT_MS,
  HostMigrationController,
  encodeMigrationFrame,
  tryDecodeMigrationFrame,
  type AuthoritativeRoomCheckpoint,
  type MigrationControlMessage,
} from '../HostMigrationController';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { joinElectionWitness } from './roomRecoveryFixture';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { arenaIdToWireMapId, wireMapIdToArenaId } from '../sync/ArenaMapCodec';
import { AuthoritativeRoomStore } from '../sync/AuthoritativeRoomStore';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { vec3, yawFromQuat } from '@/sim/math3d';
import { useAppStore } from '@/store';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

function createMockBroadcastChannelHub(): BroadcastChannelConstructorLike {
  const channelsByName = new Map<string, Set<MockBc>>();

  class MockBc implements BroadcastChannelLike {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    private closed = false;

    constructor(name: string) {
      this.name = name;
      let set = channelsByName.get(name);
      if (!set) {
        set = new Set();
        channelsByName.set(name, set);
      }
      set.add(this);
    }

    postMessage(message: unknown): void {
      if (this.closed) return;
      const peers = Array.from(channelsByName.get(this.name) ?? []);
      queueMicrotask(() => {
        for (const peer of peers) {
          if (peer === this || peer.closed) continue;
          peer.onmessage?.({ data: message });
        }
      });
    }

    close(): void {
      this.closed = true;
      channelsByName.get(this.name)?.delete(this);
    }
  }

  return MockBc;
}

type BusReceiver = (data: unknown, peerId: string) => void;
interface BusEndpoint {
  selfId: string;
  receivers: Map<string, BusReceiver>;
  joinListeners: Array<(peerId: string) => void>;
  leaveListeners: Array<(peerId: string) => void>;
}

function createControllableWebRtcBus() {
  const endpoints = new Map<string, BusEndpoint>();
  const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
    if (kind !== 'mqtt') return null;
    return {
      kind,
      selfId,
      joinRoom: () => {
        const ep: BusEndpoint = {
          selfId,
          receivers: new Map(),
          joinListeners: [],
          leaveListeners: [],
        };
        endpoints.set(selfId, ep);
        return {
          makeAction: (ns: string) => {
            const send = async (data: unknown, target?: string | string[] | null) => {
              queueMicrotask(() => {
                for (const [id, other] of endpoints.entries()) {
                  if (id === selfId) continue;
                  if (typeof target === 'string' && id !== target) continue;
                  other.receivers.get(ns)?.(data, selfId);
                }
              });
              return [];
            };
            return [send, (cb: BusReceiver) => { ep.receivers.set(ns, cb); }, () => {}];
          },
          onPeerJoin: (cb: (peerId: string) => void) => {
            ep.joinListeners.push(cb);
            queueMicrotask(() => {
              for (const [id, other] of endpoints.entries()) {
                if (id === selfId) continue;
                cb(id);
                for (const ocb of other.joinListeners) ocb(selfId);
              }
            });
          },
          onPeerLeave: (cb: (peerId: string) => void) => {
            ep.leaveListeners.push(cb);
          },
          getPeers: () => ({}),
          leave: async () => {
            endpoints.delete(selfId);
            for (const other of endpoints.values()) {
              for (const cb of other.leaveListeners) cb(selfId);
            }
          },
        } as unknown as import('trystero').Room;
      },
    };
  };
  return { endpoints, makeLoader };
}

/** Minimal in-memory MQTT 3.1.1 broker WebSocket hub for deterministic WAN lobby discovery tests. */
function createMockMqttBrokerWebSocket(): MqttLobbyWebSocketConstructorLike {
  const sockets = new Set<MockMqttWs>();
  const subscriptions = new Map<MockMqttWs, Set<string>>();

  const topicMatches = (filter: string, topic: string): boolean => {
    if (filter === topic) return true;
    const fParts = filter.split('/');
    const tParts = topic.split('/');
    if (fParts.length !== tParts.length) return false;
    for (let i = 0; i < fParts.length; i++) {
      if (fParts[i] !== '+' && fParts[i] !== tParts[i]) return false;
    }
    return true;
  };

  class MockMqttWs implements MqttLobbyWebSocketLike {
    readyState = 0;
    binaryType = 'arraybuffer';
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;

    constructor(_url: string, _protocols?: string | string[]) {
      sockets.add(this);
      subscriptions.set(this, new Set());
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        this.readyState = 1;
        this.onopen?.({});
      });
    }

    send(data: Uint8Array | ArrayBuffer | string): void {
      if (this.readyState !== 1) return;
      const bytes = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : utf8ToBytes(data);
      if (bytes.byteLength < 2) return;
      const type = (bytes[0] >> 4) & 0x0f;

      if (type === 1) {
        // CONNECT -> reply CONNACK (0x20, 0x02, 0x00, 0x00)
        queueMicrotask(() => {
          this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) });
        });
        return;
      }

      // Decode MQTT remaining length
      let pos = 1;
      let mult = 1;
      let remLen = 0;
      while (pos < bytes.byteLength) {
        const d = bytes[pos++];
        remLen += (d & 0x7f) * mult;
        if ((d & 0x80) === 0) break;
        mult *= 128;
      }
      const body = bytes.subarray(pos, pos + remLen);

      if (type === 8) {
        // SUBSCRIBE: packetId(2) + repeated (len(2) + topic + qos(1))
        let p = 2;
        const set = subscriptions.get(this)!;
        while (p + 2 <= body.byteLength) {
          const len = (body[p] << 8) | body[p + 1];
          p += 2;
          const topic = new TextDecoder().decode(body.subarray(p, p + len));
          p += len + 1;
          set.add(topic);
        }
        queueMicrotask(() => this.onmessage?.({
          data: new Uint8Array([0x90, 4, body[0], body[1], 0, 0]),
        }));
        return;
      }

      if (type === 3) {
        // PUBLISH: len(2) + topic + payload -> fan out to all matching subscribers!
        const len = (body[0] << 8) | body[1];
        const topic = new TextDecoder().decode(body.subarray(2, 2 + len));
        for (const other of sockets) {
          if (other.readyState !== 1) continue;
          const filters = subscriptions.get(other);
          if (!filters) continue;
          for (const f of filters) {
            if (topicMatches(f, topic)) {
              const copy = new Uint8Array(bytes);
              queueMicrotask(() => other.onmessage?.({ data: copy }));
              break;
            }
          }
        }
      }
    }

    close(): void {
      this.readyState = 3;
      sockets.delete(this);
      subscriptions.delete(this);
    }
  }

  return MockMqttWs;
}

const blockedWebRtcLoader = async () => null;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function roomNatProbe(initialType: NatType) {
  let report: NatReport = {
    natType: initialType, measuredAtMs: 1, hasPublicIPv6: false, relayAvailable: null,
    mappingConsistent: null, stunResults: [], iceCandidateErrors: [],
  };
  const listeners = new Set<(value: NatReport) => void>();
  return {
    getSnapshot: () => report,
    detect: vi.fn(async () => report),
    subscribe: (listener: (value: NatReport) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(natType: NatType) {
      report = { ...report, natType, measuredAtMs: report.measuredAtMs + 1 };
      for (const listener of listeners) listener(report);
    },
    listeners,
  };
}

describe('Room NAT synchronization', () => {
  it('publishes verified classifications to all members and both directories after re-test, promotion and departure', async () => {
    const BroadcastChannelImpl = createMockBroadcastChannelHub();
    const mqttWebSocketImpl = createMockMqttBrokerWebSocket();
    const managers: UnifiedMultiplayerManager[] = [];
    async function client(name: string, natType: NatType, broadcast = true) {
      const identityService = new IdentityService({ storage: new MemoryStorage() });
      await identityService.createIdentity(name);
      const probe = roomNatProbe(natType);
      const mp = new UnifiedMultiplayerManager({
        identityService, localEngineClient: new LocalEngineClient(), natDetector: probe,
        enableBroadcastChannel: broadcast, BroadcastChannelImpl, mqttWebSocketImpl,
        webrtcStrategyLoader: async () => null, hostMigrationConfig: { enableTimers: false },
      });
      managers.push(mp);
      return { mp, probe, identityService };
    }

    try {
      const host = await client('Host', 'symmetric');
      const guest = await client('Guest', 'cone');
      const viewer = await client('Viewer', 'unknown');
      const scanner = await client('Scanner', 'unknown', false);
      await scanner.mp.startLobbyDiscovery();
      await viewer.mp.startLobbyDiscovery();
      await host.mp.hostRoom({
        roomName: 'NAT', arenaId: 'rmul2027_3v3', venueId: 'default_studio',
        roomCode: '185923', broadcastInLobby: true, password: 'test',
      });
      const lobby = (mp: UnifiedMultiplayerManager) => mp.getSnapshot().directory.find((r) => r.roomCode === '185923');
      await vi.waitFor(() => expect(lobby(scanner.mp)?.natSummary).toEqual({ symmetric: 1 }));
      await guest.mp.joinRoomByCode('185923', { password: 'test' });
      await vi.waitFor(() => expect(lobby(viewer.mp)?.natSummary).toEqual({ symmetric: 1, cone: 1 }));

      // Simulate a probe finishing just after HelloReq, with the identity proof still outstanding.
      const sign = viewer.identityService.signChallenge.bind(viewer.identityService);
      vi.spyOn(viewer.identityService, 'signChallenge').mockImplementationOnce(async (...args) => {
        viewer.probe.update('cone');
        expect(lobby(viewer.mp)?.memberCount).toBe(2);
        return sign(...args);
      });
      await viewer.mp.joinRoomByCode('185923', { password: 'test' });
      const connected = [host, guest, viewer];
      const types = (mp: UnifiedMultiplayerManager) => Object.fromEntries(mp.getSnapshot().members.map((m) => [m.displayName, m.natType]));
      await vi.waitFor(() => {
        for (const { mp } of connected) expect(types(mp)).toEqual({ Host: 'symmetric', Guest: 'cone', Viewer: 'cone' });
      });
      expect(viewer.mp.selectSeat(0, 1).ok).toBe(true);
      host.mp.setMemberAdmin(guest.mp.getSelfPeerId(), true);
      guest.probe.update('symmetric');
      host.probe.update('cone');
      const updated = { cone: 2, symmetric: 1 };
      await vi.waitFor(() => {
        for (const { mp } of connected) expect(types(mp)).toEqual({ Host: 'cone', Guest: 'symmetric', Viewer: 'cone' });
        expect(lobby(scanner.mp)?.natSummary).toEqual(updated);
      });
      const revision = host.mp.getSnapshot().metaRevision;
      guest.probe.update('symmetric');
      host.probe.update('cone');
      await wait(20);
      expect(host.mp.getSnapshot().metaRevision).toBe(revision);

      await host.mp.leaveRoom();
      expect(host.probe.listeners.size).toBe(0);
      await vi.waitFor(() => {
        expect(guest.mp.getSnapshot().isHost).toBe(true);
        expect(lobby(scanner.mp)).toMatchObject({ hasPassword: true, memberCount: 2, natSummary: { symmetric: 1, cone: 1 } });
      });
      viewer.probe.update('symmetric');
      await vi.waitFor(() => expect(lobby(scanner.mp)?.natSummary).toEqual({ symmetric: 2 }));
      await viewer.mp.leaveRoom();
      await vi.waitFor(() => expect(lobby(scanner.mp)?.natSummary).toEqual({ symmetric: 1 }));
    } finally {
      await Promise.all(managers.map((mp) => mp.dispose()));
    }
  });
});

describe('Authoritative Full-State Multiplayer Sync (Phases 0–2) & Public Room Discovery', () => {
  it('1. Concurrent 3V3 <-> 7V7 ping-pong immunity: strict fencing drops stale checkpoint/RoomMeta/MatchTick/WorldFrame/RestingShots/FireShot/HitReport, evicts invalid seats, routes Admin UpdateConfig, and heals via state_sync_request', async () => {
    expect(arenaIdToWireMapId('rmuc2027_7v7')).toBe(0);
    expect(arenaIdToWireMapId('rmul2027_3v3')).toBe(1);
    expect(arenaIdToWireMapId('rmul2027_1v1')).toBe(2);
    expect(arenaIdToWireMapId('lab_flat')).toBe(3);
    expect(wireMapIdToArenaId(0)).toBe('rmuc2027_7v7');
    expect(wireMapIdToArenaId(1)).toBe('rmul2027_3v3');

    const { endpoints, makeLoader } = createControllableWebRtcBus();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('FenceHost');
    const adminIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const adminId = await adminIdSvc.createIdentity('FenceAdmin');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guestId = await guestIdSvc.createIdentity('FenceGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });
    const adminMgr = new UnifiedMultiplayerManager({
      identityService: adminIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-admin'),
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-guest'),
      hostMigrationConfig: { enableTimers: false },
    });

    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 4,
      initialCameraMode: 1,
    });
    await guestSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 4, 1);
    const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, { enableFallbackTimer: false });
    guestBridge.start();

    await hostMgr.hostRoom({
      roomName: 'Fence 7V7 Room',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '717171',
      broadcastInLobby: false,
    });
    await adminMgr.joinRoomByCode('717171');
    await guestMgr.joinRoomByCode('717171');
    await wait(90);

    // Promote adminMgr & seat guestMgr on Red 4 (valid in 7V7, INVALID in 3V3!)
    const adminPeer = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === adminId.publicPlayerId)!.peerId;
    expect(hostMgr.setMemberAdmin(adminPeer, true)).toBe(true);
    expect(guestMgr.selectSeat(4, 0, 'wheel_leg').ok).toBe(true);
    await wait(60);

    const oldBase = { team: 1, device: FieldDevice.BASE, operation: FieldOperation.EDIT, revision: 3, baseHp: 4400 };
    hostMgr.publishAuthoritativePropOverride(oldBase);
    // Capture a stale 7V7 checkpoint BEFORE switching to 3V3
    const stale7v7Checkpoint = hostMgr.getHostMigrationController().getLatestCheckpoint()!;
    const stale7v7Rev = hostMgr.getAuthorityFence().metaRevision;
    expect(stale7v7Checkpoint.roomMeta?.mapId).toBe('rmuc2027_7v7');
    expect(stale7v7Checkpoint.propState).toEqual([oldBase]);

    // Host switches 7V7 -> 3V3!
    expect(hostMgr.updateArena('rmul2027_3v3')).toBe(true);
    // The admin still sees 7V7 until the host announcement arrives.
    adminMgr.applyLobbyRules({ showEnemyInfo: true });
    adminMgr.updateRobotParameters({ directControlMoveSpeedMps: 4.2 });
    await wait(60);

    const fenceAfter3v3 = hostMgr.getAuthorityFence();
    expect(hostMgr.getHostMigrationController().getLatestCheckpoint()?.propState).toEqual([]);
    expect(hostMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
    expect(hostMgr.getSnapshot().rules.minimapVisibility).toBe(0);
    expect(fenceAfter3v3.metaRevision).toBeGreaterThan(stale7v7Rev);
    expect(fenceAfter3v3.arenaEpoch).toBe(1);
    expect(guestMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
    expect(adminMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');

    // Invalid Red 4 seat was evicted to Spectator on 3V3!
    const guestMemberOnHost = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === guestId.publicPlayerId)!;
    expect(guestMemberOnHost.role).toBe(1);
    expect(guestMemberOnHost.robotId).toBe(0);

    // Sync guestSession onto 3V3 as well
    await guestSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0, 3, {
      minResetSequence: fenceAfter3v3.arenaEpoch,
    });

    // Inject out-of-order STALE 7V7 checkpoint (higher seq, OLDER metaRevision!) -> MUST BE REJECTED!
    const guestEp = endpoints.get('peer-guest')!;
    guestEp.receivers.get('ch3-control')?.(
      encodeEnvelope({ propOverride: { state: oldBase, arenaEpoch: 0 } }), 'peer-host',
    );
    expect(guestMgr.getSnapshot().propStates).toEqual([]);
    const staleCpPacket = encodeMigrationFrame({
      type: 'host_checkpoint',
      checkpoint: {
        ...stale7v7Checkpoint,
        seq: stale7v7Checkpoint.seq + 50,
        metaRevision: stale7v7Rev,
        arenaEpoch: 0,
      },
    });
    guestEp.receivers.get('ch3-control')?.(staleCpPacket, 'peer-host');

    // Inject STALE 7V7 RoomMeta (older revision) -> MUST BE REJECTED!
    guestEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        roomMeta: {
          roomId: hostMgr.getSnapshot().roomId!,
          roomName: 'Fence 7V7 Room',
          mapId: 'rmuc2027_7v7',
          format: '7V7',
          revision: stale7v7Rev,
        },
      }),
      'peer-host',
    );

    // Inject STALE 7V7 MatchTick (old resetSequence=0, old metaRevision, format=0) -> DROPPED!
    const guestAcceptedTicks: MatchTickMsg[] = [];
    guestMgr.onMatchTick((t) => guestAcceptedTicks.push(t));
    guestEp.receivers.get('ch1-state')?.(
      encodeEnvelope({
        matchTick: {
          stage: MatchStage.InProgress,
          sequence: 999,
          resetSequence: 0,
          metaRevision: stale7v7Rev,
          format: 0,
          redScore: 77,
        },
      }),
      'peer-host',
    );

    // Inject STALE 7V7 WorldFrame (mapId=0), RestingShots (mapId=0), FireShot (from Red 4), HitReport (from Red 4) -> ALL DROPPED!
    guestSession.getBallisticsEngine().clear();
    guestEp.receivers.get('ch0-pose')?.(
      encodeEnvelope({
        worldFrame: hostMgr.remoteSync.buildWorldFrame({
          serverTimeUs: Date.now() * 1000,
          mapId: 0,
          robots: [{ robotId: 4, profileId: 'wheel_leg', position: { x: 1, y: 1, z: 0.2 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
        }),
      }),
      'peer-host',
    );
    guestEp.receivers.get('ch1-state')?.(
      encodeEnvelope({
        restingShots: {
          contacts: [{ shooterId: 3, shotId: 123, position: { x: 1, y: 1, z: 0.01 }, firedAtMs: Date.now() }],
          resetSequence: 0,
          mapId: 0,
        },
      }),
      'peer-host',
    );
    guestEp.receivers.get('ch2-combat')?.(
      encodeEnvelope({
        fireShot: {
          shotId: 444,
          shooterId: 4,
          muzzlePos: { x: 1, y: 1, z: 0.5 },
          muzzleVel: { x: 20, y: 0, z: 0 },
          ammoType: AmmoType.AMMO_17MM,
        },
      }),
      'peer-host',
    );
    guestEp.receivers.get('ch2-combat')?.(
      encodeEnvelope({
        hitReport: {
          shotId: 444,
          attackerId: 4,
          victimId: 103,
          targetType: HitTargetType.HIT_TARGET_ARMOR,
          armorId: 0,
          impactSpeed: 22,
          ammoType: AmmoType.AMMO_17MM,
        },
      }),
      'peer-host',
    );
    await wait(50);

    // ZERO revert, ZERO stale packets accepted!
    expect(guestMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
    expect(guestAcceptedTicks).toHaveLength(0);
    expect(guestMgr.remoteSync.getLatestRobotPose(4)).toBeNull();
    expect(guestSession.getBallisticsEngine().activeProjectiles).toHaveLength(0);

    // Admin sends UpdateConfig(7V7) -> strict host-only mutation (NO local mutate before Host confirms!)
    expect(adminMgr.updateArena('rmuc2027_7v7')).toBe(true);
    expect(adminMgr.getSnapshot().arenaId).toBe('rmul2027_3v3'); // Still 3V3 synchronously!
    await wait(70);

    // All 3 peers converge 100% identically on 7V7 with identical (authorityEpoch, metaRevision, arenaEpoch)!
    const hFence = hostMgr.getAuthorityFence();
    expect(hostMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(adminMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(guestMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(hFence.arenaEpoch).toBe(2);
    expect(adminMgr.getAuthorityFence()).toEqual(hFence);
    expect(guestMgr.getAuthorityFence()).toEqual(hFence);

    // Forward MatchTick (metaRevision > guest localMetaRevision) triggers Ch3 state_sync_request -> Host heals Guest!
    const stateSyncReqSeen: MigrationControlMessage[] = [];
    const origHostCh3 = endpoints.get('peer-host')!.receivers.get('ch3-control')!;
    endpoints.get('peer-host')!.receivers.set('ch3-control', (data, from) => {
      if (data instanceof Uint8Array) {
        const dec = tryDecodeMigrationFrame(data);
        if (dec?.type === 'state_sync_request') stateSyncReqSeen.push(dec);
      }
      origHostCh3(data, from);
    });
    guestEp.receivers.get('ch1-state')?.(
      encodeEnvelope({
        matchTick: {
          stage: MatchStage.InProgress,
          sequence: 500,
          resetSequence: hFence.arenaEpoch,
          metaRevision: hFence.metaRevision + 5,
          format: 0,
        },
      }),
      'peer-host',
    );
    await wait(40);
    expect(stateSyncReqSeen.length).toBeGreaterThanOrEqual(1);

    guestBridge.stop();
    guestSession.dispose();
    await guestMgr.dispose();
    await adminMgr.dispose();
    await hostMgr.dispose();
  });

  it('2. Post-reset map switch preserves monotonic resetSequence (3 -> 4, NEVER resets to 0) with zero MatchTick lockout', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('ResetHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('ResetGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-reset-seq',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-reset-seq',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 103,
      initialCameraMode: 1,
    });
    await hostSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 1);
    await guestSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 103, 1);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, { enableFallbackTimer: false });
    const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, { enableFallbackTimer: false });
    hostBridge.start();
    guestBridge.start();

    await hostMgr.hostRoom({
      roomName: 'Post-Reset Map Switch',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      roomCode: '727272',
      broadcastInLobby: false,
    });
    await guestMgr.joinRoomByCode('727272');
    await wait(80);

    // Perform 3 match resets -> resetSequence becomes 3!
    hostSession.applyRefereeCommand('reset');
    hostSession.applyRefereeCommand('reset');
    hostSession.applyRefereeCommand('reset');
    expect(hostSession.getLatestMatchSnapshot().resetSequence).toBe(3);

    hostBridge.pumpNow(Date.now(), true);
    await wait(50);
    expect(guestSession.getLatestMatchSnapshot().resetSequence).toBe(3);

    // Switch map 7V7 -> 3V3! resetSequence MUST become 4 (NEVER reset to 0!)
    expect(hostMgr.updateArena('rmul2027_3v3')).toBe(true);
    await hostSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3, 1, {
      minResetSequence: hostMgr.getArenaEpoch(),
    });
    await guestSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 103, 1, {
      minResetSequence: guestMgr.getArenaEpoch(),
    });
    await wait(50);

    expect(hostSession.getLatestMatchSnapshot().resetSequence).toBe(4);
    expect(hostMgr.getArenaEpoch()).toBe(4);

    // Start match and mutate gold on Host -> Guest MUST accept MatchTick cleanly (ZERO lockout)!
    hostSession.applyRefereeCommand('start-running');
    hostSession.applyRefereeCommand('add-gold', 1, 350);
    hostBridge.pumpNow(Date.now() + 200, true);
    await wait(60);

    const guestMatch = guestSession.getLatestMatchSnapshot();
    expect(guestMatch.resetSequence).toBe(4);
    expect(guestMatch.stage).toBe(MatchStage.InProgress);
    expect(guestMatch.redGold).toBe(hostSession.getLatestMatchSnapshot().redGold);

    hostBridge.stop();
    guestBridge.stop();
    hostSession.dispose();
    guestSession.dispose();
    await guestMgr.dispose();
    await hostMgr.dispose();
  });

  it('3. Full-state convergence of lobbyRules, robotParameters, startingFormations, RefereeCommand, PlayerActionReq, PropOverrideCommand, AND HostMigration mid-match continuity with zero match reset', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('FullSyncHost');
    const adminIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const adminId = await adminIdSvc.createIdentity('FullSyncAdmin');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-fullstate',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const adminMgr = new UnifiedMultiplayerManager({
      identityService: adminIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-fullstate',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    const adminSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 103,
      initialCameraMode: 1,
    });
    await hostSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 1);
    await adminSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 103, 1);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, { enableFallbackTimer: false });
    const adminBridge = new MultiplayerSessionBridge(adminMgr, adminSession, { enableFallbackTimer: false });
    hostBridge.start();
    adminBridge.start();

    await hostMgr.hostRoom({
      roomName: 'Full State 7V7',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '737373',
      broadcastInLobby: false,
      role: 0,
      robotId: 3,
    });
    await adminMgr.joinRoomByCode('737373');
    await wait(90);

    const adminPeerId = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === adminId.publicPlayerId)!.peerId;
    expect(hostMgr.setMemberAdmin(adminPeerId, true)).toBe(true);
    expect(adminMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await wait(60);

    // 1. Admin dispatches lobbyRules via UpdateConfig -> NO local mutate before Host confirms!
    adminMgr.applyLobbyRules({ showEnemyInfo: true, minimapVisibility: 2, followHostRobotParams: true });
    expect(adminMgr.getSnapshot().rules.showEnemyInfo).toBe(false);
    await wait(60);
    expect(hostMgr.getSnapshot().rules.showEnemyInfo).toBe(true);
    expect(adminMgr.getSnapshot().rules.showEnemyInfo).toBe(true);
    expect(adminMgr.getSnapshot().rules.minimapVisibility).toBe(2);

    // 2. Admin dispatches robotParameters -> converges onto Host & Admin WebLocalSession!
    expect(adminMgr.updateRobotParameters({ directControlMoveSpeedMps: 4.9, projectileMuzzleSpeedMps: 23.5 })).toBe(true);
    await wait(60);
    expect(hostMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBeCloseTo(4.9, 2);
    expect(adminMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBeCloseTo(4.9, 2);
    expect(adminSession.getRobotParameters().directControlMoveSpeedMps).toBeCloseTo(4.9, 2);
    expect(adminSession.getRobotParameters().projectileMuzzleSpeedMps).toBeCloseTo(23.5, 2);

    // 3. Admin dispatches startingFormations -> converges on BOTH Host & Admin sessions!
    const customFormations = {
      red: { frontLeft: 3, frontRight: 7, rearLeft: 4, rearRight: 1 },
      blue: { frontLeft: 103, frontRight: 107, rearLeft: 104, rearRight: 101 },
    };
    expect(adminMgr.updateStartingFormations(customFormations)).toBe(true);
    await wait(60);
    expect(hostSession.getStartingFormations()).toEqual(customFormations);
    expect(adminSession.getStartingFormations()).toEqual(customFormations);

    // 4. Admin dispatches RefereeCommand (start match, set redBaseHp = 7777, set redScore = 2) -> converges on BOTH!
    expect(adminMgr.sendRefereeCommandIntent('start-running')).toBe(true);
    expect(adminMgr.sendRefereeCommandIntent('set-red-base-hp', undefined, 7777)).toBe(true);
    expect(adminMgr.sendRefereeCommandIntent('set-red-score', undefined, 2)).toBe(true);
    await wait(70);

    expect(hostSession.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);
    expect(hostSession.getLatestMatchSnapshot().redBaseHp).toBe(7777);
    expect(hostSession.getLatestMatchSnapshot().redScore).toBe(2);
    expect(adminSession.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);
    expect(adminSession.getLatestMatchSnapshot().redBaseHp).toBe(7777);
    expect(adminSession.getLatestMatchSnapshot().redScore).toBe(2);
    // Underlying RefereeEngine2027 on Guest was hydrated continuously!
    expect(adminSession.getRefereeEngine().currentStage).toBe(MatchStage.InProgress);
    expect(adminSession.getRefereeEngine().getSnapshot().redBaseHp).toBe(7777);

    // 5. Guest sends PlayerActionReq (REMOTE_AMMO on Blue 3 = 100 rounds per RMUC 2027 rules) -> Host executes authoritatively!
    const blueGoldBefore = hostSession.getLatestMatchSnapshot().blueGold;
    expect(
      adminMgr.sendPlayerActionIntent({
        reqId: 1,
        robotId: 103,
        action: PlayerActionType.REMOTE_AMMO,
        amount: 100,
      }),
    ).toBe(true);
    await wait(70);
    expect(hostSession.getLatestMatchSnapshot().blueGold).toBeLessThan(blueGoldBefore);
    expect(adminSession.getLatestMatchSnapshot().blueGold).toBe(hostSession.getLatestMatchSnapshot().blueGold);

    // 6. Admin sends PropOverrideCommand (Red Base opening=0.75, crown offset=120mm) -> converges onto Guest's propController!
    expect(
      adminMgr.sendPropOverrideIntent({
        team: 0,
        device: FieldDevice.BASE,
        operation: FieldOperation.EDIT,
        revision: 1,
        baseOpening: 0.75,
        baseOffsetMm: 120,
      }),
    ).toBe(true);
    await wait(70);
    expect(hostSession.getArenaPropUiSnapshot().base[0].opening).toBeCloseTo(0.75, 2);
    expect(hostSession.getArenaPropUiSnapshot().base[0].offsetMm).toBeCloseTo(120, 1);
    expect(adminSession.getArenaPropUiSnapshot().base[0].opening).toBeCloseTo(0.75, 2);
    expect(adminSession.getArenaPropUiSnapshot().base[0].offsetMm).toBeCloseTo(120, 1);

    const witness = await joinElectionWitness(adminMgr, '737373', {
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-fullstate',
      BroadcastChannelImpl: MockBc,
    });
    // Advance match clock and publish tick + checkpoint before host drops.
    hostSession.stepFrame(0.5);
    hostBridge.pumpNow(Date.now() + 500, true);
    hostMgr.getHostMigrationController().broadcastCheckpoint();
    await wait(60);
    const remainingBeforeMigration = adminSession.getLatestMatchSnapshot().phaseRemainingSeconds;
    expect(remainingBeforeMigration).toBeLessThan(420);

    // 7. HOST MIGRATION MID-MATCH CONTINUITY: Host abruptly drops -> Admin becomes Acting Host -> ZERO match reset!
    hostBridge.stop();
    await hostMgr.dispose();
    await wait(90);

    expect(adminMgr.getSnapshot().isHost).toBe(true);
    expect(adminMgr.getHostMigrationSnapshot().authorityEpoch).toBe(2);
    // Match MUST stay InProgress with exact HP, score, remaining clock, prop state & formations — NEVER NotStarted / 0:00!
    const postMigSnap = adminSession.getLatestMatchSnapshot();
    expect(postMigSnap.stage).toBe(MatchStage.InProgress);
    expect(postMigSnap.redBaseHp).toBe(7777);
    expect(postMigSnap.redScore).toBe(2);
    expect(postMigSnap.phaseRemainingSeconds).toBeCloseTo(remainingBeforeMigration, 1);
    expect(adminSession.getArenaPropUiSnapshot().base[0].opening).toBeCloseTo(0.75, 2);
    expect(adminSession.getStartingFormations()).toEqual(customFormations);

    adminBridge.stop();
    hostSession.dispose();
    adminSession.dispose();
    await adminMgr.dispose();
    await witness.dispose();
  });

  it('4. Phase 2 resilience: DEFAULT_HOST_TIMEOUT_MS=8000 and dual-host split-brain deterministic step-down', async () => {
    expect(DEFAULT_HOST_TIMEOUT_MS).toBe(8000);

    // Dual-host split-brain: HostA (epoch 1, degraded, 1 member) vs HostB (epoch 2, healthy, 3 members, higher metaRevision)
    const idSvcA = new IdentityService({ storage: new MemoryStorage() });
    const idA = await idSvcA.createIdentity('SplitHostA');
    const idSvcB = new IdentityService({ storage: new MemoryStorage() });
    const idB = await idSvcB.createIdentity('SplitHostB');

    let nowMs = 1_765_000_000_000;
    const framesToB: Uint8Array[] = [];
    const framesToA: Uint8Array[] = [];

    const memberA: RoomMemberView = {
      peerId: 'peer-A', publicPlayerId: idA.publicPlayerId, displayName: 'SplitHostA',
      role: 0, robotId: 3, profileId: 'wheel_leg', isReady: true, isOwner: false, isAdmin: true,
      isOnline: true, isVerifiedIdentity: true, connectionPath: 'local-host', rttMs: 0, hasLocalEngine: false,
    };
    const memberB: RoomMemberView = {
      peerId: 'peer-B', publicPlayerId: idB.publicPlayerId, displayName: 'SplitHostB',
      role: 0, robotId: 103, profileId: 'wheel_leg', isReady: true, isOwner: false, isAdmin: true,
      isOnline: true, isVerifiedIdentity: true, connectionPath: 'lan-direct', rttMs: 10, hasLocalEngine: true,
    };
    const memberC: RoomMemberView = {
      peerId: 'peer-C', publicPlayerId: '9999-9999-9999', displayName: 'PeerC',
      role: 1, robotId: 0, profileId: 'wheel_leg', isReady: true, isOwner: false, isAdmin: false,
      isOnline: true, isVerifiedIdentity: true, connectionPath: 'lan-direct', rttMs: 12, hasLocalEngine: false,
    };

    const ctrlA = new HostMigrationController({
      identityService: idSvcA,
      enableTimers: false,
      nowFn: () => nowMs,
      callbacks: {
        sendControlFrame: (_ch, bytes) => framesToB.push(bytes),
        getLocalIdentity: () => idA,
        getDirectReachablePeers: () => ({ 'peer-B': 10 }),
        getLocalHasEngine: () => false,
        getMemberCount: () => 1,
        getMetaRevision: () => 2,
        captureCheckpointState: () => ({
          metaRevision: 2, arenaEpoch: 0, matchTick: null, controlRemainder: { red: 0, blue: 0 },
          roomMeta: null, lobbyRules: { ...DEFAULT_LOBBY_RULES }, robotParameters: null,
          propState: [], robotStates: [], members: [memberA, memberB],
        }),
        applyCheckpointState: () => {},
      },
    });

    const ctrlB = new HostMigrationController({
      identityService: idSvcB,
      enableTimers: false,
      nowFn: () => nowMs,
      callbacks: {
        sendControlFrame: (_ch, bytes) => framesToA.push(bytes),
        getLocalIdentity: () => idB,
        getDirectReachablePeers: () => ({ 'peer-A': 10, 'peer-C': 12 }),
        getLocalHasEngine: () => true,
        getMemberCount: () => 3,
        getMetaRevision: () => 5,
        captureCheckpointState: () => ({
          metaRevision: 5, arenaEpoch: 1, matchTick: null, controlRemainder: { red: 0, blue: 0 },
          roomMeta: null, lobbyRules: { ...DEFAULT_LOBBY_RULES }, robotParameters: null,
          propState: [], robotStates: [], members: [memberA, memberB, memberC],
        }),
        applyCheckpointState: () => {},
      },
    });

    // Both migrated Acting Hosts think they own authority (original owner departed):
    // A holds epoch 1 (1 member, metaRev 2); B elects itself at epoch 2 (3 members, metaRev 5)!
    ctrlA.startAsMember({
      roomId: 'room_split', roomCode: '747474', selfPeerId: 'peer-A', selfPublicId: idA.publicPlayerId,
      originalHostPublicId: '1000-9999-0000', actingHostPeerId: 'peer-A', actingHostPublicId: idA.publicPlayerId, authorityEpoch: 1,
    });
    ctrlA.broadcastCheckpoint(); // seeds latestCheckpoint with verified memberB!
    // Put B in migrated epoch 2 with 3 members
    ctrlB.startAsMember({
      roomId: 'room_split', roomCode: '747474', selfPeerId: 'peer-B', selfPublicId: idB.publicPlayerId,
      originalHostPublicId: '1000-9999-0000', actingHostPeerId: 'peer-A', actingHostPublicId: idA.publicPlayerId, authorityEpoch: 1,
    });
    ctrlB.handlePeerLeave('peer-A');
    expect(ctrlA.isLocalActingHost()).toBe(true);
    expect(ctrlB.isLocalActingHost()).toBe(true);

    // Partition heals: B broadcasts heartbeat (epoch 2, memberCount 3, metaRevision 5) to A!
    framesToA.length = 0;
    ctrlB.broadcastHostHeartbeat();
    for (const raw of framesToA) {
      const msg = tryDecodeMigrationFrame(raw);
      if (msg) await ctrlA.handleControlMessage('peer-B', msg);
    }

    // Losing host A cleanly stepped down instead of deadlocking forever!
    expect(ctrlA.isLocalActingHost()).toBe(false);
    expect(ctrlB.isLocalActingHost()).toBe(true);
    expect(ctrlA.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(ctrlA.getSnapshot().authorityEpoch).toBe(2);
    ctrlA.stop();
    ctrlB.stop();
  });

  it('5. Public Room Discovery: dual-tab BroadcastChannel advertise/refresh/withdraw, TURN-failure resilience on repeat startLobbyDiscovery(), private->public toggle, and direct MQTT WS pub/sub', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('DiscoverHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('DiscoverGuest');

    // Make Guest's TURN resolver ALWAYS reject to verify BroadcastChannel discovery NEVER blocks behind TURN!
    const failingTurn = new TurnCredentialResolver();
    vi.spyOn(failingTurn, 'resolve').mockRejectedValue(new Error('TURN_OFFLINE'));

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-discovery-dir',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      turnResolver: failingTurn,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-discovery-dir',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    // 1. Guest starts discovery FIRST (even with failing TURN!), before any room exists
    await guestMgr.startLobbyDiscovery();
    expect(guestMgr.getSnapshot().directory).toHaveLength(0);

    // 2. Host creates a PRIVATE room first (`broadcastInLobby: false`) -> NOT visible to Guest!
    await hostMgr.hostRoom({
      roomName: 'Secret -> Public Room',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '757575',
      broadcastInLobby: false,
    });
    await wait(40);
    expect(guestMgr.getSnapshot().directory.some((r) => r.roomCode === '757575')).toBe(false);

    // 3. Host toggles `setRoomAccess({ publicVisible: true })` -> immediately starts directory & advertises!
    hostMgr.setRoomAccess({ publicVisible: true });
    await wait(50);
    expect(guestMgr.getSnapshot().directory.some((r) => r.roomCode === '757575' && r.roomName === 'Secret -> Public Room')).toBe(true);

    // 4. Calling startLobbyDiscovery() / refreshDiscovery() a SECOND time actually re-queries `bcLobbyDirectory.queryNow()`
    //    even with failing TURN! Verify by clearing Guest's directory via a second fresh tab and refreshing.
    const lateGuestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await lateGuestIdSvc.createIdentity('LateScanner');
    const lateGuestMgr = new UnifiedMultiplayerManager({
      identityService: lateGuestIdSvc,
      turnResolver: failingTurn,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-discovery-dir',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    await lateGuestMgr.startLobbyDiscovery();
    await lateGuestMgr.refreshDiscovery();
    await wait(50);
    expect(lateGuestMgr.getSnapshot().directory.some((r) => r.roomCode === '757575')).toBe(true);

    // 5. Host hides room (`publicVisible: false`) -> Guests immediately withdraw/remove it!
    hostMgr.setRoomAccess({ publicVisible: false });
    await wait(50);
    expect(guestMgr.getSnapshot().directory.some((r) => r.roomCode === '757575')).toBe(false);
    expect(lateGuestMgr.getSnapshot().directory.some((r) => r.roomCode === '757575')).toBe(false);

    await lateGuestMgr.dispose();
    await guestMgr.dispose();
    await hostMgr.dispose();

    // 6. Direct MQTT WebSocket pub/sub lobby discovery (<50ms without ANY WebRTC handshake!)
    const MockMqttWs = createMockMqttBrokerWebSocket();
    const mqttHostDir = new WebRtcLobbyDirectory({
      mqttRelayUrls: ['wss://mock.broker.local:8084/mqtt'],
      mqttWebSocketImpl: MockMqttWs,
    });
    const mqttGuestDir = new WebRtcLobbyDirectory({
      mqttRelayUrls: ['wss://mock.broker.local:8084/mqtt'],
      mqttWebSocketImpl: MockMqttWs,
    });

    const mqttDiscovered: RoomDirectoryEntry[][] = [];
    mqttGuestDir.subscribe((rooms) => mqttDiscovered.push(rooms));

    await mqttGuestDir.start();
    await mqttHostDir.start();
    await wait(30);

    mqttHostDir.setHostedRoom({
      roomId: 'room_mqtt_999',
      roomCode: '999888',
      roomName: 'WAN Fast MQTT Room',
      hostName: 'WanHost',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      memberCount: 1,
      maxMembers: 14,
      hasPassword: false,
      allowDirectControl: true,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    });
    await wait(40);
    expect(mqttGuestDir.getDiscoveredRooms().some((r) => r.roomCode === '999888' && r.roomName === 'WAN Fast MQTT Room')).toBe(true);

    mqttHostDir.setHostedRoom(null);
    await wait(40);
    expect(mqttGuestDir.getDiscoveredRooms().some((r) => r.roomCode === '999888')).toBe(false);

    await mqttGuestDir.stop();
    await mqttHostDir.stop();
  });

  it('6. HudRoomPanel security & intent-only guard: never leaks Host permissions via effectiveMembers[0] fallback and never mutates store locally before Host confirms', async () => {
    useAppStore.getState().resetStore();
    document.body.innerHTML = '';

    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('PanelHost');
    const adminIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const adminId = await adminIdSvc.createIdentity('PanelAdmin');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-hud-panel-sync',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const adminMgr = new UnifiedMultiplayerManager({
      identityService: adminIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-hud-panel-sync',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr.hostRoom({
      roomName: 'Panel Authority Room',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '767676',
      broadcastInLobby: false,
    });
    await adminMgr.joinRoomByCode('767676');
    await wait(90);

    const adminPeer = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === adminId.publicPlayerId)!.peerId;
    hostMgr.setMemberAdmin(adminPeer, true);
    await wait(50);

    const sampleRoom: RoomDirectoryEntry = {
      roomId: hostMgr.getSnapshot().roomId!,
      roomCode: '767676',
      roomName: 'Panel Authority Room',
      hostName: hostId.displayName,
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      memberCount: 2,
      maxMembers: 14,
      hasPassword: false,
      allowDirectControl: true,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    };

    // Part A: Unmatched identity in multiplayer MUST NOT fall back to effectiveMembers[0] (Host!)
    useAppStore.getState().setArenaId('rmuc2027_7v7');
    useAppStore.getState().setCurrentRoom(sampleRoom);
    useAppStore.getState().setRoomMembers(hostMgr.getSnapshot().members);
    useAppStore.getState().setIdentity({
      version: 1,
      algorithm: 'Ed25519',
      publicPlayerId: '9999-9999-9999', // Not in members list yet!
      displayName: 'UnmatchedGuest',
      publicKeyB64: 'pub',
      privateKeyB64: 'priv',
      identityCode: 'pem',
      createdAtIso: '2026-12-26T00:00:00.000Z',
    });

    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const root: Root = createRoot(mount);
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      act(() => {
        root.render(React.createElement(HudRoomPanel, { inline: true, defaultExpanded: true, defaultTab: 'settings', session, multiplayer: adminMgr }));
      });
      // Because identity is unmatched, selfMember is resolved via adminMgr.getSelfPeerId (Admin, NOT Host!)
      // Test with a completely anonymous non-member manager too:
      const ghostMgr = new UnifiedMultiplayerManager({
        localEngineClient: new LocalEngineClient(),
        webrtcStrategyLoader: blockedWebRtcLoader,
        hostMigrationConfig: { enableTimers: false },
      });
      act(() => {
        root.render(React.createElement(HudRoomPanel, { inline: true, defaultExpanded: true, defaultTab: 'settings', session, multiplayer: ghostMgr }));
      });
      const popover = document.body.querySelector('[data-room-popover]')!;
      expect(popover.querySelector('[data-fairness-readonly-banner]')).not.toBeNull();
      const switches = Array.from(popover.querySelectorAll('[data-room-fairness-section] button[role="switch"]')) as HTMLButtonElement[];
      expect(switches.every((sw) => sw.disabled)).toBe(true);
      await act(async () => { await ghostMgr.dispose(); });

      // Part B: Live multiplayer non-host Admin clicking 3V3 dispatches UpdateConfig intent ONLY — ZERO local store mutation before Host confirms!
      act(() => {
        useAppStore.getState().setIdentity(adminId);
        root.render(React.createElement(HudRoomPanel, { inline: true, defaultExpanded: true, defaultTab: 'settings', session, multiplayer: adminMgr }));
      });
      const btn3v3 = Array.from(document.body.querySelectorAll('[data-room-popover] button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '3V3',
      )!;
      act(() => {
        btn3v3.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      // Synchronously: store MUST STILL be rmuc2027_7v7 (no local bypass!)
      expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
      expect(useAppStore.getState().currentRoom?.arenaId).toBe('rmuc2027_7v7');

      // After Host processes UpdateConfig & broadcasts RoomMeta, BOTH Host and Admin converge to rmul2027_3v3!
      await act(async () => {
        await wait(70);
      });
      expect(hostMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
      expect(adminMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
    } finally {
      act(() => { root.unmount(); });
      mount.remove();
      session.dispose();
      await adminMgr.dispose();
      await hostMgr.dispose();
      useAppStore.getState().resetStore();
    }
  });

  it('7. AuthoritativeRoomStore unit invariants: monotonic fencing rejects stale epoch/revision/arenaEpoch', () => {
    const store = new AuthoritativeRoomStore();
    store.initAsHost({ arenaId: 'rmuc2027_7v7', venueId: 'default_studio', authorityEpoch: 1, metaRevision: 3, arenaEpoch: 2 });

    expect(store.shouldAcceptRoomMeta(2, 1)).toBe(false);
    expect(store.shouldAcceptRoomMeta(3, 1)).toBe(true);
    expect(store.shouldAcceptRoomMeta(4, 1)).toBe(true);
    expect(store.shouldAcceptCheckpoint({ authorityEpoch: 1, metaRevision: 2, arenaEpoch: 2 })).toBe(false);
    expect(store.shouldAcceptCheckpoint({ authorityEpoch: 1, metaRevision: 3, arenaEpoch: 1 })).toBe(false);
    expect(store.shouldAcceptCheckpoint({ authorityEpoch: 2, metaRevision: 1, arenaEpoch: 2 })).toBe(true);
    expect(store.evaluateInboundMatchTick(2, 2)).toBe('drop-stale');
    expect(store.evaluateInboundMatchTick(3, 1)).toBe('drop-stale');
    expect(store.evaluateInboundMatchTick(4, 2)).toBe('need-resync');
    expect(store.evaluateInboundMatchTick(3, 2)).toBe('accept');
  });

  it('8. Multiplayer Host reset_match snaps BOTH Host and Guest robots to customized 7V7 & 3V3 starting formations without stale remoteSync snap-back', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('ResetHost');
    await guestIdSvc.createIdentity('ResetGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-reset-formations',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-reset-formations',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 103,
      initialCameraMode: 1,
    });
    await hostSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 1);
    await guestSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 103, 1);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, { enableFallbackTimer: false });
    const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, { enableFallbackTimer: false });
    hostBridge.start();
    guestBridge.start();

    try {
      // Part A: 7V7 customized formation + live match movement + Host reset_match
      const custom7v7 = {
        red: { frontLeft: 4, frontRight: 7, rearLeft: 3, rearRight: 1 },
        blue: { frontLeft: 104, frontRight: 107, rearLeft: 101, rearRight: 103 },
      };
      await hostMgr.hostRoom({
        roomName: 'Reset Formation 7V7',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        format: '7V7',
        roomCode: '818181',
        broadcastInLobby: false,
        startingFormations: custom7v7,
        role: 0,
        robotId: 3,
      });
      await guestMgr.joinRoomByCode('818181');
      await wait(80);
      expect(guestMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      await wait(60);

      // Start match, drive BOTH Host (Red 3) and Guest (Blue 103) to midfield (0, 0), and exchange live poses
      hostSession.applyRefereeCommand('start-running');
      hostBridge.pumpNow(Date.now() + 100, true);
      await wait(50);

      const hostFb = hostSession.getPhysicsBridge().getFallbackWorld();
      const guestFb = guestSession.getPhysicsBridge().getFallbackWorld();
      hostFb.setRobotPoseDirect(3, vec3(0.5, 0.5, hostFb.getRobotState(3)!.position.z), hostFb.getRobotState(3)!.orientation);
      guestFb.setRobotPoseDirect(103, vec3(-0.5, -0.5, guestFb.getRobotState(103)!.position.z), guestFb.getRobotState(103)!.orientation);
      guestBridge.pumpNow(Date.now() + 200, true);
      hostBridge.pumpNow(Date.now() + 250, true);
      await wait(60);

      // Step once so both remote tracks reflect midfield before reset
      hostSession.stepFrame(0.016);
      guestSession.stepFrame(0.016);
      expect(hostSession.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(-0.5, 1);

      // Host executes reset_match -> BOTH Host and Guest MUST snap to exact customized slots and stay there!
      hostSession.applyRefereeCommand('reset_match');
      await wait(70);
      hostSession.stepFrame(0.016);
      guestSession.stepFrame(0.016);
      await wait(50);
      hostSession.stepFrame(0.016);
      guestSession.stepFrame(0.016);

      const expectedHost3 = getFormationSlotPose('rmuc2027_7v7', 'red', 'rearLeft');
      const expectedGuest103 = getFormationSlotPose('rmuc2027_7v7', 'blue', 'rearRight');

      expect(hostSession.getStartingFormations()).toEqual(custom7v7);
      expect(guestSession.getStartingFormations()).toEqual(custom7v7);

      expect(hostSession.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(expectedHost3.position.x, 2);
      expect(hostSession.getPhysicsBridge().getRobotState(3)!.position.y).toBeCloseTo(expectedHost3.position.y, 2);
      expect(hostSession.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(expectedGuest103.position.x, 2);
      expect(hostSession.getPhysicsBridge().getRobotState(103)!.position.y).toBeCloseTo(expectedGuest103.position.y, 2);

      expect(guestSession.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(expectedGuest103.position.x, 2);
      expect(guestSession.getPhysicsBridge().getRobotState(103)!.position.y).toBeCloseTo(expectedGuest103.position.y, 2);
      expect(guestSession.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(expectedHost3.position.x, 2);
      expect(guestSession.getPhysicsBridge().getRobotState(3)!.position.y).toBeCloseTo(expectedHost3.position.y, 2);

      // Part B: 3V3 customized 1x3 formation sync & reset_match (facing +Y Red / -Y Blue)
      hostMgr.updateArena('rmul2027_3v3');
      await wait(60);
      await hostSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3, 1);
      await guestSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 103, 1);
      const custom3v3 = {
        ...createDefaultMatchFormations(),
        red3v3: { left: 1, center: 7, right: 3 },
        blue3v3: { left: 103, center: 101, right: 107 },
      };
      expect(hostMgr.updateStartingFormations(custom3v3)).toBe(true);
      await wait(70);

      expect(hostSession.getTeam3v3Formation('red')).toEqual({ left: 1, center: 7, right: 3 });
      expect(guestSession.getTeam3v3Formation('blue')).toEqual({ left: 103, center: 101, right: 107 });

      // Move both 3V3 robots away and trigger Host reset_match
      hostSession.applyRefereeCommand('start-running');
      hostBridge.pumpNow(Date.now() + 400, true);
      await wait(40);
      const h3Fb = hostSession.getPhysicsBridge().getFallbackWorld();
      const g3Fb = guestSession.getPhysicsBridge().getFallbackWorld();
      h3Fb.setRobotPoseDirect(3, vec3(0, 0, h3Fb.getRobotState(3)!.position.z), h3Fb.getRobotState(3)!.orientation);
      g3Fb.setRobotPoseDirect(103, vec3(0, 0, g3Fb.getRobotState(103)!.position.z), g3Fb.getRobotState(103)!.orientation);
      guestBridge.pumpNow(Date.now() + 500, true);
      hostBridge.pumpNow(Date.now() + 550, true);
      await wait(50);

      hostSession.applyRefereeCommand('reset_match');
      await wait(70);
      hostSession.stepFrame(0.016);
      guestSession.stepFrame(0.016);

      const expected3v3Red3 = get3v3FormationSlotPose('red', 'right'); // (5.53, -1.50), yaw = +PI/2
      const expected3v3Blue103 = get3v3FormationSlotPose('blue', 'left'); // (-3.97, +1.50), yaw = -PI/2

      expect(hostSession.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(expected3v3Red3.position.x, 2);
      expect(hostSession.getPhysicsBridge().getRobotState(3)!.position.y).toBeCloseTo(expected3v3Red3.position.y, 2);
      expect(yawFromQuat(hostSession.getPhysicsBridge().getRobotState(3)!.orientation)).toBeCloseTo(Math.PI / 2, 3);

      expect(guestSession.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(expected3v3Blue103.position.x, 2);
      expect(guestSession.getPhysicsBridge().getRobotState(103)!.position.y).toBeCloseTo(expected3v3Blue103.position.y, 2);
      expect(yawFromQuat(guestSession.getPhysicsBridge().getRobotState(103)!.orientation)).toBeCloseTo(-Math.PI / 2, 3);
    } finally {
      hostBridge.stop();
      guestBridge.stop();
      hostSession.dispose();
      guestSession.dispose();
      await guestMgr.dispose();
      await hostMgr.dispose();
    }
  });
});
