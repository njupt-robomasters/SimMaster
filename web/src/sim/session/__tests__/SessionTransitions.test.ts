import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraMode } from '@/contracts';
import { vec3 } from '../../math3d';
import { EMPTY_DIRECT_INPUT } from '../../sessionFrameAssembler';
import { WebLocalSession } from '../../WebLocalSession';

describe('WebLocalSession transitions', () => {
  let session: WebLocalSession;
  beforeEach(async () => {
    session = new WebLocalSession({ enableWasmWorker: false });
    await session.startArena('lab_flat', 'none', 'wheel_leg', 3, 1);
    return () => session.dispose();
  });

  it('publishes the new view in the manifest resolution turn when the scene can be reused', async () => {
    const load = vi.spyOn(session.getPhysicsBridge(), 'loadArena');
    const handoff = session.setLocalPlayerSeat(4);
    await Promise.resolve();
    expect(load).not.toHaveBeenCalled();
    expect(session.getObservedRobotId()).toBe(4);
    expect(session.getLatestRenderFrame().viewedRobotId).toBe(4);
    await handoff;
  });

  it('discards a delayed manifest load when a spectator handoff supersedes it', async () => {
    const physics = session.getPhysicsBridge();
    const registry = (session as unknown as { registry: { resolve(id: string): Promise<unknown> } }).registry;
    const origResolve = registry.resolve.bind(registry);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(registry, 'resolve').mockImplementationOnce(async (id: string) => {
      const manifest = await origResolve(id);
      await pending;
      return manifest;
    });
    const load = vi.spyOn(physics, 'loadArena');
    const spawn = vi.spyOn(physics, 'spawnRobot');
    const before = session.getLatestRenderFrame();
    const handoff = session.setLocalPlayerSeat(7);
    await Promise.resolve();
    expect(load).not.toHaveBeenCalled();
    expect(session.getLatestRenderFrame()).toBe(before);

    await session.setLocalPlayerSeat(0);
    const spectator = session.getLatestRenderFrame();
    release();
    await handoff;
    expect(load).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(session.getLocalRobotId()).toBe(0);
    expect(session.getLatestRenderFrame()).toBe(spectator);
  });

  it('protects UI mode changes for six stale polls while letting a fresh choice through immediately', () => {
    function poll(cameraMode: CameraMode) {
      session.pushInput({ ...EMPTY_DIRECT_INPUT, cameraMode });
      session.stepFrame(1 / 60, { measuredStepMs: 1 });
      return session.getLatestRenderFrame().cameraMode;
    }
    session.setCameraMode(5);
    for (let i = 0; i < 6; i++) expect(poll(1)).toBe(5);
    expect(poll(1)).toBe(1);
    session.setCameraMode(5);
    expect(poll(4)).toBe(4);
  });

  it('rebuilds only the affected snapshots for mirrored launches and resting shots without echoing fire', () => {
    const fired = vi.fn();
    session.subscribeShotFired(fired);
    const previous = session.getLatestMatchSnapshot();
    const shot = { shooterId: 4, position: vec3(1, 2, 1), ammoType: '17mm' as const };
    const round = session.spawnRemoteProjectile({ ...shot, velocity: vec3(20, 0, 0) });
    const flight = session.getLatestRenderFrame();
    const match = session.getLatestMatchSnapshot();
    expect(match).not.toBe(previous);
    expect(session.getLatestRenderFrame()).toBe(flight);
    session.addRemoteRestingShot({ ...shot, position: vec3(8, 2, 0) }, round);
    expect(session.getLatestMatchSnapshot()).toBe(match);
    expect(session.getLatestRenderFrame()).not.toBe(flight);
    expect(fired).not.toHaveBeenCalled();
  });
});
