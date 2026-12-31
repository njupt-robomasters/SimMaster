import { describe, expect, it, onTestFinished } from 'vitest';
import { decodeEnvelope } from '../ProtoCodec';
import type { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { flushBus } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

const uid = (mp: UnifiedMultiplayerManager) => mp.getSelfPeerId();
const view = (mp: UnifiedMultiplayerManager, peer: UnifiedMultiplayerManager) =>
  mp.getSnapshot().members.find(m => m.uid === uid(peer));

async function threePeers() {
  const room = await recoveryRoom();
  onTestFinished(async () => { await room.dispose(); await flushBus(); });
  const { host, bus, guests: [one, two] } = room;
  const all = [host, one, two];
  const pump = async (elapsed: number) => {
    room.step(elapsed, ...all);
    await flushBus();
  };
  bus.setLink(uid(host), uid(one), 'direct', 17.4);
  bus.setLink(uid(one), uid(host), 'direct', 19.2);
  bus.setLink(uid(host), uid(two), 'relay', 87);
  bus.setLink(uid(two), uid(host), 'relay', 90);
  bus.sentWire.length = 0;
  await pump(1);
  return { host, one, two, all, pump, bus, loading: room.loading };
}

describe('Three-player link statistics', () => {
  it('uses local stats for the host, relayed roster values for other guests and no extra RTT packets', async () => {
    const { host, one, two, all, pump, bus } = await threePeers();
    for (const mp of all) expect(view(mp, mp)).toMatchObject({ connectionPath: 'local-host', rttMs: 0 });
    expect(one.getConnectedPeerIds()).toEqual([uid(host)]);
    expect(two.getConnectedPeerIds()).toEqual([uid(host)]);
    expect(view(one, host)).toMatchObject({ connectionPath: 'direct', rttMs: 19 });
    expect(view(two, host)).toMatchObject({ connectionPath: 'relay', rttMs: 90 });
    expect(view(one, two)).toMatchObject({ connectionPath: 'relay', rttMs: 87 });
    expect(view(two, one)).toMatchObject({ connectionPath: 'direct', rttMs: 17 });
    expect(bus.sentWire).toHaveLength(2);
    expect(bus.sentWire.every(p => p.from === uid(host) && decodeEnvelope(p.bytes).roomMeta)).toBe(true);

    // Updating only the measured latency requires neither a probe nor a roster broadcast.
    bus.sentWire.length = 0;
    bus.setLink(uid(host), uid(one), 'direct', 31);
    bus.setLink(uid(one), uid(host), 'direct', 32);
    for (let step = 0; step < 40; step++) await pump(10);
    expect(bus.sentWire).toHaveLength(0);
    expect(view(host, one)?.rttMs).toBe(31);
    expect(view(one, host)?.rttMs).toBe(32);
    host.publishAuthoritativeMatchTick({ sequence: 1, resetSequence: 0 });
    await flushBus();
    expect(bus.sentWire).toHaveLength(2);
    expect(bus.sentWire.every(p => p.ch === 1 && !!decodeEnvelope(p.bytes).matchTick)).toBe(true);
    expect(view(two, one)?.rttMs).toBe(31);
    expect(view(one, host)?.rttMs).toBe(32);
  });

  it.each([3000, 6200])('uses data for liveness and the new epoch for paths on recovery at %i ms', async recovery => {
    const { host, one, two, all, pump, bus, loading } = await threePeers();
    bus.silence(uid(host), true);
    bus.setLink(uid(one), uid(host), 'direct', 7);
    await pump(1500);
    expect(view(one, host)).toMatchObject({ rttMs: 7, isOnline: true });
    expect(one.getSnapshot().connectionNotice).toEqual({ reason: 'host', blocking: false });
    await pump(1499);
    expect(one.getSnapshot().epoch).toBe(1);

    bus.setLink(uid(one), uid(two), 'lan', 3);
    bus.setLink(uid(two), uid(one), 'lan', 4);
    await pump(1);
    await pump(0);
    expect(one.getSnapshot()).toMatchObject({ isHost: true, epoch: 2, localConnectionPath: 'local-host' });
    expect(view(one, host)?.isOnline).toBe(false);
    expect(view(two, host)?.isOnline).toBe(false);
    expect(view(one, two)).toMatchObject({ isOnline: true, connectionPath: 'lan', rttMs: 3 });
    expect(view(two, one)).toMatchObject({ isOnline: true, connectionPath: 'lan', rttMs: 4 });
    expect(two.getSnapshot().localConnectionPath).toBe('lan');

    for (let elapsed = 3000; elapsed < recovery; elapsed += 500) {
      one.publishAuthoritativeMatchTick({ sequence: elapsed, resetSequence: 0 });
      await flushBus();
      await pump(Math.min(500, recovery - elapsed));
    }
    expect(host.isMutationFrozen()).toBe(recovery >= 6000);

    bus.setLink(uid(host), uid(one), 'relay', 65);
    bus.setLink(uid(one), uid(host), 'relay', 63);
    loading.add('host');
    bus.silence(uid(host), false);
    await flushBus();
    await pump(1);
    for (const mp of all) {
      expect(mp.getSnapshot()).toMatchObject({ hostUid: uid(one), epoch: 2, connectionNotice: null });
      expect(view(mp, mp)).toMatchObject({ connectionPath: 'local-host', rttMs: 0 });
      expect(mp.getSnapshot().members.every(m => m.isOnline)).toBe(true);
    }
    expect(view(host, one)).toMatchObject({ connectionPath: 'relay', rttMs: 65 });
    expect(view(two, host)).toMatchObject({ connectionPath: 'relay', rttMs: 63 });
    expect(host.getSnapshot().localConnectionPath).toBe('relay');
    loading.delete('host');
    await pump(16);
    await pump(16);
    for (const mp of all) {
      expect(mp.getSnapshot()).toMatchObject({ hostUid: uid(host), epoch: 3, connectionNotice: null });
      expect(mp.getSnapshot().members.every(m => m.isOnline)).toBe(true);
    }
    expect(host.getSnapshot().localConnectionPath).toBe('local-host');
    expect(view(host, one)).toMatchObject({ connectionPath: 'relay', rttMs: 65 });
    expect(view(one, host)).toMatchObject({ connectionPath: 'relay', rttMs: 63 });
  });
});
