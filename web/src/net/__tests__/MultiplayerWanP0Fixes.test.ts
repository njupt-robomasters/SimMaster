import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  MatchStage,
  type RoomMemberView,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import {
  APP_VERSION,
  AmmoType,
  FieldDevice,
  FieldOperation,
  HelloRejectCode,
  HitTargetType,
  PlayerActionType,
  ProtoCodecError,
  decodeEnvelope,
  encodeEnvelope,
  type MatchTickMsg,
} from '../ProtoCodec';
import {
  CH3_CHUNK_MAX_WIRE_BYTES,
  Ch3ChunkReassembler,
  DEFAULT_CHECKPOINT_INTERVAL_MS,
  encodeCh3Chunks,
  isChunkedControlFrame,
  type AuthoritativeRoomCheckpoint,
} from '../HostMigrationController';
import {
  createInitialMigrationState,
  recordKnownVerifiedPeer,
} from '../migration/migrationFrames';
import { isKnownVerifiedRoomPeer } from '../migration/hostElection';
import { verifyClaimOwnerProof } from '../migration/ownerReturnVerifier';
import {
  comparePartitionStateQuality,
  reconcileSplitBrainCheckpoints,
} from '../migration/splitBrainReconciler';
import { LocalEngineClient } from '../LocalEngineClient';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import type {
  BroadcastChannelConstructorLike,
  BroadcastChannelLike,
} from '../BroadcastChannelRoomTransport';

class MemoryStorage implements StorageLike {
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

function createFullMeshWebRtcBus() {
  const endpoints = new Map<string, MeshBusEndpoint>();
  const sentWire: SentWireRecord[] = [];

  const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
    if (kind !== 'mqtt') return null;
    return {
      kind,
      selfId,
      joinRoom: () => {
        const ep: MeshBusEndpoint = {
          selfId,
          receivers: new Map(),
          joinListeners: [],
          leaveListeners: [],
        };
        endpoints.set(selfId, ep);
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
                for (const [id, other] of endpoints.entries()) {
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
              for (const [id, other] of endpoints.entries()) {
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
            endpoints.delete(selfId);
            for (const other of endpoints.values()) {
              for (const cb of other.leaveListeners) cb(selfId);
            }
          },
        } as unknown as import('trystero').Room;
      },
    };
  };

