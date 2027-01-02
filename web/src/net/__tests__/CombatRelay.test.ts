import { afterEach, describe, expect, it, vi } from 'vitest';
import { AmmoType, decodeEnvelope, encodeEnvelope, type RestingShotMsg } from '../ProtoCodec';
import type { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { encodeRestingShotBatches } from '../multiplayer/CombatRelay';
import { combatRoom, now } from './combatRoom';
import { flushBus } from './roomBus';

afterEach(() => { vi.restoreAllMocks(); });

function watchChannel(mp: UnifiedMultiplayerManager) {
  return vi.spyOn(mp as unknown as {
    sendRawChannelBytes(channel: number, bytes: Uint8Array, target: string): boolean;
  }, 'sendRawChannelBytes');
}

async function room(viewers = 0) {
  const { host, pilot, inject, observers } = await combatRoom(viewers);
  return { host, pilot, inject, raw: watchChannel(host.mp), observerUids: observers.map(peer => peer.uid) };
}

const position = { x: 1, y: 3, z: 0.125 };
function contact(i: number): RestingShotMsg {
  return {
    shotId: 0xffff_0000 + i, shooterId: 103, firedAtMs: now + i,
    position: { ...position, x: i + 1 }, ammoType: i % 2 ? AmmoType.AMMO_42MM : AmmoType.AMMO_17MM,
  };
}

describe('Combat publication and forwarding', () => {
  it('bounds the actual wire bytes and number of contacts, including varint width changes', () => {
    const contacts = Array.from({ length: 180 }, (_, i) => i < 80 ? { shotId: i + 1 } : contact(i));
    const packets = [...encodeRestingShotBatches({ contacts, resetSequence: 0xffff_fffe, mapId: 1 })];
    const restored = packets.flatMap(bytes => {
      expect(bytes.byteLength).toBeLessThanOrEqual(1100);
      const batch = decodeEnvelope(bytes).restingShots!;
      expect(batch.resetSequence).toBe(0xffff_fffe);
      expect(batch.contacts!.length).toBeLessThanOrEqual(64);
      return batch.contacts!.map(c => c.shotId);
    });
    expect(restored).toEqual(contacts.map(c => c.shotId));
  });

  it('keeps every local contact pending without an acting host or a transport and sends it once after recovery', async () => {
    const { host, pilot } = await room();
    const { session, mp, bridge } = pilot;
    for (let i = 0; i < 80; ++i) {
      const shot = session.applyMcuDischargedShot(103, position, { x: 24, y: 0, z: 0 })!;
      session.addRemoteRestingShot({ shooterId: 103, position: { ...position, x: i + 1 }, ammoType: '17mm' }, shot);
    }
    const send = vi.spyOn(mp, 'sendRestingBatch');
    const raw = watchChannel(mp);
    const noHost = vi.spyOn(mp, 'getSnapshot').mockReturnValue({ ...mp.getSnapshot(), hostUid: null });
    bridge.pumpNow(now, true);
    expect(send).not.toHaveBeenCalled();
    noHost.mockRestore();
    const offline = vi.spyOn(mp, 'getConnectedPeerIds').mockReturnValue([]);
    bridge.pumpNow(now, true);
    expect(send).toHaveReturnedWith(false);
    offline.mockRestore();
    bridge.pumpNow(now, true);
    bridge.pumpNow(now, true);
    expect(send).toHaveBeenCalledTimes(2);
    const shots = host.session.getBallisticsEngine().activeProjectiles;
    await flushBus();
    expect(shots.filter(s => s.isResting)).toHaveLength(80);
    expect(shots).toHaveLength(80);
    const packets = raw.mock.calls.filter(([ch]) => ch === 1);
    expect(packets.length).toBeGreaterThan(2);
    expect(packets.every(([, bytes, to]) => bytes.byteLength <= 1100 && to === host.uid)).toBe(true);
    expect(packets.flatMap(([, bytes]) => decodeEnvelope(bytes).restingShots!.contacts)).toHaveLength(80);
  });

  it('packs two 10 Hz contacts into one 200 ms Ch1 batch, without sending idle packets', async () => {
    const { pilot, host } = await room();
    const { session, bridge, mp } = pilot;
    bridge.pumpNow(now, true);
    const raw = watchChannel(mp);
    const batches = () => raw.mock.calls.filter(([ch]) => ch === 1);
    for (const step of [100, 200]) {
      const shot = session.applyMcuDischargedShot(103, position, { x: 24, y: 0, z: 0 })!;
      session.addRemoteRestingShot({ shooterId: 103, position, ammoType: '17mm' }, shot);
      bridge.pumpNow(now + step - 1);
      expect(batches()).toHaveLength(0);
    }
    bridge.pumpNow(now + 200);
    bridge.pumpNow(now + 400);
    expect(batches()).toHaveLength(1);
    const [, bytes, target] = batches()[0];
    expect(target).toBe(host.uid);
    expect(bytes.length).toBeLessThanOrEqual(1100);
    expect(decodeEnvelope(bytes).restingShots?.contacts).toHaveLength(2);
    await flushBus();
    expect(host.session.getBallisticsEngine().activeProjectiles.filter(p => p.isResting)).toHaveLength(2);
  });

  it('repacks an oversized inbound Ch1 batch once for both observers with no echo', async () => {
    const { host, raw, inject, observerUids } = await room(2);
    const contacts = Array.from({ length: 64 }, (_, i) => contact(i));
    const bytes = encodeEnvelope({ restingShots: { contacts, mapId: 0, resetSequence: host.mp.getArenaEpoch() } });
    expect(bytes.length).toBeGreaterThan(1100);
    inject(1, bytes);
    inject(1, bytes);
    const packets = raw.mock.calls.filter(([ch]) => ch === 1);
    const sharedBytes = new Set(packets.map(([, data]) => data));
    expect(sharedBytes.size).toBeGreaterThan(1);
    expect(packets.length).toBe(sharedBytes.size * 2);
    for (const data of sharedBytes) {
      expect(data.length).toBeLessThanOrEqual(1100);
      expect(packets.filter(([, b]) => b === data).map(([, , id]) => id).sort()).toEqual([...observerUids].sort());
    }
    expect([...sharedBytes].flatMap(b => decodeEnvelope(b).restingShots!.contacts!.map(c => ({
      ammoType: AmmoType.AMMO_17MM, ...c,
    })))).toEqual(contacts);
    const engine = host.session.getBallisticsEngine();
    expect(engine.activeProjectiles.filter(p => p.isResting && p.ammoType === '42mm')).toHaveLength(32);
    const frame = host.session.getLatestRenderFrame();
    expect(frame.projectiles).toHaveLength(64);
    expect(host.session.getLatestRenderFrame()).toBe(frame);
  });

  it('keeps both combat channels frozen during an outage and never broadcasts a denied burst', async () => {
    const { host, pilot, raw, inject } = await room(1);
    const freeze = vi.spyOn(host.mp, 'isMutationFrozen').mockReturnValue(true);
    const fireShot = {
      mapId: 0, resetSequence: host.mp.getArenaEpoch(), shotId: 1, shooterId: 103,
      muzzlePos: position, muzzleVel: { x: 24, y: 0, z: 0 },
    };
    host.mp.sendCombatRelay(pilot.uid, { fireShot });
    expect(host.mp.sendRestingBatch({ contacts: [contact(1)] })).toBe(false);
    expect(raw).not.toHaveBeenCalled();
    freeze.mockRestore();
    host.session.applyRefereeCommand('start-match');
    host.session.applyRefereeCommand('pause-toggle');
    const tick = vi.spyOn(host.mp, 'publishAuthoritativeMatchTick');
    const fire = vi.spyOn(host.session.getRefereeEngine(), 'tryFire');
    for (let shotId = 1; shotId <= 3; ++shotId) {
      inject(2, encodeEnvelope({ fireShot: { ...fireShot, shotId } }));
    }
    expect(fire).toHaveBeenCalledTimes(3);
    expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
    expect(tick).not.toHaveBeenCalled();
    expect(raw.mock.calls.some(([ch]) => ch === 2)).toBe(false);
    host.bridge.pumpNow(now + 100);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('accounts and relays a burst immediately but publishes one snapshot per frame and only scheduled ticks', async () => {
    const { host, pilot, raw, inject } = await room(2);
    const session = host.session;
    const projection = session as unknown as { buildMatchSnapshot(): unknown; buildRenderFrame(): unknown };
    const snapshots = vi.spyOn(projection, 'buildMatchSnapshot');
    const renders = vi.spyOn(projection, 'buildRenderFrame');
    const fire = vi.spyOn(session.getRefereeEngine(), 'tryFire');
    const hit = vi.spyOn(session, 'applyRemoteArmorHit');
    const tick = vi.spyOn(host.mp, 'publishAuthoritativeMatchTick');
    const round = { mapId: 0, resetSequence: host.mp.getArenaEpoch() };
    for (let shotId = 1; shotId <= 6; ++shotId) {
      const muzzle = encodeEnvelope({ fireShot: {
        ...round, shotId, shooterId: 103, muzzlePos: position, muzzleVel: { x: 24, y: 0, z: 0 },
        ammoType: AmmoType.AMMO_17MM,
      } });
      const report = encodeEnvelope({ hitReport: {
        ...round, attackerId: 103, shotId, victimId: shotId <= 3 ? 3 : 10, armorId: (shotId - 1) % 3,
        impactSpeed: 24, hitPosXMm: 55, hitPosYMm: 48,
      } });
      for (const bytes of [muzzle, muzzle, report, report]) inject(2, bytes);
    }
    expect(fire).toHaveBeenCalledTimes(6);
    expect(hit).toHaveBeenCalledTimes(6);
    const packets = raw.mock.calls.filter(([ch]) => ch === 2);
    expect(packets).toHaveLength(24);
    expect(new Set(packets.map(([, data]) => data)).size).toBe(12);
    expect(packets.some(([, , id]) => id === pilot.uid)).toBe(false);
    for (const spy of [renders, snapshots, host.publish, tick]) expect(spy).not.toHaveBeenCalled();
    session.stepFrame(1 / 60);
    host.bridge.pumpNow(now + 16);
    for (const spy of [renders, snapshots, host.publish]) expect(spy).toHaveBeenCalledTimes(1);
    expect(tick).not.toHaveBeenCalled();
    host.bridge.pumpNow(now + 100);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveBeenCalledTimes(1);
  });
});
