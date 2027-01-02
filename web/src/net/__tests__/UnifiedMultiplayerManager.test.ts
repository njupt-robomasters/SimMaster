import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_WEB_CAPABILITIES } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient } from '../LocalEngineClient';
import { APP_VERSION, decodeEnvelope, encodeEnvelope, MembershipEndCode, RoomCommandKind } from '../ProtoCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { encodeRoomShareCode, evaluateSeatEligibility, parseRoomShareCode } from '../multiplayer/roomShareAndDirectory';
import { passwordHash } from '../multiplayer/join';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

type Room = Awaited<ReturnType<typeof recoveryRoom>>;
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(dispose => dispose()));
  await flushBus();
});

async function setup(guests = ['pilot'], password?: string) {
  const room = await recoveryRoom(guests, password);
  cleanups.push(room.dispose);
  return room;
}

function identity() { return new IdentityService({ storage: new MemoryStorage() }); }
function uid(mp: UnifiedMultiplayerManager) { return mp.getSelfPeerId(); }
function notice(mp: UnifiedMultiplayerManager) { return mp.getSnapshot().connectionNotice; }
function member(mp: UnifiedMultiplayerManager, id: string) { return mp.getSnapshot().members.find(m => m.uid === id); }
function update(room: Room, ...participants: UnifiedMultiplayerManager[]) {
  return (elapsed: number) => room.step(elapsed, ...participants);
}