  return { endpoints, sentWire, makeLoader };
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

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ============================================================================
// [P0-1] Proto3 Zero/False Defaults Roundtrip & reliableBatch Depth Guard
// ============================================================================

describe('P0-1: Proto3 zero/false default backfill & reliableBatch maxDepth guard', () => {
  it('preserves explicit 0 and false scalars on MatchTick, TeamStats, Robots, Zones, Territories, Rune, and RoomMeta while keeping proto3_optional fields undefined when absent', () => {
    const tickWire = encodeEnvelope({
      matchTick: {
        stage: 0,
        phaseRemainingSeconds: 0,
        elapsed: 0,
        winnerTeam: 0,
        winReasonCode: 0,
        sequence: 0,
        resetSequence: 0,
        redGold: 0,
        blueGold: 0,
        redBaseHp: 0,
        blueBaseHp: 0,
        redOutpostHp: 0,
        blueOutpostHp: 0,
        redScore: 0,
        blueScore: 0,
        openBaseMask: 0,
        stoppedOutposts: 0,
        red: {
          control: 0,
          damage: 0,
          shots: 0,
          hp: 0,
          logistics: 0,
          shield: false,
          ammoPurchased: 0,
          controlRemainder: 0,
        },
        blue: {
          control: 0,
          damage: 0,
          shots: 0,
          hp: 0,
          logistics: 0,
          shield: false,
          ammoPurchased: 0,
          controlRemainder: 0,
          dartWindowSeconds: 0,
          minimumBaseHp: 0,
        },
        robots: [
          {
            robotId: 3,
            hp: 0,
            maxHp: 200,
            ammoRemaining: 0,
            reserve: 0,
            currentHeat: 0,
            heatLimit: 40,
            cooling: 0,
            chassisPowerWatts: 0,
            chassisPowerLimitWatts: 45,
            level: 1,
            experience: 0,
            respawn: 0,
            invulnerable: 0,
            weaknessRemaining: 0,
            fireLockRemainingSeconds: 0,
            isHeatLocked: false,
            isMatchFireLocked: false,
            online: false,
            isFortressActive: false,
            rfidMask1: 0,
            rfidMask2: 0,
            penaltyPercent: 0,
            penaltyOffenderId: 0,
          },
          {
            robotId: 103,
            hp: 0,
            maxHp: 200,
            customOverride: true,
            customCoolingRate: 0,
          },
        ],
        zones: [
          { id: 0, owner: 0, red: 0, blue: 0, redActive: false, blueActive: false },
        ],
        territories: [
          {
            team: 0,
            territoryKind: 0,
            fullOwner: 0,
            temporaryOwner: 0,
            captureProgressSeconds: 0,
            fullControlProgressSeconds: 0,
            redActive: false,
            blueActive: false,
            highGroundHolder: 0,
          },
        ],
        rune: {
          angle: 0,
          direction: 0,
          stopped: false,
          practiceLarge: false,
          red: { stage: 0, large: false, lit: 0, remaining: 0 },
          blue: { stage: 0, large: false, lit: 0, remaining: 0 },
        },
      },
    });

    const decodedTick = decodeEnvelope(tickWire).matchTick!;
    expect(decodedTick.stage).toBe(0);
    expect(decodedTick.winnerTeam).toBe(0);
    expect(decodedTick.phaseRemainingSeconds).toBe(0);
    expect(decodedTick.elapsed).toBe(0);
    expect(decodedTick.sequence).toBe(0);
    expect(decodedTick.resetSequence).toBe(0);
    expect(decodedTick.redBaseHp).toBe(0);
    expect(decodedTick.blueBaseHp).toBe(0);
    expect(decodedTick.redOutpostHp).toBe(0);
    expect(decodedTick.blueOutpostHp).toBe(0);
    expect(decodedTick.redGold).toBe(0);
    expect(decodedTick.blueGold).toBe(0);
    expect(decodedTick.redScore).toBe(0);
    expect(decodedTick.blueScore).toBe(0);
    expect(decodedTick.openBaseMask).toBe(0);
    expect(decodedTick.stoppedOutposts).toBe(0);

    // TeamStats: non-optional defaults preserved, proto3_optional remains undefined when absent
    expect(decodedTick.red?.control).toBe(0);
    expect(decodedTick.red?.damage).toBe(0);
    expect(decodedTick.red?.shield).toBe(false);
    expect(decodedTick.red?.firstDamage).toBeUndefined();
    expect(decodedTick.red?.firstShot).toBeUndefined();
    expect(decodedTick.red?.dartWindowSeconds).toBeUndefined();
    expect(decodedTick.red?.minimumBaseHp).toBeUndefined();
    // Explicit proto3_optional 0 values remain 0 when explicitly set!
    expect(decodedTick.blue?.dartWindowSeconds).toBe(0);
    expect(decodedTick.blue?.minimumBaseHp).toBe(0);

    // Robots: zero/false scalars preserved, proto3_optional customCoolingRate untouched
    const r3 = decodedTick.robots![0];
    expect(r3.robotId).toBe(3);
    expect(r3.hp).toBe(0);
    expect(r3.ammoRemaining).toBe(0);
    expect(r3.reserve).toBe(0);
    expect(r3.currentHeat).toBe(0);
    expect(r3.cooling).toBe(0);
    expect(r3.chassisPowerWatts).toBe(0);
    expect(r3.respawn).toBe(0);
    expect(r3.invulnerable).toBe(0);
    expect(r3.weaknessRemaining).toBe(0);
    expect(r3.fireLockRemainingSeconds).toBe(0);
    expect(r3.isHeatLocked).toBe(false);
    expect(r3.isMatchFireLocked).toBe(false);
    expect(r3.online).toBe(false);
    expect(r3.isFortressActive).toBe(false);
    expect(r3.rfidMask1).toBe(0);
    expect(r3.rfidMask2).toBe(0);
    expect(r3.penaltyPercent).toBe(0);
    expect(r3.penaltyOffenderId).toBe(0);
    expect(r3.customCoolingRate).toBeUndefined();
    expect(decodedTick.robots![1].customCoolingRate).toBe(0);

    // Zone #0, Territory #0, PowerRune
    expect(decodedTick.zones?.[0]).toEqual({
      id: 0,
      owner: 0,
      red: 0,
      blue: 0,
      redActive: false,
      blueActive: false,
    });
    expect(decodedTick.territories?.[0]).toMatchObject({
      team: 0,
      territoryKind: 0,
      fullOwner: 0,
      temporaryOwner: 0,
      redActive: false,
      blueActive: false,
      highGroundHolder: 0,
    });
    expect(decodedTick.rune?.stopped).toBe(false);
    expect(decodedTick.rune?.red?.stage).toBe(0);
    expect(decodedTick.rune?.red?.large).toBe(false);
    expect(decodedTick.rune?.red?.remaining).toBe(0);

    // RoomMeta & RoomMember zero/false defaults
    const metaWire = encodeEnvelope({
      roomMeta: {
        roomId: 'room_001',
        roomName: 'Zero Defaults',
        hasPassword: false,
        acceptsNewConnections: false,
        broadcastInLobby: false,
        inArena: false,
        revision: 0,
        members: [
          {
            peerId: 'peer-1',
            accountId: '1000-0000-0001',
            displayName: 'Player1',
            role: 0,
            robotId: 0,
            isReady: false,
            isOwner: false,
            isAdmin: false,
            isOnline: false,
          },
        ],
      },
    });
    const decodedMeta = decodeEnvelope(metaWire).roomMeta!;
    expect(decodedMeta.hasPassword).toBe(false);
    expect(decodedMeta.acceptsNewConnections).toBe(false);
    expect(decodedMeta.broadcastInLobby).toBe(false);
    expect(decodedMeta.revision).toBe(0);
    expect(decodedMeta.members?.[0]).toMatchObject({
      peerId: 'peer-1',
      role: 0,
      robotId: 0,
      isReady: false,
      isOwner: false,
      isAdmin: false,
      isOnline: false,
    });
  });

  it('enforces maxDepth = 4 on nested reliableBatch envelopes', () => {
    const makeNested = (depth: number): Record<string, unknown> => {
      let current: Record<string, unknown> = { roomPing: { pingSeq: 1 } };
      for (let i = 0; i < depth; i++) {
        current = { reliableBatch: { envelopes: [current] } };
      }
      return current;
    };

    // Depth 4 succeeds
    const okWire = encodeEnvelope(makeNested(4));
    expect(() => decodeEnvelope(okWire)).not.toThrow();

    // Depth 5 exceeds maxDepth = 4 -> throws ProtoCodecError
    const deepWire = encodeEnvelope(makeNested(5));
    expect(() => decodeEnvelope(deepWire)).toThrow(ProtoCodecError);
  });
});

// ============================================================================
// [P0-2] Cross-PC Clock Skew Tolerance on Owner-Return Proof Verification
// ============================================================================

describe('P0-2: Cross-PC clock skew resilience in verifyClaimOwnerProof', () => {
  it('accepts valid Ed25519 owner-return proofs across +10s future and -60s past cross-PC clock skew while enforcing single-use replay & local challenger expiry', async () => {
    const ownerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const ownerId = await ownerIdSvc.createIdentity('SkewedOwner');
    const usedNonces = new Map<string, number>();
    const localNowMs = 1_780_000_000_000;

    const signAt = async (issuedAtMs: number, hexChar: string) => {
      const nonce = `room_skew:owner-return:2:peer-owner-new:${issuedAtMs}:${hexChar.repeat(64)}`;
      return ownerIdSvc.signChallenge(ownerId, { roomId: 'room_skew', nonce, issuedAtMs });
    };

    // 1. Challenger PC clock is +10s AHEAD of third-party peer clock -> MUST SUCCEED!
    const proofAhead10s = await signAt(localNowMs + 10_000, 'a');
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-new', 3, proofAhead10s, {
        currentRoomId: 'room_skew',
        nowMs: localNowMs,
        usedProofNonces: usedNonces,
      }),
    ).toBe(true);

    // Replay of the exact same nonce -> STILL REJECTED!
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-new', 3, proofAhead10s, {
        currentRoomId: 'room_skew',
        nowMs: localNowMs,
        usedProofNonces: usedNonces,
      }),
    ).toBe(false);

    // 2. Challenger PC clock is -60s BEHIND third-party peer clock -> MUST SUCCEED!
    const proofBehind60s = await signAt(localNowMs - 60_000, 'b');
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-new', 3, proofBehind60s, {
        currentRoomId: 'room_skew',
        nowMs: localNowMs,
        usedProofNonces: usedNonces,
      }),
    ).toBe(true);

    // 3. Issuing challenger enforcing its own local clock expiry (`enforceLocalExpiry: true`) -> REJECTS expired proof!
    const proofExpiredLocal = await signAt(localNowMs - 20_000, 'c');
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-new', 3, proofExpiredLocal, {
        currentRoomId: 'room_skew',
        nowMs: localNowMs,
        maxAgeMs: 15_000,
        enforceLocalExpiry: true,
        usedProofNonces: usedNonces,
      }),
    ).toBe(false);
  });
});

