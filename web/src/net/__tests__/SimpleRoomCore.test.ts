import { APP_VERSION, versionLabel } from '../ProtoCodec';
import { describe, expect, it } from 'vitest';
import { participant } from '../multiplayer/RoomMembership';
import {
  createInitialRoomCoreState, decideAnnouncement, evaluateConnection, followingHost, grantsOwnership, isPeerOnline,
  promotedHost, reduceRoomCore, winsElection, versionMismatch, type ConnectionSample, type RoomCoreEvent,
} from '../SimpleRoomCore';

const sample = (now: number, changes: Partial<ConnectionSample> = {}) => evaluateConnection({
  now, lastHostRx: 0, signalLostAt: null, connectingSince: null, closed: false, rank: 0, ...changes,
});
const healthy = { notice: null, promote: false };
const promoted = { notice: null, promote: true };
const disturbed = { notice: { reason: 'host', blocking: false }, promote: false };

describe('star room clock', () => {
  it('extrapolates for 1.5 s, warns until 3 s, then elects the first verified successor only', () => {
    expect(sample(1499)).toEqual(healthy);
    expect(sample(1500)).toEqual(disturbed);
    expect(sample(2999)).toEqual(disturbed);
    expect(sample(3000)).toEqual(promoted);
    expect(sample(3000, { rank: 1 })).toEqual(disturbed);
    expect(sample(4499, { rank: 1 })).toEqual(disturbed);
    expect(sample(4500, { rank: 1 })).toEqual(promoted);
    expect(sample(6000, { rank: 2 })).toEqual(promoted);
    expect(sample(6000, { rank: -1 })).toEqual(disturbed);
    expect(sample(3000, { signalLostAt: 2999 })).toEqual(disturbed);
    expect(sample(3001, { lastHostRx: 2999 })).toEqual(healthy);
  });

  it('starts succession at the instant of explicit departure or PC close', () => {
    expect(sample(99, { lastHostRx: 99, closed: true })).toEqual(promoted);
    expect(sample(1499, { closed: true, rank: 1 })).toEqual(healthy);
    expect(sample(1500, { closed: true, rank: 1 })).toEqual(promoted);
    expect(sample(3000, { closed: true, lastHostRx: null })).toEqual(healthy);
  });

  it.each([true, false])('prioritizes total broker loss for host=%s, never promotes offline', host => {
    const outage = { rank: host ? -1 : 0, lastHostRx: host ? null : 100, signalLostAt: 100 };
    expect(sample(2099, outage)).toEqual(host ? healthy : disturbed);
    for (const now of [2100, 6099, 6100, 10100]) {
      expect(sample(now, { ...outage, connectingSince: 100 })).toEqual({
        notice: { reason: 'signal', blocking: now >= 6100 }, promote: false,
      });
    }
    expect(sample(12000, { lastHostRx: host ? null : 11999 })).toEqual(healthy);
  });

  it('does not elect an unadmitted guest and blocks only at 10 s', () => {
    const waiting = { lastHostRx: null, rank: -1, connectingSince: 10 };
    expect(sample(10009, waiting)).toEqual(healthy);
    expect(sample(10010, waiting)).toEqual({ notice: { reason: 'host', blocking: true }, promote: false });
    expect(sample(10011, { lastHostRx: 10011 })).toEqual(healthy);
  });

  it('retains the last roster through handover without electing from it or hiding a real timeout', () => {
    const waiting = { connectingSince: 10, handover: true };
    for (const now of [10, 3000, 10009]) {
      expect(sample(now, waiting)).toEqual({ notice: { reason: 'handover', blocking: false }, promote: false });
    }
    expect(sample(10010, waiting)).toEqual({ notice: { reason: 'host', blocking: true }, promote: false });
    expect(sample(6010, { ...waiting, signalLostAt: 10 }))
      .toEqual({ notice: { reason: 'signal', blocking: true }, promote: false });
    expect(sample(6000, { hostAlive: true })).toEqual(disturbed);
  });

  it('resolves by epoch, then by rank alone, including a recovered owner and an explicit handback', () => {
    expect(winsElection(2, 1, 1, 0)).toBe(true);
    expect(winsElection(1, 0, 2, 1)).toBe(false);
    expect(winsElection(2, 0, 2, 1)).toBe(true);
    expect(winsElection(2, 1, 2, 0)).toBe(false);
    expect(winsElection(2, 0, 2, 0)).toBe(false);
    expect(winsElection(3, 0, 2, 0)).toBe(true);
  });

  it('requires an open control channel and recent data for the online badge', () => {
    expect(isPeerOnline(false, 0, 1)).toBe(false);
    expect(isPeerOnline(true, 1, 3000)).toBe(true);
    expect(isPeerOnline(true, 1, 3001)).toBe(false);
    for (const version of ['v0.1.0', 'v0.1.0-alpha.10+rc.2', '88aecd0', '88aecd0-dirty']) {
      expect(versionLabel(version)).toBe(version);
    }
    expect(versionMismatch('9.9.9')).toBe('房间版本 (v9.9.9) 与当前客户端 (' + APP_VERSION + ') 不一致，无法加入');
  });
});

