import { afterEach, describe, expect, it, vi } from 'vitest';
import { AmmoType, decodeEnvelope, encodeEnvelope } from '../ProtoCodec';
import { combatRoom, now } from './combatRoom';
import { flushBus } from './roomBus';

afterEach(() => { vi.restoreAllMocks(); });

function pair(resetSequence: number, shotId = 47, shooterId = 103, victimId = 3, mapId = 0) {
  const identity = { shotId, mapId, resetSequence, ammoType: AmmoType.AMMO_17MM };
  const fireShot = {
    ...identity, shooterId, muzzlePos: { z: 2 }, muzzleVel: { z: 24 },
  };
  const hitReport = {
    ...identity, attackerId: shooterId, victimId, armorId: 1, impactSpeed: 23,
    hitPosXMm: 36, hitPosYMm: 68, flightTimeS: 0.12,
  };
  return { fireShot, hitReport };
}

describe('Ch2 launch admission and match boundaries', () => {
  it('validates early reports without spending ammunition, then charges one authorized launch and relays once', async () => {
    const { host, inject, observers, bus, pilot } = await combatRoom(1);
    host.session.applyRefereeCommand('skip-to-match');
    const ref = host.session.getRefereeEngine();
    const fire = vi.spyOn(ref, 'tryFire');
    const damage = vi.spyOn(ref, 'applyRobotDamage');
    const { fireShot, hitReport } = pair(host.mp.getArenaEpoch());
    const report = encodeEnvelope({ hitReport });
    const launch = encodeEnvelope({ fireShot: { ...fireShot, measuredSpeedMps: 24 } });
    const first = bus.sentWire.length;
    inject(2, encodeEnvelope({ hitReport: { ...hitReport, impactSpeed: 0 } }));
    inject(2, encodeEnvelope({ hitReport: { ...hitReport, ammoType: AmmoType.AMMO_42MM } }));
    inject(2, report);
    inject(2, report);
    expect(fire).not.toHaveBeenCalled();
    expect(damage).not.toHaveBeenCalled();
    expect(ref.getRobotSnapshot(103)).toMatchObject({ ammoRemaining: 0, currentHeat: 0 });
    for (const bytes of [launch, report, launch, report]) inject(2, bytes);
    await flushBus();
    expect(fire).toHaveBeenCalledOnce();
    expect(ref.getRobotSnapshot(103)).toMatchObject({ ammoRemaining: -1, currentHeat: 10 });
    expect(damage).toHaveBeenCalledExactlyOnceWith(103, 3, 20, '17mm', 36, 68);
    const relays = bus.sentWire.slice(first).filter(m => m.ch === 2 && m.from === host.uid);
    expect(relays.map(m => m.to)).toEqual([observers[0].uid, observers[0].uid]);
    expect(relays.every(m => m.to !== pilot.uid && m.bytes.length <= 1100)).toBe(true);
    expect({ mapId: 0, resetSequence: 0, ammoType: AmmoType.AMMO_17MM, ...decodeEnvelope(relays[0].bytes).fireShot }).toMatchObject(fireShot);
    expect({ mapId: 0, resetSequence: 0, ammoType: AmmoType.AMMO_17MM, ...decodeEnvelope(relays[1].bytes).hitReport }).toMatchObject(hitReport);
  });

  it('never settles a queued report if its launch is denied or its caliber is inconsistent', async () => {
    const { host, inject } = await combatRoom();
    host.session.applyRefereeCommand('skip-to-match');
    const ref = host.session.getRefereeEngine();
    const fire = vi.spyOn(ref, 'tryFire');
    const damage = vi.spyOn(ref, 'applyRobotDamage');
    const { fireShot, hitReport } = pair(host.mp.getArenaEpoch());
    inject(2, encodeEnvelope({ hitReport }));
    inject(2, encodeEnvelope({ fireShot }));
    expect(fire).toHaveReturnedWith(expect.objectContaining({ allowed: false }));
    inject(2, encodeEnvelope({ fireShot: { ...fireShot, measuredSpeedMps: 24 } }));
    inject(2, encodeEnvelope({ hitReport }));
    expect(fire).toHaveBeenCalledOnce();
    expect(ref.getRobotSnapshot(103)).toMatchObject({ currentHeat: 0, ammoRemaining: 0 });
    const next = pair(host.mp.getArenaEpoch(), 48);
    inject(2, encodeEnvelope({ fireShot: { ...next.fireShot, measuredSpeedMps: 24 } }));
    inject(2, encodeEnvelope({ hitReport: { ...next.hitReport, ammoType: AmmoType.AMMO_42MM } }));
    expect(damage).not.toHaveBeenCalled();
    inject(2, encodeEnvelope({ hitReport: next.hitReport }));
    expect(damage).toHaveBeenCalledOnce();
  });

  it('rejects another seat even for an admin and honors an approved in-flight shot after that pilot changes seat', async () => {
    const { host, pilot, inject } = await combatRoom();
    expect(host.mp.setMemberAdmin(pilot.uid, true)).toBe(true);
    await flushBus();
    const ref = host.session.getRefereeEngine();
    const damage = vi.spyOn(ref, 'applyRobotDamage');
    const fire = vi.spyOn(ref, 'tryFire');
    const epoch = host.mp.getArenaEpoch();
    const invalid = pair(epoch, 75, 3, 103);
    inject(2, encodeEnvelope({ fireShot: invalid.fireShot }));
    inject(2, encodeEnvelope({ hitReport: invalid.hitReport }));
    expect(fire).not.toHaveBeenCalled();
    const valid = pair(epoch);
    inject(2, encodeEnvelope({ fireShot: valid.fireShot }));
    expect(fire).toHaveBeenCalledOnce();
    expect(pilot.mp.selectSeat(104, 0, 'wheel_leg').ok).toBe(true);
    await flushBus();
    inject(2, encodeEnvelope({ hitReport: valid.hitReport }));
    expect(damage).toHaveBeenCalledExactlyOnceWith(103, 3, 20, '17mm', 36, 68);
    inject(2, encodeEnvelope({ fireShot: pair(epoch, 48).fireShot }));
    expect(fire).toHaveBeenCalledOnce();
  });

  it('discards pending and delayed traffic on a same-map reset without poisoning re-used shot IDs', async () => {
    const { host, inject } = await combatRoom();
    const previous = host.mp.getArenaEpoch();
    const stale = pair(previous);
    inject(2, encodeEnvelope({ hitReport: stale.hitReport }));
    host.session.applyRefereeCommand('reset');
    await flushBus();
    const current = host.mp.getArenaEpoch();
    expect(current).toBeGreaterThan(previous);
    const ref = host.session.getRefereeEngine();
    const damage = vi.spyOn(ref, 'applyRobotDamage');
    const fire = vi.spyOn(ref, 'tryFire');
    for (const event of [stale, pair(current + 1), pair(current, 47, 103, 3, 1)]) {
      inject(2, encodeEnvelope({ fireShot: event.fireShot }));
      inject(2, encodeEnvelope({ hitReport: event.hitReport }));
      inject(1, encodeEnvelope({ restingShots: {
        resetSequence: event.fireShot.resetSequence, mapId: event.fireShot.mapId,
        contacts: [{ shooterId: 103, shotId: 47, position: { z: 0.008 } }],
      } }));
    }
    expect(fire).not.toHaveBeenCalled();
    expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
    const fresh = pair(current);
    inject(2, encodeEnvelope({ fireShot: fresh.fireShot }));
    expect(fire).toHaveBeenCalledOnce();
    expect(damage).not.toHaveBeenCalled();
    inject(2, encodeEnvelope({ hitReport: fresh.hitReport }));
    expect(damage).toHaveBeenCalledOnce();
  });

  it('keeps the same shot and its admission when a guest takes over the room', async () => {
    const { host, pilot, observers: [shooter] } = await combatRoom(1);
    expect(host.mp.setMemberAdmin(pilot.uid, true)).toBe(true);
    expect(shooter.mp.selectSeat(4, 0, 'wheel_leg').ok).toBe(true);
    await flushBus();
    const epoch = host.mp.getArenaEpoch();
    const { fireShot, hitReport } = pair(epoch, 56, 4, 103);
    expect(shooter.mp.sendEnvelope({ fireShot }, host.uid)).toBe(true);
    await flushBus();
    host.bridge.pumpNow(now + 100, true);
    await flushBus();
    const engine = pilot.session.getBallisticsEngine();
    expect(engine.activeProjectiles).toHaveLength(1);
    const [mirror] = engine.activeProjectiles;
    await host.leave();
    await flushBus();
    expect(pilot.mp.getSnapshot().isHost).toBe(true);
    expect(shooter.mp.getSnapshot().hostUid).toBe(pilot.uid);
    expect(pilot.mp.getArenaEpoch()).toBe(epoch);
    const ref = pilot.session.getRefereeEngine();
    const fire = vi.spyOn(ref, 'tryFire');
    const damage = vi.spyOn(ref, 'applyRobotDamage');
    expect(shooter.mp.sendEnvelope({ hitReport }, pilot.uid)).toBe(true);
    expect(shooter.mp.sendEnvelope({ fireShot }, pilot.uid)).toBe(true);
    expect(shooter.mp.sendEnvelope({ hitReport }, pilot.uid)).toBe(true);
    await flushBus();
    expect(fire).not.toHaveBeenCalled();
    expect(damage).toHaveBeenCalledExactlyOnceWith(4, 103, 20, '17mm', 36, 68);
    expect(engine.activeProjectiles).toEqual([mirror]);
    expect(mirror.hasHitTarget).toBe(true);
    expect(ref.getRobotSnapshot(4)?.currentHeat).toBe(10);
  });

  it('stamps both channels with the new map and epoch when the same seats move to RMUL', async () => {
    const { host, pilot, bus, inject } = await combatRoom();
    const old = pair(host.mp.getArenaEpoch());
    inject(2, encodeEnvelope({ hitReport: old.hitReport }));
    expect(host.mp.updateArena('rmul2027_3v3')).toBe(true);
    await flushBus();
    for (const [peer, seat] of [[host, 3], [pilot, 103]] as const) {
      await peer.session.startArena('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', seat, 1, {
        minResetSequence: peer.mp.getArenaEpoch(),
      });
    }
    await flushBus();
    const epoch = host.mp.getArenaEpoch();
    expect(epoch).toBeGreaterThan(old.fireShot.resetSequence);
    expect(pilot.mp.getArenaEpoch()).toBe(epoch);
    const fire = vi.spyOn(host.session.getRefereeEngine(), 'tryFire');
    const damage = vi.spyOn(host.session.getRefereeEngine(), 'applyRobotDamage');
    inject(2, encodeEnvelope({ fireShot: old.fireShot }));
    inject(2, encodeEnvelope({ hitReport: old.hitReport }));
    expect(fire).not.toHaveBeenCalled();
    const fresh = pair(epoch, 47, 103, 3, 1);
    inject(2, encodeEnvelope({ fireShot: fresh.fireShot }));
    expect(damage).not.toHaveBeenCalled();
    inject(2, encodeEnvelope({ hitReport: fresh.hitReport }));
    expect(damage).toHaveBeenCalledOnce();
    const start = bus.sentWire.length;
    const shot = pilot.session.applyMcuDischargedShot(103, { x: 0, y: 0, z: 1 }, { x: 24, y: 0, z: 0 })!;
    expect(shot).not.toBeNull();
    pilot.session.addRemoteRestingShot({ shooterId: 103, ammoType: '17mm', position: { x: 1, y: 0, z: 0 } }, shot);
    pilot.bridge.pumpNow(now + 200, true);
    await flushBus();
    const packets = bus.sentWire.slice(start).filter(m => m.from === pilot.uid).map(m => decodeEnvelope(m.bytes));
    expect(packets.find(m => m.fireShot)?.fireShot).toMatchObject({ mapId: 1, resetSequence: epoch });
    expect(packets.find(m => m.restingShots)?.restingShots).toMatchObject({ mapId: 1, resetSequence: epoch });
    expect(fire).toHaveBeenCalledTimes(2);
  });
});
