// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MatchStage, resolveRobotPowerRails } from '@/contracts';
import { RefereeEngine2027, MATCH_STAGE } from '../referee/RefereeEngine2027';
import { WebLocalSession } from '../WebLocalSession';
import { BottomLeftStatusPanel } from '@/ui/hud/BottomLeftStatusPanel';
import { computeModuleStatus11 } from '@/ui/hud/hudUtils';
import {
  TildeDiagnosticsModal,
  computeDiagnosticModules,
} from '@/ui/hud/overlays/TildeDiagnosticsModal';
import { deriveLiveRefereeValues } from '@/ui/panels/oscilloscope/refereeSignalCatalog';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { EMPTY_DIRECT_INPUT } from '../sessionFrameAssembler';

const DEFAULT_PERF = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 1,
  physicsHz: 120,
  isLocalSlowdownActive: false,
  engineBackend: 'fallback-kinematic' as const,
};

const RED_SUPPLY_POS = { x: 12.5, y: 6.0, z: 0 };

function grantAmmoViaSupply(ref: RefereeEngine2027, robotId: number, amount: number): void {
  const pos = robotId < 100 ? RED_SUPPLY_POS : { x: -12.5, y: -6.0, z: 0 };
  ref.updateField(new Map([[robotId, pos]]));
  expect(ref.buyAmmo(robotId, { atSupplyOrBuffPoint: true, amount })).toBe(true);
}

function getRobot(ref: RefereeEngine2027, id: number) {
  const r = ref.getSnapshot().robots.find((u) => u.robotId === id);
  if (!r) throw new Error(`Missing robot ${id}`);
  return r;
}