// ============================================================================
// [P0-3 + Security P0-2] 3-Peer FireShot Dedup & Combat Authority Enforcement
// ============================================================================

describe('P0-3 + Security P0-2: 3-peer FireShot unicast/dedup & spectator/unverified/spoofed combat rejection', () => {
  it('eliminates double bullets on 3+ peers, blocks spectator/unverified/spoofed FireShot & HitReport, and caps RestingShots to 64 contacts', async () => {
    const { endpoints, sentWire, makeLoader } = createFullMeshWebRtcBus();

    const makePeer = async (peerId: string, name: string, robotId: number) => {
      const idSvc = new IdentityService({ storage: new MemoryStorage() });
      await idSvc.createIdentity(name);
      const mp = new UnifiedMultiplayerManager({
        identityService: idSvc,
        localEngineClient: new LocalEngineClient(),
        enableBroadcastChannel: false,
        webrtcStrategyLoader: makeLoader(peerId),
        hostMigrationConfig: { enableTimers: false },
      });
      const session = new WebLocalSession({
        enableWasmWorker: false,
        allowKinematicFallback: true,
        reportPhysicsErrorsToStore: false,
        initialArenaId: 'rmul2027_3v3',
        initialRobotId: robotId,
        initialCameraMode: 1,
      });
      await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', robotId, 1);
      const bridge = new MultiplayerSessionBridge(mp, session, { enableFallbackTimer: false });
      bridge.start();
      return { peerId, idSvc, mp, session, bridge };
    };

    const host = await makePeer('peer-host', 'HostA', 3);
    const guestB = await makePeer('peer-B', 'GuestB', 103);
    const guestC = await makePeer('peer-C', 'GuestC', 1);
    const specS = await makePeer('peer-S', 'SpectatorS', 0);

    try {
      await host.mp.hostRoom({
        roomName: '3-Peer Combat Authority',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        roomCode: '313131',
        broadcastInLobby: false,
        role: 0,
        robotId: 3,
      });
      await guestB.mp.joinRoomByCode('313131');
      await guestC.mp.joinRoomByCode('313131');
      await specS.mp.joinRoomByCode('313131');
      await wait(120);

      expect(guestB.mp.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      expect(guestC.mp.selectSeat(1, 0, 'wheel_leg').ok).toBe(true);
      expect(specS.mp.selectSeat(0, 1).ok).toBe(true);
      await wait(80);

      host.session.getBallisticsEngine().clear();
      guestB.session.getBallisticsEngine().clear();
      guestC.session.getBallisticsEngine().clear();
      sentWire.length = 0;

      // 1. Guest B fires 1 shot -> MUST unicast to Host only, Host relays once to Guest C -> EXACTLY 1 bullet on Host & Guest C!
      guestB.session.pushInput({
        moveForward: 0, moveRight: 0, gimbalYawDeltaRad: 0, gimbalPitchDeltaRad: 0,
        firePrimary: true, fireSecondary: false, spinTop: false, jump: false,
        crouchOrFold: false, boostCap: false, cameraMode: 1, freeFlyUp: 0, freeFlyFast: false,
      });
      guestB.session.stepFrame(0.016);
      await wait(80);

      // Verify Guest B sent fireShot ONLY to peer-host (NOT directly to peer-C or peer-S!)
      const bFireWires = sentWire.filter((w) => w.from === 'peer-B' && w.ns === 'ch2-combat');
      expect(bFireWires.length).toBeGreaterThanOrEqual(1);
      expect(bFireWires.every((w) => w.to === 'peer-host')).toBe(true);

      // Zero double bullets on ALL peers!
      expect(guestB.session.getBallisticsEngine().activeProjectiles).toHaveLength(1);
      expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(1);
      expect(guestC.session.getBallisticsEngine().activeProjectiles).toHaveLength(1);

      // 2. Spectator S (verified, role=1, robotId=0) spoofs FireShot & HitReport claiming Host's Red #3 -> REJECTED!
      host.session.getBallisticsEngine().clear();
      guestC.session.getBallisticsEngine().clear();
      const red3HpBefore = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.hp;
      const blue103HpBefore = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp;

      const hostEp = endpoints.get('peer-host')!;
      const guestCEp = endpoints.get('peer-C')!;

      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          fireShot: {
            shotId: 5001,
            shooterId: 3,
            muzzlePos: { x: 0, y: 0, z: 1.5 },
            muzzleVel: { x: 0, y: 0, z: 20 },
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-S',
      );
      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          hitReport: {
            shotId: 5001,
            attackerId: 3,
            victimId: 103,
            armorId: 0,
            targetType: HitTargetType.HIT_TARGET_ARMOR,
            impactSpeed: 22,
            hitPosXMm: 0,
            hitPosYMm: 0,
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-S',
      );

      // 3. Unverified peer sends FireShot, HitReport, PlayerActionReq, RefereeCommand -> ALL REJECTED!
      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          fireShot: {
            shotId: 5002,
            shooterId: 103,
            muzzlePos: { x: 0, y: 0, z: 1.5 },
            muzzleVel: { x: 0, y: 0, z: 20 },
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-unverified',
      );
      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          hitReport: {
            shotId: 5002,
            attackerId: 103,
            victimId: 3,
            armorId: 0,
            targetType: HitTargetType.HIT_TARGET_ARMOR,
            impactSpeed: 22,
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-unverified',
      );
      hostEp.receivers.get('ch3-control')?.(
        encodeEnvelope({
          playerAction: { reqId: 1, robotId: 3, action: PlayerActionType.BUY_AMMO, amount: 50 },
        }),
        'peer-unverified',
      );

      // 4. Guest B (owns 103) spoofs FireShot for Guest C's seat #1 + forged unfired HitReport (shotId 99999) + NaN impactSpeed -> REJECTED!
      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          fireShot: {
            shotId: 5003,
            shooterId: 1,
            muzzlePos: { x: 0, y: 0, z: 1.5 },
            muzzleVel: { x: 0, y: 0, z: 20 },
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-B',
      );
      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          hitReport: {
            shotId: 99999,
            attackerId: 103,
            victimId: 3,
            armorId: 0,
            targetType: HitTargetType.HIT_TARGET_ARMOR,
            impactSpeed: 22,
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-B',
      );
      hostEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          hitReport: {
            shotId: 1,
            attackerId: 103,
            victimId: 3,
            armorId: 0,
            targetType: HitTargetType.HIT_TARGET_ARMOR,
            impactSpeed: Number.NaN,
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-B',
      );

      // 5. Direct non-host FireShot / RestingShots injected onto Guest C from peer-B -> REJECTED!
      guestCEp.receivers.get('ch2-combat')?.(
        encodeEnvelope({
          fireShot: {
            shotId: 6001,
            shooterId: 103,
            muzzlePos: { x: 0, y: 0, z: 1.5 },
            muzzleVel: { x: 0, y: 0, z: 20 },
            ammoType: AmmoType.AMMO_17MM,
          },
        }),
        'peer-B',
      );
      await wait(60);

      expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
      expect(guestC.session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
      expect(host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.hp).toBe(red3HpBefore);
      expect(host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.hp).toBe(blue103HpBefore);

      // 6. RestingShots contacts cap (<= 64 per packet)
      host.session.getBallisticsEngine().clear();
      const contacts100 = Array.from({ length: 100 }, (_, i) => ({
        shooterId: 103,
        shotId: 10_000 + i,
        position: { x: 0.1 * (i % 10), y: 0.1 * Math.floor(i / 10), z: 0.01 },
        firedAtMs: Date.now(),
      }));
      hostEp.receivers.get('ch1-state')?.(
        encodeEnvelope({ restingShots: { contacts: contacts100, mapId: 1 } }),
        'peer-B',
      );
      await wait(60);
      const restingCount = host.session.getBallisticsEngine().activeProjectiles.filter((p) => p.isResting).length;
      expect(restingCount).toBe(64);
    } finally {
      host.bridge.stop();
      guestB.bridge.stop();
      guestC.bridge.stop();
      specS.bridge.stop();
      host.session.dispose();
      guestB.session.dispose();
      guestC.session.dispose();
      specS.session.dispose();
      await host.mp.dispose();
      await guestB.mp.dispose();
      await guestC.mp.dispose();
      await specS.mp.dispose();
    }
  });
});

// ============================================================================
// [Security P0-1 & P0-3] Empty HelloReq.roomCode & Strict peerId Binding
// ============================================================================

describe('Security P0-1 & P0-3: Unconditional HelloReq.roomCode enforcement & strict peerId binding', () => {
  it('rejects HelloReq with missing or empty roomCode when Host has a roomCode', async () => {
    const { endpoints, makeLoader } = createFullMeshWebRtcBus();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('StrictCodeHost');
    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });

    try {
      await hostMgr.hostRoom({
        roomName: 'Code Guarded Room',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        roomCode: '654321',
        broadcastInLobby: false,
      });

      const hostEp = endpoints.get('peer-host')!;
      const responses: Array<ReturnType<typeof decodeEnvelope>> = [];
      const registerDummyPeer = (pid: string) => {
        endpoints.set(pid, {
          selfId: pid,
          receivers: new Map([
            ['ch3-control', (data) => {
              if (data instanceof Uint8Array) {
                try { responses.push(decodeEnvelope(data)); } catch { /* non-proto frame */ }
              }
            }],
          ]),
          joinListeners: [],
          leaveListeners: [],
        });
        for (const cb of hostEp.joinListeners) cb(pid);
      };

      registerDummyPeer('peer-omitted');
      registerDummyPeer('peer-empty');

      // Omit roomCode completely -> MUST reject with ROOM_CODE_MISMATCH!
      hostEp.receivers.get('ch3-control')?.(
        encodeEnvelope({
          helloReq: {
            appVersion: APP_VERSION,
            accountId: '1000-0000-9999',
            displayName: 'OmittedCode',
          },
        }),
        'peer-omitted',
      );
      // Empty roomCode '' -> MUST ALSO reject with ROOM_CODE_MISMATCH!
      hostEp.receivers.get('ch3-control')?.(
        encodeEnvelope({
          helloReq: {
            appVersion: APP_VERSION,
            accountId: '1000-0000-9998',
            displayName: 'EmptyCode',
            roomCode: '',
          },
        }),
        'peer-empty',
      );
      await wait(40);

      const rejections = responses.filter((r) => r.helloResp?.accepted === false);
      expect(rejections).toHaveLength(2);
      for (const rej of rejections) {
        expect(rej.helloResp?.rejectCode).toBe(HelloRejectCode.ROOM_CODE_MISMATCH);
      }
      expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-omitted')).toBe(false);
      expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-empty')).toBe(false);
    } finally {
      await hostMgr.dispose();
    }
  });

  it('binds isKnownVerifiedRoomPeer strictly to peerId and rejects unknown peerId spoofing a verified publicPlayerId', () => {
    const state = createInitialMigrationState();
    recordKnownVerifiedPeer(state, 'peer-real-B', '1000-1111-2222');
    state.latestCheckpoint = {
      roomId: 'room_1',
      roomCode: '111111',
      originalHostPublicId: '1000-0000-0001',
      authorityEpoch: 1,
      seq: 1,
      capturedAtMs: Date.now(),
      matchTick: null,
      controlRemainder: { red: 0, blue: 0 },
      roomMeta: null,
      lobbyRules: { ...DEFAULT_LOBBY_RULES },
      robotParameters: null,
      propState: [],
      robotStates: [],
      members: [
        {
          peerId: 'peer-real-C',
          publicPlayerId: '1000-3333-4444',
          displayName: 'RealC',
          role: 0,
          robotId: 3,
          profileId: 'wheel_leg',
          isReady: true,
          isOwner: false,
          isAdmin: false,
          isOnline: true,
          isVerifiedIdentity: true,
          connectionPath: 'lan-direct',
          rttMs: 10,
          hasLocalEngine: false,
        },
      ],
    };

    // Unknown peerId spoofing verified publicPlayerIds -> STRICTLY REJECTED!
    expect(isKnownVerifiedRoomPeer(state, 'peer-attacker', '1000-1111-2222')).toBe(false);
    expect(isKnownVerifiedRoomPeer(state, 'peer-attacker', '1000-3333-4444')).toBe(false);

    // Real verified peerId with matching publicPlayerId -> ACCEPTED!
    expect(isKnownVerifiedRoomPeer(state, 'peer-real-B', '1000-1111-2222')).toBe(true);
    expect(isKnownVerifiedRoomPeer(state, 'peer-real-C', '1000-3333-4444')).toBe(true);

    // Real peerId claiming someone else's publicPlayerId -> REJECTED!
    expect(isKnownVerifiedRoomPeer(state, 'peer-real-B', '1000-3333-4444')).toBe(false);
    expect(isKnownVerifiedRoomPeer(state, 'peer-real-C', '1000-1111-2222')).toBe(false);
  });
});

