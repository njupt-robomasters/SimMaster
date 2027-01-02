import { describe, expect, it } from 'vitest';
import { distanceVec3, vec3 } from '../../math3d';
import { KinematicFallbackWorld } from '../../physics/KinematicFallbackWorld';
import { RobotManifestRegistry } from '../../RobotManifestRegistry';
import { EMPTY_DIRECT_INPUT } from '../../sessionFrameAssembler';
import { FreeFlyCamera } from '../FreeFlyCamera';
import { CameraStateMachine } from '../../CameraStateMachine';
import { OverviewCamera } from '../OverviewCamera';
import { ThirdPersonCamera } from '../ThirdPersonCamera';

describe('Camera motion across discontinuities', () => {
  it.each([3, 4] as const)('restores arena framing when reselecting overview %i', cameraMode => {
    const camera = new CameraStateMachine();
    camera.configureArena('rmuc2027_7v7', cameraMode);
    const idle = { ...EMPTY_DIRECT_INPUT, cameraMode };
    const initial = camera.update(0, idle, null, null).mainCamera;
    for (const previous of [cameraMode, 5] as const) {
      camera.applyWheelZoom(4);
      camera.update(0.1, { ...idle, gimbalYawDeltaRad: 0.5, gimbalPitchDeltaRad: 0.2, moveRight: 1 }, null, null);
      if (previous !== cameraMode) camera.setMode(previous);
      camera.setMode(cameraMode);
      expect(camera.update(0, idle, null, null).mainCamera).toEqual(initial);
    }
  });

  it('damps small spectator corrections but snaps to a new robot, teleport or zero-time sample', () => {
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    const world = new KinematicFallbackWorld();
    world.spawnRobot(3, manifest);
    const robot = world.getRobotState(3)!;
    const camera = new ThirdPersonCamera();
    const follow = (robotId: number, x: number, dt = 0.02) => {
      const state = { ...robot, robotId, position: vec3(x, 0, 0.3) };
      return camera.update(dt, EMPTY_DIRECT_INPUT, state, manifest.mounts.tpv, true).target.x;
    };

    expect(follow(3, 0)).toBe(0);
    expect(follow(3, 1)).toBeCloseTo(1 - Math.exp(-26 * 0.02), 10);
    expect(follow(4, 1)).toBe(1);
    expect(follow(4, 2.51)).toBe(2.51);
    expect(follow(4, 3, 0)).toBe(3);
  });

  it('can fly past the upper rows on a small arena', () => {
    const camera = new FreeFlyCamera();
    camera.focus(vec3(38, 30, 15), vec3(39, 31, 15), 68);
    const { position } = camera.update(.1, { ...EMPTY_DIRECT_INPUT, moveForward: 1 }, 'rmul2027_1v1');
    expect(position.x).toBeGreaterThan(38);
    expect(position.y).toBeGreaterThan(30);
  });

  it('allows free flight back inside the arena without snapping an inherited pose to the boundary', () => {
    const camera = new FreeFlyCamera();
    camera.focus(vec3(200, 0, 1), vec3(201, 0, 1), 68);
    const move = (moveForward: number) =>
      camera.update(0.1, { ...EMPTY_DIRECT_INPUT, moveForward }, 'lab_flat').position.x;

    expect(move(1)).toBe(200);
    const retreat = move(-1);
    expect(retreat).toBeLessThan(200);
    expect(retreat).toBeGreaterThan(199);
  });

  it('pans only the tactical map and preserves the two different zoom metrics while tilting', () => {
    const broadcast = new OverviewCamera(3);
    const map = new OverviewCamera(4);
    const input = { ...EMPTY_DIRECT_INPUT, topDownPanDeltaPx: { x: 50, y: 10 }, gimbalPitchDeltaRad: 0.3 };
    const view = broadcast.update(0.02, input, 'lab_flat');
    const top = map.update(0.02, input, 'lab_flat');

    expect(view.target.x).toBe(0);
    expect(view.target.y).toBe(0);
    expect(distanceVec3(view.position, view.target)).toBeCloseTo(broadcast.zoomM);
    expect(top.target.x).toBeCloseTo(-50 * map.zoomM * 0.0018);
    expect(top.target.y).toBeCloseTo(10 * map.zoomM * 0.0018);
    expect(top.position.z).toBeCloseTo(map.zoomM);
  });
});
