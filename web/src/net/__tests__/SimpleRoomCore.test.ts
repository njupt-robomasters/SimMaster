import { APP_VERSION, versionLabel } from '../ProtoCodec';
import { describe, expect, it } from 'vitest';
import { participant } from '../multiplayer/RoomMembership';
import {
  decideAnnouncement, evaluateConnection, followingHost, grantsOwnership, isPeerOnline,
  promotedHost, winsElection, versionMismatch, type ConnectionSample,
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
