import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { resumeRoom } from '@/app/runtime/RoomRestore';
import { bindMultiplayerStoreSync } from '@/app/runtime/RuntimeCommandRegistrar';
import { parsePersistedSession, type PersistedSessionState } from '@/app/SessionPersistence';
import { useAppStore } from '@/store';
import { LocalEngineClient } from '../LocalEngineClient';
import { APP_VERSION, decodeEnvelope, HelloRejectCode, JoinIntent } from '../ProtoCodec';
import { bindSessionChallenge } from '../multiplayer/SessionTakeover';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { joinElectionWitness } from './roomRecoveryFixture';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { tryDecodeOverlayFrame } from '../mesh/OverlayRelayPlane';
import { DEFAULT_OWNER_CHALLENGE_TTL_MS, tryDecodeMigrationFrame } from '../HostMigrationController';
import { PeerAuthProtocol, tryDecodeAuthFrame, type PeerAuthContext } from '../multiplayer/peerAuthProtocol';
import { RoomMembership } from '../multiplayer/RoomMembership';
import { RoomPassword, bindPasswordChallenge } from '../multiplayer/RoomPassword';
import { RoomPasswordVault, type RoomBinding } from '../multiplayer/RoomPasswordVault';
import { createFullMeshWebRtcBus, MemoryStorage } from './roomBus';

const code = '321045';
const password = 'P1-本地自测-🔐';
const db = new Map<string, { id: string; key: CryptoKey; ciphertext: ArrayBuffer; expiresAt: number }>();
const clients: UnifiedMultiplayerManager[] = [];

