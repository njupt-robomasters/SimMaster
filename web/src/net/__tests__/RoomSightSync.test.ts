import { afterEach, describe, expect, it } from 'vitest';
import type { SightGraphicPrimitive } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { LocalEngineClient } from '../LocalEngineClient';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { AmmoType, encodeEnvelope, type SightStateMsg } from '../ProtoCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';

const arena = 'rmuc2027_7v7';
const roomCode = '721563';
const graphic: SightGraphicPrimitive = {
  name: 1, layer: 0, type: 0, color: 0, width: 2,
  x: 210, y: 20, endX: 290, endY: 20, radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '',
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dispose) => dispose())); });

async function setup(hostId = 3) {
  const bus = createRoomBus();
  let now = 10_000;
  async function peer(name: string, robotId: number) {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity(name);
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(),
      network: bus, nowFn: () => now,
    });
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(mp, session, { nowFn: () => now, enableFallbackTimer: false });
    cleanup.push(async () => { bridge.stop(); session.dispose(); await mp.dispose(); });
    await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', robotId);
    bridge.start();
    if (name === 'host') {
      await mp.hostRoom({ roomCode, arenaId: arena, venueId: 'shenzhen_bay_sports_center_gymnasium', roomName: 'Sight', robotId, broadcastInLobby: false });
    } else {
      await mp.joinRoomByCode(roomCode);
      expect(mp.getSnapshot().members.find(m => m.uid === mp.getSelfPeerId())?.isVerifiedIdentity).toBe(true);
      expect(mp.selectSeat(robotId, robotId > 0 ? 0 : 1, 'wheel_leg').ok).toBe(true);
      await flushBus();
      expect(host.mp.getSnapshot().members.find(m => m.uid === mp.getSelfPeerId())?.robotId).toBe(robotId);
    }
    return { mp, session, bridge, uid: mp.getSelfPeerId(), pump: () => bridge.pumpNow(now, true), sight: () => session.getLatestMatchSnapshot().customUiGraphics };
  }
  const host = await peer('host', hostId);
  const pilot = await peer('pilot', 103);
  return { host, pilot, peer, bus, advance: (ms: number) => { now += ms; } };
}

