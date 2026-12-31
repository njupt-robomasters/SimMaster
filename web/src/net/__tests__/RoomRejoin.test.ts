import { ParticipantPresence } from '../multiplayer/ParticipantPresence';
import { RoomMembership } from '../multiplayer/RoomMembership';
import { formatParticipantNotice } from '@/i18n/formatRefereeNotice';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { bindMultiplayerStoreSync } from '@/app/runtime/RuntimeCommandRegistrar';
import { useAppStore } from '@/store';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import type { FireShotMsg, HitReportMsg, RestingShotsMsg } from '../ProtoCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { electionMember, joinElectionWitness } from './roomRecoveryFixture';
import { VOTE_HOLD_MS } from '../migration/AuthorityLease';
import { electNextHost } from '../HostMigrationController';
import { LocalEngineClient } from '../LocalEngineClient';
import { createFullMeshWebRtcBus, MemoryStorage } from './roomBus';

const code = '341254';
const managers: UnifiedMultiplayerManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((mp) => mp.dispose()));
});

async function room(maxMembers = 6) {
  let clock = Date.now();
  const bus = createFullMeshWebRtcBus();
  async function client(peerId: string, service?: IdentityService) {
    const id = service ?? new IdentityService({ storage: new MemoryStorage() });
    if (!service) await id.createIdentity(peerId);
    const mp = new UnifiedMultiplayerManager({
      identityService: id, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: bus.makeLoader(peerId), enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false, nowFn: () => clock },
    });
    managers.push(mp);
    return { mp, id };
  }
  const host = await client('host-A');
  const snapshot = await host.mp.hostRoom({
    roomName: 'Rejoin', roomCode: code, arenaId: 'rmul2027_3v3', venueId: 'default_studio',
    maxMembers, broadcastInLobby: false,
  });
  const resumeRoomId = snapshot.roomId!;
  const guest = await client('peer-B');
  await guest.mp.joinRoomByCode(code);
  await vi.waitFor(() => expect(member(guest.mp, 'peer-B')?.isVerifiedIdentity).toBe(true));
  expect(guest.mp.getSnapshot().roomId).toBe(resumeRoomId);
  async function rejoin(peerId: string, service = guest.id) {
    const { mp } = await client(peerId, service);
    await mp.joinRoomByCode(code, { resumeRoomId });
    return mp;
  }
  async function addWitness(deputy = guest.mp) {
    const witness = await joinElectionWitness(deputy, code, {
      webrtcStrategyLoader: bus.makeLoader('witness'),
      hostMigrationConfig: { enableTimers: false, nowFn: () => clock },
    });
    managers.push(witness);
    return witness;
  }
  return { host, guest, client, bus, resumeRoomId, rejoin, addWitness, advance: (ms: number) => { clock += ms; } };
}

function member(mp: UnifiedMultiplayerManager, peerId: string) {
  return mp.getSnapshot().members.find((m) => m.peerId === peerId);
}

