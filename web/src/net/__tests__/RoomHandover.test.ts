import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { observeRoomStore } from '@/app/runtime/commands/RoomStoreSync';
import { normalizeRoomName, ROOM_NAME_MAX_LENGTH } from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { HOST_LOST_MS, SIGNAL_OFFLINE_MS } from '../netConstants';
import { decodeEnvelope, encodeEnvelope, RoomCommandKind as Cmd } from '../ProtoCodec';
import type { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { flushBus } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

const uid = (mp: UnifiedMultiplayerManager) => mp.getSelfPeerId();

async function setup(names?: string[]) {
  const room = await recoveryRoom(names);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await room.dispose();
    await flushBus();
    useAppStore.getState().resetStore();
  });
  return room;
}

describe('Named rooms', () => {
  it('uses the creator nickname by default and publishes the same canonical name to the lobby, WELCOME and updates', async () => {
    const { host, code, client, bus } = await setup([]);
    const browser = await client('browser');
    await browser.startLobbyDiscovery();
    const options = { roomCode: code, arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium' } as const;
    await host.hostRoom(options);
    expect(browser.getSnapshot().directory[0].roomName).toBe('host的房间');
    await host.hostRoom({ ...options, roomName: '  交流\n\t赛  ' });
    expect(browser.getSnapshot().directory[0].roomName).toBe('交流 赛');
    await browser.joinRoomByCode(code);
    expect(browser.getSnapshot().roomName).toBe('交流 赛');
    expect(host.setMemberAdmin(uid(browser), true)).toBe(true);
    await flushBus();
    expect(browser.renameRoom('管理员修改')).toBe(false);
    expect(browser.transferHost(uid(host))).toBe(false);
    const title = '🚗'.repeat(ROOM_NAME_MAX_LENGTH);
    expect(normalizeRoomName(title + 'A')).toBe(title);
    expect(host.renameRoom('  ' + title + '🚀')).toBe(true);
    await flushBus();
    expect(browser.getSnapshot().roomName).toBe(title);
    expect(browser.getSnapshot().directory[0].roomName).toBe(title);
    const revision = host.getSnapshot().metaRevision;
    expect(host.renameRoom(title)).toBe(true);
    expect(host.getSnapshot().metaRevision).toBe(revision);
    const meta = bus.sentWire.map(p => decodeEnvelope(p.bytes).roomMeta).filter(Boolean).at(-1)!;
    for (const roomName of ['', 'name\n', title + 'A']) {
      bus.inject(uid(host), uid(browser), 3, encodeEnvelope({ roomMeta: { ...meta, revision: revision + 1, roomName } }));
      expect(browser.getSnapshot()).toMatchObject({ roomName: title, metaRevision: revision });
    }
    expect(host.renameRoom(' \t ')).toBe(true);
    await flushBus();
    expect(browser.getSnapshot().roomName).toBe('host的房间');
  });
});

describe('Handover with real Ch3 control messages and a virtual clock', () => {
  it('keeps an isolated former host from reporting every pilot lost before it can follow the successor', async () => {
    const { host, guests: [deputy, pilot], bus, step } = await setup();
    expect(deputy.selectSeat(103, 0).ok).toBe(true);
    expect(pilot.selectSeat(1, 0).ok).toBe(true);
    await flushBus();
    const presence = vi.fn();
    host.onParticipantPresence(presence);
    bus.silence(uid(host), true);
    for (let t = 0; t < 2 * SIGNAL_OFFLINE_MS; t += 250) {
      step(250, host, deputy, pilot);
      await flushBus();
    }
    expect(deputy.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    expect(host.getSnapshot().connectionNotice).toEqual({ reason: 'signal', blocking: true });
    expect(host.getSnapshot().members.filter(m => m.isOnline).map(m => m.uid)).toEqual([uid(host)]);
    expect(presence).not.toHaveBeenCalled();
    bus.silence(uid(host), false);
    await flushBus();
    step(1, host, deputy, pilot);
    await flushBus();
    expect(host.getSnapshot()).toMatchObject({ isHost: true, epoch: 3, connectionNotice: null });
    expect(presence).not.toHaveBeenCalled();
  });

  it('does not invent a disconnect and recovery when the same host and pilot resume together', async () => {
    const { host, guests: [pilot], bus, step } = await setup(['pilot']);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    const presence = vi.fn();
    host.onParticipantPresence(presence);
    bus.silence(uid(host), true);
    bus.failLink(uid(pilot), uid(host));
    step(2 * SIGNAL_OFFLINE_MS, host);
    bus.silence(uid(host), false);
    await flushBus();
    step(SIGNAL_OFFLINE_MS / 3, host, pilot);
    expect(host.getSnapshot().members.every(m => m.isOnline)).toBe(true);
    expect(presence).not.toHaveBeenCalled();
  });

  it('still reports an individual loss with signaling offline and a second peer online', async () => {
    const { host, guests: [pilot, viewer], bus, step } = await setup();
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    const presence = vi.fn();
    host.onParticipantPresence(presence);
    bus.setOnline(uid(host), false);
    bus.failLink(uid(pilot), uid(host));
    step(1, host);
    step(SIGNAL_OFFLINE_MS / 3, host, viewer);
    expect(host.getSnapshot().connectionNotice?.reason).toBe('signal');
    expect(presence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'lost', uid: uid(pilot) }));
  });

  it('rechecks an unconfirmed loss after local recovery if nobody took over', async () => {
    const { host, guests: [pilot], bus, step } = await setup(['pilot']);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    const presence = vi.fn();
    host.onParticipantPresence(presence);
    bus.silence(uid(host), true);
    bus.silence(uid(pilot), true);
    bus.failLink(uid(pilot), uid(host));
    step(2 * SIGNAL_OFFLINE_MS, host);
    bus.silence(uid(host), false);
    step(SIGNAL_OFFLINE_MS / 3 - 1, host);
    expect(presence).not.toHaveBeenCalled();
    step(1, host);
    expect(presence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'lost', uid: uid(pilot) }));
    bus.silence(uid(pilot), false);
    await flushBus();
    step(1, host, pilot);
    expect(presence.mock.calls.map(([event]) => event.kind)).toEqual(['lost', 'restored']);
  });

  it.each(['default', 'explicit', 'forged'])('keeps the owner through a second deputy with a %s permanent flag', async mode => {
    const { host, guests: [deputy, next, other], bus, step } = await setup(['a', 'b', 'c']);
    const owner = uid(host);
    bus.silence(owner, true);
    step(HOST_LOST_MS, deputy, next, other);
    await flushBus();
    expect(deputy.getSnapshot()).toMatchObject({ isHost: true, ownerUid: owner, epoch: 2 });
    expect(deputy.renameRoom('代理接续')).toBe(true);
    await flushBus();
    const meta = bus.sentWire.filter(p => p.from === uid(deputy) && p.to === uid(next))
      .map(p => decodeEnvelope(p.bytes).roomMeta).filter(Boolean).at(-1)!;
    // Neither a same-epoch metadata edit nor an announcement can silently reassign ownership.
    bus.inject(uid(deputy), uid(next), 3, encodeEnvelope({ roomMeta: {
      ...meta, ownerUid: uid(deputy), revision: meta.revision! + 1,
    } }));
    expect(next.getSnapshot()).toMatchObject({ ownerUid: owner, metaRevision: meta.revision });
    expect(bus.endpoint(uid(next)).opt.events.onHost(uid(deputy), 'sid', 3, uid(deputy))).toBe(false);
    if (mode === 'forged') {
      bus.inject(uid(deputy), uid(next), 3, encodeEnvelope({
        roomCommand: { kind: Cmd.TRANSFER_HOST, targetUid: uid(next), flag: true },
      }));
    } else {
      expect(mode === 'default' ? deputy.transferHost(uid(next)) : deputy.transferHost(uid(next), true)).toBe(true);
      expect(decodeEnvelope(bus.sentWire.at(-1)!.bytes).roomCommand).toMatchObject({
        kind: Cmd.TRANSFER_HOST, targetUid: uid(next), flag: false,
      });
    }
    await flushBus();
    for (const member of [deputy, next, other]) {
      expect(member.getSnapshot()).toMatchObject({ ownerUid: owner, hostUid: uid(next), epoch: 3, roomName: '代理接续' });
    }
    bus.silence(owner, false);
    await flushBus();
    step(1, host, deputy, next, other);
    await flushBus();
    for (const member of [host, deputy, next, other]) {
      expect(member.getSnapshot()).toMatchObject({ ownerUid: owner, hostUid: owner, epoch: 4, connectionNotice: null });
    }
  });

  it('defers a directed transfer during entry and ignores premature ownership announcements', async () => {
    const { host, guests: [one, two], loading, step, bus } = await setup();
    const targetSid = bus.endpoint(uid(two)).opt.sid;
    for (const member of [host, one]) {
      expect(bus.endpoint(uid(member)).opt.events.onHost(uid(two), targetSid, 2, uid(two))).toBe(false);
      expect(member.getSnapshot()).toMatchObject({ ownerUid: uid(host), hostUid: uid(host), epoch: 1 });
    }
    loading.add('b');
    expect(host.transferHost(uid(two))).toBe(true);
    await flushBus();
    const notified = bus.sentWire.filter(p => decodeEnvelope(p.bytes).roomCommand?.kind === Cmd.TRANSFER_HOST);
    expect(new Set(notified.map(p => p.to))).toEqual(new Set([uid(one), uid(two)]));
    expect(bus.endpoint(uid(host)).opt.events.onHost(uid(two), 'previous-session', 2, uid(two))).toBe(false);
    step(250, host, one, two);
    expect(two.getSnapshot()).toMatchObject({ isHost: false, epoch: 1 });
    loading.delete('b');
    step(1, two);
    await flushBus();
    for (const mp of [host, one, two]) expect(mp.getSnapshot()).toMatchObject({ ownerUid: uid(two), hostUid: uid(two), epoch: 2 });
  });

  it('returns from isolation after missing an owner return and a subsequent permanent transfer', async () => {
    const { host, guests: [deputy, target, observer], bus, step } = await setup(['deputy', 'target', 'observer']);
    bus.silence(uid(host), true);
    step(HOST_LOST_MS, deputy, target, observer);
    await flushBus();
    expect(observer.getSnapshot()).toMatchObject({ hostUid: uid(deputy), ownerUid: uid(host), epoch: 2 });
    bus.silence(uid(observer), true);
    bus.silence(uid(host), false);
    await flushBus();
    step(1, host, deputy, target);
    await flushBus();
    expect(host.getSnapshot()).toMatchObject({ isHost: true, epoch: 3 });
    expect(host.transferHost(uid(target))).toBe(true);
    await flushBus();
    expect(target.getSnapshot()).toMatchObject({ isHost: true, ownerUid: uid(target), epoch: 4 });
    bus.silence(uid(observer), false);
    await flushBus();
    for (let ms = 0; ms < HOST_LOST_MS; ms += 250) {
      step(250, host, deputy, target, observer);
      await flushBus();
    }
    bus.announce();
    await flushBus();
    expect(observer.getSnapshot()).toMatchObject({
      status: 'connected', hostUid: uid(target), ownerUid: uid(target), epoch: 4, connectionNotice: null,
    });
  });

  it('retains every live player during grace, emits one authority toast after WELCOME and still reports a real exit', async () => {
    const { host, guests: [pilot, target, viewer], bus, step } = await setup(['pilot', 'target', 'viewer']);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    observeRoomStore(host, () => null);
    const state = useAppStore.getState;
    const push = vi.spyOn(state(), 'pushToast');
    const log = vi.spyOn(offlineLogger, 'info');
    expect(host.renameRoom('比赛')).toBe(true);
    await flushBus();
    const participants = [host, pilot, target, viewer];
    const drops: string[] = [];
    const presence = vi.fn();
    const stops = participants.flatMap(mp => [
      mp.subscribe(s => {
        if (s.members.length !== participants.length || s.members.some(m => !m.isOnline)) {
          const offline = s.members.filter(m => !m.isOnline).map(m => m.displayName);
          drops.push([mp.getActiveIdentity()?.displayName, s.epoch, s.status, s.members.length, offline].join('/'));
        }
      }),
      mp.onParticipantPresence(presence),
    ]);
    expect(host.transferHost(uid(target))).toBe(true);
    const delayed = vi.spyOn(bus.endpoint(uid(host)), 'send').mockReturnValue(true);
    await flushBus();
    expect(state()).toMatchObject({ hostUid: uid(target), ownerUid: uid(target),
      roomConnectionNotice: { reason: 'handover', blocking: false } });
    expect(state().roomMembers).toHaveLength(4);
    expect(host.isMutationFrozen()).toBe(true);
    expect(host.selectSeat(4, 0)).toEqual({ ok: false });
    expect(target.getSnapshot().connectionNotice).toEqual({ reason: 'handover', blocking: false });
    expect(push).not.toHaveBeenCalled();
    for (let ms = 0; ms < HOST_LOST_MS - 250; ms += 250) {
      step(250, ...participants);
      await flushBus();
    }
    delayed.mockRestore();
    await host.retryRoomConnection();
    await flushBus();
    expect(drops).toEqual([]);
    expect(presence).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][3]).toBe('room:authority');
    expect(state().roomConnectionNotice).toBeNull();
    for (const mp of participants) expect(mp.getSnapshot().connectionNotice).toBeNull();
    expect(log).toHaveBeenCalledWith('NET', 'Promote host', { fromEpoch: 1, epoch: 2, reason: 'transfer' });
    expect(log).toHaveBeenCalledWith('NET', 'Follow host', expect.objectContaining({ fromEpoch: 1, epoch: 2, reason: 'transfer' }));
    stops.forEach(stop => stop());
    await pilot.leaveRoom();
    await flushBus();
    expect(push.mock.calls.map(call => call[3])).toEqual(['room:authority', 'room:leave:' + uid(pilot)]);
  });
});