// Exercise WebCrypto and the actual structured cloning used to persist non-exportable CryptoKeys.
function memoryStore() {
  return {
    open() {
      const req = {
        result: {
          close() {},
          transaction() {
            const tx = {
              oncomplete: () => {},
              objectStore: () => ({
                get: (id: string) => ({ result: structuredClone(db.get(id)) }),
                put: (record: { id: string; key: CryptoKey; ciphertext: ArrayBuffer; expiresAt: number }) => {
                  db.set(record.id, structuredClone(record));
                  return { result: record.id };
                },
                delete: (id: string) => { db.delete(id); return { result: undefined }; },
              }),
            };
            queueMicrotask(() => tx.oncomplete());
            return tx;
          },
        },
        onsuccess: () => {},
      };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  };
}

beforeEach(() => {
  db.clear();
  vi.stubGlobal('indexedDB', memoryStore());
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((mp) => mp.dispose()));
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function network(protectedRoom = true) {
  const bus = createFullMeshWebRtcBus();
  let now = Date.now();
  async function client(peerId: string, service?: IdentityService) {
    const id = service ?? new IdentityService({ storage: new MemoryStorage() });
    if (!service) await id.createIdentity(peerId);
    const mp = new UnifiedMultiplayerManager({
      identityService: id, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: bus.makeLoader(peerId), enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false, nowFn: () => now },
    });
    clients.push(mp);
    return { mp, id };
  }
  const host = await client('host');
  const { roomId } = await host.mp.hostRoom({
    roomCode: code, roomName: 'Protected', arenaId: 'rmul2027_3v3', venueId: 'default_studio',
    broadcastInLobby: false, password: protectedRoom ? password : undefined,
  });
  const binding = (id: IdentityService): RoomBinding => ({
    roomCode: code, roomId: roomId!, publicKeyB64: id.getIdentity()!.publicKeyB64,
  });
  const resume = { resumeRoomId: roomId!, initialRoomMeta: { hasPassword: true } };
  return { host, client, bus, resume, binding, now: () => now, advance: (ms: number) => { now += ms; } };
}

function saveOwner(mp: UnifiedMultiplayerManager): PersistedSessionState {
  const room = mp.getSnapshot();
  const roomPlayerId = mp.getActiveIdentity()!.publicPlayerId;
  const owner = mp.getOwnerResumeSnapshot(room.roomId!, roomPlayerId);
  expect(owner).not.toBeNull();
  const saved = parsePersistedSession(JSON.stringify({
    schemaVersion: 2, appVersion: APP_VERSION, manifestHash: 'version', savedAtMs: Date.now(),
    screen: 'arena', arenaId: room.arenaId, venueId: room.venueId, selectedTeam: 'red',
    selectedRobotId: 3, selectedProfileId: mp.getSeatProfile(3), cameraMode: 2, controlSource: 'direct',
    hadCompletedInitialLoad: true, roomId: room.roomId, roomCode: room.roomCode, roomName: room.roomName,
    roomPlayerId, hasPassword: room.hasPassword, wasRoomOwner: true, ...owner,
  }));
  expect(saved).not.toBeNull();
  expect(JSON.stringify(saved)).not.toContain(password);
  return saved!;
}

function startRestore(mp: UnifiedMultiplayerManager, saved: PersistedSessionState) {
  const st = useAppStore.getState();
  st.setIdentity(mp.getActiveIdentity());
  st.setScreen('arena');
  st.setPlayerSelection({ team: 'spectator', robotId: 0 });
  st.setCameraMode(3);
  const seat = vi.fn((robotId: number, role: 0 | 1) => {
    expect(mp.selectSeat(robotId, role).ok).toBe(true);
    const room = mp.getSnapshot();
    st.setCurrentRoom({
      ...room, roomId: room.roomId!, roomCode: room.roomCode!, hostName: 'owner', memberCount: room.members.length,
      allowDirectControl: room.rules.allowDirectControl, source: 'webrtc-public', lastSeenMs: Date.now(),
    });
    st.setPlayerSelection({ team: 'red', robotId });
  });
  st.registerCommands({ selectSeat: seat, selectCameraMode: st.setCameraMode });
  const lifetime = new AbortController();
  const done = resumeRoom(mp, saved, lifetime.signal);
  return { seat, done, lifetime };
}

async function admitted(mp: UnifiedMultiplayerManager) {
  await vi.waitFor(() => {
    expect(mp.getSnapshot().status).toBe('connected');
    const member = mp.getSnapshot().members.find(m => m.peerId === mp.getSelfPeerId());
    expect(member?.isVerifiedIdentity).toBe(true);
  });
}

async function play(mp: UnifiedMultiplayerManager, robotId: number) {
  const session = new WebLocalSession({ enableWasmWorker: false });
  const bridge = new MultiplayerSessionBridge(mp, session, { enableFallbackTimer: false });
  onTestFinished(() => { bridge.stop(); session.dispose(); });
  await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', robotId);
  bridge.start();
  bridge.pumpNow(Date.now(), true);
  return { session, bridge };
}

describe('SMA1 password admission and automatic rejoin', () => {
  it('ends a failed member resume in the lobby without starting a second room', async () => {
    const { client, binding, resume, bus, advance } = await network();
    const guest = await client('offline-guest');
    const vault = new RoomPasswordVault();
    const record = binding(guest.id);
    await vault.save(record, password);
    bus.endpoints.delete('host');
    const { seat, done } = startRestore(guest.mp, {
      schemaVersion: 2, appVersion: APP_VERSION, manifestHash: 'version', savedAtMs: Date.now(),
      screen: 'arena', arenaId: 'rmul2027_3v3', venueId: 'default_studio', selectedTeam: 'blue',
      selectedRobotId: 103, selectedProfileId: 'wheel_leg', cameraMode: 1, controlSource: 'direct',
      hadCompletedInitialLoad: true, roomId: resume.resumeRoomId, roomCode: code, hasPassword: true,
      roomPlayerId: guest.id.getIdentity()!.publicPlayerId,
    });
    await vi.waitFor(() => expect(bus.endpoints.has('offline-guest')).toBe(true));
    advance(13000);
    expect(guest.mp.checkJoinWatchdog()).toBe('JOIN_TIMEOUT_HOST_NOT_FOUND');
    await done;
    expect(useAppStore.getState().screen).toBe('lobby');
    expect(seat).not.toHaveBeenCalled();
    expect(guest.mp.getSnapshot()).toMatchObject({ status: 'idle', isHost: false });
    expect(await vault.read(record)).toBeNull();
  });

  it.each([false, true])('rebuilds an empty room on two reloads after SUBACK and restores its seat, camera, rules and vault (password=%s)', async (locked) => {
    const { host, client, bus, binding, advance } = await network(locked);
    host.mp.setRoomAccess({ allowJoin: false });
    host.mp.applyLobbyRules({ showEnemyInfo: true, allowExtraCameras: true });
    host.mp.bumpArenaEpoch(6);
    expect(host.mp.selectVehicle('tunnel_sentry', 3)).toBe(true);
    let saved = saveOwner(host.mp);
    expect(saved.wasSoloOwner).toBe(true);
    const vault = new RoomPasswordVault();
    const remove = vi.spyOn(RoomPasswordVault.prototype, 'remove');
    const announce = vi.spyOn(WebRtcRoomTransport.prototype, 'reannouncePresence');
    bus.endpoints.delete('host');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    for (const peer of ['reopened', 'reopened-again']) {
      announce.mockClear();
      const { mp } = await client(peer, host.id);
      const diagnostics = {
        connectedBrokers: 1, readyBrokers: 0, totalBrokers: 1, discoveredPeers: 0, connectedPeers: 0,
        failedIcePeers: 0, localNatType: 'unknown' as const, peers: [], brokerStates: [],
      };
      const signal = vi.spyOn(mp, 'getSignalingDiagnostics').mockReturnValue(diagnostics);
      const { done, seat } = startRestore(mp, saved);
      await vi.waitFor(() => expect(signal).toHaveBeenCalled());
      advance(11000);
      await vi.advanceTimersByTimeAsync(11000);
      expect(announce).not.toHaveBeenCalled();
      expect(mp.getSnapshot().status).toBe('joining');
      diagnostics.readyBrokers = 1;
      await vi.advanceTimersByTimeAsync(1700);
      expect(announce).toHaveBeenCalledOnce();
      advance(1700);
      expect(mp.checkJoinWatchdog()).toBeNull();
      expect(mp.getSnapshot().isHost).toBe(false);
      await vi.advanceTimersByTimeAsync(250);
      await done;
      expect(seat).toHaveBeenCalledWith(3, 0, 'direct');
      expect(useAppStore.getState()).toMatchObject({ selectedRobotId: 3, cameraMode: 2, screen: 'arena' });
      expect(mp.getSnapshot()).toMatchObject({
        roomId: saved.roomId, roomCode: code, roomName: saved.roomName, status: 'connected', isHost: true,
        hasPassword: locked, rules: saved.rules, allowJoin: false, publicVisible: false, startingFormations: saved.startingFormations,
        arenaEpoch: 6, metaRevision: saved.metaRevision! + 1, hostMigration: { authorityEpoch: saved.authorityEpoch },
      });
      expect(mp.getSeatProfile(3)).toBe('tunnel_sentry');
      expect(await vault.read(binding(host.id))).toBe(locked ? password : null);
      expect(remove).not.toHaveBeenCalled();
      saved = saveOwner(mp);
      bus.endpoints.delete(peer);
    }
  });

  it('never independently recreates an empty group room, including pending handshakes', async () => {
    const { host, client, bus } = await network();
    const guest = await client('member');
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    const saved = saveOwner(host.mp);
    expect(saved.wasSoloOwner).toBe(false);
    bus.endpoints.clear();
    const { mp } = await client('back', host.id);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const probe = vi.spyOn(mp, 'pollOwnerResumeProbe');
    const stale = startRestore(mp, saved);
    await vi.waitFor(() => expect(bus.endpoints.has('back')).toBe(true));
    await vi.advanceTimersByTimeAsync(9000);
    expect(probe).not.toHaveBeenCalled();
    expect(mp.getSnapshot()).toMatchObject({ status: 'joining', isHost: false });
    stale.lifetime.abort();
    await stale.done;
    const next = await client('second', host.id);
    bus.endpoints.clear();
    const pending = startRestore(next.mp, saved);
    await vi.waitFor(() => expect(bus.endpoints.has('second')).toBe(true));
    const endpoint = bus.endpoints.get('second')!;
    for (const join of endpoint.joinListeners) join('pending-identity');
    for (const leave of endpoint.leaveListeners) leave('pending-identity');
    await vi.advanceTimersByTimeAsync(9000);
    expect(next.mp.getSnapshot()).toMatchObject({ status: 'joining', isHost: false });
    pending.lifetime.abort();
    await pending.done;
  });

  it.each([
    { epoch: 1, teammateSeat: 0 },
    { epoch: 2, teammateSeat: 103 },
    { epoch: 6, teammateSeat: 3 },
  ])('heals a late protected deputy at epoch $epoch with teammate seat $teammateSeat', async ({ epoch, teammateSeat }) => {
    const { host, client, bus, advance, resume } = await network();
    const deputy = await client('deputy');
    await deputy.mp.joinRoomByCode(code, { password });
    await admitted(deputy.mp);
    const other = await client('teammate');
    await other.mp.joinRoomByCode(code, { password });
    await admitted(other.mp);
    expect(other.mp.selectSeat(0, 1).ok).toBe(true);
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().members.find(m => m.peerId === 'teammate')?.role).toBe(1));
    bus.endpoints.delete('host');
    advance(2300); // Previously signed host grants must expire before electing a successor.
    for (const leave of bus.endpoints.get('deputy')!.leaveListeners) leave('host');
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().isHost).toBe(true));
    advance(9100);
    other.mp.getHostMigrationController().broadcastReachabilityGossip();
    await Promise.resolve();
    deputy.mp.tickSelfHealing();
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().isHost).toBe(true));
    expect(other.mp.selectSeat(teammateSeat, teammateSeat ? 0 : 1).ok).toBe(true);
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().members.find((m) => m.peerId === 'teammate')?.robotId).toBe(teammateSeat));
    deputy.mp.applyLobbyRules({ allowDebugMode: true, allowExtraCameras: true });
    deputy.mp.setRoomAccess({ allowJoin: false });
    const observer = await play(other.mp, teammateSeat);
    const acting = await play(deputy.mp, 0);
    expect(acting.session.getRefereeEngine().getRobotInternal(3)?.isOnline).toBe(teammateSeat === 3);
    const before = deputy.mp.getSnapshot();
    const partition = new Map(bus.endpoints);
    bus.endpoints.clear();
    const { mp } = await client('reopened', host.id);
    await mp.hostRoom({
      roomId: resume.resumeRoomId, roomCode: code, roomName: 'stale', arenaId: before.arenaId, venueId: before.venueId,
      robotId: 3, broadcastInLobby: false, password, authorityEpoch: epoch, metaRevision: 50,
      rules: { allowDebugMode: false, allowExtraCameras: false },
    });
    const verify = vi.spyOn(deputy.id, 'verifyChallengeSignatureDetailed');
    const ownerVerify = vi.spyOn(host.id, 'verifyChallengeSignatureDetailed');
    const store = useAppStore.getState();
    store.setIdentity(host.id.getIdentity());
    store.setScreen('arena');
    store.setPlayerSelection({ arenaId: before.arenaId, team: 'red', robotId: 3 });
    const owner = await play(mp, 3);
    bindMultiplayerStoreSync(mp, undefined, owner.session);
    const position = { x: 0, y: 2, z: 0.2 };
    owner.session.getPhysicsBridge().getFallbackWorld().setRobotPoseDirect(3, position, { x: 0, y: 0, z: 0, w: 1 });
    const checkpoints: boolean[] = [];
    mp.onAuthoritativeCheckpoint((cp) => {
      const robot = cp.matchTick?.robots?.find((r) => r.robotId === 3);
      if (robot) checkpoints.push(Boolean(robot.online));
    });
    bus.sentWire.length = 0;
    for (const [id, ep] of partition) bus.endpoints.set(id, ep);
    for (const [id, ep] of partition) {
      for (const join of ep.joinListeners) join('reopened');
      for (const join of bus.endpoints.get('reopened')!.joinListeners) join(id);
    }
    // No timers or anti-entropy ticks. A single attach must initiate the handover.
    const targetEpoch = Math.max(epoch, before.hostMigration.authorityEpoch) + 1;
    await vi.waitFor(() => {
      for (const manager of [mp, deputy.mp, other.mp]) {
        const room = manager.getSnapshot();
        expect(room.hostMigration).toMatchObject({ authorityEpoch: targetEpoch, actingHostPeerId: 'reopened' });
        expect(room).toMatchObject({
          isHost: manager === mp, roomId: resume.resumeRoomId, roomName: before.roomName, hasPassword: true,
          rules: before.rules, allowJoin: false,
        });
        expect(room.metaRevision).toBeGreaterThan(50);
        const roster = room.members.filter((m) => m.isVerifiedIdentity && m.isOnline);
        expect(roster).toHaveLength(3);
        expect(new Set(roster.map((m) => m.publicPlayerId)).size).toBe(3);
        expect(roster.find((m) => m.peerId === 'teammate')?.robotId).toBe(teammateSeat);
        expect(roster.find((m) => m.peerId === 'reopened')?.robotId).toBe(teammateSeat === 3 ? 0 : 3);
      }
    });
    expect(useAppStore.getState().selectedRobotId).toBe(teammateSeat === 3 ? 0 : 3);
    expect(owner.session.isSpectatorMode()).toBe(teammateSeat === 3);
    if (teammateSeat !== 3) {
      expect(checkpoints).toContain(false);
      expect(owner.session.getPhysicsBridge().getRobotState(3)?.position).toEqual(position);
    }
    const received = new Set<string>();
    for (const guest of [deputy.mp, other.mp]) guest.onMatchTick((tick, from) => {
      const red3 = tick.robots?.find((r) => r.robotId === 3);
      if (from === 'reopened' && red3?.online && !red3.isLoggedOut) received.add(guest.getSelfPeerId());
    });
    owner.bridge.pumpNow(Date.now(), true);
    await vi.waitFor(() => expect(received.size).toBe(2));
    for (const { session } of [owner, acting, observer]) {
      expect(session.getRefereeEngine().getRobotInternal(3)).toMatchObject({ isOnline: true, participated: true });
      expect(session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);
      expect(session.getPhysicsBridge().getRobotState(3)).not.toBeNull();
    }
    expect(verify.mock.calls.some(([proof, nonce]) =>
      proof.proof.algorithm === 'Ed25519' && nonce.includes(':owner-return:'))).toBe(true);
    expect(ownerVerify.mock.calls.some(([, nonce]) => nonce.includes(':acting-host:'))).toBe(true);
    const wire = bus.sentWire.map((r) => tryDecodeMigrationFrame(r.bytes)?.type);
    expect(wire).toContain('host_heartbeat');
    expect(wire.indexOf('host_heartbeat')).toBeLessThan(wire.indexOf('owner_return_hello'));
    expect(wire).toContain('owner_return_proof');
    expect(wire).toContain('host_handover_snapshot');
  });

  async function promoteDuringHandover(phase: string, expired = false) {
    const { host, client, bus, resume, advance } = await network();
    const deputy = await client('deputy');
    await deputy.mp.joinRoomByCode(code, { password });
    await admitted(deputy.mp);
    const pilot = await client('pilot');
    await pilot.mp.joinRoomByCode(code, { password });
    await admitted(pilot.mp);
    expect(pilot.mp.selectSeat(0, 1).ok).toBe(true);
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().members.find(m => m.peerId === 'pilot')?.role).toBe(1));
    bus.endpoints.delete('host');
    advance(2300); // Previously signed host grants must expire before electing a successor.
    for (const leave of bus.endpoints.get('deputy')!.leaveListeners) leave('host');
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().isHost).toBe(true));
    advance(9100);
    pilot.mp.getHostMigrationController().broadcastReachabilityGossip();
    await Promise.resolve();
    deputy.mp.tickSelfHealing();
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().isHost).toBe(true));
    expect(pilot.mp.selectSeat(103, 0).ok).toBe(true);
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().members.find(m => m.peerId === 'pilot')?.robotId).toBe(103));
    const isolated = new Map(bus.endpoints);
    bus.endpoints.clear();
    const { mp } = await client('reopened', host.id);
    await mp.hostRoom({
      roomId: resume.resumeRoomId, roomCode: code, roomName: 'Reopened', arenaId: 'rmul2027_3v3', venueId: 'default_studio',
      robotId: 3, broadcastInLobby: false, password,
    });
    const owner = bus.endpoints.get('reopened')!;
    for (const [id, ep] of isolated) bus.endpoints.set(id, ep);
    const attach = (id: string) => {
      for (const join of isolated.get(id)!.joinListeners) join('reopened');
      for (const join of owner.joinListeners) join(id);
    };
    // Deliver the relayed frame only after direct Ch3 has opened. The receiver
    // must still discard third-party frames that impersonate a direct peer.
    let relayed: Uint8Array | undefined;
    for (const endpoint of [owner, isolated.get('deputy')!]) {
      for (const [name, receive] of endpoint.receivers) {
        endpoint.receivers.set(name, (bytes, from) => {
          const frame = tryDecodeOverlayFrame(bytes as Uint8Array);
          if (!relayed && frame?.kind === 'unicast' && frame.channel === 3 &&
              (phase !== 'host_heartbeat' || frame.originId === 'deputy') && tryDecodeMigrationFrame(frame.payload)?.type === phase) {
            relayed = frame.payload;
            if (expired) advance(DEFAULT_OWNER_CHALLENGE_TTL_MS + 1);
            if (phase === 'host_handover_snapshot') deputy.mp.getHostMigrationController().handleDirectPromotion('pilot');
            attach('deputy');
          }
          receive(bytes, from);
        });
      }
    }
    attach('pilot');
    await vi.waitFor(() => expect(relayed).toBeDefined());
    const handovers = () => bus.sentWire.filter(r =>
      r.from === 'deputy' && tryDecodeMigrationFrame(r.bytes)?.type === 'host_handover_snapshot');
    return { advance, nodes: [mp, deputy.mp, pilot.mp], migration: deputy.mp.getHostMigrationController(), handovers, relayed };
  }

  it('never replays an expired owner handover on a new direct route', async () => {
    const { nodes, handovers } = await promoteDuringHandover('host_handover_snapshot', true);
    expect(handovers()).toHaveLength(0);
    expect(nodes[0].getHostMigrationSnapshot().authorityEpoch).toBe(1);
  });

  it.each([
    'host_heartbeat', 'owner_return_hello', 'owner_return_challenge', 'owner_return_proof', 'host_handover_snapshot',
  ])('recovers %s in flight while the route switches from teammate to direct', async (phase) => {
    const { nodes, advance, migration, handovers, relayed } = await promoteDuringHandover(phase);
    // Drive watchdogs while the direct retry delay elapses, including lease renewal.
    for (let step = 0; step < 7; step++) {
      advance(450);
      for (const node of nodes) node.tickSelfHealing();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await vi.waitFor(() => {
      for (const node of nodes) {
        expect(node.getHostMigrationSnapshot()).toMatchObject({ actingHostPeerId: 'reopened', authorityEpoch: 3 });
        expect(node.getSnapshot().members.filter(m => m.isVerifiedIdentity && m.isOnline)).toHaveLength(3);
      }
    });
    // Another route change cannot replay a completed transfer or leak it to another member.
    migration.handleDirectPromotion('pilot');
    migration.handleDirectPromotion('reopened');
    await Promise.resolve();
    expect(handovers().map(r => r.to)).toEqual(['reopened']);
    if (phase === 'host_handover_snapshot') expect(handovers()[0].bytes).toEqual(relayed);
  });

  it('rejects a same-room handover that echoes an unrelated owner proof before the deputy is verified', async () => {
    const { host } = await network();
    const migration = host.mp.getHostMigrationController();
    const checkpoint = migration.getLatestCheckpoint()!;
    const owner = host.id.getIdentity()!;
    expect(migration.requestOriginalHostReturn('impostor')).toBe(true);
    const ownerProof = await host.id.signChallenge(owner, host.id.createChallenge(checkpoint.roomId));
    await migration.handleControlMessage('impostor', {
      type: 'host_handover_snapshot', transferKind: 'owner-return', authorityEpoch: 20, ownerProof,
      targetOwnerPeerId: host.mp.getSelfPeerId(), targetOwnerPublicId: owner.publicPlayerId,
      fromActingHostPeerId: 'impostor', checkpoint: { ...checkpoint, authorityEpoch: 20, metaRevision: 9000 },
    });
    expect(migration.getSnapshot().authorityEpoch).toBe(1);
    expect(host.mp.getSnapshot().metaRevision).toBe(1);
  });

  it('uses interoperable WebCrypto and non-secure LAN proofs scoped to their signed exchange', async () => {
    const id = new IdentityService({ storage: new MemoryStorage() });
    await id.createIdentity('Test');
    const who = id.getIdentity()!;
    const challenge = bindPasswordChallenge(id.createChallenge('room-one'), 'host', 'member');
    const response = await id.signChallenge(who, challenge);
    const secure = await RoomPassword.create(code, password);
    const proof = await secure.sign(challenge, who.publicPlayerId, response);
    const cryptoImpl = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: cryptoImpl.getRandomValues.bind(cryptoImpl) });
    const lan = await RoomPassword.create(code, password);
    expect(await lan.verify(proof, challenge, who.publicPlayerId, response)).toBe(true);
    expect(await lan.verify(proof, challenge, who.publicPlayerId)).toBe(false);
    const binding = { roomId: 'room-one', roomCode: code, publicKeyB64: who.publicKeyB64 };
    await new RoomPasswordVault().save(binding, password);
    expect(db.size).toBe(0);
  });

  it('admits only after password and identity verification, then persists a protected room binding', async () => {
    const { host, client, bus, binding } = await network();
    const guest = await client('guest');
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    const sign = guest.id.signChallenge.bind(guest.id);
    const delayed = vi.spyOn(guest.id, 'signChallenge').mockImplementation(async (...args) => {
      await wait;
      return sign(...args);
    });
    await guest.mp.joinRoomByCode(code, { password });
    try {
      await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
      expect(guest.mp.getSnapshot()).toMatchObject({ status: 'joining', members: [] });
      expect(guest.mp.getHostMigrationController().getLatestCheckpoint()).toBeNull();
      expect(db.size).toBe(1);
    } finally {
      release();
    }
    await admitted(guest.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    const messages = bus.sentWire.map(r => tryDecodeAuthFrame(r.bytes)).filter(m => m !== null);
    expect(messages.map(m => m.type)).toEqual(['auth.challenge', 'auth.response']);
    expect(messages.every(m => m.passwordProof?.length === 43)).toBe(true);
    expect(bus.sentWire.every(r => !new TextDecoder().decode(r.bytes).includes(password))).toBe(true);
    expect(JSON.stringify(guest.mp.getSnapshot())).not.toContain(password);
    expect(JSON.stringify(host.mp.getHostMigrationController().getLatestCheckpoint())).not.toContain(password);
    for (const item of db.values()) {
      expect(item.key.extractable).toBe(false);
      expect(item.key.algorithm.name).toBe('AES-GCM');
      expect(new TextDecoder().decode(item.ciphertext)).not.toContain(password);
    }
    const vault = new RoomPasswordVault();
    const current = binding(guest.id);
    expect(await vault.read(current)).toBe(password);
    expect(await vault.read({ ...current, roomId: 'different' })).toBeNull();
    expect(await vault.read({ ...current, publicKeyB64: 'other' })).toBeNull();
    await guest.mp.leaveRoom();
    expect(await vault.read(current)).toBeNull();
    await host.mp.closeRoom();
    expect(db.size).toBe(0);
  });

  it.each([false, true])('hands the owner snapshot to a verified second login and back, protected=%s', async protectedRoom => {
    const { host, client, resume } = await network(protectedRoom);
    const login = protectedRoom ? { password } : {};
    const { mp: viewer } = await client('viewer');
    await viewer.joinRoomByCode(code, login);
    await vi.waitFor(() => expect(viewer.getSnapshot().status).toBe('connected'));
    expect(host.mp.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    expect(host.mp.setMemberAdmin('viewer', true)).toBe(true);
    const old = host.mp.getSnapshot().members.find(m => m.peerId === 'host')!;
    const { mp: second } = await client('second-owner', host.id);
    const writers: number[] = [];
    const count = () => writers.push([host.mp, viewer, second].filter(mp => mp.getSnapshot().isHost).length);
    const stop = [host.mp, viewer, second].map(mp => mp.subscribe(count));
    await second.joinRoomByCode(code, login);
    await vi.waitFor(() => expect(second.getSnapshot()).toMatchObject({
      roomId: resume.resumeRoomId, isHost: true, hostMigration: { authorityEpoch: 2, actingHostPeerId: 'second-owner' },
    }), { timeout: 2500 });
    await vi.waitFor(() => expect(host.mp.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    const check = (owner: UnifiedMultiplayerManager, peer: string) => {
      const members = owner.getSnapshot().members;
      expect(members.filter(m => m.isVerifiedIdentity)).toHaveLength(2);
      expect(members.find(m => m.peerId === peer)).toMatchObject({
        publicPlayerId: old.publicPlayerId, isOriginalOwner: true, isOwner: true, robotId: 3, joinSeq: old.joinSeq,
      });
      expect(members.find(m => m.peerId === 'viewer')?.isAdmin).toBe(true);
      expect(viewer.getHostMigrationSnapshot().actingHostPeerId).toBe(peer);
      expect(owner.getHostMigrationController().broadcastCheckpoint()).not.toBeNull();
    };
    check(second, 'second-owner');
    await host.mp.retryRoomConnection();
    await vi.waitFor(() => expect(host.mp.getSnapshot()).toMatchObject({
      roomId: resume.resumeRoomId, isHost: true, hostMigration: { authorityEpoch: 3, actingHostPeerId: 'host' },
    }), { timeout: 2500 });
    await vi.waitFor(() => expect(second.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    check(host.mp, 'host');
    for (const unsubscribe of stop) unsubscribe();
    expect(Math.max(...writers)).toBe(1);
  });

  it.each([false, true])('keeps both teams’ referee state during owner takeover and reclaim, arena ready=%s', async ready => {
    const { host, client } = await network(false);
    const { mp: pilot } = await client('pilot');
    await pilot.joinRoomByCode(code);
    await admitted(pilot);
    expect(host.mp.selectSeat(3, 0).ok).toBe(true);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await vi.waitFor(() => expect(host.mp.getSnapshot().members.find(m => m.peerId === 'pilot')?.robotId).toBe(103));
    const first = await play(host.mp, 3);
    const { mp: second } = await client('second', host.id);
    const next = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(second, next, { enableFallbackTimer: false });
    onTestFinished(() => { bridge.stop(); next.dispose(); });
    const enter = () => next.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0, 3,
      { minResetSequence: second.getArenaEpoch() });
    if (ready) await enter();
    bridge.start();
    const hp = (session: WebLocalSession) => [3, 103].map(id => session.getRefereeEngine().getRobotInternal(id)?.hp);
    const sent = vi.spyOn(second, 'publishAuthoritativeMatchTick');
    first.session.applyRefereeCommand('set-hp', 3, 157);
    first.session.applyRefereeCommand('set-hp', 103, 142);
    first.bridge.pumpNow(Date.now(), true);
    expect(hp(first.session)).toEqual([157, 142]);
    await second.joinRoomByCode(code);
    await vi.waitFor(() => expect(second.getSnapshot().isHost).toBe(true));
    await vi.waitFor(() => expect(host.mp.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    bridge.pumpNow(Date.now(), true);
    if (!ready) await enter();
    await next.setLocalPlayerSeat(3, 'wheel_leg');
    bridge.pumpNow(Date.now(), true);
    expect(hp(next)).toEqual([157, 142]);
    expect(sent).toHaveBeenCalled();
    for (const [tick] of sent.mock.calls) {
      expect([3, 103].map(id => tick.robots?.find(r => r.robotId === id)?.hp)).toEqual([157, 142]);
    }
    next.applyRefereeCommand('set-hp', 3, 131);
    next.applyRefereeCommand('set-hp', 103, 166);
    bridge.pumpNow(Date.now(), true);
    await host.mp.retryRoomConnection();
    await vi.waitFor(() => expect(host.mp.getSnapshot().isHost).toBe(true));
    expect(hp(first.session)).toEqual([131, 166]);
  });

  it.each([false, true])('attaches the verified driver and keeps the live pose, arena already ready=%s', async ready => {
    const { host, client, resume } = await network(false);
    const { mp: old, id } = await client('old');
    await old.joinRoomByCode(code);
    await admitted(old);
    expect(old.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await vi.waitFor(() => expect(host.mp.getSnapshot().members.find(m => m.peerId === 'old')?.robotId).toBe(103));
    const position = { x: 1, y: 2, z: 0.2 };
    expect(old.sendLocalRobotPose({
      robotId: 103, profileId: 'wheel_leg', position, orientation: { x: 0, y: 0, z: 0, w: 1 }, clientTick: 1,
    })).toBe(true);
    await vi.waitFor(() => expect(host.mp.remoteSync.getLatestRobotPose(103)?.position.x).toBeCloseTo(1));
    const { mp } = await client('next', id);
    const session = new WebLocalSession({ enableWasmWorker: false });
    onTestFinished(() => session.dispose());
    const state = useAppStore.getState();
    const start = async () => {
      await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0);
      state.setScreen('arena');
    };
    state.setScreen('lobby');
    state.setPlayerSelection({ team: 'spectator', robotId: 0 });
    if (ready) await start();
    bindMultiplayerStoreSync(mp, undefined, session);
    const select = vi.spyOn(mp, 'selectSeat');
    await mp.joinRoomByCode(code, { initialRoomMeta: { arenaId: 'rmul2027_3v3' } });
    await admitted(mp);
    if (!ready) await start();
    await vi.waitFor(() => expect(session.getLocalRobotId()).toBe(103));
    expect(session.getPhysicsBridge().getRobotState(103)?.position.x).toBeCloseTo(1);
    expect(useAppStore.getState()).toMatchObject({
      currentRoom: { roomId: resume.resumeRoomId }, selectedTeam: 'blue', selectedRobotId: 103, cameraMode: 1,
    });
    expect(select).not.toHaveBeenCalled();
  });

  it('keeps the new driver position when the replaced tab pumps a stale frame during manual reclaim', async () => {
    const { host, client } = await network(false);
    const { mp: first, id } = await client('first');
    await first.joinRoomByCode(code);
    await admitted(first);
    expect(first.selectSeat(103, 0).ok).toBe(true);
    await vi.waitFor(() => expect(host.mp.getSnapshot().members.find(m => m.peerId === 'first')?.robotId).toBe(103));
    const { session, bridge } = await play(first, 103);
    bindMultiplayerStoreSync(first, undefined, session);
    useAppStore.getState().setScreen('arena');
    const { mp: next } = await client('next', id);
    await next.joinRoomByCode(code);
    await admitted(next);
    await vi.waitFor(() => expect(first.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    const position = { x: 1.5, y: 2, z: 0.2 };
    expect(next.sendLocalRobotPose({
      robotId: 103, profileId: 'wheel_leg', position, orientation: { x: 0, y: 0, z: 0, w: 1 }, clientTick: 1,
    })).toBe(true);
    await vi.waitFor(() => expect(host.mp.remoteSync.getLatestRobotPose(103)?.position.x).toBeCloseTo(position.x));
    const stale: unknown[] = [];
    const stop = first.subscribe(snap => {
      if (snap.status !== 'joining' || snap.members.length) return;
      bridge.pumpNow(Date.now(), true);
      stale.push(first.remoteSync.getLatestRobotPose(103));
    });
    await first.retryRoomConnection();
    await admitted(first);
    stop();
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.every(pose => pose === null)).toBe(true);
    await vi.waitFor(() => expect(session.getPhysicsBridge().getRobotState(103)?.position.x).toBeCloseTo(position.x));
    bridge.pumpNow(Date.now(), true);
    await vi.waitFor(() => expect(host.mp.remoteSync.getLatestRobotPose(103)?.position.y).toBeCloseTo(position.y));
  });

  it('releases the old local vehicle when the replacement switched to spectator before a reclaim', async () => {
    const { host, client } = await network(false);
    const { mp: first, id } = await client('first');
    await first.joinRoomByCode(code);
    await admitted(first);
    expect(first.selectSeat(103, 0).ok).toBe(true);
    await vi.waitFor(() => expect(host.mp.getSnapshot().members.find(m => m.peerId === 'first')?.robotId).toBe(103));
    const { session } = await play(first, 103);
    const store = useAppStore.getState();
    store.setPlayerSelection({ arenaId: session.getArenaId(), team: 'blue', robotId: 103 });
    store.setScreen('arena');
    bindMultiplayerStoreSync(first, undefined, session);
    const { mp: next } = await client('next', id);
    await next.joinRoomByCode(code);
    await admitted(next);
    await vi.waitFor(() => expect(first.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    expect(next.selectSeat(0, 1).ok).toBe(true);
    await vi.waitFor(() => expect(host.mp.getSnapshot().members.find(m => m.peerId === 'next')?.role).toBe(1));
    await first.retryRoomConnection();
    await admitted(first);
    await vi.waitFor(() => expect(useAppStore.getState()).toMatchObject({
      selectedRobotId: 0, selectedTeam: 'spectator', cameraMode: 3,
    }));
    expect(session.isSpectatorMode()).toBe(true);
    expect(session.getLocalRobotId()).toBe(0);
  });

  it('requires both proofs before session replacement and retains the protected binding for manual reclaim', async () => {
    const { host, client, resume } = await network();
    const { mp: old, id } = await client('old');
    await old.joinRoomByCode(code, { password });
    await vi.waitFor(() => expect(old.getSnapshot().status).toBe('connected'));
    const { mp: wrong } = await client('wrong', id);
    await wrong.joinRoomByCode(code, { password: 'wrong' });
    await vi.waitFor(() => expect(wrong.getSnapshot().lastError).toBe('JOIN_REJECTED_WRONG_PASSWORD'));
    expect(old.getSnapshot().status).toBe('connected');
    expect(host.mp.getSnapshot().members.find(m => m.peerId === 'old')?.isVerifiedIdentity).toBe(true);
    const { mp: next } = await client('replacement', id);
    await next.joinRoomByCode(code, { password });
    await vi.waitFor(() => expect(next.getSnapshot().status).toBe('connected'));
    await vi.waitFor(() => expect(old.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    await old.retryRoomConnection();
    await vi.waitFor(() => expect(old.getSnapshot()).toMatchObject({
      status: 'connected', roomId: resume.resumeRoomId, hasPassword: true, connectionNotice: null,
    }));
    await vi.waitFor(() => expect(next.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    expect(host.mp.getSnapshot().members.filter(m => m.publicPlayerId === id.getIdentity()!.publicPlayerId)).toHaveLength(1);
  });

  it('recovers after a lost tab with the same identity, handles transfer, and clears on switching rooms', async () => {
    const { host, client, bus, resume, advance, binding } = await network();
    const guest = await client('guest');
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    bus.endpoints.delete('guest');
    advance(9000);
    const fresh = await client('reopened', guest.id);
    await fresh.mp.joinRoomByCode(code, resume);
    await admitted(fresh.mp);
    expect(fresh.mp.getSnapshot().roomId).toBe(resume.resumeRoomId);
    expect(host.mp.transferHost('reopened')).toBe(true);
    await vi.waitFor(() => expect(fresh.mp.getSnapshot().isHost).toBe(true));
    const third = await client('third');
    await third.mp.joinRoomByCode(code, { password });
    await admitted(third.mp);
    expect(third.mp.getSnapshot()).toMatchObject({ roomId: resume.resumeRoomId, hasPassword: true });
    await third.mp.hostRoom({
      roomName: 'another', roomCode: '133334', arenaId: 'rmul2027_3v3', venueId: 'default_studio', broadcastInLobby: false,
    });
    expect(await new RoomPasswordVault().read(binding(third.id))).toBeNull();
  });

  it('restores the original host from its own vault after election and clears a changed identity', async () => {
    const { host, client, bus, resume, binding, advance, now } = await network();
    const deputy = await client('deputy');
    await deputy.mp.joinRoomByCode(code, { password });
    await admitted(deputy.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    const witness = await joinElectionWitness(deputy.mp, code, {
      webrtcStrategyLoader: bus.makeLoader('witness'), hostMigrationConfig: { enableTimers: false, nowFn: now },
    }, password);
    clients.push(witness);
    bus.endpoints.delete('host');
    advance(2300); // Previously signed host grants must expire before electing a successor.
    for (const leave of bus.endpoints.get('deputy')!.leaveListeners) leave('host');
    advance(9100);
    witness.getHostMigrationController().broadcastReachabilityGossip();
    await Promise.resolve();
    deputy.mp.tickSelfHealing();
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().isHost).toBe(true));
    const reopened = await client('host-reloaded', host.id);
    await reopened.mp.joinRoomByCode(code, resume);
    await vi.waitFor(() => expect(reopened.mp.getSnapshot().isHost).toBe(true));
    expect(deputy.mp.getSnapshot().isHost).toBe(false);
    const previous = binding(deputy.id);
    await deputy.id.createIdentity('new-name-and-key');
    await vi.waitFor(() => expect(deputy.mp.getSnapshot().status).toBe('idle'));
    expect(await new RoomPasswordVault().read(previous)).toBeNull();
  });

  it('clears a queued write on exit and permits manual entry if storage is unavailable', async () => {
    const { client, binding } = await network();
    const guest = await client('guest');
    const vault = new RoomPasswordVault();
    const room = binding(guest.id);
    const saving = vault.save(room, password);
    await vault.remove(room);
    await saving;
    expect(await vault.read(room)).toBeNull();
    vi.stubGlobal('indexedDB', undefined);
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    expect(await vault.read(room)).toBeNull();
  });

  it('reports manual entry for an unavailable or expired record and rejects a mismatched password', async () => {
    const { client, resume } = await network();
    const guest = await client('guest');
    await expect(guest.mp.joinRoomByCode(code, resume)).rejects.toThrow('JOIN_REJECTED_WRONG_PASSWORD');
    await guest.mp.joinRoomByCode(code, { password: 'mistyped' });
    await vi.waitFor(() => expect(guest.mp.getSnapshot()).toMatchObject({
      lastError: 'JOIN_REJECTED_WRONG_PASSWORD', roomId: null, members: [],
    }));
    expect(db.size).toBe(1);
    await guest.mp.joinRoomByCode(code, { password });
    await admitted(guest.mp);
    await vi.waitFor(() => expect(db.size).toBe(2));
    const expired = Date.now() + 24 * 3600_000 + 1;
    vi.spyOn(Date, 'now').mockReturnValue(expired);
    const replacement = await client('restart', guest.id);
    await expect(replacement.mp.joinRoomByCode(code, resume)).rejects.toThrow('JOIN_REJECTED_WRONG_PASSWORD');
    expect(db.size).toBe(1);
  });

  it('always requires signed password challenges in both directions, regardless of hello flags', async () => {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity('Member');
    const protocol = new PeerAuthProtocol(identity);
    const frames: Uint8Array[] = [];
    const ctx: PeerAuthContext = {
      isHost: true, selfPeerId: 'host', transportKind: 'webrtc', roomId: 'protected', roomCode: code,
      allowDirectControl: true, allowJoin: true, maxMembers: 6, members: [], originalHostPublicId: null,
      actingHostPeerId: 'host', roomOpEpoch: 1, membership: new RoomMembership(),
      password: await RoomPassword.create(code, password), onPasswordMismatch: vi.fn(),
      sendCh3Bytes: bytes => frames.push(bytes), updateMembersAndError: vi.fn(),
      onHostPeerAccepted: vi.fn(), onHostPeerVerified: vi.fn(),
    };
    const old = { appVersion: APP_VERSION, accountId: identity.getIdentity()!.publicPlayerId, roomCode: code };
    await protocol.handleInboundHelloReq(ctx, 'old', { helloReq: old });
    expect(decodeEnvelope(frames.pop()!).helloResp).toMatchObject({
      accepted: false, rejectCode: HelloRejectCode.APP_VERSION_MISMATCH,
    });
    const hello = { ...old, joinIntent: JoinIntent.AUTOMATIC };
    await protocol.handleInboundHelloReq(ctx, 'member', { helloReq: hello });
    const request = tryDecodeAuthFrame(frames.at(-1)!)!;
    if (request.type !== 'auth.challenge') throw new Error('challenge expected');
    expect(request.passwordProof).toHaveLength(43);
    await protocol.handleInboundHelloReq(ctx, 'member', { helloReq: { ...hello, supportsPasswordProof: true } });
    expect(tryDecodeAuthFrame(frames.at(-1)!)).toEqual(request);
    await protocol.handleAuthFrame(ctx, 'member', {
      type: 'auth.response', response: await identity.signChallenge(identity.getIdentity()!, request.challenge),
    });
    expect(ctx.onHostPeerVerified).not.toHaveBeenCalled();
    const sendCh3Bytes = vi.fn();
    const guest = { ...ctx, isHost: false, selfPeerId: 'member', sendCh3Bytes, onIncompatibleHost: vi.fn() };
    const challenge = identity.createChallenge('protected');
    await protocol.handleAuthFrame(guest, 'host', { type: 'auth.challenge', challenge });
    expect(guest.onIncompatibleHost).toHaveBeenCalledOnce();
    expect(sendCh3Bytes).not.toHaveBeenCalled();
    await protocol.handleAuthFrame(guest, 'host', {
      type: 'auth.challenge', challenge: bindSessionChallenge(challenge, hello, 'host', 'member'),
    });
    expect(ctx.onPasswordMismatch).toHaveBeenCalledOnce();
    expect(sendCh3Bytes).not.toHaveBeenCalled();
  });
});

describe('live Ch3 room password rotation', () => {
  it('rotates verified members in place, rejects the old password and clears all reconnect vaults', async () => {
    const { host, client, bus, binding } = await network(false);
    const guest = await client('guest');
    await guest.mp.joinRoomByCode(code);
    await admitted(guest.mp);
    const vault = new RoomPasswordVault();
    const previousRoom = guest.mp.getSnapshot().roomId;
    const peer = guest.mp.getSelfPeerId();
    expect(await guest.mp.setRoomPassword('unauthorized')).toBe(false);
    bus.sentWire.length = 0;
    expect(await host.mp.setRoomPassword(password)).toBe(true);
    await vi.waitFor(async () => expect(await vault.read(binding(guest.id))).toBe(password));
    expect(await vault.read(binding(host.id))).toBe(password);
    expect(guest.mp.getSnapshot()).toMatchObject({ roomId: previousRoom, hasPassword: true, status: 'connected' });
    expect(guest.mp.getSelfPeerId()).toBe(peer);
    expect(bus.sentWire.every(r => !new TextDecoder().decode(r.bytes).includes(password))).toBe(true);
    const sealed = bus.sentWire.find(r => {
      try { return !!decodeEnvelope(r.bytes).updateConfig?.passwordRotation?.sealedPassword; }
      catch { return false; }
    });
    expect(sealed).toMatchObject({ from: 'host', to: peer, targetArg: peer });
    const changed = 'changed-room-credential';
    expect(await host.mp.setRoomPassword(changed)).toBe(true);
    await vi.waitFor(async () => expect(await vault.read(binding(guest.id))).toBe(changed));
    bus.endpoints.get(peer)!.receivers.get(sealed!.ns)!(sealed!.bytes, sealed!.from);
    const wrong = await client('wrong');
    await wrong.mp.joinRoomByCode(code, { password });
    await vi.waitFor(() => expect(wrong.mp.getSnapshot().lastError).toBe('JOIN_REJECTED_WRONG_PASSWORD'));
    expect(await vault.read(binding(guest.id))).toBe(changed);
    const next = await client('new-member');
    await next.mp.joinRoomByCode(code, { password: changed });
    await admitted(next.mp);
    await vi.waitFor(() => expect(guest.mp.getSnapshot().members).toHaveLength(3));
    bus.sentWire.length = 0;
    expect(await host.mp.setRoomPassword('')).toBe(true);
    for (const { id, mp } of [host, guest, next]) {
      await vi.waitFor(async () => {
        expect(await vault.read(binding(id))).toBeNull();
        expect(mp.getSnapshot()).toMatchObject({ roomId: previousRoom, hasPassword: false, status: 'connected' });
      });
    }
    expect(bus.sentWire.some(r => {
      try { return r.to === 'wrong' && !!decodeEnvelope(r.bytes).updateConfig?.passwordRotation; }
      catch { return false; }
    })).toBe(false);
    const publicGuest = await client('after-clear');
    await publicGuest.mp.joinRoomByCode(code);
    await admitted(publicGuest.mp);
  });
});

describe('room password delivery', () => {
  it('coalesces only a planned SUBACK gap and surfaces prolonged signal loss', async () => {
    const { host, advance } = await network(false);
    const diag = {
      connectedBrokers: 1, readyBrokers: 1, totalBrokers: 1, discoveredPeers: 0, connectedPeers: 0,
      failedIcePeers: 0, localNatType: 'unknown' as const, peers: [], brokerStates: [],
    };
    vi.spyOn(host.mp, 'getSignalingDiagnostics').mockReturnValue(diag);
    expect(await host.mp.setRoomPassword(password)).toBe(true);
    diag.readyBrokers = 0;
    advance(200);
    host.mp.tickSelfHealing();
    expect(host.mp.getSnapshot().connectionNotice).toBeNull();
    advance(1000);
    host.mp.tickSelfHealing();
    expect(host.mp.getSnapshot().connectionNotice?.reason).toBe('signal');
    diag.readyBrokers = 1;
    host.mp.tickSelfHealing();
    expect(host.mp.getSnapshot().connectionNotice).toBeNull();
  });

  it.each([false, true])('retries a lost receipt without reapplying or waiting on departed members (leave=%s)', async (leave) => {
    const { host, client, bus } = await network(false);
    const guest = await client('guest');
    await guest.mp.joinRoomByCode(code);
    await admitted(guest.mp);
    if (leave) {
      const departing = await client('departing');
      await departing.mp.joinRoomByCode(code);
      await admitted(departing.mp);
    }
    const writes = vi.spyOn(RoomPasswordVault.prototype, 'save');
    const hostEndpoint = bus.endpoints.get('host')!;
    let receipts = 0;
    for (const [ns, original] of hostEndpoint.receivers) {
      hostEndpoint.receivers.set(ns, (bytes, from) => {
        if (bytes instanceof Uint8Array) {
          try {
            if (decodeEnvelope(bytes).updateConfig?.passwordRotation?.sealedReceipt) {
              if (from === 'departing') {
                host.mp.kickPeer(from);
                return;
              }
              if (++receipts === 1) return;
            }
          } catch { /* Non-protobuf frames use the same bus. */ }
        }
        original(bytes, from);
      });
    }
    expect(await host.mp.setRoomPassword(password)).toBe(true);
    expect(receipts).toBe(2);
    expect(writes).toHaveBeenCalledTimes(leave ? 3 : 2);
    expect(host.mp.getSnapshot().members.map(m => m.peerId).sort()).toEqual(['guest', 'host']);
    expect(guest.mp.getSnapshot().status).toBe('connected');
  });
});
