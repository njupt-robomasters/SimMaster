import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  assign3v3FormationSlotWithSwap,
  assignFormationSlotWithSwap,
  createDefaultMatchFormations,
  createDefaultTeam3v3Formation,
  createDefaultTeamFormation,
  DEFAULT_BLUE_3V3_FORMATION,
  DEFAULT_BLUE_FORMATION,
  DEFAULT_RED_3V3_FORMATION,
  DEFAULT_RED_FORMATION,
  FORMATION_3V3_SLOT_KEYS,
  FORMATION_SLOT_KEYS,
  get1v1SpawnPose,
  get3v3FormationSlotPose,
  getArenaFormationMode,
  getFormationSlotPose,
  normalizeTeam3v3Formation,
  normalizeTeamFormation,
  resolveRobotFormationPose,
  type ArenaId,
} from '@/contracts';
import {
  MATCH_STAGE,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeEngine2027,
  vec3,
  WebLocalSession,
  yawFromQuat,
} from '../index';
import type { WorkerLoadSceneRequest, WorkerResetPoseRequest } from '../physics/MujocoDirectCore';
import {
  HudRoomPanel,
  resolveFormationPermissions,
  RoomFormationSection,
} from '@/ui/arena/HudRoomPanel';

class MockPoseWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  readonly posted: unknown[] = [];

  postMessage(msg: unknown): void {
    this.posted.push(msg);
  }
  terminate(): void {
    // no-op
  }
  emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function makeMockPhysicsFetch(): typeof fetch {
  return (async () =>
    new Response('<mujoco><worldbody></worldbody></mujoco>', { status: 200 })) as unknown as typeof fetch;
}