describe('room authority', () => {
  const members = [participant('owner', 'O', 1), participant('b', 'B', 2), participant('c', 'C', 3)];
  const room = { isHost: true, hostUid: 'owner', ownerUid: 'owner', epoch: 4, members };
  const deputy = { ...room, hostUid: 'b' };

  it('binds a permanent change to the transferring owner and the chosen successor', () => {
    expect(grantsOwnership('owner', 'owner', true)).toBe(true);
    expect(grantsOwnership('owner', 'owner', false)).toBe(false);
    expect(grantsOwnership('b', 'owner', true)).toBe(false);
    expect(decideAnnouncement(room, 'b', 5, 'b', false)).toBe('ignore');
    expect(decideAnnouncement(room, 'b', 5, 'b', false, 'b')).toBe('follow');
    expect(decideAnnouncement(room, 'c', 5, 'b', false, 'b')).toBe('ignore');
    expect(decideAnnouncement(room, 'b', 4, 'b', false, 'b')).toBe('ignore');
    expect(decideAnnouncement(deputy, 'c', 5, 'c', false, 'c')).toBe('ignore');
    expect(decideAnnouncement({ ...room, isHost: false }, 'c', 5, 'c', false)).toBe('follow');
    expect(decideAnnouncement({ ...room, isHost: false }, 'c', 5, 'c', true)).toBe('ignore');
    expect(decideAnnouncement({ ...room, isHost: false }, 'c', 5, 'c', true, 'c')).toBe('follow');
    expect(decideAnnouncement({ ...deputy, isHost: false }, 'c', 9, 'c', false, undefined, 'owner')).toBe('ignore');
    expect(decideAnnouncement({ ...deputy, isHost: false }, 'b', 9, 'b', false)).toBe('ignore');
    expect(decideAnnouncement({ ...deputy, isHost: false }, 'c', 9, 'c', false)).toBe('follow');
    expect(promotedHost(room, 'b', 'transfer', true)).toMatchObject({ ownerUid: 'b', hostUid: 'b' });
    for (const intent of [true, false]) {
      const promoted = promotedHost(deputy, 'c', 'transfer', intent);
      expect(promoted).toMatchObject({ ownerUid: 'owner', hostUid: 'c', connectionNotice: { reason: 'handover' } });
      expect(promoted.members.every(m => m.isOnline)).toBe(true);
    }
    expect(promotedHost(room, 'b', 'timeout', true).members[0].isOnline).toBe(false);
    expect(promotedHost(room, 'b', 'leave', false).members.map(m => m.uid)).toEqual(['b', 'c']);
    expect(promotedHost(deputy, 'owner', 'return', false).ownerUid).toBe('owner');
    expect(promotedHost(room, 'owner', 'replacement', false).ownerUid).toBe('owner');
  });

  it('resolves ties, partial visibility, and previously unknown successors deterministically', () => {
    const guest = { ...room, isHost: false };
    const vacant = { ...guest, members: [], ownerUid: null, hostUid: null, epoch: 0 };
    expect(decideAnnouncement(vacant, 'b', 1, 'owner', false)).toBe('follow');
    for (const epoch of [0, -1, 1.5, Infinity]) expect(decideAnnouncement(room, 'b', epoch, 'owner', false)).toBe('ignore');
    expect(decideAnnouncement(room, '', 5, 'owner', false)).toBe('ignore');
    expect(decideAnnouncement(room, 'b', 5, '', false)).toBe('ignore');
    expect(decideAnnouncement(room, 'b', 4, 'owner', false)).toBe('defend');
    expect(decideAnnouncement(guest, 'b', 4, 'owner', false)).toBe('ignore');
    expect(decideAnnouncement(guest, 'a', 4, 'owner', false)).toBe('ignore');
    expect(decideAnnouncement(guest, 'a', 5, 'owner', true)).toBe('ignore');
    expect(decideAnnouncement(guest, 'a', 5, 'owner', false)).toBe('follow');
    expect(decideAnnouncement(room, 'a', 4, 'owner', false)).toBe('defend');
    expect(decideAnnouncement(deputy, 'a', 4, 'owner', false)).toBe('follow');
    expect(decideAnnouncement(deputy, 'z', 4, 'owner', false)).toBe('defend');
    expect(decideAnnouncement({ ...deputy, members: members.slice(1) }, 'owner', 4, 'owner', false)).toBe('follow');
  });

  it('separates a first WELCOME from a permanent transfer, a deputy and an owner return', () => {
    const common = { ownerUid: 'owner', connectionNotice: null };
    const joining = { ...common, status: 'joining' as const, isHost: false };
    const joined = { ...common, status: 'connected' as const, isHost: false };
    expect(followingHost(joining, 'owner', 'owner', 1)).toMatchObject({ reason: 'join', patch: { connectionNotice: null } });
    expect(followingHost(joined, 'owner', 'owner', 3).reason).toBe('return');
    expect(followingHost(joined, 'b', 'owner', 2).reason).toBe('succession');
    expect(followingHost({ ...common, status: 'hosting', isHost: true }, 'b', 'b', 2)).toMatchObject({
      reason: 'transfer', patch: { isHost: false, hostUid: 'b', ownerUid: 'b', metaRevision: 0,
        connectionNotice: { reason: 'handover', blocking: false } },
    });
  });
});

