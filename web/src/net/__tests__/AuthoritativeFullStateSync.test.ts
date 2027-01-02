// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage, createDefaultMatchFormations, get3v3FormationSlotPose, getFormationSlotPose,
  type ArenaId, type DataChannelIndex, type MatchStartingFormations, type RoomDirectoryEntry,
} from '@/contracts';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { vec3, yawFromQuat } from '@/sim/math3d';
import { useAppStore } from '@/store';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import {
  APP_VERSION, AmmoType, FieldDevice, FieldOperation, HitTargetType, PlayerActionType, RoomCommandKind,
  decodeEnvelope, encodeEnvelope, type MatchTickMsg, type NetEnvelopePayload,
} from '../ProtoCodec';
import { HOST_LOST_MS } from '../netConstants';
import { arenaIdToWireMapId, wireMapIdToArenaId } from '../sync/ArenaMapCodec';
import { RoomMembership } from '../multiplayer/RoomMembership';
import { flushBus } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function openRoom(names: string[]) {
  const room = await recoveryRoom(names);
  cleanup.push(room.dispose);
  return room;
}

async function attach(mp: UnifiedMultiplayerManager, robotId: number, nowFn: () => number) {
  const session = new WebLocalSession({
    enableWasmWorker: false, allowKinematicFallback: true, reportPhysicsErrorsToStore: false,
    initialArenaId: 'rmuc2027_7v7', initialRobotId: robotId, initialCameraMode: 1,
  });
  cleanup.push(() => session.dispose());
  const enter = (arena: ArenaId, seat = robotId) =>
    session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', seat, seat ? 1 : 3, { minResetSequence: mp.getArenaEpoch() });
  await enter('rmuc2027_7v7');
  const bridge = new MultiplayerSessionBridge(mp, session, { enableFallbackTimer: false, nowFn });
  cleanup.push(() => bridge.stop());
  bridge.start();
  return { session, bridge, enter };
}

async function battle(formations?: MatchStartingFormations) {
  const room = await openRoom([]);
  const host = room.host;
  expect(host.selectSeat(3, 0).ok).toBe(true);
  if (formations) expect(host.updateStartingFormations(formations)).toBe(true);
  const guest = await room.client('pilot');
  const red = await attach(host, 3, () => room.advance(0));
  const blue = await attach(guest, 103, () => room.advance(0));
  await guest.joinRoomByCode(room.code);
  expect(guest.selectSeat(103, 0).ok).toBe(true);
  await flushBus();
  return { ...room, guest, red, blue };
}