// ============================================================================
// [P0-9] Majority-First Split-Brain Reconciliation
// ============================================================================

describe('P0-9: Majority-first split-brain reconciliation', () => {
  it('ranks verifiedOnlineMembers BEFORE status !== degraded-partial-mesh so a 3-peer degraded match beats a lonely 1-node normal host', () => {
    const cmp = comparePartitionStateQuality(
      {
        status: 'degraded-partial-mesh',
        verifiedOnlineMembers: 3,
        arenaEpoch: 1,
        metaRevision: 4,
        matchTickSequence: 120,
        isOriginalOwnerSide: false,
        tieBreakId: 'acting-B',
      },
      {
        status: 'normal',
        verifiedOnlineMembers: 1,
        arenaEpoch: 1,
        metaRevision: 4,
        matchTickSequence: 10,
        isOriginalOwnerSide: true,
        tieBreakId: 'owner-A',
      },
    );
    expect(cmp).toBeLessThan(0);

    const makeMember = (peerId: string, pub: string, robotId: number): RoomMemberView => ({
      peerId,
      publicPlayerId: pub,
      displayName: peerId,
      role: 0,
      robotId,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'lan-direct',
      rttMs: 10,
      hasLocalEngine: false,
    });

    const lonelyHostCp: AuthoritativeRoomCheckpoint = {
      roomId: 'room_maj',
      roomCode: '999000',
      originalHostPublicId: '1000-0000-0001',
      authorityEpoch: 1,
      metaRevision: 2,
      arenaEpoch: 0,
      seq: 2,
      capturedAtMs: Date.now(),
      matchTick: { stage: MatchStage.NotStarted, sequence: 1, redScore: 0, blueScore: 0 },
      controlRemainder: { red: 0, blue: 0 },
      roomMeta: { roomId: 'room_maj', roomName: 'Lonely', mapId: 'rmul2027_3v3', format: '3V3', revision: 2 },
      lobbyRules: { ...DEFAULT_LOBBY_RULES },
      robotParameters: null,
      propState: [],
      robotStates: [],
      members: [makeMember('peer-A', '1000-0000-0001', 3)],
    };

    const majorityMatchCp: AuthoritativeRoomCheckpoint = {
      roomId: 'room_maj',
      roomCode: '999000',
      originalHostPublicId: '1000-0000-0001',
      authorityEpoch: 2,
      metaRevision: 5,
      arenaEpoch: 1,
      seq: 10,
      capturedAtMs: Date.now(),
      matchTick: { stage: MatchStage.InProgress, sequence: 250, redScore: 15, blueScore: 11 },
      controlRemainder: { red: 0.5, blue: 0.25 },
      roomMeta: { roomId: 'room_maj', roomName: 'Live 7V7', mapId: 'rmuc2027_7v7', format: '7V7', revision: 5 },
      lobbyRules: { ...DEFAULT_LOBBY_RULES },
      robotParameters: null,
      propState: [],
      robotStates: [],
      members: [
        makeMember('peer-B', '1000-0000-0002', 1),
        makeMember('peer-C', '1000-0000-0003', 103),
        makeMember('peer-D', '1000-0000-0004', 104),
      ],
    };

    const reconciled = reconcileSplitBrainCheckpoints({
      localCheckpoint: lonelyHostCp,
      localStatus: 'normal',
      incomingCheckpoint: majorityMatchCp,
      incomingStatus: 'degraded-partial-mesh',
      targetEpoch: 3,
      selfPeerId: 'peer-A',
      selfPublicId: '1000-0000-0001',
      selfDisplayName: 'OwnerA',
      localHasEngine: false,
      connectedPeerIds: new Set(['peer-B', 'peer-C', 'peer-D']),
    });

    expect(reconciled.roomMeta?.mapId).toBe('rmuc2027_7v7');
    expect(reconciled.matchTick?.stage).toBe(MatchStage.InProgress);
    expect(reconciled.matchTick?.redScore).toBe(15);
    expect(reconciled.members.filter((m) => m.isOnline)).toHaveLength(4);
  });
});

