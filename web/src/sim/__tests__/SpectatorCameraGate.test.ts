import { describe, expect, it } from 'vitest';
import { SpectatorCameraStateMachine, WebLocalSession } from '@/sim';

describe('Spectator camera online-target attachment gate', () => {
  it('enforces online-only attachment, FPV/TPV toggle, 3/4/5 detach, and mid-match offline fallback', async () => {
    const specSm = new SpectatorCameraStateMachine();
    expect(specSm.resolveModeChange(false, 1, 3, 0, [1, 3]).allowed).toBe(false);
    expect(specSm.resolveModeChange(false, 2, 3, 0, [1, 3]).allowed).toBe(false);
    expect(specSm.resolveModeChange(false, 2, 1, 3, [1, 3])).toMatchObject({
      allowed: true,
      targetMode: 2,
      targetObservedRobotId: 3,
    });
    expect(specSm.resolveModeChange(false, 1, 2, 3, [1, 3])).toMatchObject({
      allowed: true,
      targetMode: 1,
      targetObservedRobotId: 3,
    });

    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0);

    expect(session.isSpectatorMode()).toBe(true);
    expect(session.getCameraStateMachine().currentMode).toBe(3);
    expect(session.getObservedRobotId()).toBe(0);

    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(3);
    session.setCameraMode(2);
    expect(session.getCameraStateMachine().currentMode).toBe(3);

    session.setObservedRobotId(1);
    expect(session.getObservedRobotId()).toBe(0);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(3);

    session.setRemotePlayerOnline(3, true, 'wheel_leg');
    expect(session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);
    expect(session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 1)?.isOnline).toBe(false);

    session.setObservedRobotId(3);
    expect(session.getObservedRobotId()).toBe(3);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(1);
    session.setCameraMode(2);
    expect(session.getCameraStateMachine().currentMode).toBe(2);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(1);

    session.setCameraMode(4);
    expect(session.getCameraStateMachine().currentMode).toBe(4);
    expect(session.getObservedRobotId()).toBe(0);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(4);
    session.setCameraMode(2);
    expect(session.getCameraStateMachine().currentMode).toBe(4);

    session.setObservedRobotId(3);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(1);
    session.setRemotePlayerOnline(3, false);
    expect(session.getObservedRobotId()).toBe(0);
    expect(session.getCameraStateMachine().currentMode).toBe(3);

    await session.setLocalPlayerSeat(3, 'wheel_leg', 1);
    expect(session.isSpectatorMode()).toBe(false);
    for (const mode of [1, 2, 3, 4, 5] as const) {
      session.setCameraMode(mode);
      expect(session.getCameraStateMachine().currentMode).toBe(mode);
    }

    session.dispose();
  });
});