describe('StartingFormation — Official 7V7 2x2, 3V3 1x3 Row, 1V1 Empty & LAB Geometry', () => {
  it('defines official default 4-slot formation (左前=7, 左后=1, 右前=3, 右后=4 for Red & 107/101/103/104 for Blue)', () => {
    expect(DEFAULT_RED_FORMATION).toEqual({
      frontLeft: 7,
      rearLeft: 1,
      frontRight: 3,
      rearRight: 4,
    });
    expect(DEFAULT_BLUE_FORMATION).toEqual({
      frontLeft: 107,
      rearLeft: 101,
      frontRight: 103,
      rearRight: 104,
    });
    expect(createDefaultTeamFormation('red')).toEqual(DEFAULT_RED_FORMATION);
    expect(createDefaultTeamFormation('blue')).toEqual(DEFAULT_BLUE_FORMATION);
  });

  it('defines official 3V3 1x3 default formation (左=7号哨兵, 中=3号步兵, 右=1号重装) and arena formation modes', () => {
    expect(DEFAULT_RED_3V3_FORMATION).toEqual({ left: 7, center: 3, right: 1 });
    expect(DEFAULT_BLUE_3V3_FORMATION).toEqual({ left: 107, center: 103, right: 101 });
    expect(createDefaultTeam3v3Formation('red')).toEqual(DEFAULT_RED_3V3_FORMATION);
    expect(createDefaultTeam3v3Formation('blue')).toEqual(DEFAULT_BLUE_3V3_FORMATION);

    expect(getArenaFormationMode('rmuc2027_7v7')).toBe('grid-2x2');
    expect(getArenaFormationMode('lab_flat')).toBe('grid-2x2');
    expect(getArenaFormationMode('rmul2027_3v3')).toBe('row-3v3');
    expect(getArenaFormationMode('rmul2027_1v1')).toBe('none');
  });

  it('maps 7V7 & lab_flat 2x2 slots deterministically with official Start/Base Zone containment, plinth clearance & inter-robot spacing', () => {
    // 7V7 exact native IdealRobotController.cs coordinates inside Red/Blue Base Zone
    expect(getFormationSlotPose('rmuc2027_7v7', 'red', 'frontLeft')).toMatchObject({
      position: { x: 10.34, y: -0.52, z: 0 },
      yawRad: Math.PI,
    });
    expect(getFormationSlotPose('rmuc2027_7v7', 'red', 'frontRight')).toMatchObject({
      position: { x: 10.34, y: 0.52, z: 0 },
      yawRad: Math.PI,
    });
    expect(getFormationSlotPose('rmuc2027_7v7', 'red', 'rearLeft')).toMatchObject({
      position: { x: 11.92, y: -1.31, z: 0 },
      yawRad: Math.PI,
    });
    expect(getFormationSlotPose('rmuc2027_7v7', 'red', 'rearRight')).toMatchObject({
      position: { x: 11.92, y: 1.31, z: 0 },
      yawRad: Math.PI,
    });

    const ref7v7 = new RefereeEngine2027('rmuc2027_7v7');
    const redPoses = FORMATION_SLOT_KEYS.map((slot) => getFormationSlotPose('rmuc2027_7v7', 'red', slot));
    const bluePoses = FORMATION_SLOT_KEYS.map((slot) => getFormationSlotPose('rmuc2027_7v7', 'blue', slot));

    // Verify pairwise spacing >= 0.78m (> max robot diameter 0.646m) and outside Base plinth [10.73..12.35] x [-0.95..0.95]
    for (let i = 0; i < redPoses.length; i++) {
      const p = redPoses[i].position;
      const inPlinth = p.x >= 10.73 - 0.33 && p.x <= 12.35 + 0.33 && Math.abs(p.y) <= 0.95 + 0.33;
      expect(inPlinth).toBe(false);
      for (let j = i + 1; j < redPoses.length; j++) {
        const q = redPoses[j].position;
        expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThanOrEqual(0.78);
      }
    }

    // Verify ALL 8 7V7 formation slots trigger official Base Zone defense buff inside RefereeEngine2027
    ref7v7.updateField(
      new Map([
        [7, redPoses[0].position],
        [3, redPoses[1].position],
        [1, redPoses[2].position],
        [4, redPoses[3].position],
        [107, bluePoses[0].position],
        [103, bluePoses[1].position],
        [101, bluePoses[2].position],
        [104, bluePoses[3].position],
      ]),
    );
    const snap7v7 = ref7v7.getSnapshot();
    for (const rid of [1, 3, 4, 7, 101, 103, 104, 107]) {
      const r = snap7v7.robots.find((item) => item.robotId === rid)!;
      expect(r.buffs.some((b) => b.sourceCode === RefereeBuffSource.BaseTerritory)).toBe(true);
    }

    const arenas2x2: ArenaId[] = ['rmuc2027_7v7', 'lab_flat'];
    for (const arenaId of arenas2x2) {
      // Red stands on +X facing -X (yaw = PI): front has smaller X, left has smaller Y (-Y)
      const rFL = getFormationSlotPose(arenaId, 'red', 'frontLeft');
      const rFR = getFormationSlotPose(arenaId, 'red', 'frontRight');
      const rRL = getFormationSlotPose(arenaId, 'red', 'rearLeft');
      const rRR = getFormationSlotPose(arenaId, 'red', 'rearRight');

      expect(rFL.yawRad).toBeCloseTo(Math.PI, 6);
      expect(rFL.position.x).toBeLessThan(rRL.position.x);
      expect(rFR.position.x).toBeLessThan(rRR.position.x);
      expect(rFL.position.y).toBeLessThan(rFR.position.y);
      expect(rRL.position.y).toBeLessThan(rRR.position.y);

      // Blue stands on -X facing +X (yaw = 0): exact 180-deg rotational symmetry (-x, -y)
      const bFL = getFormationSlotPose(arenaId, 'blue', 'frontLeft');
      const bFR = getFormationSlotPose(arenaId, 'blue', 'frontRight');
      const bRL = getFormationSlotPose(arenaId, 'blue', 'rearLeft');
      const bRR = getFormationSlotPose(arenaId, 'blue', 'rearRight');

      expect(bFL.yawRad).toBe(0);
      expect(bFL.position.x).toBeCloseTo(-rFL.position.x, 6);
      expect(bFL.position.y).toBeCloseTo(-rFL.position.y, 6);
      expect(bFL.position.x).toBeGreaterThan(bRL.position.x);
      expect(bFR.position.x).toBeGreaterThan(bRR.position.x);
      expect(bFL.position.y).toBeGreaterThan(bFR.position.y);
      expect(bRL.position.y).toBeGreaterThan(bRR.position.y);
    }
  });

  it('maps 3V3 1x3 slots along the start-zone long edge (Y=∓1.50m) facing the arena short edge (+Y Red / -Y Blue) strictly inside official Start Zone', () => {
    const rLeft = get3v3FormationSlotPose('red', 'left');
    const rCenter = get3v3FormationSlotPose('red', 'center');
    const rRight = get3v3FormationSlotPose('red', 'right');

    // Red faces +Y (yaw = +PI/2): right-handed Z-up Right = forward × up = +X, Left = -X
    expect(rLeft).toMatchObject({ position: { x: 3.97, y: -1.5, z: 0 }, yawRad: Math.PI / 2 });
    expect(rCenter).toMatchObject({ position: { x: 4.75, y: -1.5, z: 0 }, yawRad: Math.PI / 2 });
    expect(rRight).toMatchObject({ position: { x: 5.53, y: -1.5, z: 0 }, yawRad: Math.PI / 2 });
    expect(rLeft.position.x).toBeLessThan(rCenter.position.x);
    expect(rCenter.position.x).toBeLessThan(rRight.position.x);

    // Safe clearance from highland edge (X=3.50) and east wall (X=5.96) + >=0.78m inter-robot spacing
    expect(rLeft.position.x - 3.5).toBeGreaterThanOrEqual(0.429);
    expect(5.96 - rRight.position.x).toBeGreaterThanOrEqual(0.429);
    expect(rCenter.position.x - rLeft.position.x).toBeCloseTo(0.78, 4);
    expect(rRight.position.x - rCenter.position.x).toBeCloseTo(0.78, 4);

    // Blue faces -Y (yaw = -PI/2): exact 180-deg rotational symmetry (-x, -y); Right = -X, Left = +X
    const bLeft = get3v3FormationSlotPose('blue', 'left');
    const bCenter = get3v3FormationSlotPose('blue', 'center');
    const bRight = get3v3FormationSlotPose('blue', 'right');
    expect(bLeft.yawRad).toBeCloseTo(-Math.PI / 2, 6);
    expect(bCenter.yawRad).toBeCloseTo(-Math.PI / 2, 6);
    expect(bRight.yawRad).toBeCloseTo(-Math.PI / 2, 6);
    expect(bLeft.position.x).toBeCloseTo(-rLeft.position.x, 6);
    expect(bLeft.position.y).toBeCloseTo(-rLeft.position.y, 6);
    expect(bLeft.position.x).toBeGreaterThan(bCenter.position.x);
    expect(bCenter.position.x).toBeGreaterThan(bRight.position.x);

    // Default robot assignments: 左=7号哨兵, 中=3号步兵, 右=1号重装 (Blue: 107/103/101)
    const defaults = createDefaultMatchFormations();
    expect(resolveRobotFormationPose('rmul2027_3v3', 7, defaults)?.position).toEqual(rLeft.position);
    expect(resolveRobotFormationPose('rmul2027_3v3', 3, defaults)?.position).toEqual(rCenter.position);
    expect(resolveRobotFormationPose('rmul2027_3v3', 1, defaults)?.position).toEqual(rRight.position);
    expect(resolveRobotFormationPose('rmul2027_3v3', 107, defaults)?.position).toEqual(bLeft.position);
    expect(resolveRobotFormationPose('rmul2027_3v3', 103, defaults)?.position).toEqual(bCenter.position);
    expect(resolveRobotFormationPose('rmul2027_3v3', 101, defaults)?.position).toEqual(bRight.position);
    // 4号步兵 does NOT exist in 3V3
    expect(resolveRobotFormationPose('rmul2027_3v3', 4, defaults)).toBeNull();

    // Verify ALL 6 3V3 slots land strictly inside official Start Zone (RFID bit 47 -> rfidMask2 bit 15) & Supply Zone
    const ref3v3 = new RefereeEngine2027('rmul2027_3v3');
    ref3v3.updateField(
      new Map([
        [7, rLeft.position],
        [3, rCenter.position],
        [1, rRight.position],
        [107, bLeft.position],
        [103, bCenter.position],
        [101, bRight.position],
      ]),
    );
    const snap3v3 = ref3v3.getSnapshot();
    for (const rid of [7, 3, 1, 107, 103, 101]) {
      const r = snap3v3.robots.find((item) => item.robotId === rid)!;
      expect((r.rfidMask2 & (1 << 15)) !== 0, `robot ${rid} must be inside 3V3 Start Zone RFID bit 47`).toBe(true);
      expect(r.inSupplyZone, `robot ${rid} must be inside 3V3 Supply/Start Zone`).toBe(true);
    }
  });

  it('uses empty formation for 1V1 with official fixed corner spawns strictly inside 1V1 Start Zone', () => {
    const defaults = createDefaultMatchFormations();
    expect(resolveRobotFormationPose('rmul2027_1v1', 3, defaults)).toBeNull();
    expect(resolveRobotFormationPose('rmul2027_1v1', 103, defaults)).toBeNull();

    const red1v1 = get1v1SpawnPose('red');
    const blue1v1 = get1v1SpawnPose('blue');
    expect(red1v1).toEqual({ position: { x: 1.55, y: -1.55, z: 0 }, yawRad: Math.PI });
    expect(blue1v1).toEqual({ position: { x: -1.55, y: 1.55, z: 0 }, yawRad: 0 });

    const ref1v1 = new RefereeEngine2027('rmul2027_1v1');
    ref1v1.updateField(
      new Map([
        [3, red1v1.position],
        [103, blue1v1.position],
      ]),
    );
    const snap1v1 = ref1v1.getSnapshot();
    for (const rid of [3, 103]) {
      const r = snap1v1.robots.find((item) => item.robotId === rid)!;
      expect((r.rfidMask2 & (1 << 15)) !== 0, `robot ${rid} must be inside 1V1 Start Zone RFID bit 47`).toBe(true);
    }
  });

  it('swaps existing slot occupant automatically on duplicate assignment for both 2x2 and 3V3 formations and never produces duplicate robot IDs', () => {
    const red0 = createDefaultTeamFormation('red');
    // Assign Red 4 (currently rearRight) to frontLeft -> Red 7 automatically swaps into rearRight
    const red1 = assignFormationSlotWithSwap(red0, 'frontLeft', 4);
    expect(red1).toEqual({
      frontLeft: 4,
      rearLeft: 1,
      frontRight: 3,
      rearRight: 7,
    });
    expect(new Set(Object.values(red1)).size).toBe(4);

    // Assign Red 1 (currently rearLeft) to frontLeft -> Red 4 moves to rearLeft
    const red2 = assignFormationSlotWithSwap(red1, 'frontLeft', 1);
    expect(red2).toEqual({
      frontLeft: 1,
      rearLeft: 4,
      frontRight: 3,
      rearRight: 7,
    });
    expect(new Set(Object.values(red2)).size).toBe(4);

    // Blue team swap works identically and ignores wrong-team IDs
    const blue0 = createDefaultTeamFormation('blue');
    const blue1 = assignFormationSlotWithSwap(blue0, 'frontRight', 101);
    expect(blue1).toEqual({
      frontLeft: 107,
      rearLeft: 103,
      frontRight: 101,
      rearRight: 104,
    });
    expect(assignFormationSlotWithSwap(blue1, 'frontLeft', 3)).toEqual(blue1);

    // Corrupt/duplicate payload normalization always recovers 4 unique valid team IDs
    const normalized = normalizeTeamFormation('red', {
      frontLeft: 4,
      rearLeft: 4,
      frontRight: 99,
      rearRight: 4,
    });
    expect(new Set(Object.values(normalized))).toEqual(new Set([1, 3, 4, 7]));

    // 3V3 swap: default { left: 7, center: 3, right: 1 } -> assign 1 to left swaps 7 into right
    const red3v3_0 = createDefaultTeam3v3Formation('red');
    const red3v3_1 = assign3v3FormationSlotWithSwap(red3v3_0, 'left', 1);
    expect(red3v3_1).toEqual({ left: 1, center: 3, right: 7 });
    expect(new Set(FORMATION_3V3_SLOT_KEYS.map((k) => red3v3_1[k])).size).toBe(3);
    // Rejects 4号步兵 and blue IDs in Red 3V3
    expect(assign3v3FormationSlotWithSwap(red3v3_1, 'center', 4)).toEqual(red3v3_1);
    expect(assign3v3FormationSlotWithSwap(red3v3_1, 'center', 103)).toEqual(red3v3_1);

    const normalized3v3 = normalizeTeam3v3Formation('blue', {
      left: 103,
      center: 103,
      right: 104,
    });
    expect(new Set(Object.values(normalized3v3))).toEqual(new Set([107, 103, 101]));
  });
});

