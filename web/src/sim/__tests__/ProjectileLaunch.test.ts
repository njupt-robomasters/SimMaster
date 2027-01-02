import { describe, expect, it } from 'vitest';
import { addVec3, normalizeVec3, rotateVec3ByQuat, scaleVec3, vec3 } from '../math3d';
import { EMPTY_DIRECT_INPUT } from '../sessionFrameAssembler';
import { WebLocalSession } from '../WebLocalSession';

const fire = { ...EMPTY_DIRECT_INPUT, cameraMode: 1 as const, firePrimary: true };

describe('frame-end direct discharge', () => {
  it('settles an earlier lethal contact before deciding whether the frame-end shot may launch', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.applyRefereeCommand('set-hp', 3, 100);
      const state = session.getPhysicsBridge().getRobotState(3)!;
      const plate = session.getRobotManifest(state.profileId).mounts.armor[0];
      const normal = normalizeVec3(rotateVec3ByQuat(vec3(...plate.outwardNormalMj), state.orientation));
      const center = addVec3(state.position, rotateVec3ByQuat(vec3(...plate.localPosMj), state.orientation));
      session.spawnRemoteProjectile({
        shooterId: 101, ammoType: '42mm',
        position: addVec3(center, scaleVec3(normal, 0.06)), velocity: scaleVec3(normal, -10),
      });
      const launches: number[] = [];
      session.subscribeShotFired(shot => launches.push(shot.id));
      session.pushInput(fire);
      session.stepFrame(0.01);
      expect(session.getLastArmorHits()).toMatchObject([{ targetId: 3, ammoType: '42mm' }]);
      expect(session.getRefereeEngine().getRobotSnapshot(3)?.hp).toBe(0);
      expect(launches).toEqual([]);
    } finally { session.dispose(); }
  });

  it.each([3, 1])('shows the muzzle shot immediately for seat %i and advances only elapsed flight time', async (seat) => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', seat);
      const engine = session.getBallisticsEngine();
      const remote = session.spawnRemoteProjectile({
        shooterId: 103, position: vec3(9, 10.5, 2), velocity: vec3(12, 0, 0), ammoType: '17mm',
      });
      const hil = session.applyMcuDischargedShot(seat, vec3(9, 11.5, 2), vec3(12, 0, 0))!;
      const floor = session.addRemoteRestingShot({ shooterId: 103, position: vec3(11, 10.5, 0), ammoType: '17mm' });
      const launches: Array<{ id: number; position: typeof remote.position }> = [];
      session.subscribeShotFired(shot => launches.push({ id: shot.id, position: { ...shot.position } }));
      session.pushInput(fire);
      session.stepFrame(0.2);

      expect(launches).toHaveLength(1);
      const shot = engine.activeProjectiles.find(p => p.id === launches[0].id)!;
      expect(shot).toMatchObject({ ...launches[0], ageSeconds: 0, substepRemainderSeconds: 0, spawnTimeSeconds: 0.2 });
      const frame = session.getLatestRenderFrame();
      expect(frame.projectiles).toContainEqual(expect.objectContaining(launches[0]));
      expect(remote.ageSeconds).toBeCloseTo(0.2, 8);
      expect(hil.ageSeconds).toBeCloseTo(0.2, 8);
      expect(floor.restingAgeSeconds).toBeCloseTo(0.2, 8);

      session.pushInput({ ...fire, firePrimary: false });
      session.stepFrame(0.001);
      expect(shot.ageSeconds).toBe(0.001);
      expect(shot.position).not.toEqual(launches[0].position);
      expect(frame.projectiles).toContainEqual(expect.objectContaining(launches[0]));
      expect(session.getLatestRenderFrame().projectiles).not.toContainEqual(expect.objectContaining(launches[0]));
    } finally { session.dispose(); }
  });

  it('clears a just-fired shot on arena change without replaying it in the new scene', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.pushInput(fire);
      session.stepFrame(1 / 60);
      const [shot] = session.getBallisticsEngine().activeProjectiles;
      expect(shot.ageSeconds).toBe(0);
      await session.startArena('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.stepFrame(1 / 30);
      expect(shot.isExpired).toBe(true);
      expect(session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
      expect(session.getLatestRenderFrame().projectiles).toHaveLength(0);
    } finally { session.dispose(); }
  });

  it.each([30, 60, 120])('keeps both moving rune impacts within the ten-ring at %i Hz', async hz => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.setRobotParameters({ autoAimFovDeg: 70, projectileSpeedRangeMps: 0, dispersionDistanceM: 0 });
      const bridge = session.getPhysicsBridge();
      const yawRad = Math.atan2(-6.5, 9.4);
      bridge.placeRobotAtSpawn(3, { position: vec3(4.6, 14.0, 0), yawRad });
      bridge.setGimbalAngles(3, yawRad, 0.19);
      const ref = session.getRefereeEngine();
      expect(ref.selectPracticeRune(3, true)).toBe(true);
      expect(ref.triggerPowerRune(3)).toBe(true);
      ref.hydrateFromMatchTick({
        rune: { angle: 0.2, time: 0, amplitude: 0.87, frequency: 1.93, direction: 1, red: { lit: 5 } },
      });
      const hits = [];
      for (let i = 0; i < 1.5 * hz; i++) {
        session.pushInput({ ...fire, fireSecondary: true });
        session.stepFrame(1 / hz, { measuredStepMs: 0 });
        hits.push(...session.getLastArmorHits());
      }
      expect(hits.map(hit => hit.targetId)).toEqual([12, 12]);
      for (const hit of hits) expect(Math.hypot(hit.hitPosXMm, hit.hitPosYMm)).toBeLessThanOrEqual(15);
      expect(ref.getRuneSides()[0].rings.slice(0, 2)).toEqual([10, 10]);
    } finally { session.dispose(); }
  });
});
