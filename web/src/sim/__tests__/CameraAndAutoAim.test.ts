import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { describe, expect, it, vi } from 'vitest';
import type { ExtendedDirectControlInput } from '@/contracts';
import {
  BallisticsEngine,
  buildBaseTarget,
  buildOutpostTarget,
  buildPowerRuneTarget,
  CameraStateMachine,
  computeAutoAimProjection,
  computeAutoAimSolution,
  computeMenuOrbitPose,
  computeRobotMountPosesWorld,
  crossVec3,
  DEFAULT_AUTO_AIM_FOV_DEG,
  DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG,
  DEG_TO_RAD,
  directionFromYawPitch,
  distanceVec3,
  normalizeVec3,
  quatFromAxisAngle,
  RobotManifestRegistry,
  SpectatorCameraStateMachine,
  subVec3,
  vec3,
  WEB_AUTO_AIM_17MM_SPEED_MPS,
  WEB_AUTO_AIM_42MM_SPEED_MPS,
  WEB_AUTO_AIM_DEFAULT_FOV_DEG,
  WebLocalSession,
  WebSimpleAutoAim,
  willBallisticShotHit,
  type CombatTarget,
  type PhysicsRobotState,
} from '../index';

function idleInput(
  cameraMode: 1 | 2 | 3 | 4 | 5 = 1,
  patch: Partial<ExtendedDirectControlInput> = {},
): ExtendedDirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    crouchOrFold: false,
    wantFold: false,
    legStance: 'middle',
    cameraMode,
    freeFlyUp: 0,
    freeFlyFast: false,
    wheelDelta: 0,
    ...patch,
  };
}

function makeDummyRobot(profileId: 'wheel_leg' | 'tunnel_sentry', yawRad = 0): PhysicsRobotState {
  return {
    robotId: 3,
    team: 'red',
    profileId,
    position: vec3(2.0, 0.5, 0.28),
    orientation: quatFromAxisAngle(vec3(0, 0, 1), yawRad),
    linearVelocity: vec3(0, 0, 0),
    angularVelocity: vec3(0, 0, 0),
    gimbalWorldYawRad: yawRad,
    gimbalPitchRad: 0,
    joints:
      profileId === 'tunnel_sentry'
        ? { yaw1_joint: 0, pitch1_joint: 1.145, yaw2_joint: Math.PI * 0.5, pitch2_joint: -1.145 }
        : { left_hip_joint: 0, left_knee_joint: 0, right_hip_joint: 0, right_knee_joint: 0 },
    isGrounded: true,
    isFolded: false,
    legHeightM: 0.22,
    chassisPowerWatts: 0,
    superCapEnergyRatio: 1,
    bufferEnergyJ: 60,
    chassisCutSeconds: 0,
  };
}