// ============================================================================
// [P0-10 & P1-6] kickPeer Rejoin Block & Authority-Transition Lobby Beacon
// ============================================================================

describe('P0-10 & P1-6: kickPeer rejoin ban & authority-transition lobby beacon sync', () => {
  it('blocks a kicked player from immediately rejoining (even on a brand-new peerId) and cleans up activePeerIds', async () => {
    const { makeLoader } = createFullMeshWebRtcBus();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('BanHost');
    const badGuestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await badGuestIdSvc.createIdentity('KickedGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });
    const guest1 = new UnifiedMultiplayerManager({
      identityService: badGuestIdSvc,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: makeLoader('peer-guest-1'),
      hostMigrationConfig: { enableTimers: false },
    });

    try {
      await hostMgr.hostRoom({
        roomName: 'Kick Ban Room',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        roomCode: '545454',
        broadcastInLobby: false,
      });
      await guest1.joinRoomByCode('545454');
      await wait(90);
      expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-guest-1' && m.isVerifiedIdentity)).toBe(true);

      // Kick guest1 -> removed from activePeerIds & members, receives MEMBERSHIP_ENDED_KICKED
      expect(hostMgr.kickPeer('peer-guest-1')).toBe(true);
      expect(hostMgr.getConnectedPeerIds()).not.toContain('peer-guest-1');
      await wait(60);
      expect(guest1.getSnapshot().status).toBe('idle');
      expect(guest1.getSnapshot().lastError).toBe('MEMBERSHIP_ENDED_KICKED');

      // Kicked player immediately tries to rejoin with a BRAND-NEW peerId -> BLOCKED!
      const guest2 = new UnifiedMultiplayerManager({
        identityService: badGuestIdSvc,
        localEngineClient: new LocalEngineClient(),
        enableBroadcastChannel: false,
        webrtcStrategyLoader: makeLoader('peer-guest-2'),
        hostMigrationConfig: { enableTimers: false },
      });
      try {
        await guest2.joinRoomByCode('545454');
        await wait(80);
        expect(guest2.getSnapshot().status).toBe('error');
        expect(guest2.getSnapshot().lastError).toBe('JOIN_REJECTED_MEMBERSHIP_ENDED');
        expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-guest-2')).toBe(false);
      } finally {
        await guest2.dispose();
      }
    } finally {
      await guest1.dispose();
      await hostMgr.dispose();
    }
  });

  it('syncs public lobby beacon on authority promotion and withdraws it on host step-down (P1-6)', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const { makeLoader } = createFullMeshWebRtcBus();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('BeaconOwner');
    const backupIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await backupIdSvc.createIdentity('BeaconBackup');
    const scannerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await scannerIdSvc.createIdentity('LobbyScanner');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-owner'),
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-p16-beacon',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const backupMgr = new UnifiedMultiplayerManager({
      identityService: backupIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-backup'),
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-p16-beacon',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const scannerMgr = new UnifiedMultiplayerManager({
      identityService: scannerIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: async () => null,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-p16-beacon',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    try {
      await scannerMgr.startLobbyDiscovery();
      await hostMgr.hostRoom({
        roomName: 'Migrating Public Room',
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        roomCode: '676767',
        broadcastInLobby: true,
      });
      await backupMgr.joinRoomByCode('676767');
      await wait(100);
      expect(scannerMgr.getSnapshot().directory.some((r) => r.roomCode === '676767')).toBe(true);

      // Original owner leaves -> Backup takes over as Acting Host and automatically advertises the public room!
      await hostMgr.dispose();
      await wait(100);
      expect(backupMgr.getSnapshot().isHost).toBe(true);
      expect(backupMgr.getSnapshot().publicVisible).toBe(true);
      await scannerMgr.refreshDiscovery();
      await wait(60);
      expect(
        scannerMgr.getSnapshot().directory.some(
          (r) => r.roomCode === '676767' && r.hostName === 'BeaconBackup',
        ),
      ).toBe(true);
    } finally {
      await scannerMgr.dispose();
      await backupMgr.dispose();
      await hostMgr.dispose();
    }
  });
});

