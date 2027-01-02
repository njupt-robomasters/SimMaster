import { expect, it } from 'vitest';
import { WebLocalSession } from '../WebLocalSession';

it('binds player and spectator camera mounts to the observed robot without changing ownership', async () => {
  const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
  try {
    await session.startArena('rmul2027_1v1', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    session.applyRefereeCommand('force_login_robot', 103);
    session.stepFrame(0.02);
    const driver = session.getLatestRenderFrame();
    expect(driver.viewedRobotId).toBe(3);
    expect(driver.robots.find(robot => robot.isLocalPlayer)?.robotId).toBe(3);

    session.setSpectatorMode(true);
    for (const target of [103, 3]) {
      session.setObservedRobotId(target);
      session.setCameraMode(1);
      session.stepFrame(0.02);
      const frame = session.getLatestRenderFrame();
      expect(frame.viewedRobotId).toBe(target);
      expect(frame.industrialCamera).toBeDefined();
      expect(frame.robots.some(robot => robot.isLocalPlayer)).toBe(false);
    }
    session.setCameraMode(3);
    session.stepFrame(0.02);
    expect(session.getLatestRenderFrame().viewedRobotId).toBeUndefined();
  } finally {
    session.dispose();
  }
});
