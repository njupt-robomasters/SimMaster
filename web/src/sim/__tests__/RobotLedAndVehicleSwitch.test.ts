import { describe, expect, it } from 'vitest';
import { resolveRobotLedState } from '@/sim/sessionFrameAssembler';
import { RefereeBuffKind } from '@/sim/referee/RuleSet2027';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { PhysicsBridge } from '@/sim/physics/PhysicsBridge';
import type { MujocoWorkerInbound } from '@/sim/physics/MujocoDirectCore';
import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { makeRobot } from '@/test/fixtures';

describe('LI01 rear LED 10-state resolution', () => {
  it('maps red-card ejection, active penalties, buffs, vulnerability, healing, and invulnerability accurately', () => {
    expect(resolveRobotLedState(makeRobot({ isRedCardEjected: true, isAlive: false, hp: 0 }))).toBe(8);

    expect(
      resolveRobotLedState(
        makeRobot({
          yellowCards: 2,
          yellowWindowSeconds: 0,
          screenBlockSeconds: 0,
          chassisCutSeconds: 0,
          fireLockRemainingSeconds: 0,
          isMatchFireLocked: false,
        }),
      ),
    ).toBe(0);

    expect(resolveRobotLedState(makeRobot({ yellowWindowSeconds: 12 }))).toBe(8);
    expect(resolveRobotLedState(makeRobot({ screenBlockSeconds: 3 }))).toBe(8);
    expect(resolveRobotLedState(makeRobot({ chassisCutSeconds: 2 }))).toBe(8);
    expect(resolveRobotLedState(makeRobot({ fireLockRemainingSeconds: 4 }))).toBe(8);
    expect(resolveRobotLedState(makeRobot({ isMatchFireLocked: true }))).toBe(8);

    expect(
      resolveRobotLedState(
        makeRobot({
          buffs: [{ kind: RefereeBuffKind.Vulnerability, value: 0.3, remainingSeconds: 5, totalSeconds: 5 }],
        }),
      ),
    ).toBe(0);

    expect(
      resolveRobotLedState(
        makeRobot({
          buffs: [
            { kind: RefereeBuffKind.Defense, value: 0.2, remainingSeconds: 5, totalSeconds: 5 },
            { kind: RefereeBuffKind.Vulnerability, value: 0.3, remainingSeconds: 5, totalSeconds: 5 },
          ],
        }),
      ),
    ).toBe(0);

    expect(
      resolveRobotLedState(
        makeRobot({
          buffs: [
            { kind: RefereeBuffKind.Defense, value: 0.5, remainingSeconds: 5, totalSeconds: 5 },
            { kind: RefereeBuffKind.Vulnerability, value: 0.25, remainingSeconds: 5, totalSeconds: 5 },
          ],
        }),
      ),
    ).toBe(1);

    expect(
      resolveRobotLedState(
        makeRobot({
          buffs: [{ kind: RefereeBuffKind.Attack, value: 1.5, remainingSeconds: 5, totalSeconds: 5 }],
        }),
      ),
    ).toBe(1);
    expect(
      resolveRobotLedState(
        makeRobot({
          buffs: [{ kind: RefereeBuffKind.Healing, value: 20, remainingSeconds: 5, totalSeconds: 5 }],
        }),
      ),
    ).toBe(6);
    expect(resolveRobotLedState(makeRobot({ invulnerableSeconds: 10 }))).toBe(2);
  });
});

describe('In-place vehicle switch pose and worker set-pose preservation', () => {
  it('preserves elevated (x, y, z), yaw, gimbalWorldYawRad, and gimbalPitchRad across in-place switch and forwards them to worker set-pose', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);

    const fb = session.getPhysicsBridge().getFallbackWorld();
    const targetPos = { x: 4.2, y: -1.8, z: 0.92 };
    const targetYaw = 1.15;
    const targetGimbalYaw = 1.6;
    const targetPitch = 0.28;
    fb.setRobotPoseDirect(
      3,
      targetPos,
      { x: 0, y: 0, z: Math.sin(targetYaw / 2), w: Math.cos(targetYaw / 2) },
      {},
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
    );
    fb.setGimbalAngles(3, targetGimbalYaw, targetPitch);

    await session.setLocalPlayerSeat(3, 'tunnel_sentry');
    const after = session.getPhysicsBridge().getRobotState(3);
    expect(after).toBeDefined();
    expect(after!.position.x).toBeCloseTo(targetPos.x, 3);
    expect(after!.position.y).toBeCloseTo(targetPos.y, 3);
    expect(after!.position.z).toBeCloseTo(targetPos.z, 3);
    expect(after!.gimbalWorldYawRad).toBeCloseTo(targetGimbalYaw, 3);
    expect(after!.gimbalPitchRad).toBeCloseTo(targetPitch, 3);

    session.dispose();

    const postedMessages: MujocoWorkerInbound[] = [];
    const fakeWorker = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
      postMessage: (msg: MujocoWorkerInbound) => {
        postedMessages.push(msg);
      },
      terminate: () => {},
    };
    const bridge = new PhysicsBridge({
      enableWasmWorker: true,
      workerFactory: () => fakeWorker as unknown as Worker,
      fetchImpl: async () => new Response('<mujoco><worldbody/></mujoco>'),
    });
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    await bridge.loadArena('lab_flat', 3, manifest);
    await bridge.waitForPendingLoad();
    const load = postedMessages.find((msg) => msg.type === 'load-scene');
    expect(load).toBeDefined();
    const spawn = {
      position: { x: 2.5, y: -1.0, z: 0.85 },
      yawRad: 0.9,
      gimbalWorldYawRad: 1.4,
      gimbalPitchRad: -0.22,
    };
    const poses = () => postedMessages.filter((msg) => msg.type === 'set-pose');
    bridge.spawnRobot(3, manifest, spawn);
    expect(poses()).toHaveLength(0);
    fakeWorker.onmessage?.(new MessageEvent('message', {
      data: { type: 'scene-loaded', requestId: load!.requestId, ok: true },
    }));
    expect(bridge.isWasmReady()).toBe(true);
    expect(poses()).toHaveLength(1);
    bridge.spawnRobot(3, manifest, spawn);
    expect(poses()).toHaveLength(2);
    for (const setPoseMsg of poses()) {
      expect(setPoseMsg.position.z).toBeCloseTo(0.85, 3);
      expect(setPoseMsg.yawRad).toBeCloseTo(0.9, 3);
      expect(setPoseMsg.gimbalWorldYawRad).toBeCloseTo(1.4, 3);
      expect(setPoseMsg.gimbalPitchRad).toBeCloseTo(-0.22, 3);
    }

    bridge.dispose();
  });
});
