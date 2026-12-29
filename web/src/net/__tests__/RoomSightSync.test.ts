import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SightGraphicPrimitive } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { LocalEngineClient } from '../LocalEngineClient';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { AmmoType, encodeEnvelope, type SightStateMsg } from '../ProtoCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createFullMeshWebRtcBus, MemoryStorage } from './roomBus';

const arena = 'rmuc2027_7v7';
const roomCode = '721563';
const graphic: SightGraphicPrimitive = {
  name: 1, layer: 0, type: 0, color: 0, width: 2,
  x: 210, y: 20, endX: 290, endY: 20, radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '',
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((dispose) => dispose())); });

async function setup(hostId = 3) {
  const bus = createFullMeshWebRtcBus();
  let now = 10_000;
  async function peer(peerId: string, robotId: number) {
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.createIdentity(peerId);
    const mp = new UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: bus.makeLoader(peerId), hostMigrationConfig: { enableTimers: false },
    });
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(mp, session, { nowFn: () => now, enableFallbackTimer: false });
    cleanup.push(async () => { bridge.stop(); session.dispose(); await mp.dispose(); });
    await session.startArena(arena, 'default_studio', 'wheel_leg', robotId);
    bridge.start();
    if (peerId === 'host') {
      await mp.hostRoom({ roomCode, arenaId: arena, venueId: 'default_studio', roomName: 'Sight', robotId, broadcastInLobby: false });
    } else {
      await mp.joinRoomByCode(roomCode);
      await vi.waitFor(() => expect(mp.getSnapshot().members.find((m) => m.peerId === peerId)?.isVerifiedIdentity).toBe(true));
      expect(mp.selectSeat(robotId, robotId > 0 ? 0 : 1, 'wheel_leg').ok).toBe(true);
      await vi.waitFor(() => expect(host.mp.getSnapshot().members.find((m) => m.peerId === peerId)?.robotId).toBe(robotId));
    }
    return { mp, session, bridge, pump: () => bridge.pumpNow(now, true), sight: () => session.getLatestMatchSnapshot().customUiGraphics };
  }
  const host = await peer('host', hostId);
  const pilot = await peer('pilot', 103);
  return { host, pilot, peer, bus, advance: (ms: number) => { now += ms; } };
}

