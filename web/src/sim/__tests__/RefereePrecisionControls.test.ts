import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MatchSnapshot, RenderStats, SimPerformanceStats } from '@/contracts';
import {
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
  getDefaultSpawnPose,
  MATCH_STAGE,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeEngine2027,
  vec3,
  WebLocalSession,
} from '../index';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { ScoreboardPopovers } from '@/ui/hud/scoreboard/ScoreboardPopovers';
import { getRosterForArena } from '@/ui/hud/hudUtils';

function getSnapRobot(ref: RefereeEngine2027, robotId: number) {
  const r = ref.getSnapshot().robots.find((item) => item.robotId === robotId);
  if (!r) throw new Error(`Robot ${robotId} missing from snapshot`);
  return r;
}

const TEST_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 12,
  triangles: 5000,
  activeArenaId: 'rmuc2027_7v7',
};

const TEST_PERF: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

describe('RefereePrecisionControls — Host/Admin Precision Referee, Spawn & Scoreboard Polish', () => {
  it('clamps HP ±20 steps and manual numeric inputs strictly to 0 .. maxHp', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const initial = getSnapRobot(ref, 3);
    expect(initial.hp).toBe(200);
    expect(initial.maxHp).toBe(200);

    // +20 at full HP NEVER exceeds maxHp
    ref.applyCommand('adjust_hp', 3, 20);
    expect(getSnapRobot(ref, 3).hp).toBe(200);

    // Manual input above maxHp strictly clamped to maxHp
    ref.applyCommand('set_hp', 3, 9999);
    expect(getSnapRobot(ref, 3).hp).toBe(200);

    // -20 steps down cleanly
    ref.applyCommand('adjust_hp', 3, -20);
    expect(getSnapRobot(ref, 3).hp).toBe(180);
    ref.applyCommand('adjust_hp', 3, -20);
    expect(getSnapRobot(ref, 3).hp).toBe(160);

    // Manual input inside range
    ref.applyCommand('set_hp', 3, 73);
    expect(getSnapRobot(ref, 3).hp).toBe(73);

    // Negative / zero strictly clamped to 0 and marks robot dead
    ref.applyCommand('set_hp', 3, -45);
    const dead = getSnapRobot(ref, 3);
    expect(dead.hp).toBe(0);
    expect(dead.isAlive).toBe(false);

    // +20 revives non-ejected dead robot to 20 HP
    ref.applyCommand('adjust_hp', 3, 20);
    const revived = getSnapRobot(ref, 3);
    expect(revived.hp).toBe(20);
    expect(revived.isAlive).toBe(true);

    // Red-card ejected robot rejects set_hp until reset_robot
    ref.issueRedCard(3);
    ref.applyCommand('set_hp', 3, 150);
    expect(getSnapRobot(ref, 3).hp).toBe(0);
    expect(getSnapRobot(ref, 3).isAlive).toBe(false);
  });

  it('applies independent maxHp and chassis powerLimit overrides with proper clamping', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const baseR3 = getSnapRobot(ref, 3);
    expect(baseR3.maxHp).toBe(200);
    expect(baseR3.chassisPowerLimitWatts).toBe(45);

    // Raising maxHp does NOT inflate current hp, and allows subsequent HP raises up to new maxHp
    ref.applyCommand('set_hp', 3, 150);
    ref.applyCommand('adjust_max_hp', 3, 50);
    expect(getSnapRobot(ref, 3).maxHp).toBe(250);
    expect(getSnapRobot(ref, 3).hp).toBe(150);
    ref.applyCommand('set_hp', 3, 240);
    expect(getSnapRobot(ref, 3).hp).toBe(240);

    // Lowering maxHp below current hp clamps hp down cleanly
    ref.applyCommand('set_max_hp', 3, 120);
    expect(getSnapRobot(ref, 3).maxHp).toBe(120);
    expect(getSnapRobot(ref, 3).hp).toBe(120);

    // Extreme maxHp values clamp to [1, 5000]
    ref.applyCommand('set_max_hp', 3, 0);
    expect(getSnapRobot(ref, 3).maxHp).toBe(CUSTOM_MAX_HP_MIN);
    ref.applyCommand('set_max_hp', 3, 99999);
    expect(getSnapRobot(ref, 3).maxHp).toBe(CUSTOM_MAX_HP_MAX);

    // Independent chassis powerLimit override clamped to [10, 500] W without disturbing HP/maxHp
    ref.applyCommand('set_power_limit', 3, 120);
    expect(getSnapRobot(ref, 3).chassisPowerLimitWatts).toBe(120);
    ref.applyCommand('adjust_power_limit', 3, -10);
    expect(getSnapRobot(ref, 3).chassisPowerLimitWatts).toBe(110);
    ref.applyCommand('adjust_power_limit', 3, 10);
    expect(getSnapRobot(ref, 3).chassisPowerLimitWatts).toBe(120);
    ref.applyCommand('set_power_limit', 3, 2);
    expect(getSnapRobot(ref, 3).chassisPowerLimitWatts).toBe(CUSTOM_POWER_LIMIT_MIN_W);
    ref.applyCommand('set_power_limit', 3, 900);
    expect(getSnapRobot(ref, 3).chassisPowerLimitWatts).toBe(CUSTOM_POWER_LIMIT_MAX_W);
    expect(getSnapRobot(ref, 3).maxHp).toBe(CUSTOM_MAX_HP_MAX);
  });

  it('restores single robot back to official 2027 rule defaults on reset_robot without touching other robots', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);

    // Mutate Red 3 & Blue 103 heavily
    ref.applyCommand('set_max_hp', 3, 900);
    ref.applyCommand('set_hp', 3, 123);
    ref.applyCommand('set_power_limit', 3, 250);
    ref.applyCommand('set-level', 3, 6);
    ref.addBuff(3, {
      kind: RefereeBuffKind.Defense,
      value: 0.5,
      remainingSeconds: 20,
      source: 'test',
      sourceCode: RefereeBuffSource.Custom,
      isSustainedActive: false,
    });
    ref.issueYellowCard(3);
    ref.tryFire(3, 24, { measuredDischarge: true });

    ref.applyCommand('set_max_hp', 103, 600);
    ref.applyCommand('set_power_limit', 103, 180);

    // Reset ONLY Red 3
    ref.applyCommand('reset_robot', 3);

    const r3 = getSnapRobot(ref, 3);
    expect(r3.maxHp).toBe(200);
    expect(r3.hp).toBe(200);
    expect(r3.chassisPowerLimitWatts).toBe(45);
    expect(r3.level).toBe(1);
    expect(r3.currentHeat).toBe(0);
    expect(r3.ammoRemaining).toBe(0);
    expect(r3.yellowCards).toBe(0);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.buffs).toHaveLength(0);
    expect(ref.getRobotInternal(3)?.maxHpOverride).toBeNull();
    expect(ref.getRobotInternal(3)?.powerLimitOverride).toBeNull();
    expect(ref.getRobotInternal(3)?.forcedLogin).toBe(false);

    // Blue 103 overrides remain intact
    const b103 = getSnapRobot(ref, 103);
    expect(b103.maxHp).toBe(600);
    expect(b103.chassisPowerLimitWatts).toBe(180);
  });

  it('force-logs in an offline/removed robot at spawn in WebLocalSession so player can shoot and damage it', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);

    const ref = session.getRefereeEngine();
    const fallback = session.getPhysicsBridge().getFallbackWorld();

    // Take Blue 103 offline, eject it, and remove its physical body
    ref.setRobotOnline(103, false);
    ref.issueRedCard(103);
    fallback.removeRobot(103);
    expect(fallback.hasRobot(103)).toBe(false);

    // Host executes force_login_robot for Blue 103
    session.applyRefereeCommand('force_login_robot', 103);

    const snap103 = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
    expect(snap103.isOnline).toBe(true);
    expect(snap103.isAlive).toBe(true);
    expect(snap103.isRedCardEjected).toBe(false);
    expect(snap103.hp).toBe(snap103.maxHp);
    expect(snap103.invulnerableSeconds).toBe(0);
    expect(ref.getRobotInternal(103)?.forcedLogin).toBe(true);

    // Spawned cleanly in physics and render frame at official spawn slot
    const expectedSpawn = getDefaultSpawnPose('rmuc2027_7v7', 103);
    const phys103 = session.getPhysicsBridge().getRobotState(103);
    expect(phys103).not.toBeNull();
    expect(phys103!.position.x).toBeCloseTo(expectedSpawn.position.x, 2);
    expect(phys103!.position.y).toBeCloseTo(expectedSpawn.position.y, 2);

    const render103 = session.getLatestRenderFrame().robots.find((r) => r.robotId === 103);
    expect(render103).toBeDefined();
    expect(render103!.isAlive).toBe(true);

    // Local Red 3 can damage & test combat against the force-logged-in Blue 103 immediately
    // (Blue 103 spawns inside official Blue Base Zone, where RMUC 2027 grants 50% defense -> 40 * 0.5 = 20)
    const dealt = ref.applyRobotDamage(3, 103, 40);
    expect(dealt).toBe(20);
    expect(getSnapRobot(ref, 103).hp).toBe(snap103.maxHp - 20);

    session.dispose();
  });

  it('clears ALL custom HP / maxHp / powerLimit / forced-login overrides on global reset_match', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);

    session.applyRefereeCommand('set_max_hp', 3, 1200);
    session.applyRefereeCommand('set_hp', 3, 500);
    session.applyRefereeCommand('set_power_limit', 3, 300);
    session.applyRefereeCommand('force_login_robot', 103);
    session.applyRefereeCommand('set_max_hp', 103, 888);
    session.applyRefereeCommand('set_power_limit', 103, 220);

    session.applyRefereeCommand('reset_match');

    const ref = session.getRefereeEngine();
    const snap = session.getLatestMatchSnapshot();
    const r3 = snap.robots.find((r) => r.robotId === 3)!;
    const b103 = snap.robots.find((r) => r.robotId === 103)!;

    expect(r3.maxHp).toBe(200);
    expect(r3.hp).toBe(200);
    expect(r3.chassisPowerLimitWatts).toBe(45);
    expect(b103.maxHp).toBe(200);
    expect(b103.hp).toBe(200);
    expect(b103.chassisPowerLimitWatts).toBe(45);
    expect(ref.getRobotInternal(3)?.maxHpOverride).toBeNull();
    expect(ref.getRobotInternal(3)?.powerLimitOverride).toBeNull();
    expect(ref.getRobotInternal(103)?.forcedLogin).toBe(false);
    expect(ref.getRobotInternal(103)?.maxHpOverride).toBeNull();
    expect(ref.getRobotInternal(103)?.powerLimitOverride).toBeNull();

    session.dispose();
  });

  it('teleports both local and remote robots back to official spawn via teleport_spawn in WebLocalSession', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);

    const fallback = session.getPhysicsBridge().getFallbackWorld();
    const origLocal = fallback.getRobotState(3)!;
    const origRemote = fallback.getRobotState(103)!;
    const expectedSpawn3 = getDefaultSpawnPose('rmuc2027_7v7', 3);
    const expectedSpawn103 = getDefaultSpawnPose('rmuc2027_7v7', 103);

    // Move both robots far away from spawn with nonzero velocity
    fallback.setRobotPoseDirect(3, vec3(0.5, 1.2, origLocal.position.z), origLocal.orientation, undefined, vec3(2, -1, 0));
    fallback.setRobotPoseDirect(103, vec3(-0.8, -1.5, origRemote.position.z), origRemote.orientation, undefined, vec3(-2, 1, 0));

    // Teleport ONLY Blue 103 -> Red 3 stays moved, Blue 103 returns to exact spawn with zero velocity
    session.applyRefereeCommand('teleport_spawn', 103);
    const afterRemoteTp = session.getPhysicsBridge().getRobotState(103)!;
    expect(afterRemoteTp.position.x).toBeCloseTo(expectedSpawn103.position.x, 3);
    expect(afterRemoteTp.position.y).toBeCloseTo(expectedSpawn103.position.y, 3);
    expect(afterRemoteTp.linearVelocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(session.getPhysicsBridge().getRobotState(3)!.position.x).toBeCloseTo(0.5, 3);

    // Teleport local Red 3 -> returns to exact official spawn slot & updates render frame immediately
    session.applyRefereeCommand('teleport_spawn', 3);
    const afterLocalTp = session.getPhysicsBridge().getRobotState(3)!;
    expect(afterLocalTp.position.x).toBeCloseTo(expectedSpawn3.position.x, 3);
    expect(afterLocalTp.position.y).toBeCloseTo(expectedSpawn3.position.y, 3);
    expect(afterLocalTp.linearVelocity).toEqual({ x: 0, y: 0, z: 0 });

    const renderR3 = session.getLatestRenderFrame().robots.find((r) => r.robotId === 3)!;
    expect(renderR3.position.x).toBeCloseTo(expectedSpawn3.position.x, 3);
    expect(renderR3.position.y).toBeCloseTo(expectedSpawn3.position.y, 3);

    session.dispose();
  });

  it('draws cyan spectator selection box ONLY in Spectator mode and aligns center economy strip downward', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const snapshot: MatchSnapshot = ref.getSnapshot();

    // Logged-in player piloting Red 3: NO cyan selection box (#36EEFF), center strip has pt-[12px]
    const playerHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        attachedRobotId: 3,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(playerHtml).not.toContain('stroke="#36EEFF"');
    expect(playerHtml).not.toContain('data-spectator-selected="true"');
    expect(playerHtml).toContain('data-center-economy-strip');
    expect(playerHtml).toContain('items-center');

    // Spectator viewing Red 3: cyan selection box IS drawn strictly on the selected target
    const spectatorHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'spectator',
        attachedRobotId: 3,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(spectatorHtml).toContain('stroke="#36EEFF"');
    expect(spectatorHtml).toContain('data-spectator-selected="true"');
  });

  it('strictly gates the precision right-click referee menu to Host/Admin (canManageRoom === true)', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const snapshot = ref.getSnapshot();
    const blue3Meta = getRosterForArena('rmuc2027_7v7', 'blue').find((m) => m.robotId === 103)!;
    const ctxMenu = { meta: blue3Meta, pos: { left: 200, top: 140 } };

    // Host/Admin sees ordered precision controls: Reset+ForceLogin/Spawn -> Cards -> Level -> HP ±20 / Max HP ±20 / Power ±5 (NO Reset Match)
    const hostHtml = renderToStaticMarkup(
      React.createElement(ScoreboardPopovers, {
        snapshot,
        canManageRoom: true,
        localRobotId: 3,
        hoverInfo: null,
        ctxMenu,
        valEditor: null,
        roundEditor: null,
        onCloseCtxMenu: () => {},
        onCloseValEditor: () => {},
        onCloseRoundEditor: () => {},
        onValDraftChange: () => {},
        onCommitValEditor: () => {},
        onRoundEditorChange: () => {},
        onCommitRoundEditor: () => {},
      }),
    );
    expect(hostHtml).toContain('data-robot-context-menu');
    expect(hostHtml).toContain('重置该车');
    expect(hostHtml).toContain('强制上线');
    expect(hostHtml).toContain('黄牌 5s');
    expect(hostHtml).toContain('红牌罚下');
    expect(hostHtml).toContain('等级 (1–10)');
    expect(hostHtml).toContain('当前血量');
    expect(hostHtml).toContain('血量上限');
    expect(hostHtml).toContain('-20');
    expect(hostHtml).toContain('+20');
    expect(hostHtml).toContain('底盘功率');
    expect(hostHtml).toContain('-5');
    expect(hostHtml).toContain('+5');
    expect(hostHtml).not.toContain('重置比赛');
    expect(hostHtml).not.toContain('扣血 -50');
    // Verify top-to-bottom section ordering: Reset -> Cards -> Level -> Numeric Params
    const idxReset = hostHtml.indexOf('重置该车');
    const idxCard = hostHtml.indexOf('红牌罚下');
    const idxLevel = hostHtml.indexOf('等级 (1–10)');
    const idxHp = hostHtml.indexOf('当前血量');
    expect(idxReset).toBeLessThan(idxCard);
    expect(idxCard).toBeLessThan(idxLevel);
    expect(idxLevel).toBeLessThan(idxHp);

    // Non-Host / Non-Admin renders NO context menu at all
    const guestHtml = renderToStaticMarkup(
      React.createElement(ScoreboardPopovers, {
        snapshot,
        canManageRoom: false,
        localRobotId: 3,
        hoverInfo: null,
        ctxMenu,
        valEditor: null,
        roundEditor: null,
        onCloseCtxMenu: () => {},
        onCloseValEditor: () => {},
        onCloseRoundEditor: () => {},
        onValDraftChange: () => {},
        onCommitValEditor: () => {},
        onRoundEditorChange: () => {},
        onCommitRoundEditor: () => {},
      }),
    );
    expect(guestHtml).not.toContain('data-robot-context-menu');
    expect(guestHtml).toBe('');
  });
});
