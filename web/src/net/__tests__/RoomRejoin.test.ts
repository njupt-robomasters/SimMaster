import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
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
  return { host, guest, client, bus, resumeRoomId, rejoin, advance: (ms: number) => { clock += ms; } };
}

function member(mp: UnifiedMultiplayerManager, peerId: string) {
  return mp.getSnapshot().members.find((m) => m.peerId === peerId);
}

describe('Automatic room rejoin', () => {
  it('keeps a public-room guest pending if the host exits between HelloResp and identity verification', async () => {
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
      expect(pending.mp.getSnapshot()).toMatchObject({ isHost: false, status: 'error', lastError: 'JOIN_TIMEOUT_HOST_NOT_FOUND' });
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

  it('holds duplicate identity during refresh, then restores a verified administrator through locked admission', async () => {
    const { host, guest, client, resumeRoomId, advance } = await room(2);
    expect(host.id.getLastSession()).toBeNull();
    expect(guest.id.getLastSession()).toBeNull();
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
    const { host, guest, rejoin, advance } = await room();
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
    const { host, guest, client, rejoin } = await room();
    const promoted = await client('promoted');
    await promoted.mp.joinRoomByCode(code);
    await vi.waitFor(() => expect(member(host.mp, 'promoted')?.isVerifiedIdentity).toBe(true));
    expect(host.mp.setMemberAdmin('peer-B', true)).toBe(true);
    await guest.mp.leaveRoom();
    const ban = await client('removed');
    await ban.mp.joinRoomByCode(code);
    await vi.waitFor(() => expect(member(host.mp, 'removed')?.isVerifiedIdentity).toBe(true));
    expect(host.mp.kickPeer('removed')).toBe(true);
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