describe('CameraStateMachine — Native 1-5 Numbering, OrbitMenu & SpectatorCameraStateMachine', () => {
  const registry = new RobotManifestRegistry();
  it('keeps TPV locked to the driving pose through repeats, variable steps, jump and respawn', () => {
    const cam = new CameraStateMachine();
    cam.configureArena('rmuc2027_7v7', 2);
    const robot = makeDummyRobot('wheel_leg', 0);
    const manifest = registry.getSync('wheel_leg');
    const relative = (dt: number) => {
      const { mainCamera } = cam.update(dt, idleInput(2), robot, manifest);
      return subVec3(mainCamera.position, robot.position);
    };
    const initial = relative(0.016);
    for (const [x, z, dt] of [[0.04, 0.3, 0.018], [0.04, 0.3, 0.006], [0.13, 0.7, 0.031], [-6, 0.3, 0.012]]) {
      robot.position = vec3(x, 0, z);
      expect(distanceVec3(relative(dt), initial)).toBeLessThan(1e-8);
    }
    robot.gimbalWorldYawRad += 0.5;
    expect(distanceVec3(relative(0.006), initial)).toBeGreaterThan(0.2);
  });


  it('hydrates a session lens at the first frame and applies edits on the next arena tick', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false, autoRunLoop: false, initialCameraMode: 1,
      renderQuality: { cameraFovDeg: 82 },
    });
    try {
      expect(session.getLatestRenderFrame().mainCamera.fovDeg).toBe(82);
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
      expect(session.getLatestRenderFrame().mainCamera.fovDeg).toBe(82);
      session.setRenderQuality({ cameraFovDeg: 91 });
      session.stepFrame(0.016);
      const { mainCamera, industrialCamera } = session.getLatestRenderFrame();
      expect(mainCamera.fovDeg).toBe(91);
      expect(industrialCamera?.fovDeg).toBe(DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG);
    } finally {
      session.dispose();
    }
  });

  it('updates the live main lens across all views without changing the industrial lens', () => {
    const cam = new CameraStateMachine();
    cam.configureArena('rmuc2027_7v7', 1);
    const robot = makeDummyRobot('wheel_leg', 0);
    const manifest = registry.getSync('wheel_leg');
    for (const mode of [1, 2, 3, 4, 5] as const) {
      for (const [value, expected] of [[82, 82], [68, 68], [120, 105], [20, 45]]) {
        cam.setFovDeg(value);
        const frame = cam.update(0.016, idleInput(mode), robot, manifest);
        expect(frame.mainCamera.fovDeg).toBe(expected);
        expect(frame.industrialCamera?.fovDeg).toBe(DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG);
      }
    }
    cam.setOrbitMenuActive(true);
    cam.setFovDeg(75);
    expect(cam.update(0.016, idleInput(5), robot, manifest).mainCamera.fovDeg).toBe(75);
  });

  it('implements exact native 1=FPV, 2=TPV (+wheel zoom), 3=Broadcast (Red left), 4=TopDown (Red left / -Y top), 5=FreeFly', () => {
    const cam = new CameraStateMachine();
    cam.configureArena('rmuc2027_7v7', 1);
    const robot = makeDummyRobot('wheel_leg', 0);
    const manifest = registry.getSync('wheel_leg');

    // Mode 1 = FPV (eye mounted on robot turret, near robot position)
    const m1 = cam.update(0.016, idleInput(1), robot, manifest);
    expect(cam.currentMode).toBe(1);
    expect(distanceVec3(m1.mainCamera.position, robot.position)).toBeLessThan(0.5);
    expect(m1.mainCamera.fovDeg).toBeCloseTo(manifest.mounts.fpv.fovDeg, 4);
    // Industrial aimbot camera defaults to 56 deg (native backend/render/core/quality.hpp:64)
    expect(m1.industrialCamera).toBeDefined();
    expect(m1.industrialCamera!.fovDeg).toBeCloseTo(DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG, 4);
    expect(DEFAULT_INDUSTRIAL_CAMERA_FOV_DEG).toBe(56.0);

    // Mode 2 = TPV (behind gimbal, wheel zoom adjusts distance)
    const m2a = cam.update(0.016, idleInput(2), robot, manifest);
    expect(cam.currentMode).toBe(2);
    expect(m2a.mainCamera.position.x).toBeLessThan(robot.position.x - 1.0);
    const distBefore = cam.currentTpvDistanceM!;
    cam.update(0.016, idleInput(2, { wheelDelta: -2 }), robot, manifest);
    expect(cam.currentTpvDistanceM!).toBeGreaterThan(distBefore);

    // Mode 3 = Broadcast (elevated view from -Y looking +Y => Red 0 LEFT, Blue W RIGHT)
    const m3 = cam.update(0.016, idleInput(3), robot, manifest);
    expect(cam.currentMode).toBe(3);
    expect(m3.mainCamera.position.y).toBeLessThan(2.5);
    expect(m3.mainCamera.position.z).toBeGreaterThan(5.0);
    const m3Fwd = normalizeVec3(subVec3(m3.mainCamera.target, m3.mainCamera.position));
    const m3Right = normalizeVec3(crossVec3(m3Fwd, m3.mainCamera.up));
    // Screen RIGHT points along +X (Blue side) => Red (0) is on screen LEFT!
    expect(m3Right.x).toBeGreaterThan(0.95);

    // Mode 4 = TopDown (overhead tactical => Red 0 LEFT, Blue W RIGHT, +Y North TOP)
    const m4 = cam.update(0.016, idleInput(4), robot, manifest);
    expect(cam.currentMode).toBe(4);
    expect(m4.mainCamera.position.z).toBeGreaterThan(15.0);
    const m4Fwd = normalizeVec3(subVec3(m4.mainCamera.target, m4.mainCamera.position));
    const m4Right = normalizeVec3(crossVec3(m4Fwd, m4.mainCamera.up));
    const m4ScreenUp = normalizeVec3(crossVec3(m4Right, m4Fwd));
    expect(m4Right.x).toBeGreaterThan(0.95); // Blue (+X) right, Red (0) left!
    expect(m4ScreenUp.y).toBeGreaterThan(0.95); // +Y North at screen top!

    // TopDown WASD pan & wheel zoom
    const hBefore = cam.currentTopDownHeightM;
    const m4Pan = cam.update(
      0.2,
      idleInput(4, { moveForward: 1, moveRight: 1, wheelDelta: 2 }),
      robot,
      manifest,
    );
    expect(cam.currentTopDownHeightM).toBeLessThan(hBefore);
    expect(m4Pan.mainCamera.target.y).toBeGreaterThan(7.5); // W pans toward screen top (+Y)
    expect(m4Pan.mainCamera.target.x).toBeGreaterThan(14.0); // D pans toward screen right (+X)

    // Mode 5 = FreeFly (inherits exact previous camera pose & orientation; repeating 5 MUST NOT reset!)
    const m5Start = cam.update(0.016, idleInput(5), robot, manifest);
    expect(m5Start.mainCamera.position.x).toBeCloseTo(m4Pan.mainCamera.position.x, 3);
    expect(m5Start.mainCamera.position.y).toBeCloseTo(m4Pan.mainCamera.position.y, 3);
    expect(m5Start.mainCamera.position.z).toBeCloseTo(m4Pan.mainCamera.position.z, 3);
    const m4Dir = normalizeVec3(subVec3(m4Pan.mainCamera.target, m4Pan.mainCamera.position));
    const m5Dir = normalizeVec3(subVec3(m5Start.mainCamera.target, m5Start.mainCamera.position));
    // Exact pitch inheritance from -85° TopDown with zero snap!
    expect(m5Dir.z).toBeCloseTo(m4Dir.z, 3);

    const speedBefore = cam.freeFlySpeedMps;
    expect(speedBefore).toBe(5);
    const m5Moved = cam.update(
      0.2,
      idleInput(5, { moveForward: 1, freeFlyUp: 1, wheelDelta: 2 }),
      robot,
      manifest,
    );
    expect(cam.freeFlySpeedMps).toBe(7);
    expect(m5Moved.mainCamera.position.z).toBeGreaterThan(m5Start.mainCamera.position.z);

    // Free-fly wheel speed granularity: 1 m/s steps strictly clamped to [1, 10] m/s
    cam.applyWheelZoom(1);
    expect(cam.freeFlySpeedMps).toBe(8);
    cam.applyWheelZoom(10);
    expect(cam.freeFlySpeedMps).toBe(10);
    cam.applyWheelZoom(-1);
    expect(cam.freeFlySpeedMps).toBe(9);
    cam.applyWheelZoom(-20);
    expect(cam.freeFlySpeedMps).toBe(1);

    // Repeating Mode 5 while already in FreeFly MUST NOT reset camera position or orientation!
    cam.setMode(5);
    const m5AfterRepeat = cam.update(0.016, idleInput(5), robot, manifest);
    expect(m5AfterRepeat.mainCamera.position.x).toBeCloseTo(m5Moved.mainCamera.position.x, 4);
    expect(m5AfterRepeat.mainCamera.position.y).toBeCloseTo(m5Moved.mainCamera.position.y, 4);
    expect(m5AfterRepeat.mainCamera.position.z).toBeCloseTo(m5Moved.mainCamera.position.z, 4);
    expect(m5AfterRepeat.mainCamera.target.z).toBeCloseTo(m5Moved.mainCamera.target.z, 4);

    // Switching to Broadcast / TopDown / FreeFly clears CameraStateMachine attachedRobotId cleanly
    cam.attachToRobot(3);
    expect(cam.currentAttachedRobotId).toBe(3);
    cam.setMode(3);
    expect(cam.currentAttachedRobotId).toBeNull();
    cam.attachToRobot(3);
    cam.setMode(4);
    expect(cam.currentAttachedRobotId).toBeNull();
    cam.attachToRobot(3);
    cam.setMode(5);
    expect(cam.currentAttachedRobotId).toBeNull();
  });

  it('computes live elliptical OrbitMenu background pose and manifest fold camera drop', () => {
    const p0 = computeMenuOrbitPose('rmuc2027_7v7', 0);
    const p1 = computeMenuOrbitPose('rmuc2027_7v7', 10);
    expect(p0.position.z).toBeGreaterThan(4.0);
    expect(p0.target.x).toBeCloseTo(13.5, 4);
    expect(distanceVec3(p0.position, p1.position)).toBeGreaterThan(3.0);

    const manifest = registry.getSync('tunnel_sentry');
    const standing = makeDummyRobot('tunnel_sentry', 0);
    const folded = makeDummyRobot('tunnel_sentry', 0);
    folded.isFolded = true;
    folded.joints['pitch1_joint'] = 0.1;

    const standMounts = computeRobotMountPosesWorld(standing, manifest);
    const foldMounts = computeRobotMountPosesWorld(folded, manifest);
    expect(foldMounts.fpvCamera.position.z).toBeLessThan(standMounts.fpvCamera.position.z - 0.1);
    expect(standMounts.industrialCamera?.fovDeg).toBe(56.0);
  });

  it('cycles alive online robots Red->Blue ascending in SpectatorCameraStateMachine (Tab)', () => {
    const spec = new SpectatorCameraStateMachine();
    const alive = [1, 3, 101, 103];

    // Logged-in player never Tab-cycles
    expect(spec.handleTabPressed(true, 1, 3, alive).handled).toBe(false);

    // Spectator in Mode 3 Broadcast pressing Tab attaches to first alive (Red 1) in Mode 1 FPV
    const r1 = spec.handleTabPressed(false, 3, 0, alive);
    expect(r1).toEqual({ handled: true, targetMode: 1, targetRobotId: 1, preserveTpvOrbit: false });

    // Next Tab cycles Red 1 -> Red 3 in Mode 1
    const r2 = spec.handleTabPressed(false, 1, 1, alive);
    expect(r2.targetRobotId).toBe(3);
    expect(r2.targetMode).toBe(1);

    // Record TPV attachment on Blue 101, switch to Broadcast, press Tab -> restores Blue 101 in TPV
    spec.recordAttachment(false, 101, 2);
    const toBroadcast = spec.resolveModeChange(false, 3, 2, 101, alive);
    expect(toBroadcast).toEqual({
      allowed: true,
      targetMode: 3,
      targetObservedRobotId: 0,
      clearCardSelection: true,
      resetTpvOrbit: false,
    });
    const toTopDown = spec.resolveModeChange(false, 4, 2, 101, alive);
    expect(toTopDown.targetObservedRobotId).toBe(0);
    expect(toTopDown.clearCardSelection).toBe(true);
    const toFreeFly = spec.resolveModeChange(false, 5, 2, 101, alive);
    expect(toFreeFly.targetObservedRobotId).toBe(0);
    expect(toFreeFly.clearCardSelection).toBe(true);

    // Tab from Broadcast still remembers Blue 101 in TPV!
    const r3 = spec.handleTabPressed(false, 3, 0, alive);
    expect(r3).toEqual({ handled: true, targetMode: 2, targetRobotId: 101, preserveTpvOrbit: true });

    // No alive online robots -> spectator 1/2/Tab are cleanly rejected
    expect(spec.resolveModeChange(false, 1, 3, 0, []).allowed).toBe(false);
    expect(spec.resolveModeChange(false, 2, 3, 0, []).allowed).toBe(false);
    expect(spec.handleTabPressed(false, 3, 0, []).handled).toBe(false);
  });
});