describe('SightState 0x0301', () => {
  it('keeps independent launcher profiles and relays a 16.5001 m/s hero shot above the exact threshold', async () => {
    const { host, pilot, peer } = await setup();
    const hero = await peer('hero', 1);
    const viewer = await peer('viewer', 0);
    viewer.session.setObservedRobotId(1);
    viewer.session.setCameraMode(1);
    host.mp.applyLobbyRules({ followHostRobotParams: true });
    expect(host.mp.updateRobotParameters({
      projectileMuzzleSpeedMps: 23.8, projectileSpeedRangeMps: 0.8,
      heavyMuzzleSpeedMps: 16.5001, heavySpeedRangeMps: 0,
    })).toBe(true);
    await vi.waitFor(() => expect(pilot.session.getRobotParameters(1)).toMatchObject({
      projectileMuzzleSpeedMps: 16.5001, projectileSpeedRangeMps: 0,
    }));
    expect(pilot.session.getRobotParameters(103).projectileMuzzleSpeedMps).toBeCloseTo(23.8, 4);
    expect(hero.session.getRobotParameters()).toMatchObject({
      projectileMuzzleSpeedMps: 16.5001, projectileSpeedRangeMps: 0,
    });
    hero.session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x: 16.5001, y: 0, z: 0 });
    hero.pump();
    await vi.waitFor(() => expect(viewer.session.getLatestMatchSnapshot().muzzleSpeedMps).toBeGreaterThan(16.5));
    const snapshot = viewer.session.getLatestMatchSnapshot();
    expect(snapshot.muzzleSpeedMps).toBeCloseTo(16.5001, 5);
    expect(snapshot.robots.find(r => r.robotId === 1)?.launcherCaliberMm).toBe(42);
  });

  it('applies admin launcher profiles to host and guests and restores local settings on opt-out or exit', async () => {
    const { host, pilot, peer } = await setup();
    const hero = await peer('hero', 1);
    hero.session.setRobotParameters({ projectileMuzzleSpeedMps: 15.7, projectileSpeedRangeMps: 0.6 });
    host.mp.applyLobbyRules({ followHostRobotParams: true });
    expect(host.mp.setMemberAdmin('pilot', true)).toBe(true);
    await vi.waitFor(() => expect(pilot.mp.getSnapshot().members.find(m => m.peerId === 'pilot')?.isAdmin).toBe(true));
    expect(pilot.mp.updateRobotParameters({
      heavyMuzzleSpeedMps: 16.5001, heavySpeedRangeMps: 0, projectileMuzzleSpeedMps: 23.5,
    })).toBe(true);
    const room = { projectileMuzzleSpeedMps: 16.5001, projectileSpeedRangeMps: 0 };
    const personal = { projectileMuzzleSpeedMps: 15.7, projectileSpeedRangeMps: 0.6 };
    await vi.waitFor(() => expect(hero.session.getRobotParameters()).toMatchObject(room));
    expect(host.session.getRobotParameters(1)).toMatchObject(room);
    expect(host.session.getRobotParameters().projectileMuzzleSpeedMps).toBe(23.5);
    expect(pilot.session.getRobotParameters(101)).toMatchObject(room);
    host.mp.applyLobbyRules({ followHostRobotParams: false });
    await vi.waitFor(() => expect(hero.session.getRobotParameters()).toMatchObject(personal));
    host.mp.applyLobbyRules({ followHostRobotParams: true });
    await vi.waitFor(() => expect(hero.session.getRobotParameters()).toMatchObject(room));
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
    const ref = host.session.getRefereeEngine();
    ref.updateField(new Map([[1, { x: 12, y: 5.5, z: 0 }]]));
    expect(ref.buyAmmo(1, { amount: 5 })).toBe(true);
    host.session.applyAuthoritativeMatchTick(null);
    host.pump();
    await vi.waitFor(() => expect(hero.session.getRefereeEngine().getRobotSnapshot(1)?.ammoRemaining).toBe(5));
    for (const [x, y, speed, lock] of [
      [Math.fround(vx), Math.fround(vy), 16.5, 0],
      [over, 0, over, 15],
    ]) {
      const shot = hero.session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x, y, z: 0 }, speed);
      expect(shot).not.toBeNull();
      hero.pump();
      await vi.waitFor(() => expect(ref.getRobotSnapshot(1)?.lastShotSpeedMps).toBe(speed));
      expect(ref.getRobotSnapshot(1)?.fireLockRemainingSeconds).toBe(lock);
      expect(hero.session.getRefereeEngine().getRobotSnapshot(1)?.fireLockRemainingSeconds).toBe(lock);
      await vi.waitFor(() => expect(viewer.session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(speed));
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
      shotId, shooterId: 103, measuredSpeedMps: 24, ammoType: AmmoType.AMMO_17MM,
      muzzlePos: { x: 0, y: 0, z: 1 }, muzzleVel: { x: 24, y: 0, z: 0 },
    } }, 'host');
    send(1);
    await vi.waitFor(() => expect(incoming).toEqual([1]));
    expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
    expect(ref.getRobotSnapshot(103)?.ammoRemaining).toBe(0);
    ref.advance(5.01);
    send(2);
    await vi.waitFor(() => expect(relayed).toEqual([2]));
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
    await vi.waitFor(() => expect(spectator.sight()).toEqual([graphic]));
    expect(spectator.session.getLatestMatchSnapshot().muzzleSpeedMps).toBeCloseTo(24);
    expect(host.sight().map((g) => g.name)).toEqual([2]);
    expect(pilot.sight()).toEqual([graphic]);
    expect(otherFrames).toEqual([]);
    spectator.session.setObservedRobotId(3);
    expect(spectator.sight().map((g) => g.name)).toEqual([2]);

    const late = await peer('late', 0);
    late.session.setObservedRobotId(103);
    advance(510);
    pilot.pump();
    await vi.waitFor(() => expect(late.sight()).toEqual([graphic]));
    pilot.session.clearMcuCustomUiGraphics();
    pilot.pump();
    await vi.waitFor(() => expect(late.sight()).toEqual([]));
    pilot.session.setMcuCustomUiGraphics([graphic]);
    pilot.pump();
    await vi.waitFor(() => expect(late.sight()).toEqual([graphic]));
    pilot.mp.selectSeat(0, 1);
    await vi.waitFor(() => expect(late.sight()).toEqual([]));
    await spectator.mp.leaveRoom();
    expect(spectator.sight()).toEqual([]);
  });

  it('checks the sender, channel, room, seat and epoch, assigns joinSeq, and retires stale overlays', async () => {
    const { host, pilot, peer, bus, advance } = await setup(0);
    const viewer = await peer('viewer', 0);
    viewer.session.setObservedRobotId(103);
    host.session.setObservedRobotId(103);
    const room = host.mp.getSnapshot();
    const message = {
      roomId: room.roomId!, mapId: 0, robotId: 103, resetSequence: room.arenaEpoch, graphics: [graphic], joinSeq: 999,
    };
    const received: SightStateMsg[] = [];
    viewer.mp.onEnvelope((_id, _channel, env) => { if (env.sightState) received.push(env.sightState); });
    const wrongChannel = bus.endpoints.get('host')!.receivers.get('ch0-pose')!;
    wrongChannel(encodeEnvelope({ sightState: message }), 'pilot');
    viewer.mp.sendEnvelope({ sightState: message }, 'host');
    pilot.mp.sendEnvelope({ sightState: message }, 'viewer');
    for (const invalid of [
      { robotId: 4 }, { resetSequence: room.arenaEpoch + 1 }, { mapId: 1 }, { roomId: 'old' },
      { muzzleSpeed: -1 }, { graphics: [{ ...graphic, layer: 10 }] }, { graphics: Array(513).fill(graphic) },
    ]) pilot.mp.sendEnvelope({ sightState: { ...message, ...invalid } }, 'host');
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(received).toEqual([]);
    expect(host.sight()).toEqual([]);
    pilot.mp.sendEnvelope({ sightState: message }, 'host');
    await vi.waitFor(() => expect(viewer.sight()).toEqual([graphic]));
    expect(host.sight()).toEqual([graphic]);
    expect(received).toHaveLength(1);
    expect(received[0].joinSeq).toBe(room.members.find((m) => m.peerId === 'pilot')!.joinSeq);
    expect(received[0].joinSeq).not.toBe(999);
    advance(2100);
    viewer.pump();
    host.pump();
    expect(viewer.sight()).toEqual([]);
    expect(host.sight()).toEqual([]);
  });

  it('refreshes the viewer immediately after an authority transfer', async () => {
    const { host, pilot, peer } = await setup();
    const viewer = await peer('viewer', 0);
    viewer.session.setObservedRobotId(103);
    pilot.session.setMcuCustomUiGraphics([graphic]);
    pilot.pump();
    await vi.waitFor(() => expect(viewer.sight()).toEqual([graphic]));
    expect(host.mp.transferHost('pilot')).toBe(true);
    await vi.waitFor(() => expect(pilot.mp.getSnapshot().isHost).toBe(true));
    pilot.pump();
    await vi.waitFor(() => expect(viewer.sight()).toEqual([graphic]));
  });
});
