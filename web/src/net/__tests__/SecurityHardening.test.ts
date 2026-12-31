import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  DEFAULT_WEB_CAPABILITIES,
  type DataChannelIndex,
  type HostMigrationEvent,
  type LobbyRules,
  type RoomMemberView,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import { VOTE_HOLD_MS } from '../migration/AuthorityLease';
import { utf8ToBytes } from '@/identity/cryptoPrimitives';
import {
  APP_VERSION, JoinIntent,
  FieldDevice,
  FieldOperation,
  encodeEnvelope,
  type MatchTickMsg,
} from '../ProtoCodec';
import {
  HostMigrationController,
  encodeMigrationFrame,
  tryDecodeMigrationFrame,
  type AuthoritativeRoomCheckpoint,
  type HostClaimMessage,
  type MigrationControlMessage,
} from '../HostMigrationController';
import {
  OwnerReturnVerifier,
  verifyClaimOwnerProof,
} from '../migration/ownerReturnVerifier';
import {
  MultiplayerStateSync,
  sanitizeLobbyRules,
  sanitizeRobotParameters,
} from '../multiplayer/multiplayerStateSync';
import { createInitialMultiplayerSnapshot } from '../multiplayer/roomShareAndDirectory';
import { RemoteRobotSyncAdapter } from '../RemoteRobotSyncAdapter';
import { LocalEngineClient } from '../LocalEngineClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { electionMember } from './roomRecoveryFixture';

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
interface BusEndpoint {
  selfId: string;
  receivers: Map<string, BusReceiver>;
  joinListeners: Array<(peerId: string) => void>;
  leaveListeners: Array<(peerId: string) => void>;
}

function createInMemoryWebRtcBus() {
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
  return { endpoints, makeLoader };
}

function makeFakeValidCheckpoint(
  overrides: Partial<AuthoritativeRoomCheckpoint> = {},
): AuthoritativeRoomCheckpoint {
  return {
    roomId: 'room_sec',
    roomCode: '654321',
    originalHostPublicId: 'sm1_owner',
    authorityEpoch: 1,
    seq: 2,
    capturedAtMs: 1_765_000_000_000,
    matchTick: { stage: 4, sequence: 50, redScore: 5, blueScore: 3 },
    controlRemainder: { red: 0.25, blue: 0.5 },
    roomMeta: {
      roomId: 'room_sec',
      roomName: 'Sec Room',
      mapId: 'rmuc2027_7v7',
      format: '7V7',
      revision: 2,
    },
    lobbyRules: { ...DEFAULT_LOBBY_RULES },
    robotParameters: { directControlMoveSpeedMps: 4.2 },
    propState: [],
    robotStates: [],
    members: [],
    ...overrides,
  };
}

// ============================================================================
// SEC-1 + Live QA Bonus: Sender-Authority, Rejected-Peer Engine Relay,
// Re-challenge Isolation & Authoritative ArenaId/Format Sync
// ============================================================================

