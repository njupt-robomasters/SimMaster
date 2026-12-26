import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  assignFormationSlotWithSwap,
  createDefaultMatchFormations,
  createDefaultTeamFormation,
  DEFAULT_BLUE_FORMATION,
  DEFAULT_RED_FORMATION,
  getFormationSlotPose,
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
} from '../index';
import {
  HudRoomPanel,
  resolveFormationPermissions,
  RoomFormationSection,
} from '@/ui/arena/HudRoomPanel';

describe('StartingFormation — Official 4-Slot Defaults, Orientation & Duplicate-Free Swap', () => {
  it('defines official default 4-slot formation (左前=3, 左后=4, 右前=7, 右后=1 for Red & 103/104/107/101 for Blue)', () => {
    expect(DEFAULT_RED_FORMATION).toEqual({
      frontLeft: 3,
      rearLeft: 4,
      frontRight: 7,
      rearRight: 1,
    });
    expect(DEFAULT_BLUE_FORMATION).toEqual({
      frontLeft: 103,
      rearLeft: 104,
      frontRight: 107,
      rearRight: 101,
    });
    expect(createDefaultTeamFormation('red')).toEqual(DEFAULT_RED_FORMATION);
    expect(createDefaultTeamFormation('blue')).toEqual(DEFAULT_BLUE_FORMATION);
  });

  it('maps all 4 slots deterministically with exact Red (-X facing) and Blue (+X facing) Left/Right & Front/Rear geometry across all 4 arenas', () => {
    const arenas: ArenaId[] = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'];
    for (const arenaId of arenas) {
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

  it('swaps existing slot occupant automatically on duplicate assignment and never produces duplicate robot IDs', () => {
    const red0 = createDefaultTeamFormation('red');
    // Assign Red 4 (currently rearLeft) to frontLeft -> Red 3 automatically swaps into rearLeft
    const red1 = assignFormationSlotWithSwap(red0, 'frontLeft', 4);
    expect(red1).toEqual({
      frontLeft: 4,
      rearLeft: 3,
      frontRight: 7,
      rearRight: 1,
    });
    expect(new Set(Object.values(red1)).size).toBe(4);

    // Assign Red 1 (currently rearRight) to frontLeft -> Red 4 moves to rearRight
    const red2 = assignFormationSlotWithSwap(red1, 'frontLeft', 1);
    expect(red2).toEqual({
      frontLeft: 1,
      rearLeft: 3,
      frontRight: 7,
      rearRight: 4,
    });
    expect(new Set(Object.values(red2)).size).toBe(4);

    // Blue team swap works identically and ignores wrong-team IDs
    const blue0 = createDefaultTeamFormation('blue');
    const blue1 = assignFormationSlotWithSwap(blue0, 'frontRight', 101);
    expect(blue1).toEqual({
      frontLeft: 103,
      rearLeft: 104,
      frontRight: 101,
      rearRight: 107,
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

    // Verify Red 3 landed at its exact default frontLeft formation slot
    const expectedPose = resolveRobotFormationPose(
      'rmuc2027_7v7',
      3,
      createDefaultMatchFormations(),
    )!;
    const renderR3 = session.getLatestRenderFrame().robots[0];
    expect(renderR3.position.x).toBeCloseTo(expectedPose.position.x, 3);
    expect(renderR3.position.y).toBeCloseTo(expectedPose.position.y, 3);

    session.dispose();
  });

  it('spawns player login and Host force_login_robot at exact configured Starting Formation slots', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });

    // Swap Red 4 into frontLeft (so Red 3 swaps to rearLeft) and Blue 101 into frontRight (107 -> rearRight)
    const nextRed = session.setTeamFormation('red', {
      ...session.getTeamFormation('red'),
      frontLeft: 4,
    });
    expect(nextRed).toEqual({ frontLeft: 4, rearLeft: 3, frontRight: 7, rearRight: 1 });

    const nextBlue = session.setFormationSlot('blue', 'frontRight', 101);
    expect(nextBlue).toEqual({ frontLeft: 103, rearLeft: 104, frontRight: 101, rearRight: 107 });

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

    // 2. reset_robot on real piloted player Red 3 -> stays ONLINE, restores 2027 defaults & teleports to frontRight slot!
    session.applyRefereeCommand('reset_robot', 3);
    const snap3 = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    const expectedR3Slot = getFormationSlotPose('rmuc2027_7v7', 'red', 'frontRight');
    expect(snap3.isOnline).toBe(true);
    expect(snap3.maxHp).toBe(200);
    expect(snap3.hp).toBe(200);
    expect(snap3.chassisPowerLimitWatts).toBe(45);
    expect(snap3.buffs).toHaveLength(0);
    expect(session.getRefereeEngine().getRobotInternal(3)?.maxHpOverride).toBeNull();
    expect(session.getRefereeEngine().getRobotInternal(3)?.powerLimitOverride).toBeNull();

    const resetPhys3 = session.getPhysicsBridge().getRobotState(3)!;
    expect(resetPhys3.position.x).toBeCloseTo(expectedR3Slot.position.x, 3);
    expect(resetPhys3.position.y).toBeCloseTo(expectedR3Slot.position.y, 3);
    expect(resetPhys3.linearVelocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3]);

    session.dispose();
  });

  it('reset_match clears ALL forced robots back to offline & teleports all logged-in players to their configured formation slots', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    session.setFormationSlot('red', 'rearLeft', 3); // Red 3 -> rearLeft
    session.setFormationSlot('blue', 'rearRight', 103); // Blue 103 -> rearRight
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);

    // Remote real player logs into Blue 103
    session.setRemotePlayerOnline(103, true, 'wheel_leg');
    // Host force-activates unpiloted Red 7 and Blue 101
    session.applyRefereeCommand('force_login_robot', 7);
    session.applyRefereeCommand('force_login_robot', 101);

    // Mutate HP/maxHp/powerLimit and drive both real players far from spawn
    session.applyRefereeCommand('set_max_hp', 3, 1500);
    session.applyRefereeCommand('set_power_limit', 3, 320);
    session.applyRefereeCommand('set_max_hp', 103, 900);
    session.applyRefereeCommand('set_power_limit', 103, 240);
    session.applyRefereeCommand('set_max_hp', 7, 777);

    const fb = session.getPhysicsBridge().getFallbackWorld();
    fb.setRobotPoseDirect(3, vec3(1.0, 2.0, fb.getRobotState(3)!.position.z), fb.getRobotState(3)!.orientation);
    fb.setRobotPoseDirect(103, vec3(-1.0, -2.0, fb.getRobotState(103)!.position.z), fb.getRobotState(103)!.orientation);

    expect(session.getLatestRenderFrame().robots.map((r) => r.robotId)).toEqual([3, 7, 101, 103]);

    // Execute global reset_match
    session.applyRefereeCommand('reset_match');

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
    const renderR3 = session.getLatestRenderFrame().robots.find((r) => r.robotId === 3)!;
    const renderB103 = session.getLatestRenderFrame().robots.find((r) => r.robotId === 103)!;
    expect(renderR3.position.x).toBeCloseTo(expectedRed3.position.x, 3);
    expect(renderR3.position.y).toBeCloseTo(expectedRed3.position.y, 3);
    expect(renderB103.position.x).toBeCloseTo(expectedBlue103.position.x, 3);
    expect(renderB103.position.y).toBeCloseTo(expectedBlue103.position.y, 3);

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

describe('RoomFormationSection — Role Permissions & 2x2 Tactical Grid UI', () => {
  it('enforces exact Host/Admin, Red/Blue member, and Spectator read-only permissions', () => {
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
    const htmlRedMember = renderToStaticMarkup(
      React.createElement(RoomFormationSection, {
        formations,
        canManageRoom: false,
        viewerTeam: 'red',
        onAssignSlot: () => {},
        onResetDefault: () => {},
      }),
    );
    expect(htmlRedMember).toContain('出生阵型排布');
    expect(htmlRedMember).toContain('恢复默认排布');
    expect(htmlRedMember).toContain('左前');
    expect(htmlRedMember).toContain('右前');
    expect(htmlRedMember).toContain('左后');
    expect(htmlRedMember).toContain('右后');
    expect(htmlRedMember).toContain('data-formation-team="red" data-formation-editable="true"');
    expect(htmlRedMember).toContain('data-formation-team="blue" data-formation-editable="false"');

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

    // Verify HudRoomPanel cleanly mounts RoomFormationSection in the dedicated formation tab with live WebLocalSession state
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    session.setFormationSlot('red', 'frontLeft', 4);
    const panelHtml = renderToStaticMarkup(
      React.createElement(HudRoomPanel, {
        inline: true,
        defaultExpanded: true,
        defaultTab: 'formation',
        session,
      }),
    );
    expect(panelHtml).toContain('data-room-formation-section');
    expect(panelHtml).toContain('出生阵型排布');
    expect(panelHtml).toContain('恢复默认排布');
    expect(panelHtml).toContain('data-formation-select="red-frontLeft"');
    expect(panelHtml).toContain('data-formation-select="blue-rearRight"');
    session.dispose();
  });
});