describe('reduceRoomCore pure state machine (100% virtual clock)', () => {
  const members = [participant('owner', 'O', 1), participant('b', 'B', 2), participant('c', 'C', 3)];
  const step = (s: ReturnType<typeof createInitialRoomCoreState>, ...events: RoomCoreEvent[]) => {
    let cur = s;
    const all: ReturnType<typeof reduceRoomCore>['effects'] = [];
    for (const ev of events) {
      const res = reduceRoomCore(cur, ev);
      cur = res.state;
      all.push(...res.effects);
    }
    return { state: cur, effects: all };
  };

  it('handles open, signal recovery, welcome, idle tick, sync-snapshot, and reset purely via virtual timestamps', () => {
    const idle = createInitialRoomCoreState();
    expect(reduceRoomCore(idle, { type: 'tick', now: 500, busy: false, hostRx: null })).toEqual({ state: idle, effects: [] });

    const opened = step(idle, {
      type: 'open', now: 1000, selfId: 'b', isHost: false, hostUid: null, ownerUid: null, epoch: 0, members: [],
    });
    expect(opened.state).toMatchObject({ phase: 'joining', selfId: 'b', offlineSince: 1000, connectingSince: 1000 });

    const online = reduceRoomCore(opened.state, { type: 'signal-ready', now: 1200, ready: true, silentMs: 0 });
    expect(online.state.offlineSince).toBeNull();
    expect(online.state.restoredAt).toBe(1200);
    expect(online.effects).toEqual([{ type: 'clear-offline-at' }, { type: 'refresh-online-rx', now: 1200 }]);

    const offline = reduceRoomCore(online.state, { type: 'signal-ready', now: 1500, ready: false, silentMs: 300 });
    expect(offline.state.offlineSince).toBe(1200);
    // Repeated offline preserves original offlineSince.
    expect(reduceRoomCore(offline.state, { type: 'signal-ready', now: 2000, ready: false, silentMs: 100 }).state.offlineSince).toBe(1200);

    const welcomed = reduceRoomCore(online.state, {
      type: 'welcome-applied', now: 1300, fromUid: 'owner', epoch: 1, ownerUid: 'owner', metaRevision: 3, members,
    });
    expect(welcomed.state).toMatchObject({ phase: 'connected', hostUid: 'owner', ownerUid: 'owner', epoch: 1, metaRevision: 3, connectingSince: null, reclaim: false });
    expect(welcomed.effects).toEqual([]);

    const synced = reduceRoomCore(welcomed.state, {
      type: 'sync-snapshot', status: 'connected', isHost: false, hostUid: 'owner', ownerUid: 'owner',
      epoch: 1, metaRevision: 4, members, connectionNotice: null,
    });
    expect(synced.state.metaRevision).toBe(4);
    expect(reduceRoomCore(synced.state, { type: 'reset' }).state).toEqual(createInitialRoomCoreState());
  });

  it('handles host announcements (host-seen, defend, follow, ignore) and self-replacement welcome', () => {
    const guest = step(
      createInitialRoomCoreState(),
      { type: 'open', now: 0, selfId: 'b', isHost: false, hostUid: 'owner', ownerUid: 'owner', epoch: 1, members },
      { type: 'signal-ready', now: 10, ready: true, silentMs: 0 },
      { type: 'welcome-applied', now: 20, fromUid: 'owner', epoch: 1, ownerUid: 'owner', metaRevision: 1, members },
    ).state;

    // Same host & epoch + matching session updates hostSeenAt.
    const seen = reduceRoomCore(guest, {
      type: 'host-announced', now: 100, uid: 'owner', epoch: 1, ownerUid: 'owner', healthy: true, sessionMatches: true,
    });
    expect(seen.state.hostSeenAt).toBe(100);
    expect(seen.effects).toEqual([{ type: 'host-seen' }]);
    // Non-matching session is ignored.
    expect(reduceRoomCore(guest, {
      type: 'host-announced', now: 100, uid: 'owner', epoch: 1, ownerUid: 'owner', healthy: true, sessionMatches: false,
    }).effects).toEqual([]);

    // Host defends against lower-rank peer at same epoch.
    const host = step(
      createInitialRoomCoreState(),
      { type: 'open', now: 0, selfId: 'owner', isHost: true, hostUid: 'owner', ownerUid: 'owner', epoch: 2, members },
      { type: 'signal-ready', now: 10, ready: true, silentMs: 0 },
    ).state;
    const defended = reduceRoomCore(host, {
      type: 'host-announced', now: 50, uid: 'b', epoch: 2, ownerUid: 'owner', healthy: true, sessionMatches: true,
    });
    expect(defended.effects).toEqual([{ type: 'defend-host', epoch: 2, ownerUid: 'owner' }]);

    // Permanent transfer observed allows owner to follow chosen successor at epoch + 1.
    const observed = reduceRoomCore(host, { type: 'transfer-observed', now: 60, target: 'b', permanent: true });
    expect(observed.effects).toEqual([{ type: 'set-notice', notice: { reason: 'handover', blocking: false }, unblocked: false }]);
    const followed = reduceRoomCore(observed.state, {
      type: 'host-announced', now: 70, uid: 'b', epoch: 3, ownerUid: 'b', healthy: true, sessionMatches: true,
    });
    expect(followed.state).toMatchObject({ phase: 'connected', hostUid: 'b', ownerUid: 'b', epoch: 3, metaRevision: 0 });
    expect(followed.effects[0]).toMatchObject({ type: 'follow-host', uid: 'b', wasHost: true, hadMember: true });
    expect(reduceRoomCore(observed.state, { type: 'clear-transfer' }).state.transfer).toBeNull();

    // Welcome from self triggers immediate replacement promotion.
    const selfWelcome = reduceRoomCore(guest, {
      type: 'welcome-applied', now: 200, fromUid: 'b', epoch: 2, ownerUid: 'owner', metaRevision: 5, members,
    });
    expect(selfWelcome.state.phase).toBe('hosting');
    expect(selfWelcome.effects).toEqual([expect.objectContaining({ type: 'promote-host', reason: 'replacement', fromEpoch: 2 })]);
  });

  it('promotes by virtual-clock rank on leave, close, timeout, and deferred transfer, and reclaims for returning owner', () => {
    const guest = step(
      createInitialRoomCoreState(),
      { type: 'open', now: 0, selfId: 'b', isHost: false, hostUid: 'owner', ownerUid: 'owner', epoch: 1, members },
      { type: 'signal-ready', now: 0, ready: true, silentMs: 0 },
      { type: 'welcome-applied', now: 0, fromUid: 'owner', epoch: 1, ownerUid: 'owner', metaRevision: 2, members },
    ).state;

    // 1. Voluntary host-left promotes rank-0 successor immediately on tick.
    const left = reduceRoomCore(guest, { type: 'host-left', now: 1000, uid: 'owner', voluntary: true });
    expect(left.effects).toEqual([{ type: 'mark-host-rx', uid: 'owner', now: 1000 }]);
    // Second host-left while closed does not re-emit mark-host-rx.
    expect(reduceRoomCore(left.state, { type: 'host-left', now: 1010, uid: 'owner', voluntary: true }).effects).toEqual([]);
    const promLeave = reduceRoomCore(left.state, { type: 'tick', now: 1000, busy: false, hostRx: 1000 });
    expect(promLeave.state.phase).toBe('hosting');
    expect(promLeave.effects).toContainEqual(expect.objectContaining({ type: 'promote-host', reason: 'leave' }));

    // 2. Graceful transport-closed promotes with reason 'close'; ungraceful queries host instead.
    const graceful = reduceRoomCore(guest, { type: 'transport-closed', now: 2000, uid: 'owner', graceful: true });
    const promClose = reduceRoomCore(graceful.state, { type: 'tick', now: 2000, busy: false, hostRx: 2000 });
    expect(promClose.effects).toContainEqual(expect.objectContaining({ type: 'promote-host', reason: 'close' }));

    const ungraceful = reduceRoomCore(guest, { type: 'transport-closed', now: 2000, uid: 'owner', graceful: false });
    expect(ungraceful.state.connectingSince).toBe(2000);
    expect(ungraceful.effects).toEqual([{ type: 'query-host' }]);

    // 3. Timeout silence warns at 1.5 s (+ query-host), promotes at 3.0 s.
    const t1 = reduceRoomCore(guest, { type: 'tick', now: 500, busy: false, hostRx: 0 });
    expect(t1.effects).toEqual([{ type: 'maintain-links', now: 500, lastHostRx: 0 }]);
    const tWarn = reduceRoomCore({ ...guest, lastTickAt: 1400 }, { type: 'tick', now: 1600, busy: false, hostRx: 0 });
    expect(tWarn.effects).toContainEqual({ type: 'query-host' });
    expect(tWarn.effects).toContainEqual({ type: 'set-notice', notice: { reason: 'host', blocking: false }, unblocked: false });
    const tPromote = reduceRoomCore({ ...tWarn.state, lastTickAt: 2900 }, { type: 'tick', now: 3000, busy: false, hostRx: 0 });
    expect(tPromote.effects).toContainEqual(expect.objectContaining({ type: 'promote-host', reason: 'timeout' }));

    // 4. Silent-but-alive host triggers retry-host + query-host instead of split-brain promotion.
    const aliveGuest = { ...guest, hostSeenAt: 2800, lastTickAt: 2900 };
    const retried = reduceRoomCore(aliveGuest, { type: 'tick', now: 3000, busy: false, hostRx: 0 });
    expect(retried.effects).toContainEqual({ type: 'retry-host' });
    expect(retried.effects).toContainEqual({ type: 'query-host' });

    // 5. Explicit retry-host event resets timers & clears notice.
    const manualRetry = reduceRoomCore(tWarn.state, { type: 'retry-host', now: 4000 });
    expect(manualRetry.state).toMatchObject({ connectingSince: 4000, restoredAt: 4000, connectionNotice: null });
    expect(manualRetry.effects.map(e => e.type)).toEqual(['mark-host-rx', 'set-notice', 'retry-host', 'query-host']);

    // 6. Transfer received while busy defers to pendingTransfer, then promotes once idle.
    const deferred = reduceRoomCore(guest, { type: 'transfer-received', now: 500, targetUid: 'b', permanent: true, busy: true });
    expect(deferred.state.pendingTransfer).toBe(true);
    const completed = reduceRoomCore({ ...deferred.state, lastTickAt: 600 }, { type: 'tick', now: 700, busy: false, hostRx: 650 });
    expect(completed.state).toMatchObject({ phase: 'hosting', ownerUid: 'b', pendingTransfer: null });
    expect(completed.effects).toContainEqual(expect.objectContaining({ type: 'promote-host', reason: 'transfer', permanent: true }));

    // Immediate transfer when not busy promotes directly.
    const directReturn = reduceRoomCore({ ...guest, selfId: 'owner', hostUid: 'b', ownerUid: 'owner' }, {
      type: 'transfer-received', now: 500, targetUid: 'owner', permanent: false, busy: false,
    });
    expect(directReturn.effects).toEqual([expect.objectContaining({ type: 'promote-host', reason: 'return' })]);

    // 7. Returning owner sets reclaim on welcome-applied and emits reclaim-host once healthy, cleared by reclaim-sent.
    const ownerJoining = step(
      createInitialRoomCoreState(),
      { type: 'open', now: 0, selfId: 'owner', isHost: false, hostUid: 'b', ownerUid: 'owner', epoch: 2, members },
      { type: 'signal-ready', now: 10, ready: true, silentMs: 0 },
      { type: 'welcome-applied', now: 20, fromUid: 'b', epoch: 2, ownerUid: 'owner', metaRevision: 3, members },
    ).state;
    expect(ownerJoining.reclaim).toBe(true);
    const reclaimTick = reduceRoomCore(ownerJoining, { type: 'tick', now: 100, busy: false, hostRx: 90 });
    expect(reclaimTick.effects).toContainEqual({ type: 'reclaim-host', epoch: 2 });
    expect(reduceRoomCore(reclaimTick.state, { type: 'reclaim-sent' }).state.reclaim).toBe(false);

    // 8. Blocking notice clears with unblocked: true when signal recovers.
    const blocked = { ...guest, offlineSince: 0, lastTickAt: 6000, connectionNotice: { reason: 'signal' as const, blocking: true } };
    const offTick = reduceRoomCore(blocked, { type: 'tick', now: 6100, busy: false, hostRx: 6000 });
    expect(offTick.effects).toContainEqual({ type: 'clear-offline-at' });
    const recovered = reduceRoomCore(blocked, { type: 'signal-ready', now: 6200, ready: true, silentMs: 0 }).state;
    const unblocked = reduceRoomCore({ ...recovered, lastTickAt: 6250 }, { type: 'tick', now: 6300, busy: false, hostRx: 6250 });
    expect(unblocked.effects).toContainEqual({ type: 'set-notice', notice: null, unblocked: true });
  });
});