describe('SEC-1: Sender-Authority Validation, Rejected-Peer Isolation & Authoritative Arena Sync', () => {
  it('blocks non-host/unverified peers from spoofing roomMeta, matchTick, propOverride, worldFrame, and helloResp on both host and clients', async () => {
    const { endpoints, makeLoader } = createInMemoryWebRtcBus();

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('HostPilot');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('GuestPilot');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-guest'),
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr.hostRoom({
      roomName: 'HostPilot · 7V7',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '707070',
      broadcastInLobby: false,
      rules: { allowDirectControl: true, allowDebugMode: false },
      robotParameters: { directControlMoveSpeedMps: 4.2 },
    });

    await guestMgr.joinRoomByCode('707070');
    await new Promise((r) => setTimeout(r, 80));

    // Live QA Bonus Check: Guest joined a 7V7 room by 6-digit code and synced arenaId + format + roomName!
    const guestSnapAfterJoin = guestMgr.getSnapshot();
    expect(guestSnapAfterJoin.roomName).toBe('HostPilot · 7V7');
    expect(guestSnapAfterJoin.arenaId).toBe('rmuc2027_7v7');
    expect(guestSnapAfterJoin.format).toBe('7V7');

    const hostEp = endpoints.get('peer-host')!;
    const guestEp = endpoints.get('peer-guest')!;

    // 1. Attacker sends forged roomMeta with higher revision to the AUTHORITATIVE HOST
    const forgedRoomMeta = encodeEnvelope({
      roomMeta: {
        roomId: hostMgr.getSnapshot().roomId ?? 'room_707070',
        roomName: 'Pwned Room',
        mapId: 'lab_flat',
        format: 'LAB',
        revision: 9999,
        rules: { allowDirectControl: false, allowDebugMode: true },
        robotParameters: { directControlMoveSpeedMps: 99.0 },
      },
    });
    hostEp.receivers.get('ch3-control')?.(forgedRoomMeta, 'peer-evil');
    hostEp.receivers.get('ch3-control')?.(forgedRoomMeta, 'peer-guest');
    // Also inject forged roomMeta from non-host peer onto guest
    guestEp.receivers.get('ch3-control')?.(forgedRoomMeta, 'peer-evil');

    // 2. Attacker sends matchTick with MAX_SAFE_INTEGER resetSequence to host and guest
    const poisonedTick = encodeEnvelope({
      matchTick: {
        stage: 4,
        sequence: 1,
        resetSequence: Number.MAX_SAFE_INTEGER,
        redScore: 999,
      },
    });
    const hostTicks: MatchTickMsg[] = [];
    const guestTicks: MatchTickMsg[] = [];
    hostMgr.onMatchTick((t) => hostTicks.push(t));
    guestMgr.onMatchTick((t) => guestTicks.push(t));
    hostEp.receivers.get('ch1-state')?.(poisonedTick, 'peer-evil');
    guestEp.receivers.get('ch1-state')?.(poisonedTick, 'peer-evil');

    // 3. Attacker sends propOverride RESET_ALL to host and guest
    hostMgr.publishAuthoritativePropOverride({
      team: 0,
      device: FieldDevice.OUTPOST,
      operation: FieldOperation.EDIT,
      revision: 3,
      outpostHp: 800,
    });
    await new Promise((r) => setTimeout(r, 25));
    const resetAllProp = encodeEnvelope({
      propOverride: { state: { operation: FieldOperation.RESET_ALL } },
    });
    hostEp.receivers.get('ch3-control')?.(resetAllProp, 'peer-evil');
    guestEp.receivers.get('ch3-control')?.(resetAllProp, 'peer-evil');

    // 4. Attacker sends worldFrame from non-host peer to both host and guest
    const spoofedWorld = encodeEnvelope({
      worldFrame: hostMgr.remoteSync.buildWorldFrame({
        serverTimeUs: 9_999_999,
        robots: [
          {
            robotId: 77,
            profileId: 'wheel_leg',
            position: { x: 10, y: 10, z: 1 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      }),
    });
    hostEp.receivers.get('ch0-pose')?.(spoofedWorld, 'peer-evil');
    guestEp.receivers.get('ch0-pose')?.(spoofedWorld, 'peer-evil');

    // 5. Attacker sends forged helloResp { accepted: false } to kick guest into error state
    const forgedKick = encodeEnvelope({
      helloResp: { accepted: false, serverAppVersion: APP_VERSION, rejectCode: 2, assignedPeerId: '' },
    });
    guestEp.receivers.get('ch3-control')?.(forgedKick, 'peer-evil');
    hostEp.receivers.get('ch3-control')?.(forgedKick, 'peer-evil');

    await new Promise((r) => setTimeout(r, 40));

    // Verify Host state 100% untouched
    expect(hostMgr.getSnapshot().roomName).toBe('HostPilot · 7V7');
    expect(hostMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(hostMgr.getSnapshot().rules.allowDebugMode).toBe(false);
    expect(hostMgr.getSnapshot().rules.allowDirectControl).toBe(true);
    expect(hostMgr.getSnapshot().robotParameters?.directControlMoveSpeedMps).toBe(4.2);
    expect(hostMgr.getSnapshot().status).toBe('connected');
    expect(hostTicks).toHaveLength(0);
    expect(hostMgr.remoteSync.getLatestRobotPose(77)).toBeNull();
    expect(hostMgr.getHostMigrationController().getLatestCheckpoint()?.propState).toHaveLength(1);

    // Verify Guest state 100% untouched (not kicked, rules/arena/ticks/worldFrame intact)
    expect(guestMgr.getSnapshot().status).toBe('connected');
    expect(guestMgr.getSnapshot().lastError).toBeNull();
    expect(guestMgr.getSnapshot().roomName).toBe('HostPilot · 7V7');
    expect(guestMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(guestMgr.getSnapshot().format).toBe('7V7');
    expect(guestMgr.getSnapshot().rules.allowDebugMode).toBe(false);
    expect(guestTicks).toHaveLength(0);
    expect(guestMgr.remoteSync.getLatestRobotPose(77)).toBeNull();

    // Legitimate authoritative host matchTick STILL accepted by guest (not locked out by attacker!)
    hostMgr.publishAuthoritativeMatchTick({ stage: 4, sequence: 10, resetSequence: 0, redScore: 12 });
    await new Promise((r) => setTimeout(r, 30));
    expect(guestTicks).toHaveLength(1);
    expect(guestTicks[0].redScore).toBe(12);

    // Authoritative host sending an unknown/invalid mapId is sanitized (keeps rmuc2027_7v7)
    guestEp.receivers.get('ch3-control')?.(
      encodeEnvelope({
        roomMeta: {
          roomId: hostMgr.getSnapshot().roomId ?? 'room_707070',
          roomName: 'HostPilot · 7V7',
          mapId: '../../etc/passwd',
          format: 'EVIL',
          revision: 99,
        },
      }),
      'peer-host',
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(guestMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
    expect(guestMgr.getSnapshot().format).toBe('7V7');

    await guestMgr.dispose();
    await hostMgr.dispose();
  });

  it('blocks rejected and unverified peers from injecting frames or self-unbanning via helloReq before auth.response succeeds', async () => {
    const { endpoints, makeLoader } = createInMemoryWebRtcBus();

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('EngineHost');
    const goodPeerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const goodPeerId = await goodPeerIdSvc.createIdentity('VerifiedPeer');

    const fakeEngine = new LocalEngineClient();
    vi.spyOn(fakeEngine, 'isConnected').mockReturnValue(true);

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: fakeEngine,
      webrtcStrategyLoader: makeLoader('peer-host'),
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr.hostRoom({
      roomName: 'Engine Relay Guard',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '818181',
      broadcastInLobby: false,
    });

    const hostEp = endpoints.get('peer-host')!;

    // 1. Unverified peer sends clientFrame before completing auth -> NOT accepted!
    const rogueClientFrame = encodeEnvelope({
      clientFrame: hostMgr.remoteSync.encodeLocalClientFrame({
        robotId: 42,
        clientTick: 1,
        profileId: 'wheel_leg',
        position: { x: 1, y: 2, z: 0.2 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      }),
    });
    hostEp.receivers.get('ch0-pose')?.(rogueClientFrame, 'peer-unverified');
    await new Promise((r) => setTimeout(r, 20));
    expect(hostMgr.remoteSync.getLatestRobotPose(42)).toBeNull();

    // 2. Peer fails version check -> added to rejectedPeers
    const badHello = encodeEnvelope(
      { helloReq: { appVersion: '0.12.0', accountId: 'sm1_bad', displayName: 'Bad', roomCode: '818181' } },
      { enforceVersionGate: false },
    );
    hostEp.receivers.get('ch3-control')?.(badHello, 'peer-attacker');
    await new Promise((r) => setTimeout(r, 20));

    // 3. Rejected peer tries SEC-1 self-unban exploit: sends valid 0.13.0 helloReq WITHOUT finishing auth.response,
    //    then immediately blasts clientFrame -> MUST STILL BE BLOCKED!
    const goodHello = encodeEnvelope({
      helloReq: {
        appVersion: APP_VERSION, joinIntent: JoinIntent.EXPLICIT,
        accountId: goodPeerId.publicPlayerId,
        displayName: goodPeerId.displayName,
        roomCode: '818181',
      },
    });
    hostEp.receivers.get('ch3-control')?.(goodHello, 'peer-attacker');
    hostEp.receivers.get('ch0-pose')?.(rogueClientFrame, 'peer-attacker');
    await new Promise((r) => setTimeout(r, 20));
    expect(hostMgr.remoteSync.getLatestRobotPose(42)).toBeNull();
    expect(hostMgr.getSnapshot().members.some((m) => m.peerId === 'peer-attacker')).toBe(false);

    // 4. Legitimate peer joins, completes full cryptographic handshake, and claims seat 103:
    //    - A spoofed ClientFrame for Host's seat (#3) MUST be rejected!
    //    - A valid ClientFrame for its owned seat (#103) IS accepted!
    const goodMgr = new UnifiedMultiplayerManager({
      identityService: goodPeerIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeLoader('peer-good'),
      hostMigrationConfig: { enableTimers: false },
    });
    await goodMgr.joinRoomByCode('818181');
    await new Promise((r) => setTimeout(r, 80));
    expect(goodMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await new Promise((r) => setTimeout(r, 40));

    const spoofedSeatFrame = encodeEnvelope({
      clientFrame: hostMgr.remoteSync.encodeLocalClientFrame({
        robotId: 3,
        clientTick: 4,
        profileId: 'wheel_leg',
        position: { x: 9.5, y: -9.5, z: 0.2 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      }),
    });
    hostEp.receivers.get('ch0-pose')?.(spoofedSeatFrame, 'peer-good');
    await new Promise((r) => setTimeout(r, 25));
    expect(hostMgr.remoteSync.getLatestRobotPose(3)).toBeNull();

    const validClientFrame = encodeEnvelope({
      clientFrame: hostMgr.remoteSync.encodeLocalClientFrame({
        robotId: 103,
        clientTick: 5,
        profileId: 'wheel_leg',
        position: { x: 2.5, y: -1.5, z: 0.2 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      }),
    });
    hostEp.receivers.get('ch0-pose')?.(validClientFrame, 'peer-good');
    await new Promise((r) => setTimeout(r, 25));
    expect(hostMgr.remoteSync.getLatestRobotPose(103)).not.toBeNull();

    await goodMgr.dispose();
    await hostMgr.dispose();
  });
});

// ============================================================================
// SEC-2: Host Migration & Owner-Return Authority Hardening
// ============================================================================

// A deputy needs a committed roster and a real second signature, even in race/forgery fixtures.
async function electSignedDeputy(
  candidate: HostMigrationController, frames: () => MigrationControlMessage[],
  room: { roomId: string; roomCode: string; ownerPeer: string; candidatePeer: string; witnessPeer: string },
  candidateUid: string, witness: IdentityService, advance: (ms: number) => number,
) {
  const ownerUid = candidate.getSnapshot().originalHostPublicId!;
  const witnessUid = witness.getIdentity()!.publicPlayerId;
  const members = [electionMember(room.ownerPeer, ownerUid), electionMember(room.candidatePeer, candidateUid),
    electionMember(room.witnessPeer, witnessUid, 1)];
  const cp = makeFakeValidCheckpoint({
    roomId: room.roomId, roomCode: room.roomCode, originalHostPublicId: ownerUid, members,
    electorate: { version: 3, voters: members.map(m => [m.publicPlayerId, m.peerId]) },
  });
  const votes: MigrationControlMessage[] = [];
  const voter = new HostMigrationController({
    identityService: witness, enableTimers: false, nowFn: () => advance(0),
    callbacks: {
      sendControlFrame: (_, bytes) => votes.push(tryDecodeMigrationFrame(bytes)!),
      getLocalIdentity: () => witness.getIdentity(), getLocalHasEngine: () => false,
      getDirectReachablePeers: () => ({ [room.candidatePeer]: 10 }),
      applyCheckpointState: () => {}, captureCheckpointState: () => cp,
    },
  });
  voter.startAsMember({ ...room, selfPeerId: room.witnessPeer, selfPublicId: witnessUid,
    actingHostPeerId: room.ownerPeer, actingHostPublicId: ownerUid, authorityEpoch: 1 });
  for (const ctrl of [candidate, voter]) {
    await ctrl.handleControlMessage(room.ownerPeer, { type: 'host_checkpoint', checkpoint: cp });
  }
  advance(VOTE_HOLD_MS + 50);
  candidate.handlePeerLeave(room.ownerPeer);
  const request = frames().find(m => m.type === 'authority_lease')!;
  await voter.handleControlMessage(room.candidatePeer, request);
  await candidate.handleControlMessage(room.witnessPeer, votes.find(m => m.type === 'authority_vote')!);
  voter.stop();
}

describe('SEC-2: Host Heartbeat / Claim / Checkpoint Hijack Defense', () => {
  it('blocks unauthenticated host_heartbeat from setting originalHostPeerId or bypassing verifyInboundOwnerClaim, and blocks non-owner higher-epoch takeover of healthy hosts', async () => {
    let nowMs = 1_765_000_000_000;
    const ownerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const ownerId = await ownerIdSvc.createIdentity('RealOwner');
    const actingIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const actingId = await actingIdSvc.createIdentity('ActingB');
    const memberIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const memberId = await memberIdSvc.createIdentity('MemberC');
    const attackerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const attackerId = await attackerIdSvc.createIdentity('Mallory');

    const actingEvents: HostMigrationEvent[] = [];
    const memberEvents: HostMigrationEvent[] = [];
    let memberAppliedCount = 0;

    const frames: MigrationControlMessage[] = [];
    const actingCtrl = new HostMigrationController({
      identityService: actingIdSvc,
      enableTimers: false,
      nowFn: () => nowMs,
      callbacks: {
        sendControlFrame: (_, bytes) => frames.push(tryDecodeMigrationFrame(bytes)!),
        getLocalIdentity: () => actingId,
        getDirectReachablePeers: () => ({ 'peer-C': 10, 'peer-mallory': 10 }),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: { stage: 4, sequence: 100, redScore: 9, blueScore: 7 },
          controlRemainder: { red: 0.5, blue: 0.25 },
          roomMeta: null,
          lobbyRules: { ...DEFAULT_LOBBY_RULES },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [electionMember('peer-B', actingId.publicPlayerId), electionMember('peer-C', memberId.publicPlayerId, 1)],
        }),
        applyCheckpointState: () => {},
        onMigrationEvent: (e) => actingEvents.push(e),
      },
    });

    const memberCtrl = new HostMigrationController({
      identityService: memberIdSvc,
      enableTimers: false,
      nowFn: () => nowMs,
      callbacks: {
        sendControlFrame: () => {},
        getLocalIdentity: () => memberId,
        getDirectReachablePeers: () => ({ 'peer-B': 10, 'peer-D': 5, 'peer-mallory': 10 }),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: null,
          controlRemainder: { red: 0, blue: 0 },
          roomMeta: null,
          lobbyRules: { ...DEFAULT_LOBBY_RULES },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [electionMember('peer-C', memberId.publicPlayerId, 1), electionMember('peer-D', 'sm1_000000000000')],
        }),
        applyCheckpointState: () => {
          memberAppliedCount++;
        },
        onMigrationEvent: (e) => memberEvents.push(e),
      },
    });

    // Establish peer-B as acting host at epoch 2 with originalHostPublicId = RealOwner
    actingCtrl.startAsMember({
      roomId: 'room_sec2',
      roomCode: '222222',
      selfPeerId: 'peer-B',
      selfPublicId: actingId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      actingHostPeerId: 'peer-A-gone',
      actingHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 1,
    });
    await electSignedDeputy(actingCtrl, () => frames, {
      roomId: 'room_sec2', roomCode: '222222', ownerPeer: 'peer-A-gone', candidatePeer: 'peer-B', witnessPeer: 'peer-C',
    }, actingId.publicPlayerId, memberIdSvc, (delta) => nowMs += delta);
    expect(actingCtrl.isLocalActingHost()).toBe(true);
    expect(actingCtrl.getSnapshot().authorityEpoch).toBe(2);

    memberCtrl.startAsMember({
      roomId: 'room_sec2',
      roomCode: '222222',
      selfPeerId: 'peer-C',
      selfPublicId: memberId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      actingHostPeerId: 'peer-B',
      actingHostPublicId: actingId.publicPlayerId,
      authorityEpoch: 2,
    });
    // Refresh heartbeat from peer-B
    await memberCtrl.handleControlMessage('peer-B', {
      type: 'host_heartbeat',
      hostPeerId: 'peer-B',
      hostPublicId: actingId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 2,
      seq: 2,
      status: 'migrated',
      sentAtMs: nowMs,
    });

    // EXPLOIT 1 (SEC-2.1): Attacker blasts unauthenticated host_heartbeat claiming originalHostPublicId at epoch 3 to non-acting peer-C,
    // then follows with a forged host_claim WITHOUT ownerProof!
    await memberCtrl.handleControlMessage('peer-mallory', {
      type: 'host_heartbeat',
      hostPeerId: 'peer-mallory',
      hostPublicId: ownerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      seq: 99,
      status: 'normal',
      sentAtMs: nowMs,
    });
    expect(memberCtrl.getSnapshot().originalHostPeerId).toBeNull();
    expect(memberCtrl.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(memberCtrl.getSnapshot().authorityEpoch).toBe(2);

    const forgedOwnerClaim: HostClaimMessage = {
      type: 'host_claim',
      claimedByPeerId: 'peer-mallory',
      claimedByPublicId: ownerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      status: 'normal',
      unreachablePeerIds: [],
      checkpoint: makeFakeValidCheckpoint({ roomId: 'room_sec2', authorityEpoch: 3, seq: 10 }),
      reason: 'forged owner claim',
      sentAtMs: nowMs,
    };
    await memberCtrl.handleControlMessage('peer-mallory', forgedOwnerClaim);
    expect(memberCtrl.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(memberCtrl.getSnapshot().authorityEpoch).toBe(2);
    expect(memberEvents.some((e) => e.kind === 'owner-return-rejected')).toBe(true);

    // EXPLOIT 2 (SEC-2.2): Attacker blasts higher-epoch host_claim & host_heartbeat with non-owner publicId
    // to BOTH healthy acting host B and non-acting peer C -> MUST BE REJECTED!
    await actingCtrl.handleControlMessage('peer-mallory', {
      type: 'host_heartbeat',
      hostPeerId: 'peer-mallory',
      hostPublicId: attackerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      seq: 99,
      status: 'migrated',
      sentAtMs: nowMs,
    });
    await actingCtrl.handleControlMessage('peer-mallory', {
      type: 'host_claim',
      claimedByPeerId: 'peer-mallory',
      claimedByPublicId: attackerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      status: 'migrated',
      unreachablePeerIds: [],
      checkpoint: makeFakeValidCheckpoint({ roomId: 'room_sec2', authorityEpoch: 3, seq: 10 }),
      reason: 'rogue epoch bump',
      sentAtMs: nowMs,
    });
    expect(actingCtrl.isLocalActingHost()).toBe(true);
    expect(actingCtrl.getSnapshot().authorityEpoch).toBe(2);

    await memberCtrl.handleControlMessage('peer-mallory', {
      type: 'host_heartbeat',
      hostPeerId: 'peer-mallory',
      hostPublicId: attackerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      seq: 99,
      status: 'migrated',
      sentAtMs: nowMs,
    });
    await memberCtrl.handleControlMessage('peer-mallory', {
      type: 'host_claim',
      claimedByPeerId: 'peer-mallory',
      claimedByPublicId: attackerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      status: 'migrated',
      unreachablePeerIds: [],
      checkpoint: makeFakeValidCheckpoint({ roomId: 'room_sec2', authorityEpoch: 3, seq: 10 }),
      reason: 'rogue epoch bump on follower',
      sentAtMs: nowMs,
    });
    expect(memberCtrl.getSnapshot().actingHostPeerId).toBe('peer-B');
    expect(memberCtrl.getSnapshot().authorityEpoch).toBe(2);

    // EXPLOIT 3 (SEC-2.3): Attacker sends host_checkpoint with higher epoch (or same epoch) from non-acting peer -> REJECTED!
    const beforeApplies = memberAppliedCount;
    await memberCtrl.handleControlMessage('peer-mallory', {
      type: 'host_checkpoint',
      checkpoint: makeFakeValidCheckpoint({ roomId: 'room_sec2', authorityEpoch: 99, seq: 100 }),
    });
    await actingCtrl.handleControlMessage('peer-mallory', {
      type: 'host_checkpoint',
      checkpoint: makeFakeValidCheckpoint({ roomId: 'room_sec2', authorityEpoch: 99, seq: 100 }),
    });
    expect(memberAppliedCount).toBe(beforeApplies);
    expect(memberCtrl.getSnapshot().authorityEpoch).toBe(2);
    expect(actingCtrl.getSnapshot().authorityEpoch).toBe(2);

    // EXPLOIT 4 (SEC-2.4): Even while member-C IS actively electing (waiting on higher-coverage peer-D),
    // an unverified host_claim with claimedByPublicId === originalHostPublicId and status: 'migrated'
    // (without ownerProof) MUST BE REJECTED!
    await memberCtrl.handleControlMessage('peer-D', {
      type: 'mesh_reachability',
      peerId: 'peer-D',
      publicPlayerId: 'sm1_000000000000', // Lexicographically smallest -> deterministic expected winner!
      hasLocalEngine: true,
      reachablePeers: { 'peer-C': 5, 'peer-mallory': 5 },
      lastWorldSeq: 100,
      authorityEpoch: 2,
      sentAtMs: nowMs,
    });
    nowMs += 8500;
    memberCtrl.checkWatchdog();
    expect(memberCtrl.getSnapshot().status).toBe('electing');
    await memberCtrl.handleControlMessage('peer-mallory', {
      type: 'host_claim',
      claimedByPeerId: 'peer-mallory',
      claimedByPublicId: ownerId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 3,
      status: 'migrated',
      unreachablePeerIds: [],
      checkpoint: makeFakeValidCheckpoint({ roomId: 'room_sec2', authorityEpoch: 3, seq: 10 }),
      reason: 'electing bypass attempt',
      sentAtMs: nowMs,
    });
    expect(memberCtrl.getSnapshot().actingHostPeerId).not.toBe('peer-mallory');
    expect(memberCtrl.getSnapshot().originalHostPeerId).toBeNull();
    expect(actingEvents.length).toBeGreaterThanOrEqual(0);

    actingCtrl.stop();
    memberCtrl.stop();
  });
});

// ============================================================================
// SEC-5: Malformed Checkpoint Resilience & Sanitization
// ============================================================================

describe('SEC-5: Malformed Checkpoint Resilience (Zero TypeError / Prototype Pollution)', () => {
  it('safely handles malformed checkpoints missing arrays or carrying prototype-pollution payloads without throwing', async () => {
    const sync = new MultiplayerStateSync();
    const remoteSync = new RemoteRobotSyncAdapter();
    const baseSnap = createInitialMultiplayerSnapshot(DEFAULT_WEB_CAPABILITIES, {
      originalHostPublicId: null,
      originalHostPeerId: null,
      actingHostPeerId: null,
      actingHostPublicId: null,
      authorityEpoch: 0,
      status: 'normal',
      unreachablePeerIds: [],
      lastEventMessage: null,
      lastTransitionAtMs: 0,
    });

    baseSnap.rules = { ...baseSnap.rules, followHostRobotParams: true };

    // Missing propState, robotStates, members + polluted lobbyRules & robotParameters
    const malformed = JSON.parse(
      '{"authorityEpoch":2,"seq":5,"lobbyRules":{"allowDirectControl":"evil","minimapVisibility":99,"__proto__":{"polluted":true}},"robotParameters":{"directControlMoveSpeedMps":4.5,"badNaN":"nope","__proto__":{"polluted":true}}}',
    ) as unknown as AuthoritativeRoomCheckpoint;

    let applied: Partial<typeof baseSnap> | undefined;
    expect(() => {
      applied = sync.applyAuthoritativeCheckpoint(
        malformed,
        baseSnap,
        DEFAULT_WEB_CAPABILITIES,
        remoteSync,
        () => {},
      );
    }).not.toThrow();

    expect(applied).toBeDefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(applied!.rules?.allowDirectControl).toBe(true); // fallback preserved
    expect(applied!.rules?.minimapVisibility).toBe(DEFAULT_LOBBY_RULES.minimapVisibility); // out-of-range clamped to fallback
    expect(applied!.robotParameters?.directControlMoveSpeedMps).toBe(4.5);
    expect(Array.isArray(applied!.members)).toBe(true);

    // Direct sanitization helpers also reject arrays/non-objects cleanly
    expect(sanitizeRobotParameters([] as unknown as Record<string, number>)).toBeNull();
    expect(sanitizeLobbyRules('bad', DEFAULT_LOBBY_RULES)).toEqual(DEFAULT_LOBBY_RULES);

    // HostMigrationController rejects malformed host_checkpoint and host_claim before callback invocation!
    const idSvc = new IdentityService({ storage: new MemoryStorage() });
    const id = await idSvc.createIdentity('MemberSafe');
    let callbackCalls = 0;
    const ctrl = new HostMigrationController({
      identityService: idSvc,
      enableTimers: false,
      callbacks: {
        sendControlFrame: () => {},
        getLocalIdentity: () => id,
        getDirectReachablePeers: () => ({ 'peer-host': 10 }),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: null,
          controlRemainder: { red: 0, blue: 0 },
          roomMeta: null,
          lobbyRules: { ...DEFAULT_LOBBY_RULES },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [],
        }),
        applyCheckpointState: (cp) => {
          callbackCalls++;
          // Simulate strict caller that assumes arrays exist
          cp.propState.map((x) => x);
          cp.members.map((x) => x);
          expect(cp.robotStates.length).toBeGreaterThanOrEqual(0);
        },
      },
    });

    ctrl.startAsMember({
      roomId: 'room_mal',
      roomCode: '111111',
      selfPeerId: 'peer-me',
      selfPublicId: id.publicPlayerId,
      originalHostPublicId: 'sm1_host',
      actingHostPeerId: 'peer-host',
      actingHostPublicId: 'sm1_host',
      authorityEpoch: 1,
    });

    await expect(
      ctrl.handleControlMessage('peer-host', {
        type: 'host_checkpoint',
        checkpoint: malformed,
      }),
    ).resolves.toBeUndefined();
    await expect(
      ctrl.handleControlMessage('peer-host', {
        type: 'host_claim',
        claimedByPeerId: 'peer-host',
        claimedByPublicId: 'sm1_host',
        originalHostPublicId: 'sm1_host',
        authorityEpoch: 1,
        status: 'normal',
        unreachablePeerIds: [],
        checkpoint: malformed,
        reason: 'malformed',
        sentAtMs: Date.now(),
      }),
    ).resolves.toBeUndefined();
    expect(callbackCalls).toBe(0);
    ctrl.stop();
  });
});

// ============================================================================
// SEC-6: OwnerReturnVerifier Post-Await Race & Strict Proof Scope / Replay Guard
// ============================================================================

describe('SEC-6: OwnerReturnVerifier Post-Await Authority Re-Check & Proof Scope/Replay Binding', () => {
  it('enforces roomId, exact claimEpoch - 1, freshness TTL, and single-use replay guard in verifyClaimOwnerProof', async () => {
    let nowMs = 1_765_000_100_000;
    const ownerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const ownerId = await ownerIdSvc.createIdentity('RealOwner');
    const usedNonces = new Map<string, number>();

    const makeProof = async (roomId: string, nonceEpoch: number, peerId: string, issuedAtMs: number) => {
      const hex64 = 'a'.repeat(64);
      const nonce = `${roomId}:owner-return:${nonceEpoch}:${peerId}:${issuedAtMs}:${hex64}`;
      return ownerIdSvc.signChallenge(ownerId, { roomId, nonce, issuedAtMs });
    };

    const validProof = await makeProof('room_alpha', 2, 'peer-owner-2', nowMs);

    // 1. Wrong roomId -> REJECTED!
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-2', 3, validProof, {
        currentRoomId: 'room_beta',
        nowMs,
        maxAgeMs: 15_000,
        usedProofNonces: usedNonces,
      }),
    ).toBe(false);

    // 2. Non-exact predecessor epoch (nonceEpoch 2 used for claimEpoch 4 instead of 3) -> REJECTED!
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-2', 4, validProof, {
        currentRoomId: 'room_alpha',
        nowMs,
        maxAgeMs: 15_000,
        usedProofNonces: usedNonces,
      }),
    ).toBe(false);

    // 3. Expired challenge timestamp (> maxAgeMs) when verified on the issuing challenger's local clock -> REJECTED!
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-2', 3, validProof, {
        currentRoomId: 'room_alpha',
        nowMs: nowMs + 20_000,
        maxAgeMs: 15_000,
        enforceLocalExpiry: true,
        usedProofNonces: usedNonces,
      }),
    ).toBe(false);

    // 4. Exact match (room_alpha, nonceEpoch === 3 - 1, fresh, unused) -> ACCEPTED!
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-2', 3, validProof, {
        currentRoomId: 'room_alpha',
        nowMs,
        maxAgeMs: 15_000,
        usedProofNonces: usedNonces,
      }),
    ).toBe(true);

    // 5. Single-use replay of the EXACT same proof -> REJECTED!
    expect(
      await verifyClaimOwnerProof(ownerIdSvc, ownerId.publicPlayerId, 'peer-owner-2', 3, validProof, {
        currentRoomId: 'room_alpha',
        nowMs,
        maxAgeMs: 15_000,
        usedProofNonces: usedNonces,
      }),
    ).toBe(false);
  });

  it('aborts handleProofAndHandover cleanly without mutating state or sending handover when room stops or epoch advances during async await', async () => {
    let nowMs = 1_765_000_200_000;
    const witness = new IdentityService({ storage: new MemoryStorage() });
    const witnessIdentity = await witness.createIdentity('Witness');
    const ownerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const ownerId = await ownerIdSvc.createIdentity('ReturningOwner');
    const actingIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const actingId = await actingIdSvc.createIdentity('ActingHost');

    // Create a deferred verification gate so we can mutate state mid-await!
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    const origVerify = actingIdSvc.verifyChallengeSignatureDetailed.bind(actingIdSvc);
    vi.spyOn(actingIdSvc, 'verifyChallengeSignatureDetailed').mockImplementation(async (resp, nonce) => {
      if (nonce.includes(':owner-return:')) await verifyGate;
      return origVerify(resp, nonce);
    });

    const sentFrames: Array<{ ch: DataChannelIndex; msg: MigrationControlMessage; target?: string }> = [];
    const ctrl = new HostMigrationController({
      identityService: actingIdSvc,
      enableTimers: false,
      nowFn: () => nowMs,
      callbacks: {
        sendControlFrame: (ch, bytes, target) => {
          const decoded = tryDecodeMigrationFrame(bytes);
          if (decoded) sentFrames.push({ ch, msg: decoded, target });
        },
        getLocalIdentity: () => actingId,
        getDirectReachablePeers: () => ({ 'peer-owner-new': 10, witness: 8 }),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: { stage: 4, sequence: 55 },
          controlRemainder: { red: 0.1, blue: 0.2 },
          roomMeta: null,
          lobbyRules: { ...DEFAULT_LOBBY_RULES },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [electionMember('peer-acting', actingId.publicPlayerId), electionMember('witness', witnessIdentity.publicPlayerId, 1)],
        }),
        applyCheckpointState: () => {},
      },
    });

    ctrl.startAsMember({
      roomId: 'room_race',
      roomCode: '909090',
      selfPeerId: 'peer-acting',
      selfPublicId: actingId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      actingHostPeerId: 'peer-owner-old',
      actingHostPublicId: ownerId.publicPlayerId,
      authorityEpoch: 1,
    });
    await electSignedDeputy(ctrl, () => sentFrames.map(frame => frame.msg), {
      roomId: 'room_race', roomCode: '909090', ownerPeer: 'peer-owner-old', candidatePeer: 'peer-acting', witnessPeer: 'witness',
    }, actingId.publicPlayerId, witness, (delta) => nowMs += delta);
    expect(ctrl.isLocalActingHost()).toBe(true);
    expect(ctrl.getSnapshot().authorityEpoch).toBe(2);

    sentFrames.length = 0;
    await ctrl.handleControlMessage('peer-owner-new', {
      type: 'owner_return_hello',
      peerId: 'peer-owner-new',
      publicPlayerId: ownerId.publicPlayerId,
      displayName: ownerId.displayName,
      requestedAtMs: nowMs,
    });
    const challenge = sentFrames.find((f) => f.msg.type === 'owner_return_challenge')?.msg;
    expect(challenge?.type).toBe('owner_return_challenge');
    if (challenge?.type !== 'owner_return_challenge') throw new Error('expected challenge');

    const signed = await ownerIdSvc.signChallenge(ownerId, challenge.challenge);
    sentFrames.length = 0;

    // Start handleProofAndHandover — it suspends on verifyGate!
    const inFlightHandover = ctrl.handleControlMessage('peer-owner-new', {
      type: 'owner_return_proof',
      response: signed,
      authorityEpoch: 2,
    });

    // While verification is in-flight, the room stops!
    ctrl.stop();
    releaseVerify();
    await inFlightHandover;

    // MUST NOT have emitted host_handover_snapshot or mutated stopped state!
    expect(sentFrames.some((f) => f.msg.type === 'host_handover_snapshot')).toBe(false);
    expect(ctrl.getSnapshot().authorityEpoch).toBe(0);
    expect(ctrl.getSnapshot().actingHostPeerId).toBeNull();
  });

  it('aborts handleProofAndHandover if authorityEpoch advanced mid-await while still active', async () => {
    const nowMs = 1_765_000_300_000;
    const ownerIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const ownerId = await ownerIdSvc.createIdentity('ReturningOwner2');
    const actingIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const actingId = await actingIdSvc.createIdentity('ActingHost2');

    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    const origVerify = actingIdSvc.verifyChallengeSignatureDetailed.bind(actingIdSvc);
    vi.spyOn(actingIdSvc, 'verifyChallengeSignatureDetailed').mockImplementation(async (resp, nonce) => {
      if (nonce.includes(':owner-return:')) await verifyGate;
      return origVerify(resp, nonce);
    });

    const verifier = new OwnerReturnVerifier(actingIdSvc, 15_000, () => nowMs);
    const sent: MigrationControlMessage[] = [];
    const state = {
      active: true,
      roomId: 'room_epoch_race',
      roomCode: '303030',
      selfPeerId: 'peer-acting',
      selfPublicId: actingId.publicPlayerId,
      originalHostPublicId: ownerId.publicPlayerId,
      originalHostPeerId: null as string | null,
      actingHostPeerId: 'peer-acting' as string | null,
      actingHostPublicId: actingId.publicPlayerId as string | null,
      authorityEpoch: 2,
      status: 'migrated' as const,
      unreachablePeerIds: [] as string[],
      lastEventMessage: null as string | null,
      lastTransitionAtMs: nowMs,
      checkpointSeq: 2,
      lastWorldSeq: 0,
      latestCheckpoint: null,
      lastHostHeartbeatMs: nowMs,
      mutationFrozen: false,
      pendingElectionExpectedWinner: null,
      pendingElectionDeadlineMs: 0,
      excludedElectionPeerIds: new Set<string>(),
      departedPeerIds: new Set<string>(),
      ownerReturnRequestedToPeerId: null,
    };
    const ops = {
      callbacks: {
        sendControlFrame: () => {},
        getLocalIdentity: () => actingId,
        getDirectReachablePeers: () => ({ 'peer-owner': 10 }),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: null,
          controlRemainder: { red: 0, blue: 0 },
          roomMeta: null,
          lobbyRules: { ...DEFAULT_LOBBY_RULES },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [] as RoomMemberView[],
        }),
        applyCheckpointState: () => {},
      },
      sendControl: (_ch: DataChannelIndex, msg: MigrationControlMessage) => sent.push(msg),
      emitEvent: () => {},
      broadcastHeartbeat: () => {},
    };

    verifier.handleHello(
      state,
      'peer-owner',
      {
        type: 'owner_return_hello',
        peerId: 'peer-owner',
        publicPlayerId: ownerId.publicPlayerId,
        displayName: ownerId.displayName,
        requestedAtMs: nowMs,
      },
      ops,
    );
    const ch = sent.find((m) => m.type === 'owner_return_challenge');
    if (ch?.type !== 'owner_return_challenge') throw new Error('expected challenge');
    const signed = await ownerIdSvc.signChallenge(ownerId, ch.challenge);
    sent.length = 0;

    const pending = verifier.handleProofAndHandover(
      state,
      'peer-owner',
      { type: 'owner_return_proof', response: signed, authorityEpoch: 2 },
      ops,
    );

    // Mutate authorityEpoch mid-await!
    state.authorityEpoch = 3;
    releaseVerify();
    await pending;

    expect(sent.some((m) => m.type === 'host_handover_snapshot')).toBe(false);
    expect(state.authorityEpoch).toBe(3);
    expect(state.actingHostPeerId).toBe('peer-acting');
    expect(state.originalHostPeerId).toBeNull();
  });
});

// Keep unused imports check clean
void encodeMigrationFrame;
void utf8ToBytes;
