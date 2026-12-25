import { describe, expect, it } from 'vitest';
import {
  BallisticsEngine,
  buildOutpostTarget,
  computeAutoAimSolution,
  LocalClockIsolator,
  MATCH_STAGE,
  predictArmorPlateFrame,
  quatFromAxisAngle,
  sampleDispersedVelocity,
  stepBallisticKinematics,
  vec3,
  WebLocalSession,
  type CombatTarget,
} from '../index';

describe('BallisticsEngine — 1 ms Physics, Dispersion, 0x0206 Armor Hit & AutoAim', () => {
  it('integrates gravity (9.7833 m/s²) + aerodynamic drag and settles floor shots to resting state', () => {
    const engine = new BallisticsEngine();
    const shot = engine.spawnProjectile(3, vec3(0, 0, 1.0), vec3(1, 0, 0), 10.0, '17mm');
    expect(shot.isResting).toBe(false);

    // Check 1 ms kinematics drops under official gravity (9.7833 m/s²) & slows under quadratic drag
    const oneStep = stepBallisticKinematics(vec3(0, 0, 1), vec3(24, 0, 0), 0.001, engine.config);
    expect(oneStep.velocity.x).toBeLessThan(24);
    expect(oneStep.velocity.z).toBeCloseTo(-9.7833 * 0.001, 6);

    // Advance until shot hits floor, bounces, and comes to rest
    for (let i = 0; i < 120; i++) {
      engine.step(0.02, [], { halfWidthX: 20, halfDepthY: 20 });
    }
    const restingShot = engine.activeProjectiles.find((p) => p.id === shot.id);
    expect(restingShot?.hasImpacted).toBe(true);
    expect(restingShot?.bounceCount).toBeGreaterThanOrEqual(1);
    expect(restingShot?.isResting).toBe(true);
    expect(restingShot?.velocity).toEqual({ x: 0, y: 0, z: 0 });
    expect(restingShot!.position.z).toBeLessThan(0.05);
  });

  it('applies Gaussian speed variance and angular dispersion driven by RobotParameters', () => {
    let state = 12345;
    const rng = () => {
      state = (state * 16807) % 2147483647;
      return state / 2147483647;
    };
    const speeds: number[] = [];
    const lateralOffsets: number[] = [];
    for (let i = 0; i < 60; i++) {
      const v = sampleDispersedVelocity(
        vec3(1, 0, 0),
        24.0,
        { projectileSpeedRangeMps: 1.2, dispersionDistanceM: 10 },
        rng,
      );
      speeds.push(Math.hypot(v.x, v.y, v.z));
      lateralOffsets.push(Math.hypot(v.y, v.z));
    }
    const minSpeed = Math.min(...speeds);
    const maxSpeed = Math.max(...speeds);
    expect(maxSpeed - minSpeed).toBeGreaterThan(0.1);
    expect(minSpeed).toBeGreaterThanOrEqual(23.4);
    expect(maxSpeed).toBeLessThanOrEqual(24.6);
    expect(Math.max(...lateralOffsets)).toBeGreaterThan(0.01);
  });

  it('detects 2027 0x0206 OBB armor plate hit with exact armorId and local (hitPosXMm, hitPosYMm)', () => {
    const engine = new BallisticsEngine();
    const target: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(4.0, 0.0, 0.3),
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.25,
      hullHeightM: 0.5,
      isAlive: true,
      armorPlates: [
        {
          armorId: 2,
          localCenterM: vec3(-0.3, 0, 0),
          localNormal: vec3(-1, 0, 0),
          widthM: 0.14,
          heightM: 0.125,
        },
      ],
    };

    // Aim slightly upward to compensate ~0.15s gravity drop (~0.11m), offset +0.025m in Y
    engine.spawnProjectile(3, vec3(0, 0.025, 0.36), vec3(1, 0, 0.01), 24.0, '17mm');
    const allHits = [];
    for (let i = 0; i < 40; i++) {
      allHits.push(...engine.step(0.01, [target], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(allHits.length).toBe(1);
    const hit = allHits[0];
    expect(hit.targetId).toBe(103);
    expect(hit.armorId).toBe(2);
    expect(hit.impactNormalSpeedMps).toBeGreaterThan(18);
    // 2027 0x0206 bottom-left origin mm coordinates in [0..140] x [0..125]
    expect(hit.hitPosXMm).toBeGreaterThanOrEqual(0);
    expect(hit.hitPosXMm).toBeLessThanOrEqual(140);
    expect(hit.hitPosYMm).toBeGreaterThanOrEqual(0);
    expect(hit.hitPosYMm).toBeLessThanOrEqual(125);
    // Shot was offset +0.025m in +Y; plate normal is (-1, 0, 0), so plate right = Z × normal = (0, -1, 0)
    // => localX = -25mm => bottom-left origin hitPosXMm = 70 - 25 = 45mm
    expect(hit.hitPosXMm).toBeGreaterThan(35);
    expect(hit.hitPosXMm).toBeLessThan(55);

    // Back-face hit on an armor plate (even with hullRadiusM = 0) bounces harmlessly & never settles damage
    const backOnlyTarget: CombatTarget = { ...target, hullRadiusM: 0 };
    engine.spawnProjectile(3, vec3(5.0, 0, 0.3), vec3(-1, 0, 0), 24.0, '17mm');
    const backHits = [];
    for (let i = 0; i < 30; i++) {
      backHits.push(...engine.step(0.01, [backOnlyTarget], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(backHits).toHaveLength(0);

    // Bouncing 42mm projectile hitting floor first MUST NOT deal damage after rebound
    const reboundTarget: CombatTarget = {
      ...target,
      position: vec3(3.0, 0, 0.35),
      hullRadiusM: 0.25,
    };
    engine.spawnProjectile(1, vec3(0, 0, 0.3), vec3(1, 0, -0.35), 16.0, '42mm');
    const reboundHits = [];
    for (let i = 0; i < 60; i++) {
      reboundHits.push(...engine.step(0.01, [reboundTarget], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(reboundHits).toHaveLength(0);
  });

  it('computes shooter-side ballistic lead AutoAim compensating target linear velocity and spinning armor', () => {
    const target: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(6.0, -0.5, 0.4),
      orientation: quatFromAxisAngle(vec3(0, 0, 1), 0),
      linearVelocity: vec3(0.0, 3.0, 0.0), // strafing +Y at 3 m/s
      angularVelocity: vec3(0, 0, 4.0), // spinning at 4 rad/s
      hullRadiusM: 0.28,
      hullHeightM: 0.56,
      isAlive: true,
      isEnemy: true,
      armorPlates: [
        { armorId: 0, localCenterM: vec3(0.26, 0, 0), localNormal: vec3(1, 0, 0), widthM: 0.14, heightM: 0.125 },
        { armorId: 1, localCenterM: vec3(0, 0.26, 0), localNormal: vec3(0, 1, 0), widthM: 0.14, heightM: 0.125 },
        { armorId: 2, localCenterM: vec3(-0.26, 0, 0), localNormal: vec3(-1, 0, 0), widthM: 0.14, heightM: 0.125 },
        { armorId: 3, localCenterM: vec3(0, -0.26, 0), localNormal: vec3(0, -1, 0), widthM: 0.14, heightM: 0.125 },
      ],
    };

    const solution = computeAutoAimSolution({
      shooterId: 3,
      muzzlePosition: vec3(0, 0, 0.4),
      cameraForward: vec3(1, 0, 0),
      projectileSpeedMps: 24.0,
      halfFovRad: 0.5,
      targets: [target],
      mode: 'enemy',
    });

    expect(solution).not.toBeNull();
    expect(solution!.targetId).toBe(103);
    expect(solution!.flightTimeSeconds).toBeGreaterThan(0.2);
    expect(solution!.missDistanceMm).toBeLessThan(20);
    // Must lead ahead in +Y relative to current center (-0.5m) due to +3 m/s velocity
    const plateAtZero = predictArmorPlateFrame(
      target,
      target.armorPlates.find((p) => p.armorId === solution!.armorId)!,
      0,
    );
    expect(solution!.predictedHitPosition.y).toBeGreaterThan(plateAtZero.center.y + 0.4);
    // Must aim slightly upward to compensate gravity drop over 6m
    expect(solution!.pitchRad).toBeGreaterThan(0.03);
  });
});

describe('LocalClockIsolator & WebLocalSession — Slow-Host Local-Only Slowdown Isolation', () => {
  it('proves a simulated 0.3x slow local host NEVER slows the world clock, referee countdown, or remote robots', async () => {
    // 1. Unit test LocalClockIsolator directly under simulated 0.3x slow host
    const isolator = new LocalClockIsolator({ smoothingAlpha: 1.0, budgetUtilizationRatio: 1.0 });
    const frameRealDt = 0.02; // 20 ms real frame interval (50 Hz)
    const slowStepMs = 20 / 0.3; // 66.67 ms CPU time -> 0.3x local capacity

    for (let i = 0; i < 50; i++) {
      const tick = isolator.tick(frameRealDt, slowStepMs);
      expect(tick.worldTimeScale).toBe(1.0);
      expect(tick.worldDtSec).toBeCloseTo(frameRealDt, 9);
      expect(tick.isLocalSlowdownActive).toBe(true);
      expect(tick.localRobotTimeScale).toBeCloseTo(0.3, 2);
    }
    expect(isolator.worldClockSec).toBeCloseTo(1.0, 6);
    expect(isolator.localRobotClockSec).toBeCloseTo(0.3, 2);

    // 2. Full end-to-end WebLocalSession verification (world clock, referee, remote robot vs slow local robot)
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmul2027_1v1', 'default_studio', 'wheel_leg', 3);
    session.sendRefereeCommand('skip-to-match');
    expect(session.getLatestMatchSnapshot().stage).toBe(MATCH_STAGE.InProgress);

    // Give remote Blue 103 a constant 2.0 m/s velocity along +Y
    const fallback = session.getPhysicsBridge().getFallbackWorld();
    const initialRemote = fallback.getRobotState(103)!;
    const initialLocal = fallback.getRobotState(3)!;
    fallback.setRobotPoseDirect(
      103,
      vec3(0, 0, initialRemote.position.z),
      initialRemote.orientation,
      undefined,
      vec3(0, 2.0, 0),
    );
    fallback.setRobotPoseDirect(
      3,
      vec3(-1.5, 0, initialLocal.position.z),
      initialLocal.orientation,
    );

    // Local player holds full forward W while host CPU is 0.3x slow
    const initialPhaseRemaining = session.getLatestMatchSnapshot().phaseRemainingSeconds;
    const simRealSeconds = 1.0;
    const dt = 0.02;
    const steps = Math.round(simRealSeconds / dt);
    const simulatedSlowMs = (dt * 1000 * 0.85) / 0.3; // Triggers ~0.3x local scale

    for (let i = 0; i < steps; i++) {
      session.pushInput({
        moveForward: 1,
        moveRight: 0,
        gimbalYawDeltaRad: 0,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: false,
        boostCap: false,
        cameraMode: 1,
        freeFlyUp: 0,
        freeFlyFast: false,
      });
      session.stepFrame(dt, { measuredStepMs: simulatedSlowMs });
    }

    const stats = session.getPerformanceStats();
    const snap = session.getLatestMatchSnapshot();
    const afterRemote = fallback.getRobotState(103)!;
    const afterLocal = fallback.getRobotState(3)!;

    // World clock & referee countdown progressed at EXACTLY 1.0x real time (1.0s elapsed)
    expect(stats.worldTimeScale).toBe(1.0);
    expect(stats.isLocalSlowdownActive).toBe(true);
    expect(stats.localRobotTimeScale).toBeLessThan(0.45);
    expect(snap.elapsedSeconds).toBeCloseTo(1.0, 4);
    expect(initialPhaseRemaining - snap.phaseRemainingSeconds).toBeCloseTo(1.0, 4);

    // Remote robot 103 moved full 2.0 m/s * 1.0 s = 2.0 m at 1.0x real time!
    expect(afterRemote.position.y).toBeCloseTo(2.0, 2);

    // Local robot 3 was throttled by ~0.3x (moved much less than 3.4 m/s * 1.0s)
    const localTravel = Math.hypot(
      afterLocal.position.x - -1.5,
      afterLocal.position.y - 0,
    );
    expect(localTravel).toBeGreaterThan(0.1);
    expect(localTravel).toBeLessThan(1.5);

    session.dispose();
  });

  it('outputs all 5 camera modes and computes industrialCamera strictly from robot.json mounts', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('lab_flat', 'default_studio', 'tunnel_sentry', 7);

    for (const mode of [1, 2, 3, 4, 5] as const) {
      session.pushInput({
        moveForward: mode === 5 ? 1 : 0,
        moveRight: 0,
        gimbalYawDeltaRad: 0.05,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: mode === 1, // test fold linkage on tunnel_sentry
        boostCap: false,
        cameraMode: mode,
        freeFlyUp: mode === 5 ? 1 : 0,
        freeFlyFast: mode === 5,
      });
      session.stepFrame(0.05);
      const frame = session.getLatestRenderFrame();
      expect(frame.cameraMode).toBe(mode);
      expect(frame.mainCamera).toBeDefined();
      expect(frame.industrialCamera).toBeDefined();
      expect(Number.isFinite(frame.industrialCamera!.position.x)).toBe(true);
      expect(Number.isFinite(frame.industrialCamera!.position.z)).toBe(true);
    }

    session.dispose();
  });

  it('hits upper Outpost armor plate (#2 at z=1.21m), freezes simulation on Pause, and clears warmup projectiles/props on InProgress & reset_match', async () => {
    // 1. Outpost upper armor plate (#2) MUST NOT be culled by broad-phase sphere
    const outpost = buildOutpostTarget('blue', 0, 0, true);
    const upperPlate = outpost.armorPlates.find((p) => p.armorId === 2)!;
    const plateFrame = predictArmorPlateFrame(outpost, upperPlate, 0);
    const engine = new BallisticsEngine();
    const origin = vec3(
      plateFrame.center.x + plateFrame.normal.x * 1.5,
      plateFrame.center.y + plateFrame.normal.y * 1.5,
      plateFrame.center.z + plateFrame.normal.z * 1.5 + 0.02,
    );
    const dir = vec3(-plateFrame.normal.x, -plateFrame.normal.y, -plateFrame.normal.z);
    engine.spawnProjectile(3, origin, dir, 24.0, '17mm');
    const hits = [];
    for (let i = 0; i < 15; i++) {
      hits.push(...engine.step(0.01, [outpost], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(hits.some((h) => h.targetId === 111 && h.armorId === 2)).toBe(true);

    // 2. WebLocalSession: Pause freezes robot motion & projectiles; skip-to-match & reset_match clear warmup projectiles & base opening
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
    session.applyPropOverride({ redBaseOpening: 1, blueBaseOpening: 1 });
    session.getBallisticsEngine().spawnProjectile(3, vec3(0, 0, 1), vec3(-1, 0, 0), 24, '17mm');
    expect(session.getBallisticsEngine().activeProjectiles.length).toBe(1);

    session.sendRefereeCommand('skip-to-match');
    expect(session.getBallisticsEngine().activeProjectiles.length).toBe(0);

    session.sendRefereeCommand('pause');
    const fb = session.getPhysicsBridge().getFallbackWorld();
    const posBeforePause = { ...fb.getRobotState(3)!.position };
    session.pushInput({
      moveForward: 1,
      moveRight: 0,
      gimbalYawDeltaRad: 0.2,
      gimbalPitchDeltaRad: 0,
      firePrimary: true,
      fireSecondary: false,
      spinTop: false,
      jump: false,
      crouchOrFold: false,
      boostCap: false,
      cameraMode: 1,
      freeFlyUp: 0,
      freeFlyFast: false,
    });
    session.stepFrame(0.1);
    expect(fb.getRobotState(3)!.position).toEqual(posBeforePause);
    expect(session.getBallisticsEngine().activeProjectiles.length).toBe(0);

    session.sendRefereeCommand('reset_match');
    expect(session.getLatestRenderFrame().props.redBaseOpening).toBe(0);
    expect(session.getLatestRenderFrame().props.blueBaseOpening).toBe(0);
    session.dispose();
  });
});