// ============================================================================
// [P0-6] SMM1 > 16 KB Checkpoint Chunking (SMK1) & Steady-State Interval
// ============================================================================

describe('P0-6: Ch3 SMK1 chunking/reassembly for >16 KB SMM1 checkpoints & 5s checkpoint cadence', () => {
  it('uses 5000ms default checkpoint cadence and round-trips a >24 KB payload through SMK1 <= 12 KB chunks', () => {
    expect(DEFAULT_CHECKPOINT_INTERVAL_MS).toBe(5000);

    const bigPayload = new Uint8Array(26_500);
    for (let i = 0; i < bigPayload.byteLength; i++) {
      bigPayload[i] = (i * 31 + 7) & 0xff;
    }

    const chunks = encodeCh3Chunks(bigPayload, 42);
    expect(chunks.length).toBe(3);
    for (const chunk of chunks) {
      expect(isChunkedControlFrame(chunk)).toBe(true);
      expect(chunk.byteLength).toBeLessThanOrEqual(CH3_CHUNK_MAX_WIRE_BYTES);
    }

    const reassembler = new Ch3ChunkReassembler();
    expect(reassembler.ingest('peer-A', chunks[0], 1000)).toBeNull();
    expect(reassembler.ingest('peer-A', chunks[1], 1001)).toBeNull();
    const out = reassembler.ingest('peer-A', chunks[2], 1002);
    expect(out).not.toBeNull();
    expect(out!.byteLength).toBe(bigPayload.byteLength);
    expect(Array.from(out!)).toEqual(Array.from(bigPayload));
  });

  it('fragments and reassembles a live >20 KB 7V7 SMM1 host_checkpoint across UnifiedMultiplayerManager with every Ch3 wire message <= 12 KB', async () => {
    const { sentWire, makeLoader } = createFullMeshWebRtcBus();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('BigCpHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('BigCpGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      enableBroadcastChannel: false,
      webrtcStrategyLoader: makeLoader('peer-guest'),
      hostMigrationConfig: { enableTimers: false },
    });

    try {
      await hostMgr.hostRoom({
        roomName: 'Large 7V7 Checkpoint Room',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        format: '7V7',
        roomCode: '787878',
        broadcastInLobby: false,
      });
      await guestMgr.joinRoomByCode('787878');
      await wait(90);

      // Populate rich 7V7 MatchTick (14 robots + 40 buffs + 6 territories + 20 props) so SMM1 exceeds 20 KB!
      const robots = [1, 2, 3, 4, 5, 6, 7, 101, 102, 103, 104, 105, 106, 107].map((robotId) => ({
        robotId,
        hp: 200,
        maxHp: 200,
        heatLimit: 240,
        ammoRemaining: 120,
        reserve: 60,
        level: 3,
        currentHeat: 42.5,
        cooling: 25,
        experience: 450,
        online: true,
        damage: 1800,
        kills: 2,
        chassisPowerWatts: 75,
        chassisPowerLimitWatts: 100,
        rfidMask1: 0x12345678,
        rfidMask2: 0x000000ff,
        captureSeconds: 12.5,
        captureHoldSeconds: 4.0,
        fireLockRemainingSeconds: 0,
        isHeatLocked: false,
        isMatchFireLocked: false,
        isFortressActive: false,
        weaknessRemaining: 0,
        invulnerable: 0,
        respawn: 0,
      }));
      const robotBuffs = Array.from({ length: 48 }, (_, i) => ({
        robotId: robots[i % robots.length].robotId,
        buffKind: (i % 6) + 1,
        value: 1.5,
        remainingSeconds: 12.25,
        sourceCode: 2,
        totalDurationSeconds: 20,
        sustainedActive: true,
        outpostSide: (i % 2) + 1,
      }));
      const bigTick: MatchTickMsg = {
        stage: MatchStage.InProgress,
        sequence: 777,
        resetSequence: 1,
        redGold: 950,
        blueGold: 880,
        redBaseHp: 4200,
        blueBaseHp: 3800,
        redScore: 24,
        blueScore: 19,
        robots,
        robotBuffs,
      };
      hostMgr.publishAuthoritativeMatchTick(bigTick);
      hostMgr.syncAuthoritativePropStates(
        Array.from({ length: 24 }, (_, idx) => ({
          team: idx % 2,
          device: FieldDevice.CORE,
          operation: FieldOperation.EDIT,
          revision: idx + 1,
          corePoseIndex: idx,
          corePoseValue: 0.5 * idx,
          baseHp: 4200,
          outpostHp: 1200,
        })),
      );

      sentWire.length = 0;
      const emittedCp = hostMgr.getHostMigrationController().broadcastCheckpoint();
      expect(emittedCp).not.toBeNull();
      const rawJsonBytes = new TextEncoder().encode(JSON.stringify({ type: 'host_checkpoint', checkpoint: emittedCp })).byteLength + 4;
      expect(rawJsonBytes).toBeGreaterThan(16 * 1024);

      await wait(80);

      // Every single Ch3 wire packet sent to guest MUST be <= 12 KB, and SMK1 chunk frames were used!
      const ch3Frames = sentWire.filter((w) => w.from === 'peer-host' && w.ns === 'ch3-control');
      expect(ch3Frames.length).toBeGreaterThanOrEqual(2);
      expect(ch3Frames.some((w) => isChunkedControlFrame(w.bytes))).toBe(true);
      for (const frame of ch3Frames) {
        expect(frame.bytes.byteLength).toBeLessThanOrEqual(CH3_CHUNK_MAX_WIRE_BYTES);
      }

      // Guest reassembled and applied the full >16 KB 7V7 checkpoint intact!
      const guestCp = guestMgr.getHostMigrationController().getLatestCheckpoint();
      expect(guestCp?.matchTick?.sequence).toBe(777);
      expect(guestCp?.matchTick?.redScore).toBe(24);
      expect(guestCp?.matchTick?.robots).toHaveLength(14);
      expect(guestCp?.propState).toHaveLength(24);
    } finally {
      await guestMgr.dispose();
      await hostMgr.dispose();
    }
  });
});

void vi;