describe('Default Offline Presence, Force Login, Reset & Formation Spawn in WebLocalSession', () => {
  it('starts ALL unpiloted robots OFFLINE and absent from RenderFrameState.robots in both Spectator and Player sessions', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });

    // 1. Entering as Spectator (robotId = 0): ALL robots offline & ZERO robots rendered or in physics
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 0);
    const specSnap = session.getLatestMatchSnapshot();
    expect(specSnap.robots.length).toBeGreaterThan(0);
    expect(specSnap.robots.every((r) => !r.isOnline)).toBe(true);
    expect(session.getLatestRenderFrame().robots).toHaveLength(0);
    expect(session.getPhysicsBridge().getAllRobotStates()).toHaveLength(0);

    // 2. Logging in as Red 3: ONLY Red 3 is online and rendered; every unpiloted robot stays offline & absent
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
    const snap = session.getLatestMatchSnapshot();
    const r3 = snap.robots.find((r) => r.robotId === 3)!;
    const unpiloted = snap.robots.filter((r) => r.robotId !== 3);

    expect(r3.isOnline).toBe(true);
    expect(unpiloted.length).toBeGreaterThan(0);
    expect(unpiloted.every((r) => !r.isOnline)).toBe(true);

    const renderedIds = session.getLatestRenderFrame().robots.map((r) => r.robotId);
    expect(renderedIds).toEqual([3]);

    // Verify Red 3 landed at its exact default frontRight formation slot (10.34, +0.52)
    const expectedPose = resolveRobotFormationPose(
      'rmuc2027_7v7',
      3,
      createDefaultMatchFormations(),
    )!;
    const renderR3 = session.getLatestRenderFrame().robots[0];
    expect(renderR3.position.x).toBeCloseTo(expectedPose.position.x, 3);
    expect(renderR3.position.y).toBeCloseTo(expectedPose.position.y, 3);
    expect(expectedPose.slot).toBe('frontRight');
    expect(expectedPose.position).toEqual({ x: 10.34, y: 0.52, z: 0 });

    session.dispose();
  });

  it.each([6, 106])('keeps the aerial slot %i offline through seat and referee commands', async (id) => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false, initialRobotId: id });
    try {
      expect(session.isSpectatorMode()).toBe(true);
      await session.startArena('lab_flat', 'default_studio', 'wheel_leg', id);
      expect(session.getLocalRobotId()).toBe(0);
      await session.setLocalPlayerSeat(3);
      await session.setLocalPlayerSeat(id);
      session.setRemotePlayerOnline(id, true);
      session.applyRefereeCommand('force_login_robot', id);
      session.getRefereeEngine().applyCommand('force-login-robot', id);
      expect(session.getLocalRobotId()).toBe(3);
      expect(session.getRefereeEngine().getRobotInternal(id)?.isOnline).toBe(false);
      expect(session.getLatestRenderFrame().robots.some((robot) => robot.robotId === id)).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it('spawns player login and Host force_login_robot at exact configured Starting Formation slots', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });

    // Swap Red 3 into rearLeft (1 -> frontRight) and Blue 101 into frontRight (103 -> rearLeft)
    const nextRed = session.setTeamFormation('red', {
      ...session.getTeamFormation('red'),
      rearLeft: 3,
      frontRight: 1,
    });
    expect(nextRed).toEqual({ frontLeft: 7, rearLeft: 3, frontRight: 1, rearRight: 4 });

    const nextBlue = session.setFormationSlot('blue', 'frontRight', 101);
    expect(nextBlue).toEqual({ frontLeft: 107, rearLeft: 103, frontRight: 101, rearRight: 104 });

    // Player logs into Red 3 -> spawns at rearLeft slot!
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
    const rearLeftRed = getFormationSlotPose('rmuc2027_7v7', 'red', 'rearLeft');
    const physR3 = session.getPhysicsBridge().getRobotState(3)!;
    expect(physR3.position.x).toBeCloseTo(rearLeftRed.position.x, 3);
    expect(physR3.position.y).toBeCloseTo(rearLeftRed.position.y, 3);
    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3]);

    // Host force-activates Blue 101 -> spawns at Blue frontRight slot and appears in RenderFrameState.robots!
    session.applyRefereeCommand('force_login_robot', 101);
    const frontRightBlue = getFormationSlotPose('rmuc2027_7v7', 'blue', 'frontRight');
    const snap101 = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 101)!;
    expect(snap101.isOnline).toBe(true);
    expect(session.getRefereeEngine().getRobotInternal(101)?.forcedLogin).toBe(true);

    const phys101 = session.getPhysicsBridge().getRobotState(101)!;
    expect(phys101.position.x).toBeCloseTo(frontRightBlue.position.x, 3);
    expect(phys101.position.y).toBeCloseTo(frontRightBlue.position.y, 3);

    const render101 = session.getLatestRenderFrame().robots.find((r) => r.robotId === 101)!;
    expect(render101).toBeDefined();
    expect(render101.position.x).toBeCloseTo(frontRightBlue.position.x, 3);
    expect(render101.position.y).toBeCloseTo(frontRightBlue.position.y, 3);

    session.dispose();
  });

  it('reset_robot returns a force-spawned robot back to offline while keeping a real player online at default HP & formation slot', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    session.setFormationSlot('red', 'frontRight', 3); // Red 3 assigned to frontRight
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);

    // Force-spawn Blue 104 and heavily mutate both Red 3 and Blue 104
    session.applyRefereeCommand('force_login_robot', 104);
    session.applyRefereeCommand('set_max_hp', 104, 999);
    session.applyRefereeCommand('set_hp', 104, 123);
    session.applyRefereeCommand('set_power_limit', 104, 300);

    session.applyRefereeCommand('set_max_hp', 3, 888);
    session.applyRefereeCommand('set_hp', 3, 50);
    session.applyRefereeCommand('set_power_limit', 3, 250);
    session.getRefereeEngine().addBuff(3, {
      kind: RefereeBuffKind.Defense,
      value: 0.5,
      remainingSeconds: 15,
      source: 'test',
      sourceCode: RefereeBuffSource.Custom,
      isSustainedActive: false,
    });

    // Move Red 3 far away from its formation slot
    const fb = session.getPhysicsBridge().getFallbackWorld();
    const curR3 = fb.getRobotState(3)!;
    fb.setRobotPoseDirect(3, vec3(0, 0, curR3.position.z), curR3.orientation, undefined, vec3(2, 1, 0));

    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3, 104]);

    // 1. reset_robot on force-spawned Blue 104 -> returns to OFFLINE, removed from field & overrides cleared!
    session.applyRefereeCommand('reset_robot', 104);
    const snap104 = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)!;
    expect(snap104.isOnline).toBe(false);
    expect(snap104.maxHp).toBe(200);
    expect(snap104.hp).toBe(200);
    expect(snap104.chassisPowerLimitWatts).toBe(45);
    expect(session.getRefereeEngine().getRobotInternal(104)?.forcedLogin).toBe(false);
    expect(session.getRefereeEngine().getRobotInternal(104)?.maxHpOverride).toBeNull();
    expect(session.getPhysicsBridge().getRobotState(104)).toBeNull();
    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3]);

    // 2. reset_robot on real piloted player Red 3 -> stays ONLINE, restores 2027 defaults & teleports to frontRight slot inside Base Zone!
    session.applyRefereeCommand('reset_robot', 3);
    const snap3 = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    const expectedR3Slot = getFormationSlotPose('rmuc2027_7v7', 'red', 'frontRight');
    expect(snap3.isOnline).toBe(true);
    expect(snap3.maxHp).toBe(200);
    expect(snap3.hp).toBe(200);
    expect(snap3.chassisPowerLimitWatts).toBe(45);
    // Custom buff cleared; official sustained Base Zone defense buff active because spawn is inside Red Base!
    expect(snap3.buffs.filter((b) => b.sourceCode === RefereeBuffSource.Custom)).toHaveLength(0);
    expect(snap3.buffs.some((b) => b.sourceCode === RefereeBuffSource.BaseTerritory)).toBe(true);
    expect(session.getRefereeEngine().getRobotInternal(3)?.maxHpOverride).toBeNull();
    expect(session.getRefereeEngine().getRobotInternal(3)?.powerLimitOverride).toBeNull();

    const resetPhys3 = session.getPhysicsBridge().getRobotState(3)!;
    expect(resetPhys3.position.x).toBeCloseTo(expectedR3Slot.position.x, 3);
    expect(resetPhys3.position.y).toBeCloseTo(expectedR3Slot.position.y, 3);
    expect(resetPhys3.linearVelocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3]);

    session.dispose();
  });

  it('reset_match clears ALL forced robots back to offline, preserves customized formation presets, and snaps all logged-in players to exact (x, y, yaw) with zero velocity', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    session.setFormationSlot('red', 'rearLeft', 3); // Red 3 -> rearLeft (11.92, -1.31)
    session.setFormationSlot('blue', 'rearRight', 103); // Blue 103 -> rearRight (-11.92, -1.31)
    const customBeforeReset = session.getStartingFormations();
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);

    // Remote real player logs into Blue 103
    session.setRemotePlayerOnline(103, true, 'wheel_leg');
    // Host force-activates unpiloted Red 7 and Blue 101
    session.applyRefereeCommand('force_login_robot', 7);
    session.applyRefereeCommand('force_login_robot', 101);

    // Mutate HP/maxHp/powerLimit, spin gimbal, and drive both real players far from spawn with non-zero velocity
    session.applyRefereeCommand('set_max_hp', 3, 1500);
    session.applyRefereeCommand('set_power_limit', 3, 320);
    session.applyRefereeCommand('set_max_hp', 103, 900);
    session.applyRefereeCommand('set_power_limit', 103, 240);
    session.applyRefereeCommand('set_max_hp', 7, 777);

    const fb = session.getPhysicsBridge().getFallbackWorld();
    fb.setRobotPoseDirect(3, vec3(1.0, 2.0, fb.getRobotState(3)!.position.z), fb.getRobotState(3)!.orientation, undefined, vec3(3, -1, 0), vec3(0, 0, 4));
    fb.setGimbalAngles(3, 0.7, 0.25);
    fb.setRobotPoseDirect(103, vec3(-1.0, -2.0, fb.getRobotState(103)!.position.z), fb.getRobotState(103)!.orientation, undefined, vec3(-2, 2, 0), vec3(0, 0, -3));
    fb.setGimbalAngles(103, -1.2, -0.2);

    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3, 7, 101, 103]);

    // Execute global reset_match TWICE to confirm customized formation is preserved across multiple resets
    session.applyRefereeCommand('reset_match');
    session.applyRefereeCommand('reset_match');

    expect(session.getStartingFormations()).toEqual(customBeforeReset);

    const snap = session.getLatestMatchSnapshot();
    expect(snap.stage).toBe(MATCH_STAGE.NotStarted);

    // Forced unpiloted robots (7, 101) are back to OFFLINE & removed from RenderFrameState.robots
    for (const forcedId of [7, 101]) {
      const r = snap.robots.find((item) => item.robotId === forcedId)!;
      expect(r.isOnline).toBe(false);
      expect(session.getRefereeEngine().getRobotInternal(forcedId)?.forcedLogin).toBe(false);
      expect(session.getRefereeEngine().getRobotInternal(forcedId)?.maxHpOverride).toBeNull();
      expect(session.getPhysicsBridge().getRobotState(forcedId)).toBeNull();
    }

    // Only real piloted players (3, 103) remain online & rendered, restored to defaults at their configured formation slots!
    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3, 103]);

    const r3 = snap.robots.find((item) => item.robotId === 3)!;
    const b103 = snap.robots.find((item) => item.robotId === 103)!;
    expect(r3.isOnline).toBe(true);
    expect(r3.maxHp).toBe(200);
    expect(r3.hp).toBe(200);
    expect(r3.chassisPowerLimitWatts).toBe(45);
    expect(b103.isOnline).toBe(true);
    expect(b103.maxHp).toBe(200);
    expect(b103.hp).toBe(200);
    expect(b103.chassisPowerLimitWatts).toBe(45);

    const expectedRed3 = getFormationSlotPose('rmuc2027_7v7', 'red', 'rearLeft');
    const expectedBlue103 = getFormationSlotPose('rmuc2027_7v7', 'blue', 'rearRight');
    const physR3 = session.getPhysicsBridge().getRobotState(3)!;
    const physB103 = session.getPhysicsBridge().getRobotState(103)!;
    expect(physR3.position.x).toBeCloseTo(expectedRed3.position.x, 3);
    expect(physR3.position.y).toBeCloseTo(expectedRed3.position.y, 3);
    expect(Math.abs(yawFromQuat(physR3.orientation))).toBeCloseTo(Math.PI, 4);
    expect(physR3.linearVelocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(physR3.angularVelocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(physR3.gimbalPitchRad).toBeCloseTo(0, 4);

    expect(physB103.position.x).toBeCloseTo(expectedBlue103.position.x, 3);
    expect(physB103.position.y).toBeCloseTo(expectedBlue103.position.y, 3);
    expect(yawFromQuat(physB103.orientation)).toBeCloseTo(0, 4);
    expect(physB103.linearVelocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(physB103.gimbalPitchRad).toBeCloseTo(0, 4);

    session.dispose();
  });

  it('3V3 formation swapping immediately moves Standby robots & reset_match snaps all 3V3 robots to customized slots facing +Y/-Y', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3);
    session.setRemotePlayerOnline(7, true, 'tunnel_sentry');
    session.setRemotePlayerOnline(1, true, 'wheel_leg');
    session.setRemotePlayerOnline(103, true, 'wheel_leg');
    session.setRemotePlayerOnline(107, true, 'tunnel_sentry');

    // Verify default 3V3 placements: Red 7=left(3.97,-1.5), 3=center(4.75,-1.5), 1=right(5.53,-1.5), yaw=+PI/2
    expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(3.97, 3);
    expect(session.getPhysicsBridge().getRobotState(7)!.position.y).toBeCloseTo(-1.5, 3);
    expect(yawFromQuat(session.getPhysicsBridge().getRobotState(7)!.orientation)).toBeCloseTo(Math.PI / 2, 4);
    expect(session.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(4.75, 3);
    expect(session.getPhysicsBridge().getRobotState(1)!.position.x).toBeCloseTo(5.53, 3);

    // Swap Red 1 into left -> Red 7 automatically moves to right; Standby robots move immediately!
    const nextRed3v3 = session.set3v3FormationSlot('red', 'left', 1);
    expect(nextRed3v3).toEqual({ left: 1, center: 3, right: 7 });
    expect(session.getPhysicsBridge().getRobotState(1)!.position.x).toBeCloseTo(3.97, 3);
    expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(5.53, 3);

    // Swap Blue 103 into left -> Blue 107 moves to center
    const nextBlue3v3 = session.set3v3FormationSlot('blue', 'left', 103);
    expect(nextBlue3v3).toEqual({ left: 103, center: 107, right: 101 });
    expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(-3.97, 3);
    expect(session.getPhysicsBridge().getRobotState(103)!.position.y).toBeCloseTo(1.5, 3);
    expect(yawFromQuat(session.getPhysicsBridge().getRobotState(103)!.orientation)).toBeCloseTo(-Math.PI / 2, 4);

    // Drive all robots to midfield, then call reset_match
    const fb = session.getPhysicsBridge().getFallbackWorld();
    for (const rid of [1, 3, 7, 103, 107]) {
      const s = fb.getRobotState(rid)!;
      fb.setRobotPoseDirect(rid, vec3(0, 0, s.position.z), s.orientation, undefined, vec3(2, -2, 0));
    }
    session.applyRefereeCommand('reset_match');

    // Customized 3V3 formation preserved AND all robots snapped back to exact customized slots & facing
    expect(session.getTeam3v3Formation('red')).toEqual({ left: 1, center: 3, right: 7 });
    expect(session.getTeam3v3Formation('blue')).toEqual({ left: 103, center: 107, right: 101 });
    expect(session.getPhysicsBridge().getRobotState(1)!.position.x).toBeCloseTo(3.97, 3);
    expect(session.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(4.75, 3);
    expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(5.53, 3);
    expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeCloseTo(-3.97, 3);
    expect(session.getPhysicsBridge().getRobotState(107)!.position.x).toBeCloseTo(-4.75, 3);
    expect(yawFromQuat(session.getPhysicsBridge().getRobotState(3)!.orientation)).toBeCloseTo(Math.PI / 2, 4);
    expect(yawFromQuat(session.getPhysicsBridge().getRobotState(103)!.orientation)).toBeCloseTo(-Math.PI / 2, 4);

    session.dispose();
  });

  it('return-to-spawn, teleport_spawn, KinematicFallbackWorld.returnToSpawn & WASM set-pose all honor active custom formation with a single clean dispatch', async () => {
    const worker = new MockPoseWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      workerFactory: () => worker as unknown as Worker,
      fetchImpl: makeMockPhysicsFetch(),
    });
    session.setFormationSlot('red', 'rearRight', 3); // Red 3 -> rearRight (11.92, +1.31)
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
    await session.getPhysicsBridge().waitForPendingLoad();

    const loadMsg = worker.posted[0] as WorkerLoadSceneRequest;
    worker.emitMessage({ type: 'scene-loaded', requestId: loadMsg.requestId, ok: true });

    const expectedRearRight = getFormationSlotPose('rmuc2027_7v7', 'red', 'rearRight');
    const fb = session.getPhysicsBridge().getFallbackWorld();

    // 1. Direct KinematicFallbackWorld.returnToSpawn(3) MUST use assigned custom formation pose (NOT default frontLeft!)
    fb.setRobotPoseDirect(3, vec3(0, 0, 0.25), fb.getRobotState(3)!.orientation);
    fb.returnToSpawn(3);
    expect(fb.getRobotState(3)!.position.x).toBeCloseTo(expectedRearRight.position.x, 3);
    expect(fb.getRobotState(3)!.position.y).toBeCloseTo(expectedRearRight.position.y, 3);

    // 2. session.sendPlayerAction('return-to-spawn') sends a SINGLE clean set-pose (no duplicate uprightRobot bounce)
    fb.setRobotPoseDirect(3, vec3(-2, 1, 0.25), fb.getRobotState(3)!.orientation);
    const postedBeforeReturn = worker.posted.length;
    session.sendPlayerAction('return-to-spawn');
    const returnMsgs = worker.posted.slice(postedBeforeReturn) as WorkerResetPoseRequest[];
    expect(returnMsgs).toHaveLength(1);
    expect(returnMsgs[0].type).toBe('set-pose');
    expect(returnMsgs[0].position.x).toBeCloseTo(expectedRearRight.position.x, 3);
    expect(returnMsgs[0].position.y).toBeCloseTo(expectedRearRight.position.y, 3);
    expect(returnMsgs[0].yawRad).toBeCloseTo(Math.PI, 6);

    // 3. reset_match also dispatches exactly ONE set-pose at exact customized preset pose
    const postedBeforeReset = worker.posted.length;
    session.applyRefereeCommand('reset_match');
    const resetMsgs = worker.posted.slice(postedBeforeReset) as WorkerResetPoseRequest[];
    expect(resetMsgs).toHaveLength(1);
    expect(resetMsgs[0].type).toBe('set-pose');
    expect(resetMsgs[0].position.x).toBeCloseTo(expectedRearRight.position.x, 3);
    expect(resetMsgs[0].position.y).toBeCloseTo(expectedRearRight.position.y, 3);

    session.dispose();
  });

  it('keeps standalone RefereeEngine2027 default online unless defaultRobotsOffline is explicitly requested', () => {
    const defaultRef = new RefereeEngine2027('rmuc2027_7v7');
    expect(defaultRef.getSnapshot().robots.every((r) => r.isOnline)).toBe(true);

    const offlineRef = new RefereeEngine2027('rmuc2027_7v7', Math.random, {
      defaultRobotsOffline: true,
    });
    expect(offlineRef.getSnapshot().robots.every((r) => !r.isOnline)).toBe(true);
  });
});

