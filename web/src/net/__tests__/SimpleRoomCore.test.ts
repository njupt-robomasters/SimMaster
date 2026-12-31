import { describe, expect, it } from 'vitest';
import {
  evaluateConnection, isPeerOnline, winsElection, versionMismatch, type ConnectionSample,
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
    expect(versionMismatch('9.9.9')).toBe('房间版本 (v9.9.9) 与当前客户端 (v0.13.0) 不一致，无法加入');
  });
});