describe('Automatic room rejoin', () => {
  it('keeps shot order across Ch2 reordering and wrap only for active admissions', () => {
    const membership = new RoomMembership();
    const joinSeq = 0x10003;
    const pilot = { ...electionMember('pilot', 'uid'), joinSeq };
    for (const seq of [0xfffe, 1, 0xffff, 0]) membership.recordShot(joinSeq, 0x30000 + seq);
    membership.recordShot(joinSeq, 0x40002);
    expect(membership.lastShotSequence(joinSeq)).toBe(1);
    const checkpoint = membership.capture([pilot]);
    expect(checkpoint?.shotSequences).toEqual([[joinSeq, 1]]);
    const next = new RoomMembership();
    next.restore(JSON.parse(JSON.stringify(checkpoint)), [pilot]);
    expect(next.lastShotSequence(joinSeq)).toBe(1);
    next.recordShot(joinSeq, 0x30002);
    next.restore(checkpoint, [pilot]);
    next.restore(undefined, [pilot]);
    expect(next.lastShotSequence(joinSeq)).toBe(2);
    expect(next.capture([])).toBeUndefined();
    expect(next.lastShotSequence(joinSeq)).toBe(0);
  });

  it('suppresses spectators, unverified users, hiccups, intentional departure and stale presence frames', async () => {
    const { host } = await room();
    const notices = new ParticipantPresence();
    const emit = vi.fn();
    const spectator = member(host.mp, 'peer-B')!;
    const driver = { ...spectator, role: 0, robotId: 3 };
    notices.interrupt(spectator, 0);
    notices.interrupt({ ...driver, isVerifiedIdentity: false }, 0);
    notices.flush(3000, 'room', 1, emit);
    notices.interrupt(driver, 4000);
    notices.verified(driver);
    notices.flush(7000, 'room', 1, emit);
    notices.interrupt(driver, 8000);
    notices.cancel(driver.publicPlayerId);
    notices.flush(11000, 'room', 1, emit);
    expect(emit).not.toHaveBeenCalled();
    notices.interrupt(driver, 12000);
    notices.flush(14000, 'room', 1, emit);
    const event = emit.mock.calls[0][0];
    expect(notices.accept(event, 'elsewhere', 1)).toBe(false);
    expect(notices.accept(event, 'room', 2)).toBe(false);
    expect(notices.accept(event, 'room', 1)).toBe(true);
    expect(notices.accept(event, 'room', 1)).toBe(false);
  });

  it('reports a verified driver once per disruption to the host and connected observers', async () => {
    const { host, guest, bus, advance, client, rejoin } = await room();
    const { mp: observer } = await client('observer');
    await observer.joinRoomByCode(code);
    await vi.waitFor(() => expect(observer.getSnapshot().status).toBe('connected'));
    guest.mp.selectSeat(103, 0, 'wheel_leg');
    await vi.waitFor(() => expect(member(host.mp, 'peer-B')?.robotId).toBe(103));
    const { publicPlayerId, displayName, profileId } = member(host.mp, 'peer-B')!;
    const local = vi.fn(), remote = vi.fn();
    host.mp.onParticipantPresence(local);
    observer.onParticipantPresence(remote);
    bus.endpoints.delete('peer-B');
    for (const key of ['observer', 'host-A']) {
      for (const leave of bus.endpoints.get(key)!.leaveListeners) leave('peer-B');
    }
    for (let i = 0; i < 10 && member(host.mp, 'peer-B'); i++) {
      advance(1000);
      observer.tickSelfHealing();
      host.mp.tickSelfHealing();
      await new Promise(resolve => setTimeout(resolve, 12));
    }
    expect(member(host.mp, 'peer-B')).toBeUndefined();
    advance(1900);
    host.mp.tickSelfHealing();
    expect(local).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(host.mp.getSnapshot().isHost).toBe(true));
    advance(150);
    host.mp.tickSelfHealing();
    host.mp.tickSelfHealing();
    expect(local).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(1));
    expect(local.mock.calls).toEqual(remote.mock.calls);
    const lost = local.mock.calls[0][0];
    expect(lost).toMatchObject({ kind: 'lost', robotId: 103, displayName, publicPlayerId, profileId });
    expect(formatParticipantNotice(lost, 'zh-CN')).toBe('蓝 3 步兵 · ' + displayName + ' 断开连接');
    const fresh = await rejoin('fresh-driver');
    await vi.waitFor(() => expect(member(fresh, 'fresh-driver')?.robotId).toBe(103));
    await vi.waitFor(() => {
      host.mp.tickSelfHealing();
      expect(remote).toHaveBeenCalledTimes(2);
    });
    expect(local.mock.calls).toEqual(remote.mock.calls);
    const restored = local.mock.calls[1][0];
    expect(restored).toMatchObject({ kind: 'restored', robotId: 103, publicPlayerId, profileId });
    expect(formatParticipantNotice(restored, 'en-US')).toBe('Blue 3 Infantry · ' + displayName + ' reconnected');
    await fresh.leaveRoom();
    await observer.leaveRoom();
    advance(3000);
    host.mp.tickSelfHealing();
    expect(local).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('keeps in-flight hits and floor pellets distinct when a seat fires local shot 1 again, takeover=%s', async takeover => {
    const { host, guest, client, rejoin } = await room();
    const viewer = await client('viewer');
    await viewer.mp.joinRoomByCode(code);
    await vi.waitFor(() => expect(member(viewer.mp, 'viewer')?.isVerifiedIdentity).toBe(true));
    const cleanup: Array<() => void> = [];
    async function play(mp: UnifiedMultiplayerManager, robotId: number) {
      const session = new WebLocalSession({ enableWasmWorker: false });
      const bridge = new MultiplayerSessionBridge(mp, session, { enableFallbackTimer: false });
      cleanup.push(() => { bridge.stop(); session.dispose(); });
      expect(mp.selectSeat(robotId, robotId ? 0 : 1, 'wheel_leg').ok).toBe(true);
      await vi.waitFor(() => expect(member(host.mp, mp.getSelfPeerId())?.robotId).toBe(robotId));
      await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', robotId);
      bridge.start();
      return { session, bridge, shots: session.getBallisticsEngine().activeProjectiles };
    }
    try {
      const authority = await play(host.mp, 3);
      const spectator = await play(viewer.mp, 0);
      const pilot = await play(guest.mp, 103);
      const fires: FireShotMsg[] = [];
      const hits: HitReportMsg[] = [];
      const resting: RestingShotsMsg[] = [];
      viewer.mp.onEnvelope((_sender, _ch, e) => {
        if (e.fireShot) fires.push(e.fireShot);
        if (e.hitReport) hits.push(e.hitReport);
        if (e.restingShots) resting.push(e.restingShots);
      });
      const hp = () => authority.session.getLatestMatchSnapshot().robots.find(r => r.robotId === 3)!.hp;
      const before = hp();
      const target = { x: 0, y: 2, z: 0.2 };
      authority.session.getPhysicsBridge().getFallbackWorld().setRobotPoseDirect(3, target, { x: 0, y: 0, z: 0, w: 1 });
      // Let the initial supply-zone protection expire before measuring raw damage.
      for (let i = 0; i < 45; i++) authority.session.stepFrame(0.05);
      const shoot = (s: WebLocalSession) => s.applyMcuDischargedShot(103,
        { x: target.x - 1.1, y: target.y, z: target.z - 0.025 }, { x: 24, y: 0, z: 0 })!;
      expect(shoot(pilot.session).id).toBe(1);
      await vi.waitFor(() => expect(fires).toHaveLength(1));
      expect(authority.shots).toHaveLength(1);
      const originalSeq = member(guest.mp, 'peer-B')!.joinSeq;
      // Either guest may become the deputy before the next Ch3 checkpoint.
      for (const peer of [guest, viewer]) expect(peer.mp.lastShotSequence(originalSeq!)).toBe(1);
      if (!takeover) await guest.mp.leaveRoom();
      const refreshed = takeover ? (await client('refreshed', guest.id)).mp : await rejoin('refreshed');
      if (takeover) await refreshed.joinRoomByCode(code);
      await vi.waitFor(() => expect(refreshed.getSnapshot().status).toBe('connected'));
      if (takeover) {
        await vi.waitFor(() => expect(guest.mp.getSnapshot().connectionNotice?.reason).toBe('replaced'));
        expect(member(refreshed, 'refreshed')?.joinSeq).toBe(originalSeq);
      }
      const next = await play(refreshed, 103);
      // Host still owns the previous projectile when the seat is reoccupied.
      for (let i = 0; i < 5; i++) authority.session.stepFrame(0.02);
      await vi.waitFor(() => expect(hits).toHaveLength(1));
      expect(hits[0].shotId).toBe(fires[0].shotId);
      expect(hp()).toBe(before - 20);

      const shot = shoot(next.session);
      expect(shot.id).toBe(1);
      await vi.waitFor(() => expect(fires).toHaveLength(2));
      expect(fires[1].shotId).not.toBe(fires[0].shotId);
      if (takeover) expect(fires[1].shotId).toBe(fires[0].shotId! + 1);
      expect(authority.shots).toHaveLength(2);
      expect(spectator.shots).toHaveLength(2);
      // Let the shooter report first and the host compute its mirrored impact second.
      for (let i = 0; i < 5; i++) next.session.stepFrame(0.02);
      await vi.waitFor(() => expect(hits).toHaveLength(2));
      expect(hits[1].shotId).toBe(fires[1].shotId);
      for (let i = 0; i < 5; i++) authority.session.stepFrame(0.02);
      expect(hp()).toBe(before - 40);

      for (let i = 0; i < 120 && !shot.isResting && !shot.isExpired; i++) next.session.stepFrame(0.05);
      expect(shot.isResting).toBe(true);
      next.bridge.pumpNow(undefined, true);
      await vi.waitFor(() => expect(resting).toHaveLength(1));
      expect(resting[0].contacts?.[0].shotId).toBe(fires[1].shotId);
      for (const message of [{ fireShot: fires[0] }, { hitReport: hits[0] }, { hitReport: hits[1] }, { restingShots: resting[0] }]) {
        refreshed.sendEnvelope(message, host.mp.getSelfPeerId());
      }
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(hp()).toBe(before - 40);
      expect(fires).toHaveLength(2);
      expect(resting).toHaveLength(1);
      for (const peer of [authority, spectator]) {
        expect(peer.shots).toHaveLength(2);
        expect(peer.shots[1].isResting).toBe(true);
      }

      // Ch1 floor state can beat Ch2 fire across channels. Keep one visual in either order.
      const early = { ...resting[0].contacts![0], shotId: 8005 };
      refreshed.sendEnvelope({ restingShots: { ...resting[0], contacts: [early] } }, host.mp.getSelfPeerId());
      await vi.waitFor(() => expect(resting).toHaveLength(2));
      refreshed.sendEnvelope({ fireShot: { ...fires[1], shotId: early.shotId } }, host.mp.getSelfPeerId());
      await vi.waitFor(() => expect(fires).toHaveLength(3));
      for (const peer of [authority, spectator]) {
        expect(peer.shots).toHaveLength(3);
        expect(peer.shots[2].isResting).toBe(true);
      }
    } finally {
      for (const stop of cleanup) stop();
    }
  });

  it('reports an explicit closure if the host exits between HelloResp and identity verification', async () => {
    const { host, guest, client, advance } = await room();
    await guest.mp.leaveRoom();
    const pending = await client('pending');
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const sign = pending.id.signChallenge.bind(pending.id);
    const delayed = vi.spyOn(pending.id, 'signChallenge').mockImplementation(async (...args) => {
      await barrier;
      return sign(...args);
    });
    try {
      await pending.mp.joinRoomByCode(code);
      await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
      const controller = pending.mp.getHostMigrationController();
      expect(controller.getSnapshot().actingHostPeerId).toBe('host-A');
      expect(controller.getLatestCheckpoint()).not.toBeNull();
      expect(pending.mp.getSnapshot().status).toBe('joining');
      await host.mp.leaveRoom();
      expect(controller.selectNextActingHostCandidate()).toBeNull();
      expect(controller.triggerElection('host left during verification').winner).toBeNull();
      advance(13000);
      pending.mp.tickSelfHealing();
      expect(pending.mp.getSnapshot()).toMatchObject({ isHost: false, status: 'idle', lastError: 'MEMBERSHIP_ENDED_HOST_CLOSED' });
    } finally {
      release();
      await Promise.all(delayed.mock.results.map((entry) => entry.value));
    }
    expect(pending.mp.getSnapshot().isHost).toBe(false);
  });

  it('does not elect the final unverified candidate after the verified roster has left', () => {
    const election = electNextHost({ candidates: [{
      peerId: 'pending', publicPlayerId: 'pending', isVerified: false, hasLocalEngine: true, reachablePeers: {},
    }] });
    expect(election.winner).toBeNull();
  });

  it('atomically replaces a live signed-in session in a locked full room and allows a manual reclaim', async () => {
    const { host, guest, client, resumeRoomId, advance } = await room(2);
    expect(host.mp.setMemberAdmin('peer-B', true)).toBe(true);
    expect(guest.mp.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await vi.waitFor(() => expect(member(host.mp, 'peer-B')?.robotId).toBe(103));
    host.mp.setRoomAccess({ allowJoin: false });
    const { joinSeq, publicPlayerId } = member(host.mp, 'peer-B')!;
    const counts: number[] = [];
    const stop = host.mp.subscribe(s => counts.push(s.members.filter(m => m.publicPlayerId === publicPlayerId &&
      m.isVerifiedIdentity && m.robotId === 103).length));
    const { mp: second } = await client('second', guest.id);
    await second.joinRoomByCode(code);
    await vi.waitFor(() => expect(second.getSnapshot().status).toBe('connected'));
    expect(member(host.mp, 'peer-B')).toBeUndefined();
    expect(member(second, 'second')).toMatchObject({ isAdmin: true, robotId: 103, joinSeq, publicPlayerId });
    const replaced = { status: 'idle', roomId: null, connectionNotice: { reason: 'replaced', blocking: true } };
    await vi.waitFor(() => expect(guest.mp.getSnapshot()).toMatchObject(replaced));
    expect(guest.mp.getConnectedPeerIds()).toHaveLength(0);
    guest.mp.tickSelfHealing();
    advance(7_000);
    guest.mp.tickSelfHealing();
    expect(member(host.mp, 'second')?.robotId).toBe(103);
    await Promise.all([guest.mp.retryRoomConnection(), guest.mp.retryRoomConnection()]);
    await vi.waitFor(() => expect(guest.mp.getSnapshot()).toMatchObject({
      roomId: resumeRoomId, status: 'connected', connectionNotice: null,
    }));
    expect(member(host.mp, 'peer-B')).toMatchObject({ isAdmin: true, robotId: 103, joinSeq, publicPlayerId });
    await vi.waitFor(() => expect(second.getSnapshot()).toMatchObject(replaced));
    stop();
    expect([...new Set(counts)]).toEqual([1]);
    await second.leaveRoom();
    await second.retryRoomConnection();
    expect(second.getSnapshot().connectionNotice).toBeNull();
    expect(member(host.mp, 'peer-B')?.isAdmin).toBe(true);
  });

  it('allows a reload only for the exact incumbent and never a background rejoin over its successor', async () => {
    const { host, guest, client, resumeRoomId } = await room(2);
    const { mp: reload } = await client('reload', guest.id);
    await reload.joinRoomByCode(code, { resumeRoomId, previousPeerId: 'peer-B' });
    await vi.waitFor(() => expect(reload.getSnapshot().status).toBe('connected'));
    expect(member(host.mp, 'peer-B')).toBeUndefined();
    await vi.waitFor(() => expect(guest.mp.getSnapshot().connectionNotice?.reason).toBe('replaced'));
    const { mp: stale } = await client('stale', guest.id);
    await stale.joinRoomByCode(code, { resumeRoomId, previousPeerId: 'peer-B' });
    stale.tickSelfHealing();
    expect(member(host.mp, 'reload')?.isVerifiedIdentity).toBe(true);
    expect(stale.getSnapshot().status).toBe('joining');
    expect(host.mp.kickPeer('reload')).toBe(true);
    await vi.waitFor(() => expect(reload.getSnapshot().connectionNotice?.reason).toBe('kicked'));
    await reload.retryRoomConnection();
    expect(reload.getSnapshot().status).toBe('idle');
  });

  it('holds duplicate identity during refresh, then restores a verified administrator through locked admission', async () => {
    const { host, guest, client, resumeRoomId, advance } = await room(2);
    expect(host.mp.setMemberAdmin('peer-B', true)).toBe(true);
    host.mp.setRoomAccess({ allowJoin: false });
    const { mp } = await client('refresh', guest.id);
    const states: string[] = [];
    mp.subscribe((s) => states.push(s.status));
    const accepted = vi.fn();
    mp.onAuthoritativeCheckpoint(accepted);
    await mp.joinRoomByCode(code, { resumeRoomId });
    expect(mp.getSnapshot().status).toBe('joining');
    expect(accepted).not.toHaveBeenCalled();
    expect(member(host.mp, 'peer-B')?.isAdmin).toBe(true);
    await guest.mp.leaveRoom();
    advance(1100);
    mp.tickSelfHealing();
    await vi.waitFor(() => expect(mp.getSnapshot().status).toBe('connected'));
    expect(states).not.toContain('error');
    expect(accepted.mock.calls[0][0].roomId).toBe(resumeRoomId);
    expect(member(mp, 'refresh')).toMatchObject({ isVerifiedIdentity: true, isAdmin: true, robotId: 0 });
    expect(member(host.mp, 'peer-B')).toBeUndefined();
    expect(mp.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await vi.waitFor(() => expect(member(host.mp, 'refresh')?.robotId).toBe(103));
  });

  it('preserves a live peer beyond the duplicate window, allows one stale replacement, and respects a full room', async () => {
    const { host, guest, rejoin, client, bus, resumeRoomId, advance } = await room(2);
    const duplicate = await rejoin('duplicate');
    advance(9200);
    guest.mp.getHostMigrationController().broadcastReachabilityGossip();
    await Promise.resolve();
    host.mp.tickSelfHealing();
    await vi.waitFor(() => expect(host.mp.getSnapshot().isHost).toBe(true));
    duplicate.tickSelfHealing();
    await vi.waitFor(() => expect(duplicate.getSnapshot().lastError).toBe('Handshake rejected (code=2)'));
    expect(member(host.mp, 'peer-B')?.isVerifiedIdentity).toBe(true);
    expect(host.mp.setMemberAdmin('peer-B', true)).toBe(true);
    // Simulate a lost tab without a leave notification or further peer traffic.
    bus.endpoints.delete('peer-B');
    advance(8500);
    const replacement = await rejoin('replacement');
    await vi.waitFor(() => expect(member(host.mp, 'replacement')?.isAdmin).toBe(true));
    expect(member(host.mp, 'peer-B')).toBeUndefined();
    expect(replacement.getSnapshot().status).toBe('connected');
    const { mp: outsider } = await client('extra');
    await outsider.joinRoomByCode(code, { resumeRoomId });
    await vi.waitFor(() => expect(outsider.getSnapshot().lastError).toBe('JOIN_REJECTED_ROOM_LOCKED'));
  });

  it('rejects reused room codes before signing or applying even an initial checkpoint', async () => {
    const { guest, client, resumeRoomId } = await room();
    await guest.mp.leaveRoom();
    const { mp } = await client('other-instance', guest.id);
    const sign = vi.spyOn(guest.id, 'signChallenge');
    const accepted = vi.fn();
    mp.onAuthoritativeCheckpoint(accepted);
    await mp.joinRoomByCode(code, { resumeRoomId: resumeRoomId + '_different' });
    await vi.waitFor(() => expect(mp.getSnapshot()).toMatchObject({
      status: 'error', lastError: 'JOIN_REJECTED_ROOM_CHANGED', roomId: null, members: [],
    }));
    expect(mp.getConnectedPeerIds()).toEqual([]);
    expect(accepted).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it('waits for the outgoing owner transport to leave, then returns through the newly elected host', async () => {
    const { host, guest, rejoin, advance, addWitness } = await room();
    await addWitness();
    const owner = await rejoin('refresh-owner', host.id);
    expect(owner.getSnapshot().status).toBe('joining');
    expect(owner.getSnapshot().isHost).toBe(false);
    await host.mp.leaveRoom();
    await vi.waitFor(() => expect(guest.mp.getSnapshot().isHost).toBe(true));
    advance(1100);
    guest.mp.tickSelfHealing();
    owner.tickSelfHealing();
    await vi.waitFor(() => expect(owner.getSnapshot().isHost).toBe(true));
    expect(guest.mp.getSnapshot().isHost).toBe(false);
  });

  it('restores a disconnected owner’s free driver seat after the deputy removes the old peer', async () => {
    const { host, guest, bus, rejoin, advance, addWitness } = await room();
    const witness = await addWitness();
    expect(member(guest.mp, 'host-A')?.robotId).toBe(3);
    bus.endpoints.delete('host-A');
    advance(VOTE_HOLD_MS + 50);
    for (const peer of ['peer-B', 'witness']) {
      for (const leave of bus.endpoints.get(peer)!.leaveListeners) leave('host-A');
    }
    await vi.waitFor(() => expect(guest.mp.getSnapshot().isHost).toBe(true));
    expect(member(guest.mp, 'host-A')).toBeUndefined();
    const owner = await rejoin('owner-back', host.id);
    await vi.waitFor(() => {
      expect(owner.getSnapshot().isHost).toBe(true);
      for (const mp of [owner, guest.mp, witness]) {
        expect(member(mp, 'owner-back')).toMatchObject({ robotId: 3, role: 0, isVerifiedIdentity: true });
        expect(mp.getSnapshot().members.filter(m => m.robotId === 3)).toHaveLength(1);
      }
    });
  });

  it('expires a lost owner peer without stealing its successor’s seat or leaving a duplicate UID after refresh', async () => {
    const { host, guest, bus, rejoin, advance, addWitness } = await room();
    const witness = await addWitness();
    const ownerId = host.id.getIdentity()!.publicPlayerId;
    expect(member(guest.mp, 'host-A')?.robotId).toBe(3);
    bus.endpoints.delete('host-A'); // Abrupt tab loss: the observer still has the old peer and seat.
    for (let i = 0; i < 2; ++i) {
      advance(4250);
      guest.mp.getHostMigrationController().broadcastReachabilityGossip();
      witness.getHostMigrationController().broadcastReachabilityGossip();
      await Promise.resolve();
    }
    guest.mp.tickSelfHealing();
    await vi.waitFor(() => expect(guest.mp.getSnapshot().isHost).toBe(true));
    expect(member(guest.mp, 'host-A')).toBeUndefined();
    expect(guest.mp.selectSeat(3, 0).ok).toBe(true);
    const returned = await rejoin('owner-new', host.id);
    await vi.waitFor(() => expect(returned.getSnapshot().isHost).toBe(true));
    const session = new WebLocalSession({ enableWasmWorker: false });
    onTestFinished(() => {
      session.dispose();
      useAppStore.getState().resetStore();
    });
    await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3);
    const store = useAppStore.getState();
    store.setPlayerSelection({ arenaId: session.getArenaId(), venueId: 'default_studio', team: 'red', robotId: 3 });
    store.setScreen('arena');
    bindMultiplayerStoreSync(returned, undefined, session);
    expect(returned.setReady(true)).toBe(true);
    await vi.waitFor(() => expect(useAppStore.getState()).toMatchObject({
      selectedTeam: 'spectator', selectedRobotId: 0, cameraMode: 3,
    }));
    expect(session.isSpectatorMode()).toBe(true);
    expect(session.getLocalRobotId()).toBe(0);
    expect(returned.selectSeat(3, 0).ok).toBe(false);
    for (const mp of [returned, guest.mp]) {
      expect(member(mp, 'peer-B')?.robotId).toBe(3);
      expect(mp.getSnapshot().members.filter((m) => m.publicPlayerId === ownerId)).toMatchObject([
        { peerId: 'owner-new', robotId: 0, isVerifiedIdentity: true },
      ]);
    }
    expect(guest.mp.selectSeat(103, 0).ok).toBe(true);
    await vi.waitFor(() => expect(member(returned, 'peer-B')?.robotId).toBe(103));
    expect(returned.selectSeat(3, 0).ok).toBe(true);
    await vi.waitFor(() => expect(member(guest.mp, 'owner-new')?.robotId).toBe(3));
    for (const leave of bus.endpoints.get('peer-B')!.leaveListeners) leave('host-A');
    expect(member(guest.mp, 'owner-new')?.robotId).toBe(3);
  });

  it('expires an offline grant and denies a locked room to an unknown identity', async () => {
    const { host, guest, rejoin, client, resumeRoomId, advance } = await room();
    expect(host.mp.setMemberAdmin('peer-B', true)).toBe(true);
    await guest.mp.leaveRoom();
    host.mp.setRoomAccess({ allowJoin: false });
    const { mp: stranger } = await client('other');
    await stranger.joinRoomByCode(code, { resumeRoomId });
    await vi.waitFor(() => expect(stranger.getSnapshot().lastError).toBe('JOIN_REJECTED_ROOM_LOCKED'));
    advance(24 * 3600_000 + 1);
    const expired = await rejoin('expired');
    await vi.waitFor(() => expect(expired.getSnapshot().lastError).toBe('JOIN_REJECTED_ROOM_LOCKED'));
    host.mp.setRoomAccess({ allowJoin: true });
    const fresh = await rejoin('fresh');
    await vi.waitFor(() => expect(member(fresh, 'fresh')?.isAdmin).toBe(false));
  });

  it('binds delayed proofs to the current attempt and releases an old seat only after verification', async () => {
    const { host, guest, rejoin, advance, bus } = await room(2);
    guest.mp.selectSeat(103, 0, 'wheel_leg');
    await vi.waitFor(() => expect(member(host.mp, 'peer-B')?.robotId).toBe(103));
    bus.endpoints.delete('peer-B');
    advance(8500);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const sign = guest.id.signChallenge.bind(guest.id);
    const delayed = vi.spyOn(guest.id, 'signChallenge').mockImplementation(async (...args) => {
      await barrier;
      return sign(...args);
    });
    const refresh = await rejoin('slow-refresh');
    try {
      await vi.waitFor(() => expect(delayed).toHaveBeenCalled());
      const first = delayed.mock.calls[0][1].nonce;
      advance(1050);
      refresh.tickSelfHealing();
      await vi.waitFor(() => expect(delayed.mock.calls.length).toBeGreaterThan(1));
      expect(delayed.mock.calls.every(([, challenge]) => challenge.nonce === first)).toBe(true);
      expect(member(host.mp, 'peer-B')?.robotId).toBe(103);
      expect(refresh.getSnapshot().members).toEqual([]);
      await refresh.leaveRoom();
    } finally {
      release();
      await Promise.all(delayed.mock.results.map((entry) => entry.value));
    }
    expect(member(host.mp, 'peer-B')?.robotId).toBe(103);
    expect(member(host.mp, 'slow-refresh')).toBeUndefined();
    expect(refresh.getSnapshot().status).toBe('idle');
  });

  it('restores the demoted administrator after transfer, and applies revoke-all while offline', async () => {
    const { host, guest, rejoin } = await room();
    expect(host.mp.transferHost('peer-B')).toBe(true);
    await vi.waitFor(() => expect(guest.mp.getSnapshot().isHost).toBe(true));
    await host.mp.leaveRoom();
    const admin = await rejoin('former-host', host.id);
    await vi.waitFor(() => expect(member(admin, 'former-host')).toMatchObject({ isOwner: false, isAdmin: true }));
    expect(guest.mp.getSnapshot().isHost).toBe(true);
    await admin.leaveRoom();
    expect(guest.mp.revokeAllAdmins()).toBe(true);
    const ordinary = await rejoin('ordinary', host.id);
    await vi.waitFor(() => expect(member(ordinary, 'ordinary')).toMatchObject({ isOwner: false, isAdmin: false }));
  });

  it('carries offline grants and kick decisions through acting-host checkpoints, then admits the verified original owner', async () => {
    const { host, guest, client, rejoin, addWitness } = await room();
    const promoted = await client('promoted');
    await promoted.mp.joinRoomByCode(code);
    await vi.waitFor(() => expect(member(host.mp, 'promoted')?.isVerifiedIdentity).toBe(true));
    expect(host.mp.setMemberAdmin('peer-B', true)).toBe(true);
    await guest.mp.leaveRoom();
    const ban = await client('removed');
    await ban.mp.joinRoomByCode(code);
    await vi.waitFor(() => expect(member(host.mp, 'removed')?.isVerifiedIdentity).toBe(true));
    expect(host.mp.kickPeer('removed')).toBe(true);
    await addWitness(promoted.mp);
    host.mp.setRoomAccess({ allowJoin: false });
    await vi.waitFor(() => expect(promoted.mp.getSnapshot().allowJoin).toBe(false));
    await host.mp.leaveRoom();
    await vi.waitFor(() => expect(promoted.mp.getSnapshot().isHost).toBe(true));
    const rejected = await rejoin('still-removed', ban.id);
    await vi.waitFor(() => expect(rejected.getSnapshot().lastError).toBe('JOIN_REJECTED_MEMBERSHIP_ENDED'));
    const admin = await rejoin('restored-admin');
    await vi.waitFor(() => expect(member(admin, 'restored-admin')?.isAdmin).toBe(true));
    const owner = await rejoin('owner-returned', host.id);
    await vi.waitFor(() => expect(owner.getSnapshot().isHost).toBe(true));
    expect(promoted.mp.getSnapshot().isHost).toBe(false);
    expect(member(owner, 'restored-admin')?.isAdmin).toBe(true);
  });
});