describe('SightState 0x0301', () => {
  it('keeps independent launcher profiles and relays a 16.5001 m/s hero shot above the exact threshold', async () => {
    const { pilot, peer } = await setup();
    const hero = await peer('hero', 1);
    const viewer = await peer('viewer', 0);
    viewer.session.setObservedRobotId(1);
    viewer.session.setCameraMode(1);
    hero.session.setRobotParameters({ projectileMuzzleSpeedMps: 16.5001, projectileSpeedRangeMps: 0 });
    pilot.session.setRobotParameters({ projectileMuzzleSpeedMps: 23.8, projectileSpeedRangeMps: 0.8 });
    await flushBus();
    expect(pilot.session.getRobotParameters().projectileMuzzleSpeedMps).toBeCloseTo(23.8, 4);
    expect(hero.session.getRobotParameters()).toMatchObject({
      projectileMuzzleSpeedMps: 16.5001, projectileSpeedRangeMps: 0,
    });
    hero.session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x: 16.5001, y: 0, z: 0 });
    hero.pump();
    await flushBus();
    expect(viewer.session.getLatestMatchSnapshot().muzzleSpeedMps).toBeGreaterThan(16.5);
    const snapshot = viewer.session.getLatestMatchSnapshot();
    expect(snapshot.muzzleSpeedMps).toBeCloseTo(16.5001, 5);
    expect(snapshot.robots.find(r => r.robotId === 1)?.launcherCaliberMm).toBe(42);
  });

  it('keeps personal launcher settings across administrator edits and exit', async () => {
    const { host, pilot, peer } = await setup();
    const hero = await peer('hero', 1);
    const personal = { projectileMuzzleSpeedMps: 15.7, projectileSpeedRangeMps: 0.6 };
    hero.session.setRobotParameters(personal);
    host.session.setRobotParameters({ projectileMuzzleSpeedMps: 23.1 });
    expect(host.mp.setMemberAdmin(pilot.uid, true)).toBe(true);
    await flushBus();
    pilot.session.setRobotParameters({ projectileMuzzleSpeedMps: 23.5 });
    pilot.mp.applyLobbyRules({ assistInfoEnhanced: true });
    await flushBus();
    expect(hero.mp.getSnapshot().rules.assistInfoEnhanced).toBe(true);
    expect(hero.session.getRobotParameters()).toMatchObject(personal);
    expect(host.session.getRobotParameters().projectileMuzzleSpeedMps).toBe(23.1);
    expect(pilot.session.getRobotParameters().projectileMuzzleSpeedMps).toBe(23.5);
    await hero.mp.leaveRoom();
    expect(hero.session.getRobotParameters()).toMatchObject(personal);
    expect(hero.session.getRobotParameters(3).projectileMuzzleSpeedMps).toBe(24);
  });

  it.each([
    [3, 16.47738732345047, 0.8635432780085731, 16.500000000000004],
    [7, 16.377011502081814, 2.0108441661849334, 16.5000001],
  ])('keeps a %i° shot on the limit and rejects a marginal excess across all peers', async (_angle, vx, vy, over) => {
    const { host, peer } = await setup();
    const hero = await peer('hero', 1);
    const viewer = await peer('viewer', 0);
    viewer.session.setObservedRobotId(1);
    viewer.session.setCameraMode(1);
    host.session.applyRefereeCommand('skip-to-match');
    host.session.applyRefereeCommand('set-match-time', undefined, 120);
    const ref = host.session.getRefereeEngine();
    ref.updateField(new Map([[1, { x: 12, y: 5.5, z: 0 }]]));
    expect(ref.buyAmmo(1, { amount: 5 })).toBe(true);
    host.session.applyAuthoritativeMatchTick(null);
    host.pump();
    await flushBus();
    expect(hero.session.getRefereeEngine().getRobotSnapshot(1)?.ammoRemaining).toBe(5);
    for (const [x, y, speed, lock] of [
      [Math.fround(vx), Math.fround(vy), 16.5, 0],
      [over, 0, over, 15],
    ]) {
      const shot = hero.session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x, y, z: 0 }, speed);
      expect(shot).not.toBeNull();
      hero.pump();
      await flushBus();
      expect(ref.getRobotSnapshot(1)?.lastShotSpeedMps).toBe(speed);
      expect(ref.getRobotSnapshot(1)?.fireLockRemainingSeconds).toBe(lock);
      expect(hero.session.getRefereeEngine().getRobotSnapshot(1)?.fireLockRemainingSeconds).toBe(lock);
      expect(viewer.session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(speed);
    }
  });

  it('rejects delayed measured FireShot packets during a yellow card and resumes after the block', async () => {
    const { host, pilot, peer } = await setup();
    const viewer = await peer('viewer', 0);
    host.session.applyRefereeCommand('skip-to-match');
    const ref = host.session.getRefereeEngine();
    expect(ref.issueYellowCard(103)).toBe(true);
    const incoming: number[] = [];
    const relayed: number[] = [];
    host.mp.onEnvelope((_id, _ch, env) => { if (env.fireShot) incoming.push(env.fireShot.shotId!); });
    viewer.mp.onEnvelope((_id, _ch, env) => { if (env.fireShot) relayed.push(env.fireShot.shotId!); });
    const send = (shotId: number) => pilot.mp.sendEnvelope({ fireShot: {
      mapId: 0, resetSequence: pilot.mp.getArenaEpoch(),
      shotId, shooterId: 103, measuredSpeedMps: 24, ammoType: AmmoType.AMMO_17MM,
      muzzlePos: { x: 0, y: 0, z: 1 }, muzzleVel: { x: 24, y: 0, z: 0 },
    } }, host.uid);
    send(1);
    await flushBus();
    expect(incoming).toEqual([1]);
    expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
    expect(ref.getRobotSnapshot(103)?.ammoRemaining).toBe(0);
    ref.advance(5.01);
    send(2);
    await flushBus();
    expect(relayed).toEqual([2]);
    expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(1);
    expect(ref.getRobotSnapshot(103)?.ammoRemaining).toBe(-1);
  });

  it('relays only to authenticated spectators, refreshes late viewers and clears on empty frames, seat changes and departure', async () => {
    const { host, pilot, peer, advance } = await setup();
    const peerPlayer = await peer('other-player', 4);
    const spectator = await peer('viewer', 0);
    const otherFrames: SightStateMsg[] = [];
    peerPlayer.mp.onEnvelope((_sender, _channel, env) => { if (env.sightState) otherFrames.push(env.sightState); });
    spectator.session.setObservedRobotId(103);
    spectator.session.setCameraMode(1);
    host.session.setMcuCustomUiGraphics([{ ...graphic, name: 2 }]);
    pilot.session.setMcuCustomUiGraphics([graphic]);
    pilot.session.applyMcuDischargedShot(103, { x: -5, y: 2, z: 0.3 }, { x: 24, y: 0, z: 0 });
    host.pump();
    pilot.pump();
    await flushBus();
    expect(spectator.sight()).toEqual([graphic]);
    expect(spectator.session.getLatestMatchSnapshot().muzzleSpeedMps).toBeCloseTo(24);
    expect(host.sight().map((g) => g.name)).toEqual([2]);
    expect(pilot.sight()).toEqual([graphic]);
    expect(otherFrames).toEqual([]);
    spectator.session.setObservedRobotId(3);
    expect(spectator.sight().map((g) => g.name)).toEqual([2]);

    const late = await peer('late', 0);
    late.session.setObservedRobotId(103);
    await flushBus();
    expect(late.sight()).toEqual([graphic]);
    // Static UI graphics must NOT be retransmitted on a timer over 5 seconds.
    const lateFrames: SightStateMsg[] = [];
    late.mp.onEnvelope((_sender, _channel, env) => { if (env.sightState) lateFrames.push(env.sightState); });
    for (let i = 0; i < 10; i++) {
      advance(500);
      pilot.pump();
      host.pump();
    }
    await flushBus();
    expect(lateFrames).toEqual([]);
    pilot.session.clearMcuCustomUiGraphics();
    pilot.pump();
    await flushBus();
    expect(late.sight()).toEqual([]);
    pilot.session.setMcuCustomUiGraphics([graphic]);
    pilot.pump();
    await flushBus();
    expect(late.sight()).toEqual([graphic]);
    pilot.mp.selectSeat(0, 1);
    await flushBus();
    expect(late.sight()).toEqual([]);
    await spectator.mp.leaveRoom();
    expect(spectator.sight()).toEqual([]);
  });

  it('checks the sender, channel, room, seat and epoch, assigns joinSeq, keeps static overlays without blind timeout, and clears on departure', async () => {
    const { host, pilot, peer, bus, advance } = await setup(0);
    const viewer = await peer('viewer', 0);
    viewer.session.setObservedRobotId(103);
    host.session.setObservedRobotId(103);
    const room = host.mp.getSnapshot();
    const message = {
      roomCode: room.roomCode!, mapId: 0, robotId: 103, resetSequence: room.arenaEpoch, graphics: [graphic], joinSeq: 999,
    };
    const received: SightStateMsg[] = [];
    viewer.mp.onEnvelope((_id, _channel, env) => { if (env.sightState) received.push(env.sightState); });
    bus.inject(pilot.uid, host.uid, 0, encodeEnvelope({ sightState: message }));
    viewer.mp.sendEnvelope({ sightState: message }, host.uid);
    pilot.mp.sendEnvelope({ sightState: message }, viewer.uid);
    for (const invalid of [
      { robotId: 4 }, { resetSequence: room.arenaEpoch + 1 }, { mapId: 1 }, { roomCode: 'old' },
      { muzzleSpeed: -1 }, { graphics: [{ ...graphic, layer: 10 }] }, { graphics: Array(513).fill(graphic) },
    ]) pilot.mp.sendEnvelope({ sightState: { ...message, ...invalid } }, host.uid);
    await flushBus();
    expect(received).toEqual([]);
    expect(host.sight()).toEqual([]);
    pilot.mp.sendEnvelope({ sightState: message }, host.uid);
    await flushBus();
    expect(viewer.sight()).toEqual([graphic]);
    expect(host.sight()).toEqual([graphic]);
    expect(received).toHaveLength(1);
    expect(received[0].joinSeq).toBe(room.members.find((m) => m.uid === pilot.uid)!.joinSeq);
    expect(received[0].joinSeq).not.toBe(999);
    // Change-driven overlays persist while the pilot remains online in the seat (no blind 2 s expiry).
    advance(5000);
    viewer.pump();
    host.pump();
    expect(viewer.sight()).toEqual([graphic]);
    expect(host.sight()).toEqual([graphic]);
    expect(received).toHaveLength(1);
    // Leaving clears both host and viewer overlays immediately.
    await pilot.mp.leaveRoom();
    await flushBus();
    expect(viewer.sight()).toEqual([]);
    expect(host.sight()).toEqual([]);
  });

  it('refreshes the viewer immediately after an authority transfer', async () => {
    const { host, pilot, peer } = await setup();
    const viewer = await peer('viewer', 0);
    const relays: string[] = [];
    viewer.mp.onEnvelope((sender, channel, env) => {
      if (channel === 3 && env.sightState?.robotId === 103) relays.push(sender);
    });
    viewer.session.setObservedRobotId(103);
    pilot.session.setMcuCustomUiGraphics([graphic]);
    pilot.pump();
    await flushBus();
    expect(viewer.sight()).toEqual([graphic]);
    expect(relays).toEqual([host.uid]);
    expect(host.mp.transferHost(pilot.uid)).toBe(true);
    await flushBus();
    expect(pilot.mp.getSnapshot().isHost).toBe(true);
    expect(viewer.mp.getSnapshot().hostUid).toBe(pilot.uid);
    pilot.pump();
    await flushBus();
    expect(viewer.sight()).toEqual([graphic]);
    expect(relays).toEqual([host.uid, pilot.uid]);
  });
});