describe('Star admission and room authority', () => {
  it('keeps direct-control restrictions tied to actual local engine capabilities', () => {
    const locked = { allowDirectControl: false };
    expect(evaluateSeatEligibility(locked, DEFAULT_WEB_CAPABILITIES)).toMatchObject({
      canJoinCombatSeat: false, forcedRole: 1, lockReason: 'DIRECT_CONTROL_DISABLED',
      guidanceAction: 'connect-local-engine-or-download-desktop', guidanceMessage: expect.any(String),
    });
    expect(evaluateSeatEligibility(locked, {
      ...DEFAULT_WEB_CAPABILITIES, localEngineConnected: true, availableMcuBackends: ['qemu'],
    })).toMatchObject({ canJoinCombatSeat: true, forcedRole: 0, lockReason: null });
    expect(evaluateSeatEligibility({ allowDirectControl: true }, DEFAULT_WEB_CAPABILITIES).canJoinCombatSeat).toBe(true);
  });

  it('validates six digit share codes and carries only unique MQTT hints', () => {
    expect(encodeRoomShareCode('002345')).toBe('SMROOM-002345');
    expect(parseRoomShareCode('002345')?.rawShareCode).toBe('SMROOM-002345');
    const endpoint = 'wss://example.org:8084/mqtt';
    const hint = encodeRoomShareCode('739104', { mqtt: [endpoint, endpoint, 'invalid'] });
    expect(parseRoomShareCode(hint)).toEqual({ roomCode: '739104', customMqttRelays: [endpoint], rawShareCode: hint });
    for (const input of ['SMROOM-12', '0000000', 'INVALID', 'SMROOM-123456-!']) expect(parseRoomShareCode(input)).toBeNull();
    expect(() => encodeRoomShareCode('12')).toThrow();
  });

  it('allows browsing anonymously and requires a local identity only at admission', async () => {
    const mp = new UnifiedMultiplayerManager({
      identityService: identity(), localEngineClient: new LocalEngineClient(), network: createRoomBus(),
    });
    cleanups.push(() => mp.dispose());
    await mp.startLobbyDiscovery();
    expect(mp.getActiveIdentity()).toBeNull();
    await expect(mp.hostRoom({ roomName: 'Test', arenaId: 'rmul2027_3v3', venueId: 'shenzhen_bay_sports_center_gymnasium' }))
      .rejects.toThrow('PLAYER_IDENTITY_REQUIRED');
    await expect(mp.joinRoomByCode('123456')).rejects.toThrow('PLAYER_IDENTITY_REQUIRED');
  });

  it('broadcasts late NAT changes through authenticated Ch3 for the sender only', async () => {
    const { host, guests: [pilot, observer] } = await setup(['pilot', 'observer']);
    pilot.sendEnvelope({ roomCommand: { kind: RoomCommandKind.UPDATE_NAT, text: 'cone', targetUid: uid(observer) } });
    await flushBus();
    for (const client of [host, pilot, observer]) {
      expect(member(client, uid(pilot))?.natType).toBe('cone');
      expect(member(client, uid(observer))?.natType).toBe('unknown');
    }
    pilot.sendEnvelope({ roomCommand: { kind: RoomCommandKind.UPDATE_NAT, text: 'invalid' } });
    await flushBus();
    expect(member(host, uid(pilot))?.natType).toBe('cone');
  });

  it('exchanges only one JOIN and one WELCOME before play, keeps spectators when combat seats fill', async () => {
    const { bus, code, host, guests: [pilot], client } = await setup(['pilot'], 'test');
    const packets = bus.sentWire.map(p => ({ ...p, env: decodeEnvelope(p.bytes) }));
    const joins = packets.filter(p => p.env.join);
    const welcomes = packets.filter(p => p.env.welcome);
    expect(joins).toHaveLength(1);
    expect(welcomes).toHaveLength(1);
    expect(joins[0]).toMatchObject({ from: uid(pilot), to: uid(host), ch: 3 });
    expect(joins[0].env.join).toMatchObject({ appVersion: APP_VERSION, name: 'pilot', pwdHash: passwordHash(code, 'test') });
    expect(Object.keys(joins[0].env.join!).sort()).toEqual(['appVersion', 'name', 'natType', 'pubKey', 'pwdHash', 'sig']);
    expect(welcomes[0]).toMatchObject({ from: uid(host), to: uid(pilot), ch: 3 });
    expect(welcomes[0].env.welcome!.roomMeta).toMatchObject({ hostUid: uid(host), ownerUid: uid(host) });
    expect(pilot.getResumeInfo()).toEqual({ roomCode: code, pwdHash: passwordHash(code, 'test') });
    expect(member(host, uid(pilot))).toMatchObject({ displayName: 'pilot', isOnline: true, isVerifiedIdentity: true });
    host.updateArena('rmul2027_1v1');
    await flushBus();
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    const viewer = await client('viewer');
    await viewer.joinRoomByCode(code, { password: 'test' });
    expect(member(viewer, uid(viewer))).toMatchObject({ role: 1, robotId: 0, isOnline: true });
    expect(host.getSnapshot().members).toHaveLength(3);
    expect(bus.sentWire.every(p => p.to === uid(host) || p.from === uid(host))).toBe(true);
  });

  it('rejects wrong passwords immediately without evicting the old tab, then replaces only its verified session', async () => {
    const { host, guests: [pilot], bus, code, client } = await setup(['pilot'], 'test');
    const id = uid(pilot);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    expect(host.setMemberAdmin(id, true)).toBe(true);
    await flushBus();
    const original = member(host, id)!;
    const credentials = identity();
    await credentials.importIdentityPem(pilot.getActiveIdentity()!.identityCode);
    const wrong = await client('pilot', credentials);
    await expect(wrong.joinRoomByCode(code, { password: 'wrong' })).rejects.toThrow('房间密码错误');
    expect(notice(pilot)).toBeNull();
    expect(member(host, id)).toEqual(original);
    const replacement = await client('pilot', credentials);
    const resume = pilot.getResumeInfo()!;
    await replacement.joinRoomByCode(resume.roomCode, { pwdHash: resume.pwdHash });
    await flushBus();
    expect(member(replacement, id)).toMatchObject({ robotId: 103, joinSeq: original.joinSeq, isAdmin: true });
    expect(host.getSnapshot().members.filter(m => m.uid === id)).toHaveLength(1);
    expect(notice(pilot)).toEqual({ reason: 'replaced', blocking: true });
    expect(pilot.getResumeInfo()).toBeNull();
    const endings = bus.sentWire.map(p => decodeEnvelope(p.bytes).membershipEnded).filter(Boolean);
    expect(endings).toEqual([{ code: MembershipEndCode.SESSION_REPLACED }]);
    await pilot.retryRoomConnection();
    await flushBus();
    expect(notice(replacement)).toEqual({ reason: 'replaced', blocking: true });
    expect(member(pilot, id)).toMatchObject({ robotId: 103, joinSeq: original.joinSeq, isAdmin: true });
  });

  it('hands the current host seat to a new tab with the same verified identity', async () => {
    const { host, guests: [pilot], code, client, bus } = await setup(['pilot'], 'test');
    const original = uid(host);
    const credentials = identity();
    await credentials.importIdentityPem(host.getActiveIdentity()!.identityCode);
    const replacement = await client('host', credentials);
    await replacement.joinRoomByCode(code, { password: 'test' });
    await flushBus();
    bus.announce();
    await flushBus();
    expect(notice(host)).toEqual({ reason: 'replaced', blocking: true });
    expect(replacement.getSnapshot()).toMatchObject({ isHost: true, hostUid: original, ownerUid: original });
    expect(member(replacement, original)).toMatchObject({ robotId: 3, isOnline: true });
    expect(pilot.getSnapshot()).toMatchObject({ hostUid: original, isHost: false, connectionNotice: null });
    expect(pilot.setReady(true)).toBe(true);
    await flushBus();
    expect(member(replacement, uid(pilot))?.isReady).toBe(true);
  });

  it('does not leave ghost seats or sessions over five rapid joins and departures', async () => {
    const { host, code, client } = await setup([]);
    const pilot = await client('pilot');
    for (let cycle = 0; cycle < 5; cycle++) {
      await pilot.joinRoomByCode(code);
      expect(pilot.selectSeat(103, 0).ok).toBe(true);
      await flushBus();
      expect(member(host, uid(pilot))?.robotId).toBe(103);
      await pilot.leaveRoom();
      await flushBus();
      expect(host.getSnapshot().members.map(m => m.uid)).toEqual([uid(host)]);
      expect(host.getConnectedPeerIds()).toEqual([]);
      expect(host.isMutationFrozen()).toBe(false);
    }
  });

  it('preserves existing members when joining is locked and prevents admin escalation and re-entry after a kick', async () => {
    const { host, guests: [admin, peer], code, client, bus } = await setup(['admin', 'peer']);
    host.setMemberAdmin(uid(admin), true);
    host.setMemberAdmin(uid(peer), true);
    host.setRoomAccess({ allowJoin: false, publicVisible: true });
    await flushBus();
    expect(admin.getSnapshot()).toMatchObject({ allowJoin: false, publicVisible: false });
    expect(admin.kickMember(uid(host))).toBe(false);
    expect(admin.kickMember(uid(peer))).toBe(false);
    expect(admin.kickMember(uid(admin))).toBe(false);
    expect(admin.revokeAllAdmins()).toBe(false);
    bus.inject(uid(admin), uid(host), 3, encodeEnvelope({
      roomCommand: { kind: RoomCommandKind.KICK_MEMBER, targetUid: uid(peer) },
    }));
    expect(host.getSnapshot().members.filter(m => m.isOnline)).toHaveLength(3);
    const late = await client('late');
    await expect(late.joinRoomByCode(code)).rejects.toThrow('房间已关闭加入');
    host.setRoomAccess({ allowJoin: true });
    expect(host.kickMember(uid(admin))).toBe(true);
    await flushBus();
    expect(notice(admin)).toEqual({ reason: 'kicked', blocking: true });
    expect(admin.getResumeInfo()).toBeNull();
    await expect(admin.joinRoomByCode(code)).rejects.toThrow('已被房主移出房间');
    expect(member(host, uid(admin))).toBeUndefined();
    await host.closeRoom();
    await flushBus();
    expect(notice(peer)).toEqual({ reason: 'closed', blocking: true });
    expect(peer.getResumeInfo()).toBeNull();
  });

  it('publishes only the current online count, withdraws a private room and refuses cross-version admission', async () => {
    const { host, client, code } = await setup([], 'match');
    const browser = await client('browser');
    await browser.startLobbyDiscovery();
    expect(browser.getSnapshot().directory).toEqual([]);
    host.setRoomAccess({ publicVisible: true });
    await browser.refreshDiscovery();
    const [entry] = browser.getSnapshot().directory;
    expect(entry).toEqual({
      roomCode: code, protocolVersion: APP_VERSION, roomName: 'Recovery', format: '7V7', memberCount: 1, hasPassword: true,
    });
    await expect(browser.joinDirectoryRoom({ ...entry, protocolVersion: '9.9.9' })).rejects.toThrow('房间版本 (v9.9.9)');
    expect(browser.getSnapshot().status).toBe('idle');
    await browser.joinDirectoryRoom(entry, { password: 'match' });
    expect(browser.getSnapshot().directory[0].memberCount).toBe(2);
    host.setRoomAccess({ publicVisible: false });
    expect(browser.getSnapshot().directory).toEqual([]);
  });

  it('resets room fairness on map changes', async () => {
    const { host, client, code } = await setup([]);
    const pilot = await client('pilot');
    host.applyLobbyRules({ allowRobotUpright: false });
    await pilot.joinRoomByCode(code);
    expect(pilot.getSnapshot().rules.allowRobotUpright).toBe(false);
    host.updateArena('rmul2027_3v3');
    await flushBus();
    expect(pilot.getSnapshot().rules).toMatchObject({ assistInfoEnhanced: true, allowRobotUpright: true });
    host.applyLobbyRules({ assistInfoEnhanced: false, allowRobotUpright: false });
    host.updateArena('rmuc2027_7v7');
    await flushBus();
    expect(pilot.getSnapshot().rules).toMatchObject({ assistInfoEnhanced: true, allowRobotUpright: true });
  });
});