describe('Authoritative room state', () => {
  it('only accepts seated self edits before a match and sends a righting command to the driving peer', async () => {
    const { host, guest, red, blue, advance } = await battle();
    red.bridge.pumpNow(advance(0), true);
    await flushBus();
    const upright = vi.spyOn(blue.session.getPhysicsBridge(), 'uprightRobot');
    expect(guest.sendRefereeCommandIntent('set_hp', 3, 20)).toBe(false);
    expect(guest.sendRefereeCommandIntent('red-card', 103)).toBe(false);
    expect(guest.sendRefereeCommandIntent('set_power_limit', 103, 65535)).toBe(true);
    expect(guest.sendRefereeCommandIntent('upright-robot', 103)).toBe(true);
    await flushBus();
    expect(upright).toHaveBeenCalledExactlyOnceWith(103);
    const robot = (side: typeof red) => side.session.getLatestMatchSnapshot().robots.find(r => r.robotId === 103)!;
    for (const side of [red, blue]) {
      expect(robot(side)).toMatchObject({ chassisPowerLimitWatts: 65535, hasCustomPerformanceOverride: true });
    }
    expect(guest.sendRefereeCommandIntent('set-level', 103, 1)).toBe(true);
    await flushBus();
    expect(robot(red)).toMatchObject({ chassisPowerLimitWatts: 45, hasCustomPerformanceOverride: false });
    red.session.applyRefereeCommand('start-running');
    red.bridge.pumpNow(advance(100), true);
    await flushBus();
    expect(guest.sendRefereeCommandIntent('set_power_limit', 103, 65535)).toBe(false);
    expect(guest.sendEnvelope({ refereeCmd: { action: 104, targetId: 103, value: 65535 } }, host.getSelfPeerId())).toBe(true);
    await flushBus();
    expect(robot(red).chassisPowerLimitWatts).toBe(45);
  });

  it('fences old frames on every channel during concurrent map changes and requests a newer RoomMeta', async () => {
    const maps = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'] as const;
    maps.forEach((arena, index) => {
      expect(arenaIdToWireMapId(arena)).toBe(index);
      expect(wireMapIdToArenaId(index)).toBe(arena);
    });
    const { host, guests: [admin, guest], bus, advance } = await openRoom(['admin', 'guest']);
    const { session, enter } = await attach(guest, 4, () => advance(0));
    const from = host.getSelfPeerId(), to = guest.getSelfPeerId();
    const inject = (ch: DataChannelIndex, payload: NetEnvelopePayload) => bus.inject(from, to, ch, encodeEnvelope(payload));
    expect(host.setMemberAdmin(admin.getSelfPeerId(), true)).toBe(true);
    expect(guest.selectSeat(4, 0).ok).toBe(true);
    await flushBus();

    const oldBase = { team: 1, device: FieldDevice.BASE, operation: FieldOperation.EDIT, revision: 3, baseHp: 4400 };
    host.publishAuthoritativePropOverride(oldBase);
    await flushBus();
    expect(host.getSnapshot().propStates).toEqual([oldBase]);
    const previous = host.getAuthorityFence();
    const control = bus.sentWire.filter(p => p.ch === 3 && p.from === from && p.to === to)
      .map(p => decodeEnvelope(p.bytes));
    const oldWelcome = control.find(p => p.welcome)!.welcome!;
    const oldMeta = control.filter(p => p.roomMeta).at(-1)!.roomMeta!;
    expect(oldMeta.mapId).toBe('rmuc2027_7v7');
    expect(oldMeta.revision).toBe(previous.metaRevision);

    expect(host.updateArena('rmul2027_3v3')).toBe(true);
    // These edits were made on the previous arena, before the admin heard back.
    admin.applyLobbyRules({ showEnemyInfo: false });
    await flushBus();
    const fence = host.getAuthorityFence();
    expect(fence.metaRevision).toBeGreaterThan(previous.metaRevision);
    expect(fence.arenaEpoch).toBe(previous.arenaEpoch + 1);
    for (const mp of [host, admin, guest]) {
      const snap = mp.getSnapshot();
      expect(snap.arenaId).toBe('rmul2027_3v3');
      expect(snap.rules).toMatchObject({ minimapVisibility: 2, showEnemyInfo: true });
      expect(snap.propStates).toEqual([]);
      expect(snap.members.find(m => m.uid === to)).toMatchObject({ role: 1, robotId: 0 });
    }
    await enter('rmul2027_3v3', 0);
    const received: MatchTickMsg[] = [];
    guest.onMatchTick(tick => received.push(tick));
    const staleTick = {
      stage: MatchStage.InProgress, sequence: 999, resetSequence: previous.arenaEpoch,
      metaRevision: previous.metaRevision, format: 0, redScore: 77,
    };
    session.getBallisticsEngine().clear();
    inject(3, { propOverride: { state: oldBase, arenaEpoch: previous.arenaEpoch } });
    inject(3, { welcome: { ...oldWelcome, matchTick: staleTick, props: [oldBase] } });
    inject(3, { roomMeta: oldMeta });
    inject(1, { matchTick: staleTick });
    inject(0, { worldFrame: host.remoteSync.buildWorldFrame({
      serverTimeUs: advance(0) * 1000, mapId: 0,
      robots: [{ robotId: 4, profileId: 'wheel_leg', position: { x: 1, y: 1, z: 0.2 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
    }) });
    inject(1, { restingShots: {
      contacts: [{ shooterId: 3, shotId: 123, position: { x: 1, y: 1, z: 0.01 }, firedAtMs: advance(0) }],
      resetSequence: previous.arenaEpoch, mapId: 0,
    } });
    inject(2, { fireShot: {
      shotId: 444, shooterId: 4, muzzlePos: { x: 1, y: 1, z: 0.5 },
      muzzleVel: { x: 20, y: 0, z: 0 }, ammoType: AmmoType.AMMO_17MM,
    } });
    inject(2, { hitReport: {
      shotId: 444, attackerId: 4, victimId: 103, targetType: HitTargetType.HIT_TARGET_ARMOR,
      armorId: 0, impactSpeed: 22, ammoType: AmmoType.AMMO_17MM,
    } });
    await flushBus();
    expect(guest.getSnapshot().arenaId).toBe('rmul2027_3v3');
    expect(guest.getSnapshot().propStates).toEqual([]);
    expect(received).toHaveLength(0);
    expect(guest.remoteSync.getLatestRobotPose(4)).toBeNull();
    expect(session.getBallisticsEngine().activeProjectiles).toHaveLength(0);

    expect(admin.updateArena('rmuc2027_7v7')).toBe(true);
    expect(admin.getSnapshot().arenaId).toBe('rmul2027_3v3');
    await flushBus();
    const next = host.getAuthorityFence();
    expect(next.arenaEpoch).toBe(fence.arenaEpoch + 1);
    for (const mp of [host, admin, guest]) {
      expect(mp.getSnapshot().arenaId).toBe('rmuc2027_7v7');
      expect(mp.getAuthorityFence()).toEqual(next);
    }
    const offset = bus.sentWire.length;
    inject(1, { matchTick: {
      stage: MatchStage.InProgress, sequence: 500, resetSequence: next.arenaEpoch, metaRevision: next.metaRevision + 5, format: 0,
    } });
    await flushBus();
    const sync = bus.sentWire.slice(offset);
    expect(sync.some(p => p.ch === 3 && p.from === to && p.to === from &&
      decodeEnvelope(p.bytes).roomCommand?.kind === RoomCommandKind.REQUEST_STATE)).toBe(true);
    expect(sync.some(p => p.ch === 3 && p.from === from && p.to === to &&
      decodeEnvelope(p.bytes).welcome?.roomMeta?.revision === next.metaRevision)).toBe(true);
    expect(guest.getAuthorityFence()).toEqual(next);
  });

  it('preserves the reset sequence through a map switch and accepts the next live match tick', async () => {
    const { host, red, blue, advance } = await battle();
    for (let i = 0; i < 3; i++) red.session.applyRefereeCommand('reset');
    expect(red.session.getLatestMatchSnapshot().resetSequence).toBe(3);
    red.bridge.pumpNow(advance(0), true);
    await flushBus();
    expect(blue.session.getLatestMatchSnapshot().resetSequence).toBe(3);
    expect(host.updateArena('rmul2027_3v3')).toBe(true);
    await flushBus();
    await red.enter('rmul2027_3v3');
    await blue.enter('rmul2027_3v3');
    expect(red.session.getLatestMatchSnapshot().resetSequence).toBe(4);
    expect(host.getArenaEpoch()).toBe(4);
    red.session.applyRefereeCommand('start-running');
    red.session.applyRefereeCommand('add-gold', 1, 350);
    red.bridge.pumpNow(advance(200), true);
    await flushBus();
    expect(blue.session.getLatestMatchSnapshot()).toMatchObject({
      resetSequence: 4, stage: MatchStage.InProgress, redGold: red.session.getLatestMatchSnapshot().redGold,
    });
  });

  it('keeps shared settings, judge state, props, player actions and formations through a mid-match takeover', async () => {
    const { host, guest: admin, red, blue, client, code, advance } = await battle();
    expect(host.setMemberAdmin(admin.getSelfPeerId(), true)).toBe(true);
    await flushBus();
    admin.applyLobbyRules({ showEnemyInfo: false, minimapVisibility: 0 });
    expect(admin.getSnapshot().rules.showEnemyInfo).toBe(true);
    await flushBus();
    for (const mp of [host, admin]) {
      expect(mp.getSnapshot().rules).toMatchObject({ showEnemyInfo: false, minimapVisibility: 0 });
    }
    const formations = {
      red: { frontLeft: 3, frontRight: 7, rearLeft: 4, rearRight: 1 },
      blue: { frontLeft: 103, frontRight: 107, rearLeft: 104, rearRight: 101 },
    };
    expect(admin.updateStartingFormations(formations)).toBe(true);
    await flushBus();
    expect(red.session.getStartingFormations()).toEqual(formations);
    expect(blue.session.getStartingFormations()).toEqual(formations);
    expect(admin.sendRefereeCommandIntent('start-running')).toBe(true);
    expect(admin.sendRefereeCommandIntent('set-red-base-hp', undefined, 7777)).toBe(true);
    expect(admin.sendRefereeCommandIntent('set-red-score', undefined, 2)).toBe(true);
    expect(admin.sendRefereeCommandIntent('set-red-control', undefined, 4_500_000_000)).toBe(true);
    await flushBus();
    const match = { stage: MatchStage.InProgress, redBaseHp: 7777, redScore: 2, redControl: 4_500_000_000 };
    for (const { session } of [red, blue]) expect(session.getLatestMatchSnapshot()).toMatchObject(match);
    expect(blue.session.getRefereeEngine().currentStage).toBe(MatchStage.InProgress);
    expect(blue.session.getRefereeEngine().getSnapshot().redBaseHp).toBe(7777);
    const before = red.session.getLatestMatchSnapshot().blueGold;
    expect(admin.sendPlayerActionIntent({
      reqId: 1, robotId: 103, action: PlayerActionType.REMOTE_AMMO, amount: 100,
    })).toBe(true);
    await flushBus();
    expect(red.session.getLatestMatchSnapshot().blueGold).toBeLessThan(before);
    expect(blue.session.getLatestMatchSnapshot().blueGold).toBe(red.session.getLatestMatchSnapshot().blueGold);
    expect(admin.sendPropOverrideIntent({
      team: 0, device: FieldDevice.BASE, operation: FieldOperation.EDIT, revision: 1, baseOpening: 0.75, baseOffsetMm: 120,
    })).toBe(true);
    await flushBus();
    for (const { session } of [red, blue]) {
      expect(session.getArenaPropUiSnapshot().base[0].opening).toBeCloseTo(0.75, 2);
      expect(session.getArenaPropUiSnapshot().base[0].offsetMm).toBeCloseTo(120, 1);
    }
    const witness = await client('observer');
    await witness.joinRoomByCode(code);
    red.session.stepFrame(0.5);
    red.bridge.pumpNow(advance(500), true);
    await flushBus();
    const remaining = blue.session.getLatestMatchSnapshot().phaseRemainingSeconds;
    expect(remaining).toBeLessThan(420);
    red.bridge.stop();
    await host.dispose();
    await flushBus();
    expect(admin.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    expect(witness.getSnapshot().hostUid).toBe(admin.getSelfPeerId());
    expect(witness.getAcceptedMatchTick()).toMatchObject({
      stage: match.stage, redBaseHp: match.redBaseHp, redScore: match.redScore, red: { control: match.redControl },
    });
    expect(blue.session.getLatestMatchSnapshot()).toMatchObject(match);
    expect(blue.session.getLatestMatchSnapshot().phaseRemainingSeconds).toBeCloseTo(remaining, 1);
    expect(blue.session.getArenaPropUiSnapshot().base[0].opening).toBeCloseTo(0.75, 2);
    expect(blue.session.getStartingFormations()).toEqual(formations);
  });

  it('syncs the deputy’s new arena before automatically returning authority to the recovered owner', async () => {
    const { host, guests: [deputy, observer], bus, step } = await openRoom(['deputy', 'observer']);
    const uid = host.getSelfPeerId();
    bus.silence(uid, true);
    // An isolated owner can still edit settings during the initial grace period.
    // Those local revisions must never outrank the deputy's newer epoch.
    for (let i = 0; i < 6; ++i) host.applyLobbyRules({ showEnemyInfo: i % 2 === 1 });
    step(HOST_LOST_MS - 1, deputy);
    expect(deputy.getSnapshot().isHost).toBe(false);
    expect(deputy.isMutationFrozen()).toBe(false);
    step(1, deputy);
    await flushBus();
    expect(deputy.getSnapshot()).toMatchObject({ isHost: true, epoch: 2, ownerUid: uid });
    expect(deputy.updateArena('rmul2027_3v3')).toBe(true);
    await flushBus();
    expect(host.getSnapshot().metaRevision).toBeGreaterThan(deputy.getSnapshot().metaRevision);
    bus.silence(uid, false);
    bus.announce();
    await flushBus();
    for (const mp of [host, deputy, observer]) {
      expect(mp.getSnapshot()).toMatchObject({
        epoch: 2, hostUid: deputy.getSelfPeerId(), ownerUid: uid, isHost: mp === deputy, arenaId: 'rmul2027_3v3',
        rules: { showEnemyInfo: true },
      });
    }
    expect(host.updateArena('rmuc2027_7v7')).toBe(false);
    step(16, host);
    await flushBus();
    for (const mp of [host, deputy, observer]) {
      expect(mp.getSnapshot()).toMatchObject({
        epoch: 3, hostUid: uid, ownerUid: uid, isHost: mp === host, arenaId: 'rmul2027_3v3',
      });
    }
  });

  it('publishes only public rooms, refreshes late scanners and withdraws on closing admission', async () => {
    const { host, client, code } = await openRoom([]);
    const guest = await client('scanner');
    await guest.startLobbyDiscovery();
    await flushBus();
    expect(guest.getSnapshot().directory).toEqual([]);
    host.setRoomAccess({ publicVisible: true });
    await flushBus();
    const entry = {
      roomCode: code, roomName: host.getSnapshot().roomName, memberCount: 1,
      hasPassword: false, format: '7V7', protocolVersion: APP_VERSION,
    };
    expect(guest.getSnapshot().directory).toEqual([entry]);
    const late = await client('late');
    await late.startLobbyDiscovery();
    await late.refreshDiscovery();
    await flushBus();
    expect(late.getSnapshot().directory).toEqual([entry]);
    await guest.joinDirectoryRoom(entry);
    await flushBus();
    expect(late.getSnapshot().directory).toEqual([{ ...entry, memberCount: 2 }]);
    host.setRoomAccess({ allowJoin: false });
    await flushBus();
    expect(host.getSnapshot().publicVisible).toBe(false);
    expect(late.getSnapshot().directory).toEqual([]);
    expect(guest.getSnapshot().members).toHaveLength(2);
  });

  it('gives a nonmember no host controls and only applies an admin map choice when the host confirms it', async () => {
    useAppStore.getState().resetStore();
    const { host, guests: [admin], client, code } = await openRoom(['admin']);
    const outsider = await client('unmatched');
    expect(host.setMemberAdmin(admin.getSelfPeerId(), true)).toBe(true);
    await flushBus();
    const { hostUid, ownerUid, roomName, members } = host.getSnapshot();
    const currentRoom: RoomDirectoryEntry = {
      roomCode: code, roomName, format: '7V7', memberCount: 2, hasPassword: false, protocolVersion: APP_VERSION,
    };
    useAppStore.setState({
      currentRoom, hostUid, ownerUid, identity: outsider.getActiveIdentity(), roomMembers: members, arenaId: 'rmuc2027_7v7',
    });
    const mount = document.createElement('div');
    document.body.appendChild(mount);
    const root = createRoot(mount);
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    const render = (multiplayer: UnifiedMultiplayerManager) => root.render(React.createElement(HudRoomPanel, {
      inline: true, defaultExpanded: true, defaultTab: 'settings', session, multiplayer,
    }));
    try {
      act(() => render(outsider));
      const popover = document.body.querySelector('[data-room-popover]')!;
      expect(popover.querySelector('[data-fairness-readonly-banner]')).not.toBeNull();
      const switches = popover.querySelectorAll<HTMLButtonElement>('[data-room-fairness-section] button[role="switch"]');
      expect(switches.length).toBeGreaterThan(0);
      expect(Array.from(switches).every(sw => sw.disabled)).toBe(true);
      act(() => {
        useAppStore.getState().setIdentity(admin.getActiveIdentity());
        render(admin);
      });
      const button = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-room-popover] button[role="tab"]'))
        .find(b => b.textContent?.trim() === '3V3')!;
      act(() => button.click());
      expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
      expect(useAppStore.getState().currentRoom?.format).toBe('7V7');
      await act(async () => { await flushBus(); });
      expect(host.getSnapshot().arenaId).toBe('rmul2027_3v3');
      expect(admin.getSnapshot().arenaId).toBe('rmul2027_3v3');
    } finally {
      act(() => root.unmount());
      mount.remove();
      session.dispose();
      useAppStore.getState().resetStore();
    }
  });

  it('rejects previous authority, room revisions and reset sequences independently', async () => {
    const { host, guests: [guest], bus } = await openRoom(['pilot']);
    const uid = guest.getSelfPeerId();
    const roster = new RoomMembership();
    const state = { ...guest.getSnapshot(), epoch: 2, metaRevision: 3, arenaEpoch: 2 };
    const meta = roster.meta(state, 0);
    const accept = (epoch: number, revision: number, arenaEpoch = 2) =>
      roster.apply(state, { ...meta, epoch, revision, arenaEpoch }, uid);
    expect(accept(1, 99)).toBeNull();
    expect(accept(2, 2)).toBeNull();
    expect(accept(2, 3)).toMatchObject({ metaRevision: 3 });
    expect(accept(2, 4)).toMatchObject({ metaRevision: 4 });
    expect(accept(2, 4, 1)).toBeNull();
    expect(accept(3, 1)).toMatchObject({ epoch: 3, metaRevision: 1 });

    guest.syncArenaEpoch(2);
    const { metaRevision } = guest.getSnapshot();
    const received: number[] = [];
    guest.onMatchTick(t => received.push(t.sequence!));
    const send = (sequence: number, revision: number, resetSequence: number) =>
      bus.inject(host.getSelfPeerId(), uid, 1, encodeEnvelope({ matchTick: { sequence, metaRevision: revision, resetSequence } }));
    expect(metaRevision).toBeGreaterThan(1);
    send(100, metaRevision - 1, 2);
    send(101, metaRevision, 1);
    send(102, metaRevision + 1, 2);
    send(10, metaRevision, 2);
    send(10, metaRevision, 2);
    send(9, metaRevision, 2);
    expect(received).toEqual([10]);
  });

  it('resets both local and remote robots onto custom 7V7 and 3V3 slots without stale motion', async () => {
    const custom7v7 = {
      red: { frontLeft: 4, frontRight: 7, rearLeft: 3, rearRight: 1 },
      blue: { frontLeft: 104, frontRight: 107, rearLeft: 101, rearRight: 103 },
    };
    const { host, red, blue, advance } = await battle(custom7v7);
    const move = (session: WebLocalSession, id: number, x: number) => {
      const world = session.getPhysicsBridge().getFallbackWorld();
      const { position, orientation } = world.getRobotState(id)!;
      world.setRobotPoseDirect(id, vec3(x, x, position.z), orientation);
    };
    const midfield = async (x: number) => {
      red.session.applyRefereeCommand('start-running');
      red.bridge.pumpNow(advance(100), true);
      await flushBus();
      move(red.session, 3, x);
      move(blue.session, 103, -x);
      blue.bridge.pumpNow(advance(100), true);
      await flushBus();
      red.bridge.pumpNow(advance(50), true);
      await flushBus();
    };
    const reset = async () => {
      red.session.applyRefereeCommand('reset_match');
      await flushBus();
      for (let i = 0; i < 2; ++i) {
        advance(16);
        red.session.stepFrame(0.016);
        blue.session.stepFrame(0.016);
        await flushBus();
      }
    };
    const check = (session: WebLocalSession, robotId: number, slot: { position: { x: number; y: number } }, yaw?: number) => {
      const robot = session.getPhysicsBridge().getRobotState(robotId)!;
      expect(robot.position.x).toBeCloseTo(slot.position.x, 2);
      expect(robot.position.y).toBeCloseTo(slot.position.y, 2);
      if (yaw !== undefined) expect(yawFromQuat(robot.orientation)).toBeCloseTo(yaw, 3);
    };

    await midfield(0.5);
    red.session.stepFrame(0.016);
    blue.session.stepFrame(0.016);
    expect(red.session.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(-0.5, 1);
    await reset();
    for (const { session } of [red, blue]) {
      expect(session.getStartingFormations()).toEqual(custom7v7);
      check(session, 3, getFormationSlotPose('rmuc2027_7v7', 'red', 'rearLeft'));
      check(session, 103, getFormationSlotPose('rmuc2027_7v7', 'blue', 'rearRight'));
    }
    expect(host.updateArena('rmul2027_3v3')).toBe(true);
    await flushBus();
    await red.enter('rmul2027_3v3');
    await blue.enter('rmul2027_3v3');
    const custom3v3 = {
      ...createDefaultMatchFormations(),
      red3v3: { left: 1, center: 7, right: 3 },
      blue3v3: { left: 103, center: 101, right: 107 },
    };
    expect(host.updateStartingFormations(custom3v3)).toBe(true);
    await flushBus();
    expect(red.session.getTeam3v3Formation('red')).toEqual(custom3v3.red3v3);
    expect(blue.session.getTeam3v3Formation('blue')).toEqual(custom3v3.blue3v3);
    await midfield(0);
    await reset();
    check(red.session, 3, get3v3FormationSlotPose('red', 'right'), Math.PI / 2);
    check(blue.session, 103, get3v3FormationSlotPose('blue', 'left'), -Math.PI / 2);
  });
});