describe('2027 3-Rail Power Supply (Chassis / Gimbal / Shooter 17mm·42mm)', () => {
  it('computes exact 1:1 2027 3-rail states across match stages, zero ammo, chassis cut, locks, death, red card, offline, and FreeRoam', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');

    // Practice / NotStarted with 0 ammo -> all 3 rails ON
    const pre = getRobot(ref, 3);
    expect(pre.ammoRemaining).toBe(0);
    expect(pre.chassisPowerOn).toBe(true);
    expect(pre.gimbalPowerOn).toBe(true);
    expect(pre.shooterPowerOn).toBe(true);

    // Preparation, SelfCheck, Countdown5s with 0 ammo -> all 3 rails ON
    for (const stage of [MATCH_STAGE.Preparation, MATCH_STAGE.SelfCheck, MATCH_STAGE.Countdown5s]) {
      ref.skipToStage(stage);
      const r = getRobot(ref, 3);
      expect(r.chassisPowerOn).toBe(true);
      expect(r.gimbalPowerOn).toBe(true);
      expect(r.shooterPowerOn).toBe(true);
    }

    // InProgress with 0 ammo (and 0 fortress reserve) -> shooter rail OFF, chassis & gimbal STAY ON!
    ref.skipToStage(MATCH_STAGE.InProgress);
    const r3NoAmmo = getRobot(ref, 3);
    expect(r3NoAmmo.ammoRemaining).toBe(0);
    expect(r3NoAmmo.ammoReserve).toBe(0);
    expect(r3NoAmmo.chassisPowerOn).toBe(true);
    expect(r3NoAmmo.gimbalPowerOn).toBe(true);
    expect(r3NoAmmo.shooterPowerOn).toBe(false);

    // Buying ammo at supply zone restores shooter rail ON
    grantAmmoViaSupply(ref, 3, 50);
    const r3WithAmmo = getRobot(ref, 3);
    expect(r3WithAmmo.ammoRemaining).toBe(50);
    expect(r3WithAmmo.chassisPowerOn).toBe(true);
    expect(r3WithAmmo.gimbalPowerOn).toBe(true);
    expect(r3WithAmmo.shooterPowerOn).toBe(true);

    // 5s Chassis Overpower Cut -> ONLY chassis rail OFF; gimbal & shooter STAY ON!
    expect(ref.applyChassisOverpower(3)).toBe(true);
    const r3Cut = getRobot(ref, 3);
    expect(r3Cut.isDisabled).toBe(true);
    expect(r3Cut.chassisPowerOn).toBe(false);
    expect(r3Cut.gimbalPowerOn).toBe(true);
    expect(r3Cut.shooterPowerOn).toBe(true);

    // Advance 5.1s -> chassis cut clears, all 3 rails restored
    ref.advance(5.1);
    const r3Recovered = getRobot(ref, 3);
    expect(r3Recovered.chassisCutSeconds).toBe(0);
    expect(r3Recovered.chassisPowerOn).toBe(true);
    expect(r3Recovered.gimbalPowerOn).toBe(true);
    expect(r3Recovered.shooterPowerOn).toBe(true);

    // Sentry Yellow Card -> 2s chassis cut ONLY (gimbal & shooter STAY ON)
    expect(ref.issueYellowCard(7)).toBe(true);
    const r7Cut = getRobot(ref, 7);
    expect(r7Cut.chassisCutSeconds).toBeGreaterThan(0);
    expect(r7Cut.chassisPowerOn).toBe(false);
    expect(r7Cut.gimbalPowerOn).toBe(true);
    expect(r7Cut.shooterPowerOn).toBe(true);

    // The sentry's teammates have power, but cannot fire during their 2 s screen block.
    const blocked = getRobot(ref, 3);
    expect(blocked.screenBlockSeconds).toBe(2);
    expect(blocked.shooterPowerOn).toBe(true);
    expect(ref.tryFire(3, 24).allowed).toBe(false);
    expect(getRobot(ref, 3)).toMatchObject({
      ammoRemaining: blocked.ammoRemaining,
      currentHeat: blocked.currentHeat,
    });
    ref.advance(2);
    expect(getRobot(ref, 3).screenBlockSeconds).toBe(0);
    expect(getRobot(ref, 7).chassisPowerOn).toBe(true);

    // Overheat lock on R3 -> ONLY shooter rail OFF; chassis & gimbal STAY ON!
    for (let i = 0; i < 12; i++) {
      ref.tryFire(3, 24);
    }
    const r3Overheated = getRobot(ref, 3);
    expect(r3Overheated.isHeatLocked).toBe(true);
    expect(r3Overheated.isDisabled).toBe(true);
    expect(r3Overheated.chassisPowerOn).toBe(true);
    expect(r3Overheated.gimbalPowerOn).toBe(true);
    expect(r3Overheated.shooterPowerOn).toBe(false);

    // Robot Dead (hp = 0) -> ALL 3 rails OFF
    ref.applyCommand('set-hp', 4, 0);
    const r4Dead = getRobot(ref, 4);
    expect(r4Dead.hp).toBe(0);
    expect(r4Dead.chassisPowerOn).toBe(false);
    expect(r4Dead.gimbalPowerOn).toBe(false);
    expect(r4Dead.shooterPowerOn).toBe(false);

    // Red-Card Ejected -> ALL 3 rails OFF
    expect(ref.issueRedCard(103)).toBe(true);
    const b3Ejected = getRobot(ref, 103);
    expect(b3Ejected.isRedCardEjected).toBe(true);
    expect(b3Ejected.chassisPowerOn).toBe(false);
    expect(b3Ejected.gimbalPowerOn).toBe(false);
    expect(b3Ejected.shooterPowerOn).toBe(false);

    // Offline robot -> ALL 3 rails OFF
    ref.setRobotOnline(104, false);
    const b4Offline = getRobot(ref, 104);
    expect(b4Offline.chassisPowerOn).toBe(false);
    expect(b4Offline.gimbalPowerOn).toBe(false);
    expect(b4Offline.shooterPowerOn).toBe(false);

    // Match Settlement -> ALL 3 rails OFF even for alive/online/loaded robots
    ref.abortMatch('red');
    const r3Settled = getRobot(ref, 3);
    expect(r3Settled.isAlive).toBe(true);
    expect(r3Settled.isOnline).toBe(true);
    expect(r3Settled.chassisPowerOn).toBe(false);
    expect(r3Settled.gimbalPowerOn).toBe(false);
    expect(r3Settled.shooterPowerOn).toBe(false);

    // FreeRoam (`lab_flat`) keeps all 3 rails ON & firing allowed even with 0 ammo
    const freeRef = new RefereeEngine2027('lab_flat');
    const freeSnap = freeRef.getSnapshot();
    const freeR3 = getRobot(freeRef, 3);
    expect(freeR3.chassisPowerOn).toBe(true);
    expect(freeR3.gimbalPowerOn).toBe(true);
    expect(freeR3.shooterPowerOn).toBe(true);
    expect(
      resolveRobotPowerRails(
        { ...freeR3, ammoRemaining: 0, ammoReserve: 0, chassisPowerOn: undefined, gimbalPowerOn: undefined, shooterPowerOn: undefined },
        freeSnap,
      ),
    ).toEqual({ chassisPowerOn: true, gimbalPowerOn: true, shooterPowerOn: true });
    expect(freeRef.tryFire(3, 24).allowed).toBe(true);
  });

  it('renders accurate BottomLeftStatusPanel & TildeDiagnosticsModal ON/OFF LED states for all 3 rails', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);

    // 1. Zero-ammo in live match -> chassis ON, gimbal ON, shooter (17mm & 42mm) OFF!
    const snapZero = ref.getSnapshot();
    const r3Zero = snapZero.robots.find((r) => r.robotId === 3)!;
    const htmlZero = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: r3Zero,
        snapshot: snapZero,
      }),
    );
    expect(htmlZero).toContain('data-module-item="chassis" data-module-state="online" data-module-online="true"');
    expect(htmlZero).toContain('data-module-item="gimbal" data-module-state="online" data-module-online="true"');
    expect(htmlZero).toContain('data-module-item="shooter" data-module-state="offline" data-module-online="false"');

    const tildeZero = computeDiagnosticModules(r3Zero, undefined, snapZero);
    expect(tildeZero.find((m) => m.key === 'chassisPower')?.online).toBe(true);
    expect(tildeZero.find((m) => m.key === 'gimbalPower')?.online).toBe(true);
    expect(tildeZero.find((m) => m.key === 'shooterPower')?.online).toBe(false);

    // Hero #1 (42mm) with zero ammo in live match -> 42mm电源 OFF while chassis & gimbal stay ON
    const r1Zero = snapZero.robots.find((r) => r.robotId === 1)!;
    const heroItems = computeModuleStatus11(r1Zero, snapZero);
    expect(heroItems.find((i) => i.key === 'shooter')?.label).toBe('42mm电源');
    expect(heroItems.find((i) => i.key === 'shooter')?.online).toBe(false);
    expect(heroItems.find((i) => i.key === 'chassis')?.online).toBe(true);
    expect(heroItems.find((i) => i.key === 'gimbal')?.online).toBe(true);

    // 2. Chassis cut (with ammo > 0) -> ONLY chassis OFF (`fault`), gimbal & shooter STAY ON!
    grantAmmoViaSupply(ref, 3, 50);
    ref.applyChassisOverpower(3);
    const snapCut = ref.getSnapshot();
    const r3Cut = snapCut.robots.find((r) => r.robotId === 3)!;
    expect(r3Cut.isDisabled).toBe(true); // Even when isDisabled is true, gimbal & shooter MUST stay ON!
    const htmlCut = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: r3Cut,
        snapshot: snapCut,
      }),
    );
    expect(htmlCut).toContain('data-module-item="chassis" data-module-state="fault" data-module-online="false"');
    expect(htmlCut).toContain('data-module-item="gimbal" data-module-state="online" data-module-online="true"');
    expect(htmlCut).toContain('data-module-item="shooter" data-module-state="online" data-module-online="true"');

    const tildeCutHtml = renderToStaticMarkup(
      React.createElement(TildeDiagnosticsModal, { localRobot: r3Cut, snapshot: snapCut }),
    );
    expect(tildeCutHtml).toContain('data-diag-module="chassisPower" data-diag-online="false"');
    expect(tildeCutHtml).toContain('data-diag-module="gimbalPower" data-diag-online="true"');
    expect(tildeCutHtml).toContain('data-diag-module="shooterPower" data-diag-online="true"');

    // 3. Red card -> ALL 3 rails OFF in both BottomLeftStatusPanel and TildeDiagnosticsModal
    ref.issueRedCard(3);
    const snapRed = ref.getSnapshot();
    const r3Red = snapRed.robots.find((r) => r.robotId === 3)!;
    const htmlRed = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: r3Red,
        snapshot: snapRed,
      }),
    );
    expect(htmlRed).toContain('data-module-item="chassis" data-module-state="offline" data-module-online="false"');
    expect(htmlRed).toContain('data-module-item="gimbal" data-module-state="offline" data-module-online="false"');
    expect(htmlRed).toContain('data-module-item="shooter" data-module-state="offline" data-module-online="false"');

    const tildeRed = computeDiagnosticModules(r3Red, undefined, snapRed);
    expect(tildeRed.find((m) => m.key === 'chassisPower')?.online).toBe(false);
    expect(tildeRed.find((m) => m.key === 'gimbalPower')?.online).toBe(false);
    expect(tildeRed.find((m) => m.key === 'shooterPower')?.online).toBe(false);
  });

  it('enforces 3-rail cutoffs on WebLocalSession Direct Control (chassis drive, gimbal aim, shooter fire) and allows FreeRoam practice', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      initialProfileId: 'wheel_leg',
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    session.applyRefereeCommand('start-running');

    // 1. Zero ammo in InProgress: chassis & gimbal work, shooter CANNOT fire
    const firedShots: number[] = [];
    session.subscribeShotFired((s) => firedShots.push(s.id));

    const startPhys = session.getPhysicsBridge().getRobotState(3)!;
    const startYaw = startPhys.gimbalWorldYawRad;
    const startPos = { ...startPhys.position };

    session.pushInput({
      ...EMPTY_DIRECT_INPUT,
      cameraMode: 1,
      moveForward: 1,
      gimbalYawDeltaRad: 0.2,
      firePrimary: true,
    });
    session.stepFrame(0.05);

    const afterZeroAmmo = session.getPhysicsBridge().getRobotState(3)!;
    expect(Math.hypot(afterZeroAmmo.position.x - startPos.x, afterZeroAmmo.position.y - startPos.y)).toBeGreaterThan(0.001);
    expect(afterZeroAmmo.gimbalWorldYawRad).not.toBeCloseTo(startYaw, 3);
    expect(firedShots).toHaveLength(0);

    // 2. Grant ammo via Supply Zone + trigger 5s chassis overpower cut -> chassis frozen, gimbal STILL turns & shooter STILL fires!
    grantAmmoViaSupply(session.getRefereeEngine(), 3, 50);
    session.getRefereeEngine().applyChassisOverpower(3);
    // Let residual velocity settle to 0
    for (let i = 0; i < 40; i++) {
      session.pushInput({ ...EMPTY_DIRECT_INPUT, cameraMode: 1 });
      session.stepFrame(0.02);
    }
    const beforeCutDrive = session.getPhysicsBridge().getRobotState(3)!;
    const cutStartPos = { ...beforeCutDrive.position };
    const cutStartYaw = beforeCutDrive.gimbalWorldYawRad;

    session.pushInput({
      ...EMPTY_DIRECT_INPUT,
      cameraMode: 1,
      moveForward: 1,
      spinTop: true,
      gimbalYawDeltaRad: 0.15,
      firePrimary: true,
    });
    session.stepFrame(0.05);

    const afterCutDrive = session.getPhysicsBridge().getRobotState(3)!;
    expect(Math.hypot(afterCutDrive.position.x - cutStartPos.x, afterCutDrive.position.y - cutStartPos.y)).toBeLessThan(1e-4);
    expect(Math.abs(afterCutDrive.angularVelocity.z)).toBeLessThan(1e-4);
    expect(afterCutDrive.gimbalWorldYawRad).not.toBeCloseTo(cutStartYaw, 3);
    expect(firedShots.length).toBeGreaterThanOrEqual(1);

    // 3. Robot dead (hp = 0) -> chassis, gimbal, AND shooter ALL blocked!
    const shotsBeforeDead = firedShots.length;
    session.applyRefereeCommand('set-hp', 3, 0);
    const deadBefore = session.getPhysicsBridge().getRobotState(3)!;
    const deadPos = { ...deadBefore.position };
    const deadYaw = deadBefore.gimbalWorldYawRad;

    session.pushInput({
      ...EMPTY_DIRECT_INPUT,
      cameraMode: 1,
      moveForward: 1,
      spinTop: true,
      gimbalYawDeltaRad: 0.3,
      gimbalPitchDeltaRad: 0.2,
      firePrimary: true,
    });
    session.stepFrame(0.05);

    const deadAfter = session.getPhysicsBridge().getRobotState(3)!;
    expect(Math.hypot(deadAfter.position.x - deadPos.x, deadAfter.position.y - deadPos.y)).toBeLessThan(1e-4);
    expect(deadAfter.gimbalWorldYawRad).toBeCloseTo(deadYaw, 6);
    expect(firedShots.length).toBe(shotsBeforeDead);

    // 4. FreeRoam (`lab_flat`) with 0 ammo -> all 3 rails ON & firing works!
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    const shotsBeforeFree = firedShots.length;
    session.pushInput({
      ...EMPTY_DIRECT_INPUT,
      cameraMode: 1,
      moveForward: 1,
      firePrimary: true,
    });
    session.stepFrame(0.05);
    expect(firedShots.length).toBe(shotsBeforeFree + 1);
    session.dispose();
  });

  it('syncs 3-rail states accurately through 0x0201 telemetry and multiplayer MatchTick proto codec', async () => {
    const hostRef = new RefereeEngine2027('rmuc2027_7v7');
    hostRef.skipToStage(MATCH_STAGE.InProgress);
    // R3: 0 ammo -> shooter OFF, chassis & gimbal ON
    grantAmmoViaSupply(hostRef, 4, 40);
    hostRef.applyChassisOverpower(4); // R4: chassis cut -> chassis OFF, gimbal & shooter ON
    hostRef.issueRedCard(103); // B3: red card -> all 3 OFF

    const hostSnap = hostRef.getSnapshot();

    // 0x0201 live oscilloscope telemetry for R3 (zero ammo)
    const liveR3 = deriveLiveRefereeValues({
      matchSnapshot: hostSnap,
      selectedRobotId: 3,
      perfStats: DEFAULT_PERF,
      mcuBoards: [],
      controlSource: 'direct',
      timeSec: 10,
      rawSample: {},
    });
    expect(liveR3.power_management_gimbal_output).toBe(1);
    expect(liveR3.power_management_chassis_output).toBe(1);
    expect(liveR3.power_management_shooter_output).toBe(0);

    // 0x0201 for B3 (red card)
    const liveB3 = deriveLiveRefereeValues({
      matchSnapshot: hostSnap,
      selectedRobotId: 103,
      perfStats: DEFAULT_PERF,
      mcuBoards: [],
      controlSource: 'direct',
      timeSec: 10,
      rawSample: {},
    });
    expect(liveB3.power_management_gimbal_output).toBe(0);
    expect(liveB3.power_management_chassis_output).toBe(0);
    expect(liveB3.power_management_shooter_output).toBe(0);

    // Multiplayer wire round-trip: Host MatchTick -> Proto3 bytes -> Guest WebLocalSession
    const tick = buildMatchTickFromSnapshot(hostSnap, 42, Date.now(), { referee: hostRef });
    const decoded = decodeEnvelope(encodeEnvelope({ matchTick: tick }));
    expect(decoded.matchTick).toBeDefined();

    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
    });
    await guestSession.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    guestSession.applyAuthoritativeMatchTick(decoded.matchTick!);
    const guestSnap = guestSession.getLatestMatchSnapshot();

    const guestR3 = guestSnap.robots.find((r) => r.robotId === 3)!;
    const guestR4 = guestSnap.robots.find((r) => r.robotId === 4)!;
    const guestB3 = guestSnap.robots.find((r) => r.robotId === 103)!;

    expect(resolveRobotPowerRails(guestR3, guestSnap)).toEqual({
      chassisPowerOn: true,
      gimbalPowerOn: true,
      shooterPowerOn: false,
    });
    expect(resolveRobotPowerRails(guestR4, guestSnap)).toEqual({
      chassisPowerOn: false,
      gimbalPowerOn: true,
      shooterPowerOn: true,
    });
    expect(resolveRobotPowerRails(guestB3, guestSnap)).toEqual({
      chassisPowerOn: false,
      gimbalPowerOn: false,
      shooterPowerOn: false,
    });

    // Guest Settlement sync cuts all 3 rails
    hostRef.abortMatch('red');
    const settleTick = buildMatchTickFromSnapshot(hostRef.getSnapshot(), 43, Date.now(), {
      referee: hostRef,
    });
    guestSession.applyAuthoritativeMatchTick(decodeEnvelope(encodeEnvelope({ matchTick: settleTick })).matchTick!);
    const settledSnap = guestSession.getLatestMatchSnapshot();
    expect(settledSnap.stage).toBe(MatchStage.Settlement);
    expect(settledSnap.robots.find((r) => r.robotId === 3)?.chassisPowerOn).toBe(false);
    expect(settledSnap.robots.find((r) => r.robotId === 3)?.gimbalPowerOn).toBe(false);
    expect(settledSnap.robots.find((r) => r.robotId === 3)?.shooterPowerOn).toBe(false);

    guestSession.dispose();
  });
});