describe('Manager with a local virtual clock', () => {
  it('reads path and RTT from the active transport without sending latency probes', async () => {
    const room = await setup();
    const { host, bus, guests: [pilot] } = room;
    bus.sentWire.length = 0;
    update(room, host, pilot)(1);
    const link = { connectionPath: 'lan', rttMs: 2, isOnline: true };
    expect(member(host, uid(pilot))).toMatchObject(link);
    expect(member(pilot, uid(host))).toMatchObject(link);
    expect(pilot.getSnapshot().localConnectionPath).toBe('lan');
    expect(bus.sentWire).toHaveLength(0);
  });

  it('rejects a different protocol immediately and leaves host timeouts recoverable', async () => {
    const room = await setup([]);
    const pilot = await room.client('pilot');
    const attempted = pilot.joinRoomByCode('654321');
    await flushBus();
    const tick = update(room, pilot);
    tick(200);
    room.bus.foreignHost(uid(pilot), '9.9.9');
    await expect(attempted).rejects.toThrow('房间版本 (v9.9.9) 与当前客户端 (' + APP_VERSION + ') 不一致，无法加入');
    const waiting = pilot.joinRoomByCode('000001');
    await flushBus();
    tick(9999);
    expect(notice(pilot)).toBeNull();
    expect(pilot.getSnapshot().isHost).toBe(false);
    tick(1);
    expect(notice(pilot)).toEqual({ reason: 'host', blocking: true });
    const host = await room.client('late host');
    await host.hostRoom({ roomName: 'Late', roomCode: '000001', arenaId: 'rmul2027_3v3', venueId: 'shenzhen_bay_sports_center_gymnasium' });
    await waiting;
    expect(pilot.getSnapshot()).toMatchObject({ hostUid: uid(host), connectionNotice: null, status: 'connected' });
  });

  it('changes passwords without any new signaling or disruption for existing guests', async () => {
    const { host, guests: [pilot], code, client, bus } = await setup(['a'], 'old');
    bus.sentWire.length = 0;
    host.setRoomAccess({ password: 'new' });
    await flushBus();
    expect(notice(pilot)).toBeNull();
    expect(pilot.getResumeInfo()).toEqual({ roomCode: code, pwdHash: passwordHash(code, 'new') });
    expect(bus.sentWire.some(p => decodeEnvelope(p.bytes).join)).toBe(false);
    const late = await client('late');
    await expect(late.joinRoomByCode(code, { password: 'old' })).rejects.toThrow('房间密码错误');
    await late.joinRoomByCode(code, { password: 'new' });
    expect(late.getSnapshot().members).toHaveLength(3);
  });

  it('cancels a timed-out join and ignores that room when opening a different one', async () => {
    const room = await setup([]);
    const pilot = await room.client('pilot');
    const pending = pilot.joinRoomByCode('000002');
    await flushBus();
    update(room, pilot)(10000);
    expect(pilot.isMutationFrozen()).toBe(true);
    await pilot.leaveRoom();
    expect(await pending).toMatchObject({ status: 'idle', roomCode: null, connectionNotice: null });
    expect(pilot.getResumeInfo()).toBeNull();
    await pilot.joinRoomByCode(room.code, { preferredRobotId: 103 });
    const late = await room.client('late');
    await late.hostRoom({ roomName: 'Late', roomCode: '000002', arenaId: 'rmul2027_3v3', venueId: 'shenzhen_bay_sports_center_gymnasium' });
    await flushBus();
    expect(pilot.getSnapshot()).toMatchObject({ hostUid: uid(room.host), roomCode: room.code, status: 'connected' });
    expect(member(room.host, uid(pilot))).toMatchObject({ robotId: 103 });
    expect(late.getConnectedPeerIds()).toEqual([]);
  });

  it('extrapolates, warns at 1500 and preserves the host when traffic returns at 2999', async () => {
    const room = await setup();
    const { bus, host, guests: [pilot] } = room;
    const tick = update(room, pilot);
    bus.silence(uid(host), true);
    tick(1499);
    expect(notice(pilot)).toBeNull();
    tick(1);
    expect(notice(pilot)).toEqual({ reason: 'host', blocking: false });
    expect(pilot.isMutationFrozen()).toBe(false);
    tick(1499);
    expect(pilot.getSnapshot().isHost).toBe(false);
    bus.silence(uid(host), false);
    host.publishAuthoritativeMatchTick({ sequence: 1, resetSequence: 0 });
    await flushBus();
    tick(1);
    expect(pilot.getSnapshot()).toMatchObject({ epoch: 1, hostUid: uid(host), connectionNotice: null });
  });

  it.each([3500, 6200])('elects at 3000 and automatically restores ownership at %i ms after resync', async recovery => {
    const room = await setup(['pilot', 'observer'], 'match');
    const { host, bus, guests: [pilot, observer] } = room;
    const original = uid(host);
    const first = uid(pilot);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    bus.silence(original, true);
    const tick = update(room, pilot, observer, host);
    tick(2999);
    expect(pilot.getSnapshot().isHost).toBe(false);
    tick(1);
    expect(pilot.getSnapshot()).toMatchObject({ hostUid: first, ownerUid: original, epoch: 2, isHost: true });
    await flushBus();
    expect(observer.getSnapshot()).toMatchObject({ hostUid: first, epoch: 2 });
    // The two unaffected peers keep playing while the owner is offline.
    for (let played = 3000; played < recovery; played += 500) {
      const now = room.advance(Math.min(500, recovery - played));
      pilot.publishAuthoritativeMatchTick({ sequence: now, resetSequence: 0, format: 0 });
      observer.sendEnvelope({ roomCommand: { kind: RoomCommandKind.HEARTBEAT } });
      await flushBus();
      tick(0);
    }
    expect(host.isMutationFrozen()).toBe(recovery >= 6000);
    bus.silence(original, false);
    await flushBus();
    expect(host.getSnapshot()).toMatchObject({ isHost: false, hostUid: first, ownerUid: original, epoch: 2 });
    expect(host.isMutationFrozen()).toBe(false);
    expect(member(host, original)?.robotId).toBe(3);
    expect(member(host, first)?.robotId).toBe(103);
    expect(host.getAcceptedMatchTick()?.sequence).toBe(pilot.getAcceptedMatchTick()?.sequence);
    tick(16);
    await flushBus();
    const handover = bus.sentWire.map(({ from, to, ch, bytes }) => ({ from, to, ch, cmd: decodeEnvelope(bytes).roomCommand }))
      .filter(({ cmd }) => cmd?.kind === RoomCommandKind.RECLAIM_HOST || cmd?.kind === RoomCommandKind.TRANSFER_HOST);
    expect(handover).toMatchObject([
      { from: original, to: first, ch: 3, cmd: { kind: RoomCommandKind.RECLAIM_HOST } },
      { from: first, to: original, ch: 3, cmd: { kind: RoomCommandKind.TRANSFER_HOST, targetUid: original, flag: false } },
    ]);
    for (const mp of [host, pilot, observer]) {
      expect(mp.getSnapshot()).toMatchObject({ hostUid: original, ownerUid: original, epoch: 3, connectionNotice: null });
      expect(member(mp, first)?.robotId).toBe(103);
    }
  });

  it('promotes the second successor at 4500 when the first cannot signal', async () => {
    const room = await setup(['one', 'two']);
    const { host, bus, guests: [one, two] } = room;
    bus.silence(uid(host), true);
    bus.silence(uid(one), true);
    const tick = update(room, one, two);
    tick(4499);
    expect(one.getSnapshot().isHost || two.getSnapshot().isHost).toBe(false);
    tick(1);
    expect(two.getSnapshot()).toMatchObject({ epoch: 2, isHost: true, ownerUid: uid(host) });
  });

  it('resolves two simultaneous host announcements by the earlier join order', async () => {
    const room = await setup(['one', 'two']);
    const { host, bus, guests: [one, two] } = room;
    bus.silence(uid(host), true);
    update(room, two, one)(4500);
    expect(one.getSnapshot().isHost && two.getSnapshot().isHost).toBe(true);
    await flushBus();
    expect(one.getSnapshot()).toMatchObject({ isHost: true, hostUid: uid(one), epoch: 2 });
    expect(two.getSnapshot()).toMatchObject({ isHost: false, hostUid: uid(one), epoch: 2, status: 'connected' });
    expect(one.getConnectedPeerIds()).toEqual([uid(two)]);
    expect(two.getConnectedPeerIds()).toEqual([uid(one)]);
  });

  it('hands ownership explicitly to a chosen guest without waiting for the first successor', async () => {
    const { host, guests: [one, two], step, bus } = await setup(['one', 'two']);
    expect(one.transferHost(uid(two))).toBe(false);
    expect(host.transferHost(uid(two))).toBe(true);
    await flushBus();
    step(500, host, one, two);
    await flushBus();
    for (const mp of [host, one, two]) {
      expect(mp.getSnapshot()).toMatchObject({
        epoch: 2, hostUid: uid(two), ownerUid: uid(two), isHost: mp === two, connectionNotice: null,
      });
      expect(mp.getSnapshot().members.filter(m => m.isOnline)).toHaveLength(3);
    }
    expect(bus.sentWire.some(p => decodeEnvelope(p.bytes).roomCommand?.kind === RoomCommandKind.RECLAIM_HOST)).toBe(false);
  });

  it('accepts the new epoch even when the isolated owner has a newer local arena and revision', async () => {
    const room = await setup();
    const { host, bus, guests: [pilot] } = room;
    bus.silence(uid(host), true);
    host.updateArena('rmul2027_3v3');
    for (let i = 0; i < 5; i++) host.renameSelf('offline ' + i);
    update(room, pilot, host)(3000);
    expect(pilot.getSnapshot().metaRevision).toBeLessThan(host.getSnapshot().metaRevision);
    bus.silence(uid(host), false);
    await flushBus();
    expect(host.getSnapshot()).toMatchObject({
      isHost: false, status: 'connected', hostUid: uid(pilot), epoch: 2, arenaId: 'rmuc2027_7v7', connectionNotice: null,
    });
    expect(host.getSnapshot().metaRevision).toBe(pilot.getSnapshot().metaRevision);
  });

  it('discards the isolated host’s unacknowledged match ticks on a higher epoch', async () => {
    const room = await setup();
    const { host, bus, guests: [pilot] } = room;
    host.publishAuthoritativeMatchTick({ sequence: 2, resetSequence: 0, elapsed: 1 });
    await flushBus();
    bus.silence(uid(host), true);
    host.publishAuthoritativeMatchTick({ sequence: 30, resetSequence: 0, elapsed: 4 });
    update(room, pilot, host)(3000);
    pilot.publishAuthoritativeMatchTick({ sequence: 3, resetSequence: 0, elapsed: 2 });
    bus.silence(uid(host), false);
    await flushBus();
    expect(host.getAcceptedMatchTick()).toMatchObject({ sequence: 3, elapsed: 2 });
    pilot.publishAuthoritativeMatchTick({ sequence: 4, resetSequence: 0, elapsed: 3 });
    await flushBus();
    expect(host.getAcceptedMatchTick()).toMatchObject({ sequence: 4, elapsed: 3 });
  });

  it.each([1, 2])('promotes immediately after the host closes with %i guest(s)', async count => {
    const { host, guests } = await setup(['one', 'two'].slice(0, count));
    const first = uid(guests[0]);
    await host.dispose();
    await flushBus();
    for (const guest of guests) {
      expect(guest.getSnapshot()).toMatchObject({ epoch: 2, hostUid: first, connectionNotice: null });
      expect(guest.isMutationFrozen()).toBe(false);
    }
  });

  it('warns after two seconds of signal loss, freezes at six and recovers both roles', async () => {
    const room = await setup();
    const { host, bus, guests: [pilot] } = room;
    const both = [host, pilot];
    for (const mp of both) bus.setOnline(uid(mp), false);
    const tick = update(room, ...both);
    for (const [delta, expected] of [[1999, null], [1, false], [3999, false], [1, true]] as const) {
      for (let elapsed = 0; elapsed < delta; elapsed += 250) {
        tick(Math.min(delta - elapsed, 250));
        await flushBus();
      }
      for (const mp of both) {
        expect(notice(mp)).toEqual(expected === null ? null : { reason: 'signal', blocking: expected });
        expect(mp.isMutationFrozen()).toBe(expected === true);
      }
    }
    for (const mp of both) bus.setOnline(uid(mp), true);
    await flushBus();
    tick(0);
    for (const mp of both) {
      expect(mp.getSnapshot()).toMatchObject({ epoch: 1, hostUid: uid(host), connectionNotice: null });
      expect(mp.isMutationFrozen()).toBe(false);
    }
  });

  it('marks one disconnected guest at 3000 without replacing a healthy host when that guest returns', async () => {
    const room = await setup();
    const { host, bus, guests: [pilot] } = room;
    bus.silence(uid(pilot), true);
    const tick = update(room, host, pilot);
    tick(2999);
    expect(member(host, uid(pilot))?.isOnline).toBe(true);
    tick(1);
    expect(member(host, uid(pilot))?.isOnline).toBe(false);
    tick(3000);
    expect(notice(pilot)).toEqual({ reason: 'signal', blocking: true });
    expect(notice(host)).toBeNull();
    bus.silence(uid(pilot), false);
    bus.announce();
    host.publishAuthoritativeMatchTick({ sequence: 1, resetSequence: 0 });
    await flushBus();
    tick(0);
    await flushBus();
    for (const mp of [host, pilot]) {
      expect(mp.getSnapshot()).toMatchObject({ epoch: 1, hostUid: uid(host), connectionNotice: null });
      expect(member(mp, uid(pilot))?.isOnline).toBe(true);
    }
  });
});