describe('WebSimpleAutoAim & WebLocalSession Driving Mode Gate', () => {
  function makeEnemyRobot(
    id: number,
    pos: { x: number; y: number; z: number },
    vel = vec3(0, 0, 0),
  ): CombatTarget {
    return {
      targetId: id,
      kind: 'robot-armor',
      team: 'blue',
      position: pos,
      orientation: quatFromAxisAngle(vec3(0, 0, 1), Math.PI),
      linearVelocity: vel,
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.28,
      hullHeightM: 0.56,
      isAlive: true,
      isEnemy: true,
      armorPlates: [
        { armorId: 0, localCenterM: vec3(0.26, 0, 0), localNormal: vec3(1, 0, 0), ...ARMOR_HIT_AREA },
        { armorId: 1, localCenterM: vec3(0, 0.26, 0), localNormal: vec3(0, 1, 0), ...ARMOR_HIT_AREA },
        { armorId: 2, localCenterM: vec3(-0.26, 0, 0), localNormal: vec3(-1, 0, 0), ...ARMOR_HIT_AREA },
        { armorId: 3, localCenterM: vec3(0, -0.26, 0), localNormal: vec3(0, -1, 0), ...ARMOR_HIT_AREA },
      ],
    };
  }

  it('locks onto enemy inside 56 deg frustum & <=12m, leads moving target, and computes 17mm vs 42mm gravity drop', () => {
    const aim17 = new WebSimpleAutoAim();
    const aim42 = new WebSimpleAutoAim();

    const nearEnemy = makeEnemyRobot(103, vec3(6.0, 0.2, 0.35), vec3(0, 2.5, 0));
    const farEnemy = makeEnemyRobot(104, vec3(36.0, 0.0, 0.35)); // > 32m default max range, must be ignored!

    const res17 = aim17.update({
      dtSec: 0.05,
      active: true,
      shooterId: 3,
      isHeavy42mm: false,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      fovDeg: WEB_AUTO_AIM_DEFAULT_FOV_DEG,
      targets: [farEnemy, nearEnemy],
    });

    expect(res17.solution).not.toBeNull();
    expect(res17.telemetry.locked).toBe(true);
    expect(res17.telemetry.lockedTargetId).toBe(103);
    expect(res17.telemetry.distanceM).toBeLessThanOrEqual(12.0);
    // Moving +Y => solved yaw leads positive (> 0) and pitch compensates gravity drop (> 0)
    expect(res17.solution!.yawRad).toBeGreaterThan(0.08);
    expect(res17.solution!.pitchRad).toBeGreaterThan(0.03);
    expect(res17.nextYawRad).toBeGreaterThan(0);

    // 42mm Hero (16 m/s) needs MORE gravity drop elevation & longer flight time than 17mm (25 m/s)
    const res42 = aim42.update({
      dtSec: 0.05,
      active: true,
      shooterId: 1,
      isHeavy42mm: true,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      fovDeg: WEB_AUTO_AIM_DEFAULT_FOV_DEG,
      targets: [nearEnemy],
    });
    expect(WEB_AUTO_AIM_17MM_SPEED_MPS).toBe(25.0);
    expect(WEB_AUTO_AIM_42MM_SPEED_MPS).toBe(16.0);
    expect(res42.solution).not.toBeNull();
    expect(res42.solution!.flightTimeSeconds).toBeGreaterThan(res17.solution!.flightTimeSeconds);
    expect(res42.solution!.pitchRad).toBeGreaterThan(res17.solution!.pitchRad);

    // Target strictly beyond 32m default max range -> no lock
    const aimFar = new WebSimpleAutoAim();
    const farRes = aimFar.update({
      dtSec: 0.05,
      active: true,
      shooterId: 3,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      targets: [farEnemy],
    });
    expect(farRes.telemetry.locked).toBe(false);
    expect(farRes.telemetry.lockedTargetId).toBeNull();
  });

  it.each([16, 16.5, 16.5001, 17])('feeds %f m/s and arena drag into the live aimer, solver and forward fire check', async (speed) => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    const update = vi.spyOn(WebSimpleAutoAim.prototype, 'update');
    const flightTimes: number[] = [];
    try {
      for (const arena of ['rmuc2027_7v7', 'rmul2027_3v3'] as const) {
        await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
        if (speed !== 16) session.setRobotParameters({ projectileMuzzleSpeedMps: speed });
        session.pushInput(idleInput(1, { fireSecondary: true }));
        session.stepFrame(0.02);
        const params = update.mock.calls.at(-1)![0];
        expect(params.isHeavy42mm).toBe(true);
        expect(params.projectileSpeedMps).toBe(speed);
        expect(params.ballisticsSettings).toBe(session.getBallisticsEngine().config);
        expect(params.ballisticsSettings?.mass42mmKg).toBe(arena === 'rmuc2027_7v7' ? 0.0445 : 0.041);

        // Hold geometry and speed constant across maps to isolate the effect of mass.
        const target = makeEnemyRobot(103, vec3(10, 0, 0.35));
        const muzzlePosition = vec3(0, 0, 0.35);
        const result = new WebSimpleAutoAim().update({
          ...params, targets: [target],
          muzzlePosition, cameraPosition: muzzlePosition, cameraForward: vec3(1, 0, 0),
          gimbalPivot: muzzlePosition, barrelLengthM: 0, currentYawRad: 0, currentPitchRad: 0,
          hasClearLineOfSight: undefined,
        });
        const solution = result.solution!;
        expect(solution).toBeTruthy();
        flightTimes.push(solution.flightTimeSeconds);
        const verified = willBallisticShotHit({
          shooterId: 1, targets: [target], projectileSpeedMps: speed, ammoType: '42mm',
          muzzlePosition, muzzleForward: directionFromYawPitch(solution.yawRad, solution.pitchRad),
          settings: params.ballisticsSettings,
        });
        expect(verified?.targetId).toBe(103);
      }
      expect(flightTimes[0]).toBeLessThan(flightTimes[1]);
    } finally {
      update.mockRestore();
      session.dispose();
    }
  });

  it('COMPLETELY blocks robot driving/firing/gimbal in Camera Modes 3/4/5 and publishes autoAimTelemetry in Modes 1-2', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmul2027_1v1', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);

    const fb = session.getPhysicsBridge().getFallbackWorld();
    const startRobot = { ...fb.getRobotState(3)!.position };
    const startYaw = fb.getRobotState(3)!.gimbalWorldYawRad;

    // Modes 3 (Broadcast), 4 (TopDown), 5 (FreeFly): WASD + mouse + fire MUST NOT move/turn/fire robot!
    for (const camMode of [3, 4, 5] as const) {
      for (let i = 0; i < 10; i++) {
        session.pushInput(
          idleInput(camMode, {
            moveForward: 1,
            moveRight: 1,
            gimbalYawDeltaRad: 0.15,
            firePrimary: true,
            fireSecondary: true,
            spinTop: true,
            spinDirection: 1,
            legStance: 'low',
          }),
        );
        session.stepFrame(0.02);
      }
      const after = fb.getRobotState(3)!;
      expect(distanceVec3(after.position, startRobot)).toBeLessThan(1e-4);
      expect(after.gimbalWorldYawRad).toBeCloseTo(startYaw, 5);
      expect(session.getBallisticsEngine().activeProjectiles.length).toBe(0);
      expect(session.getLatestMatchSnapshot().autoAimTelemetry?.active).toBe(false);
    }

    // Force Blue 103 online (unpiloted robots default offline) and place straight in front of Red 3 inside 1V1 [0, 5]x[0, 5]
    session.applyRefereeCommand('force_login_robot', 103);
    fb.setRobotPoseDirect(3, vec3(4.5, 2.5, 0.28), quatFromAxisAngle(vec3(0, 0, 1), Math.PI));
    fb.setGimbalAngles(3, Math.PI, 0);
    fb.setRobotPoseDirect(103, vec3(0.5, 2.65, 0.28), quatFromAxisAngle(vec3(0, 0, 1), 0));

    // Mode 1 (FPV) + RMB held -> locks onto Blue 103 & exposes autoAimTelemetry on MatchSnapshot!
    for (let i = 0; i < 8; i++) {
      session.pushInput(idleInput(1, { fireSecondary: true }));
      session.stepFrame(0.02);
    }
    const snap = session.getLatestMatchSnapshot();
    expect(snap.autoAimTelemetry?.active).toBe(true);
    expect(snap.autoAimTelemetry?.locked).toBe(true);
    expect(snap.autoAimTelemetry?.lockedTargetId).toBe(103);
    expect(snap.autoAimTelemetry?.targetArmorWorldPos).not.toBeNull();
    expect(snap.autoAimTelemetry?.distanceM).toBeCloseTo(4.0, 0);

    session.dispose();
  });

  it('enforces native IdealAutoAimer.WillBallisticShotHit forward 1 ms fire-control gating, real BallisticsEngine parity, and occlusion checks', () => {
    const movingEnemy = makeEnemyRobot(103, vec3(7.5, -0.4, 0.35), vec3(0, 2.2, 0));
    const muzzle = vec3(0.3, 0, 0.35);

    const sol = computeAutoAimSolution({
      shooterId: 3,
      muzzlePosition: muzzle,
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      projectileSpeedMps: 24.0,
      halfFovRad: 28 * DEG_TO_RAD,
      targets: [movingEnemy],
      mode: 'enemy',
    });
    expect(sol).not.toBeNull();

    // 1. Exact solved forward direction passes 1 ms forward ballistic check AND hits in real BallisticsEngine
    const solvedDir = directionFromYawPitch(sol!.yawRad, sol!.pitchRad);
    const verified = willBallisticShotHit({
      shooterId: 3,
      muzzlePosition: muzzle,
      muzzleForward: solvedDir,
      projectileSpeedMps: 24.0,
      targets: [movingEnemy],
      preferredTargetId: 103,
      mode: 'enemy',
    });
    expect(verified).not.toBeNull();
    expect(verified!.targetId).toBe(103);
    expect(verified!.armorId).toBe(sol!.armorId);
    expect(Math.abs(verified!.localXM)).toBeLessThan(0.025);
    expect(Math.abs(verified!.localYM)).toBeLessThan(0.025);

    // Cross-check with real BallisticsEngine (zero fake-hit shortcuts!)
    const ballistics = new BallisticsEngine();
    ballistics.spawnProjectile(3, muzzle, solvedDir, 24.0, '17mm');
    let elapsed = 0;
    const realHits = [];
    for (let i = 0; i < 60; i++) {
      const dt = 0.01;
      elapsed += dt;
      const movedTarget: CombatTarget = {
        ...movingEnemy,
        position: vec3(
          movingEnemy.position.x + movingEnemy.linearVelocity.x * elapsed,
          movingEnemy.position.y + movingEnemy.linearVelocity.y * elapsed,
          movingEnemy.position.z + movingEnemy.linearVelocity.z * elapsed,
        ),
      };
      realHits.push(...ballistics.step(dt, [movedTarget], { halfWidthX: 20, halfDepthY: 20 }));
    }
    expect(realHits.length).toBe(1);
    expect(realHits[0].targetId).toBe(103);
    expect(realHits[0].armorId).toBe(verified!.armorId);

    // 2. A 1.8-degree yaw error at 7.5m misses the 111 mm armor area (~235 mm lateral error > 55.5 mm half-width):
    //    must be REJECTED by willBallisticShotHit (even though it would have passed a naive 2.5 deg cone!)
    const offDir = directionFromYawPitch(sol!.yawRad + 1.8 * DEG_TO_RAD, sol!.pitchRad);
    const offHit = willBallisticShotHit({
      shooterId: 3,
      muzzlePosition: muzzle,
      muzzleForward: offDir,
      projectileSpeedMps: 24.0,
      targets: [movingEnemy],
      preferredTargetId: 103,
      mode: 'enemy',
    });
    expect(offHit).toBeNull();

    // 3. Another robot hull blocking the line of fire or LOS obstacle callback must deny fire
    const blocker = makeEnemyRobot(104, vec3(3.5, 0.1, 0.35));
    const blockedByLos = willBallisticShotHit({
      shooterId: 3,
      muzzlePosition: muzzle,
      muzzleForward: solvedDir,
      projectileSpeedMps: 24.0,
      targets: [movingEnemy],
      hasClearLineOfSight: () => false,
    });
    expect(blockedByLos).toBeNull();
    const blockedByHull = willBallisticShotHit({
      shooterId: 3,
      muzzlePosition: muzzle,
      muzzleForward: solvedDir,
      projectileSpeedMps: 24.0,
      targets: [movingEnemy, { ...blocker, isEnemy: false, team: 'red', targetId: 4 }],
    });
    expect(blockedByHull).toBeNull();

    // 4. WebSimpleAutoAim holds fire while slewing from large offset, then permits fire once converged
    const aim = new WebSimpleAutoAim();
    let yaw = -0.35;
    let pitch = -0.1;
    let firstPermitted: boolean | null = null;
    let finalPermitted = false;
    for (let step = 0; step < 30; step++) {
      const res = aim.update({
        dtSec: 0.02,
        active: true,
        shooterId: 3,
        projectileSpeedMps: 24.0,
        currentYawRad: yaw,
        currentPitchRad: pitch,
        muzzlePosition: vec3(0.3 * Math.cos(yaw), 0.3 * Math.sin(yaw), 0.35),
        cameraPosition: vec3(0.16, 0, 0.42),
        cameraForward: vec3(1, 0, 0),
        gimbalPivot: vec3(0, 0, 0.35),
        barrelLengthM: 0.3,
        minPitchRad: -34 * DEG_TO_RAD,
        maxPitchRad: 34 * DEG_TO_RAD,
        targets: [movingEnemy],
      });
      if (firstPermitted === null) firstPermitted = res.telemetry.firePermitted;
      finalPermitted = res.telemetry.firePermitted;
      yaw = res.nextYawRad;
      pitch = res.nextPitchRad;
    }
    expect(firstPermitted).toBe(false);
    expect(finalPermitted).toBe(true);
  });

  it('enforces Power Rune 10-ring (15mm) fire-control gate and preserves rune lock across 150ms blanking windows', () => {
    const runeMotion = { angle: 0.2, direction: 1 as const, time: 0, amplitude: 0, frequency: 0 };
    const litRune = buildPowerRuneTarget('red', runeMotion, 1 << 0, 2.5);
    const shooterOrigin = vec3(10.5, 11.0, 2.25);
    const camFwd = normalizeVec3(subVec3(litRune.position, shooterOrigin));

    const runeSol = computeAutoAimSolution({
      shooterId: 3,
      muzzlePosition: shooterOrigin,
      cameraPosition: shooterOrigin,
      cameraForward: camFwd,
      projectileSpeedMps: 24.0,
      halfFovRad: 35 * DEG_TO_RAD,
      targets: [litRune],
      mode: 'enemy',
    });
    expect(runeSol).not.toBeNull();
    expect(runeSol!.targetId).toBe(12);

    // Exact aim hits inside 10-ring (<= 15mm) -> fire permitted
    const exactDir = directionFromYawPitch(runeSol!.yawRad, runeSol!.pitchRad);
    const exactHit = willBallisticShotHit({
      shooterId: 3,
      muzzlePosition: shooterOrigin,
      muzzleForward: exactDir,
      projectileSpeedMps: 24.0,
      targets: [litRune],
      mode: 'enemy',
    });
    expect(exactHit).not.toBeNull();
    expect(Math.hypot(exactHit!.localXM, exactHit!.localYM)).toBeLessThanOrEqual(0.015);

    // Slight yaw error placing shot ~40mm off bullseye (still on 310mm blade, outside 15mm 10-ring) -> DENIED!
    const offTenRingDir = directionFromYawPitch(runeSol!.yawRad + 0.6 * DEG_TO_RAD, runeSol!.pitchRad);
    expect(
      willBallisticShotHit({
        shooterId: 3,
        muzzlePosition: shooterOrigin,
        muzzleForward: offTenRingDir,
        projectileSpeedMps: 24.0,
        targets: [litRune],
        mode: 'enemy',
      }),
    ).toBeNull();

    // Deadline already expired before flight time -> DENIED!
    const expiredRune = buildPowerRuneTarget('red', runeMotion, 1 << 0, 0.05);
    expect(
      willBallisticShotHit({
        shooterId: 3,
        muzzlePosition: shooterOrigin,
        muzzleForward: exactDir,
        projectileSpeedMps: 24.0,
        targets: [expiredRune],
        mode: 'enemy',
      }),
    ).toBeNull();

    // WebSimpleAutoAim preserves lock on rune 12 during 150ms blanking (litMask = 0) instead of switching to enemy robot
    const aim = new WebSimpleAutoAim();
    const nearbyEnemy = makeEnemyRobot(103, vec3(13.8, 7.7, 2.2));
    const lockRes = aim.update({
      dtSec: 0.02,
      active: true,
      shooterId: 3,
      projectileSpeedMps: 24.0,
      currentYawRad: runeSol!.yawRad,
      currentPitchRad: runeSol!.pitchRad,
      muzzlePosition: shooterOrigin,
      cameraPosition: shooterOrigin,
      cameraForward: camFwd,
      gimbalPivot: shooterOrigin,
      barrelLengthM: 0,
      minPitchRad: -0.6,
      maxPitchRad: 1.2,
      fovDeg: 70,
      targets: [litRune],
    });
    expect(lockRes.telemetry.lockedTargetId).toBe(12);

    const blankingRune = buildPowerRuneTarget('red', runeMotion, 0, 2.5);
    const blankRes = aim.update({
      dtSec: 0.02,
      active: true,
      shooterId: 3,
      projectileSpeedMps: 24.0,
      currentYawRad: runeSol!.yawRad,
      currentPitchRad: runeSol!.pitchRad,
      muzzlePosition: shooterOrigin,
      cameraPosition: shooterOrigin,
      cameraForward: camFwd,
      gimbalPivot: shooterOrigin,
      barrelLengthM: 0,
      minPitchRad: -0.6,
      maxPitchRad: 1.2,
      fovDeg: 70,
      targets: [blankingRune, nearbyEnemy],
    });
    expect(aim.currentLockedTargetId).toBe(12);
    expect(blankRes.solution).toBeNull();
    expect(blankRes.telemetry.firePermitted).toBe(false);

    // Direct computeAutoAimSolution ALSO enforces 45° default 4:3 FOV, Off mode, parabolic LOS, and 150ms rune blanking hold (never jumps onto Base/Outpost!)
    expect(DEFAULT_AUTO_AIM_FOV_DEG).toBe(45.0);
    expect(WEB_AUTO_AIM_DEFAULT_FOV_DEG).toBe(45.0);
    expect(
      computeAutoAimSolution({
        shooterId: 3,
        muzzlePosition: shooterOrigin,
        cameraForward: camFwd,
        projectileSpeedMps: 24.0,
        targets: [litRune],
        mode: 'off',
      }),
    ).toBeNull();

    const blueBase = buildBaseTarget('blue', 1, true);
    const blueOutpost = buildOutpostTarget('blue', 0, 0, true);
    expect(
      computeAutoAimSolution({
        shooterId: 3,
        muzzlePosition: shooterOrigin,
        cameraPosition: shooterOrigin,
        cameraForward: camFwd,
        projectileSpeedMps: 24.0,
        halfFovRad: 45 * DEG_TO_RAD,
        preferredTargetId: 12,
        targets: [blankingRune, blueBase, blueOutpost, nearbyEnemy],
        mode: 'enemy',
      }),
    ).toBeNull();

    // Parabolic LOS check rejects occluded target and selects visible target instead
    const blockedEnemy = makeEnemyRobot(103, vec3(6.0, 0.0, 0.35));
    const visibleEnemy = makeEnemyRobot(104, vec3(6.0, 0.5, 0.35));
    const losSol = computeAutoAimSolution({
      shooterId: 3,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      projectileSpeedMps: 24.0,
      targets: [blockedEnemy, visibleEnemy],
      mode: 'enemy',
      hasClearLineOfSight: (_from, _to, targetId) => targetId !== 103,
    });
    expect(losSol).not.toBeNull();
    expect(losSol!.targetId).toBe(104);

    // Rebuilt Outpost owned by Blue on Red half MUST be targetable by Red Auto-Aim and ignored by Blue Auto-Aim
    const rebuiltRedOutpost = buildOutpostTarget('red', 0, 0, true, 'blue');
    const shooterNearOutpost = vec3(8.5, 3.64, 1.45);
    const toOutpost = normalizeVec3(subVec3(rebuiltRedOutpost.position, shooterNearOutpost));
    const redOnRebuilt = computeAutoAimSolution({
      shooterId: 3,
      muzzlePosition: shooterNearOutpost,
      cameraPosition: shooterNearOutpost,
      cameraForward: toOutpost,
      projectileSpeedMps: 24.0,
      halfFovRad: 35 * DEG_TO_RAD,
      targets: [rebuiltRedOutpost],
      mode: 'enemy',
    });
    const blueOnOwnRebuilt = computeAutoAimSolution({
      shooterId: 103,
      muzzlePosition: shooterNearOutpost,
      cameraPosition: shooterNearOutpost,
      cameraForward: toOutpost,
      projectileSpeedMps: 24.0,
      halfFovRad: 35 * DEG_TO_RAD,
      targets: [rebuiltRedOutpost],
      mode: 'enemy',
    });
    expect(redOnRebuilt).not.toBeNull();
    expect(redOnRebuilt!.targetId).toBe(11);
    expect(blueOnOwnRebuilt).toBeNull();
  });

  it('matches native AutoAimProjection.cs math and genuinely enforces autoAimFovDeg (10° vs 60°) + viewport clipping', async () => {
    // 1. Exact native AutoAimProjection.cs math: 45° horiz in 68° vert @ 16:9
    const proj45 = computeAutoAimProjection(45, 68, 16 / 9);
    const expectedAimX = Math.tan(22.5 * DEG_TO_RAD);
    const expectedAimY = 0.75 * expectedAimX;
    const expectedScreenY = Math.tan(34 * DEG_TO_RAD);
    const expectedScreenX = expectedScreenY * (16 / 9);
    expect(proj45.halfHorizontalTan).toBeCloseTo(expectedAimX, 6);
    expect(proj45.halfVerticalTan).toBeCloseTo(expectedAimY, 6);
    expect(proj45.widthRatio).toBeCloseTo(expectedAimX / expectedScreenX, 6);
    expect(proj45.heightRatio).toBeCloseTo(expectedAimY / expectedScreenY, 6);
    expect(proj45.halfVerticalTan / proj45.halfHorizontalTan).toBeCloseTo(0.75, 6);

    // 2. Oversized 120° auto-aim FOV is clipped to visible camera viewport (widthRatio === 1, heightRatio === 1)
    const proj120 = computeAutoAimProjection(120, 68, 16 / 9);
    expect(proj120.widthRatio).toBe(1);
    expect(proj120.heightRatio).toBe(1);
    expect(proj120.halfHorizontalTan).toBeCloseTo(expectedScreenX, 6);
    expect(proj120.halfVerticalTan).toBeCloseTo(expectedScreenY, 6);

    // 3. Direct solver check: enemy at 15° horizontal off-axis (x = 6.0, y = 6.0 * tan(15°) ≈ 1.6077)
    //    - 10° FOV (half = 5°): EXCLUDED
    //    - 60° FOV (half = 30°): INCLUDED & LOCKED
    const offAxis15Enemy = makeEnemyRobot(103, vec3(6.0, 6.0 * Math.tan(15 * DEG_TO_RAD), 0.35));
    const aimNarrow = new WebSimpleAutoAim();
    const res10 = aimNarrow.update({
      dtSec: 0.02,
      active: true,
      shooterId: 3,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      fovDeg: 10,
      cameraVerticalFovDeg: 65,
      viewportAspect: 16 / 9,
      targets: [offAxis15Enemy],
    });
    expect(res10.solution).toBeNull();
    expect(res10.telemetry.locked).toBe(false);
    expect(res10.telemetry.fovDeg).toBe(10);

    const aimWide = new WebSimpleAutoAim();
    const res60 = aimWide.update({
      dtSec: 0.02,
      active: true,
      shooterId: 3,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      fovDeg: 60,
      cameraVerticalFovDeg: 65,
      viewportAspect: 16 / 9,
      targets: [offAxis15Enemy],
    });
    expect(res60.solution).not.toBeNull();
    expect(res60.telemetry.locked).toBe(true);
    expect(res60.telemetry.lockedTargetId).toBe(103);
    expect(res60.telemetry.fovDeg).toBe(60);

    // 4. Viewport clipping check: enemy at 52° off-axis is INSIDE 120° raw FOV (half=60°),
    //    but OUTSIDE a 65° vertical / 16:9 viewport (half horiz ≈ 48.6°) -> MUST be excluded!
    const outsideScreenEnemy = makeEnemyRobot(104, vec3(6.0, 6.0 * Math.tan(52 * DEG_TO_RAD), 0.35));
    const aimClipped = new WebSimpleAutoAim();
    const resClipped = aimClipped.update({
      dtSec: 0.02,
      active: true,
      shooterId: 3,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      fovDeg: 120,
      cameraVerticalFovDeg: 65,
      viewportAspect: 16 / 9,
      targets: [outsideScreenEnemy],
    });
    expect(resClipped.solution).toBeNull();
    expect(resClipped.telemetry.locked).toBe(false);

    // 5. End-to-end WebLocalSession.setRobotParameters({ autoAimFovDeg }) takes immediate effect!
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmul2027_1v1', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    session.applyRefereeCommand('force_login_robot', 103);
    const fb = session.getPhysicsBridge().getFallbackWorld();

    // Place Red 3 at (4.2, 2.5, 0.28) facing -X (yaw = PI); Blue 103 at 3.6m forward & 15° off-axis!
    const offY = 3.6 * Math.tan(15 * DEG_TO_RAD);
    fb.setRobotPoseDirect(3, vec3(4.2, 2.5, 0.28), quatFromAxisAngle(vec3(0, 0, 1), Math.PI));
    fb.setGimbalAngles(3, Math.PI, 0);
    fb.setRobotPoseDirect(103, vec3(0.6, 2.5 + offY, 0.28), quatFromAxisAngle(vec3(0, 0, 1), 0));

    session.setRobotParameters({ autoAimFovDeg: 10 });
    expect(session.getAutoAimTelemetry().fovDeg).toBe(10);
    session.pushInput(idleInput(1, { fireSecondary: true }));
    session.stepFrame(0.02);
    expect(session.getAutoAimTelemetry().locked).toBe(false);

    session.setRobotParameters({ autoAimFovDeg: 60 });
    expect(session.getAutoAimTelemetry().fovDeg).toBe(60);
    session.pushInput(idleInput(1, { fireSecondary: true }));
    session.stepFrame(0.02);
    expect(session.getAutoAimTelemetry().locked).toBe(true);
    expect(session.getAutoAimTelemetry().lockedTargetId).toBe(103);

    session.dispose();
  });

  it('enforces strict RMB auto-aim fire gate (blocks when unlocked/slewing, fires reliably once converged on stationary/moving/spinning robots & outpost, and manual fires without RMB)', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    session.applyRefereeCommand('skip-to-match');
    const referee = session.getRefereeEngine();
    referee.updateField(new Map([[3, { x: 2, y: 2.0, z: 0 }]]));
    expect(referee.buyAmmo(3, { amount: 100 })).toBe(true);
    session.applyRefereeCommand('set-heat-limit', 3, 1000);
    const fb = session.getPhysicsBridge().getFallbackWorld();

    let shotsFired = 0;
    session.subscribeShotFired(() => {
      shotsFired += 1;
    });

    // Place Red 3 looking into empty space (+Y) with NO online enemies in sight
    fb.setRobotPoseDirect(3, vec3(14, 13.5, 0.28), quatFromAxisAngle(vec3(0, 0, 1), Math.PI * 0.5));
    fb.setGimbalAngles(3, Math.PI * 0.5, 0);
    session.setRobotParameters({
      autoAimMode: 'enemy', autoAimFovDeg: 45, directControlFireRateHz: 20,
      projectileSpeedRangeMps: 0, dispersionDistanceM: 0,
    });

    // Case 1: Holding RMB with NO target + LMB -> MUST fire 0 shots!
    for (let i = 0; i < 12; i++) {
      session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
      session.stepFrame(0.02);
    }
    expect(session.getAutoAimTelemetry().locked).toBe(false);
    expect(session.getAutoAimTelemetry().firePermitted).toBe(false);
    expect(shotsFired).toBe(0);

    // Releasing RMB without pressing LMB must NOT discharge a stale buffered shot!
    session.pushInput(idleInput(1, { firePrimary: false, fireSecondary: false }));
    session.stepFrame(0.02);
    expect(shotsFired).toBe(0);

    // Case 2: Releasing RMB (manual aim) + LMB with NO target -> fires immediately!
    session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: false }));
    session.stepFrame(0.02);
    expect(shotsFired).toBeGreaterThanOrEqual(1);

    // Case 3: AutoAimMode === 'off' + RMB + LMB -> behaves as manual fire (native right &= AimMode != Off)
    const beforeOffShots = shotsFired;
    session.setRobotParameters({ autoAimMode: 'off' });
    for (let i = 0; i < 4; i++) {
      session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
      session.stepFrame(0.02);
    }
    expect(shotsFired).toBeGreaterThan(beforeOffShots);
    session.setRobotParameters({ autoAimMode: 'enemy', autoAimFovDeg: 60 });

    // Case 4: Holding RMB while gimbal is >12° off-target + LMB -> 0 shots while slewing, then fires once converged!
    session.applyRefereeCommand('force_login_robot', 103);
    session.applyRefereeCommand('set-max-hp', 103, 1000);
    session.applyRefereeCommand('full-hp', 103);
    // A centre-line sight points directly at Blue Base 110. Keep this lane aimed at robot 103.
    const laneY = 3.0;
    fb.setRobotPoseDirect(3, vec3(12.0, laneY, 0.28), quatFromAxisAngle(vec3(0, 0, 1), 0));
    fb.setGimbalAngles(3, 0, 0);
    // Blue 103 at 5.5m ahead and ~14° off-axis (inside 60° FOV, well outside initial bore)
    fb.setRobotPoseDirect(
      103,
      vec3(17.5, laneY + 5.5 * Math.tan(14 * DEG_TO_RAD), 0.28),
      quatFromAxisAngle(vec3(0, 0, 1), Math.PI - 14 * DEG_TO_RAD),
    );
    // Step cooldown clear
    for (let i = 0; i < 5; i++) {
      session.pushInput(idleInput(1, { firePrimary: false, fireSecondary: false }));
      session.stepFrame(0.02);
    }
    const beforeSlewShots = shotsFired;
    session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
    session.stepFrame(0.02);
    // Frame 1: gimbal has only just begun accelerating from 14° off-target -> MUST NOT fire yet!
    expect(session.getAutoAimTelemetry().locked).toBe(true);
    expect(session.getAutoAimTelemetry().lockedTargetId).toBe(103);
    expect(session.getAutoAimTelemetry().firePermitted).toBe(false);
    expect(shotsFired).toBe(beforeSlewShots);

    // Continue holding RMB + LMB -> converges cleanly onto stationary enemy & fires!
    const mayFireAt103 = () => {
      const telemetry = session.getAutoAimTelemetry();
      return telemetry.lockedTargetId === 103 && telemetry.firePermitted;
    };
    let sawPermittedStationary = false;
    for (let i = 0; i < 25; i++) {
      session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
      session.stepFrame(0.02);
      if (mayFireAt103()) sawPermittedStationary = true;
    }
    expect(sawPermittedStationary).toBe(true);
    expect(shotsFired).toBeGreaterThan(beforeSlewShots);

    // Case 5: Moving enemy robot (lateral 2.0 m/s) -> reliably permits fire & shoots!
    const beforeMovingShots = shotsFired;
    let sawPermittedMoving = false;
    let enemyY = -1.2;
    fb.setGimbalAngles(3, 0, 0);
    for (let i = 0; i < 30; i++) {
      enemyY += 2.0 * 0.02;
      fb.setRobotPoseDirect(
        103,
        vec3(17.5, laneY + enemyY, 0.28),
        quatFromAxisAngle(vec3(0, 0, 1), Math.PI),
        undefined,
        vec3(0, 2.0, 0),
        vec3(0, 0, 0),
      );
      session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
      session.stepFrame(0.02);
      if (mayFireAt103()) sawPermittedMoving = true;
    }
    expect(sawPermittedMoving).toBe(true);
    expect(shotsFired).toBeGreaterThan(beforeMovingShots);

    // Case 6: Spinning enemy robot (6 rad/s top-spin) -> reliably permits fire & shoots!
    const beforeSpinShots = shotsFired;
    let sawPermittedSpin = false;
    let spinYaw = 0;
    fb.setGimbalAngles(3, 0, 0);
    for (let i = 0; i < 35; i++) {
      spinYaw += 6.0 * 0.02;
      fb.setRobotPoseDirect(
        103,
        vec3(17.0, laneY, 0.28),
        quatFromAxisAngle(vec3(0, 0, 1), spinYaw),
        undefined,
        vec3(0, 0, 0),
        vec3(0, 0, 6.0),
      );
      session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
      session.stepFrame(0.02);
      if (mayFireAt103()) sawPermittedSpin = true;
    }
    expect(sawPermittedSpin).toBe(true);
    expect(shotsFired).toBeGreaterThan(beforeSpinShots);

    // Case 7: Rotating Blue Outpost armor (`targetId = 111`, at (17.10, 11.36, 0.35)) -> reliably permits fire & shoots!
    // Move Blue 103 far away so Red 3 locks strictly onto Blue Outpost 111
    fb.setRobotPoseDirect(103, vec3(2.0, 1.5, 0.28), quatFromAxisAngle(vec3(0, 0, 1), 0));
    fb.setRobotPoseDirect(3, vec3(21.0, 11.36, 0.28), quatFromAxisAngle(vec3(0, 0, 1), Math.PI));
    fb.setGimbalAngles(3, Math.PI, 0.15);
    const beforeOutpostShots = shotsFired;
    let sawPermittedOutpost = false;
    let lockedOutpost = false;
    for (let i = 0; i < 45; i++) {
      session.pushInput(idleInput(1, { firePrimary: true, fireSecondary: true }));
      session.stepFrame(0.02);
      const tel = session.getAutoAimTelemetry();
      if (tel.lockedTargetId === 111) {
        lockedOutpost = true;
        if (tel.firePermitted) sawPermittedOutpost = true;
      }
    }
    expect(lockedOutpost).toBe(true);
    expect(sawPermittedOutpost).toBe(true);
    expect(shotsFired).toBeGreaterThan(beforeOutpostShots);
    expect(referee.getRobotSnapshot(3)?.ammoRemaining).toBe(100 - shotsFired);

    session.dispose();
  });
});