describe('RoomFormationSection — Role Permissions & Arena-Aware UI (7V7 2x2 / 3V3 1x3 / 1V1 Empty)', () => {
  it('enforces exact Host/Admin, Red/Blue member, and Spectator read-only permissions across 7V7, 3V3, and 1V1', () => {
    expect(resolveFormationPermissions({ canManageRoom: true, viewerTeam: 'spectator' })).toEqual({
      canEditRed: true,
      canEditBlue: true,
      canResetAny: true,
      modeLabel: '可编辑红蓝双方',
    });
    expect(resolveFormationPermissions({ canManageRoom: false, viewerTeam: 'red' })).toEqual({
      canEditRed: true,
      canEditBlue: false,
      canResetAny: true,
      modeLabel: '仅可编辑红方阵型',
    });
    expect(resolveFormationPermissions({ canManageRoom: false, viewerTeam: 'blue' })).toEqual({
      canEditRed: false,
      canEditBlue: true,
      canResetAny: true,
      modeLabel: '仅可编辑蓝方阵型',
    });
    expect(resolveFormationPermissions({ canManageRoom: false, viewerTeam: 'spectator' })).toEqual({
      canEditRed: false,
      canEditBlue: false,
      canResetAny: false,
      modeLabel: '观众只读查看',
    });

    const formations = createDefaultMatchFormations();

    // 1. 7V7 renders 2x2 tactical grid
    const htmlRedMember = renderToStaticMarkup(
      React.createElement(RoomFormationSection, {
        arenaId: 'rmuc2027_7v7',
        formations,
        canManageRoom: false,
        viewerTeam: 'red',
        onAssignSlot: () => {},
        onResetDefault: () => {},
      }),
    );
    expect(htmlRedMember).toContain('data-formation-arena-mode="grid-2x2"');
    expect(htmlRedMember).toContain('出生阵型排布');
    expect(htmlRedMember).toContain('恢复默认排布');
    expect(htmlRedMember).toContain('左前');
    expect(htmlRedMember).toContain('右前');
    expect(htmlRedMember).toContain('左后');
    expect(htmlRedMember).toContain('右后');
    expect(htmlRedMember).toContain('data-formation-team="red" data-formation-editable="true"');
    expect(htmlRedMember).toContain('data-formation-team="blue" data-formation-editable="false"');

    // 2. 3V3 renders 1x3 horizontal row (左 / 中 / 右) with ONLY 7/3/1 (NO 4号步兵!)
    const html3v3 = renderToStaticMarkup(
      React.createElement(RoomFormationSection, {
        arenaId: 'rmul2027_3v3',
        formations,
        canManageRoom: true,
        viewerTeam: 'red',
        onAssignSlot: () => {},
        onAssign3v3Slot: () => {},
        onResetDefault: () => {},
      }),
    );
    expect(html3v3).toContain('data-formation-arena-mode="row-3v3"');
    expect(html3v3).toContain('data-formation-select="red-left"');
    expect(html3v3).toContain('data-formation-select="red-center"');
    expect(html3v3).toContain('data-formation-select="red-right"');
    expect(html3v3).toContain('data-formation-select="blue-left"');
    expect(html3v3).toContain('data-formation-select="blue-center"');
    expect(html3v3).toContain('data-formation-select="blue-right"');
    expect(html3v3).not.toContain('data-formation-select="red-frontLeft"');
    expect(html3v3).not.toContain('4 号步兵');
    expect(html3v3).not.toContain('104 号步兵');
    expect(html3v3).toContain('7 号哨兵');
    expect(html3v3).toContain('3 号步兵');
    expect(html3v3).toContain('1 号重装');

    // 3. 1V1 renders clean empty state with ZERO slot pickers and ZERO reset button
    const html1v1 = renderToStaticMarkup(
      React.createElement(RoomFormationSection, {
        arenaId: 'rmul2027_1v1',
        formations,
        canManageRoom: true,
        viewerTeam: 'red',
        onAssignSlot: () => {},
        onResetDefault: () => {},
      }),
    );
    expect(html1v1).toContain('data-formation-arena-mode="none"');
    expect(html1v1).toContain('data-formation-empty');
    expect(html1v1).toContain('1V1 模式无出生排布配置');
    expect(html1v1).not.toContain('<select');
    expect(html1v1).not.toContain('data-formation-reset-btn');

    const htmlSpectator = renderToStaticMarkup(
      React.createElement(RoomFormationSection, {
        formations,
        canManageRoom: false,
        viewerTeam: 'spectator',
        onAssignSlot: () => {},
        onResetDefault: () => {},
      }),
    );
    expect(htmlSpectator).toContain('data-formation-readonly-banner');
    expect(htmlSpectator).toContain('data-formation-team="red" data-formation-editable="false"');
    expect(htmlSpectator).toContain('data-formation-team="blue" data-formation-editable="false"');

    // 4. Verify HudRoomPanel cleanly mounts RoomFormationSection in the dedicated formation tab with live WebLocalSession state
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    session.setFormationSlot('red', 'frontLeft', 4);
    const panel7v7 = renderToStaticMarkup(
      React.createElement(HudRoomPanel, {
        inline: true,
        defaultExpanded: true,
        defaultTab: 'formation',
        session,
      }),
    );
    expect(panel7v7).toContain('data-room-formation-section');
    expect(panel7v7).toContain('data-formation-arena-mode="grid-2x2"');
    expect(panel7v7).toContain('data-formation-select="red-frontLeft"');
    expect(panel7v7).toContain('data-formation-select="blue-rearRight"');
    session.dispose();
  });
});
