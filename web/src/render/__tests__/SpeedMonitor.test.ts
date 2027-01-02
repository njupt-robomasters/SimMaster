import { describe, expect, it } from 'vitest';
import { Group, Mesh, type MeshStandardMaterial } from 'three';
import { RobotLedState } from '@/contracts';
import { RobotLights, type SpeedMonitorMount } from '../rig/RobotLights';
import { createSampleFrame } from './renderFrameFixture';

describe('speed monitor on the pitch link', () => {
  it.each([false, true])('mounts two synchronized strips and honors the thermal lock (dedicated mount=%s)', dedicated => {
    const lights = new RobotLights();
    const robot = createSampleFrame().robots[0];
    const parent = new Group();
    const muzzle: SpeedMonitorMount = { mountLink: 'pitch', localPose: { xyz: [0, -.2, 0] } };
    const speedMonitor: SpeedMonitorMount | undefined = dedicated
      ? { mountLink: 'pitch', widthM: .12, localPose: { xyz: [.015, -.16, .005], rpyDeg: [0, 0, -90] } }
      : undefined;
    lights.mountHeatStrip({ muzzle, speedMonitor }, new Map([['pitch', parent]]), robot.robotId);
    const monitor = parent.children[0];
    const lamps = monitor.children as Mesh[];
    const material = lamps[0].material as MeshStandardMaterial;
    expect(lamps).toHaveLength(2);
    expect(lamps[1].material).toBe(material);
    expect(monitor.position.z).toBeCloseTo(dedicated ? .16 : .172);
    expect(lamps[0].position.z).toBe(-lamps[1].position.z);
    expect(lamps[1].position.z).toBe(dedicated ? .06 : .023);
    const update = () => lights.update(robot, 0, false, undefined, false);
    robot.heatRatio = .4;
    update();
    expect(lamps.map(lamp => lamp.scale.x)).toEqual([.4, .4]);
    expect(material.emissive.r).toBe(1);
    robot.team = 'blue';
    update();
    expect(material.emissive.b).toBe(1);
    for (const locked of [false, true]) {
      robot.heatRatio = locked ? .1 : 1;
      robot.isHeatLocked = locked;
      update();
      expect(lamps.map(lamp => lamp.scale.x)).toEqual([1, 1]);
      expect(material.emissive.getHex()).toBe(0xb040ff);
    }
    robot.ledState = RobotLedState.Off;
    update();
    expect(lamps.every(lamp => !lamp.visible)).toBe(true);
    robot.ledState = RobotLedState.Respawning;
    robot.isAlive = false;
    update();
    expect(material.emissiveIntensity).toBe(0);
    material.dispose();
    lights.resetBindings();
  });

  it.each([true, false])('gates per-robot program cache key isolation on isWebGpu = %s', isWebGpu => {
    const mount: SpeedMonitorMount = { mountLink: 'pitch', localPose: { xyz: [0, -.2, 0] } };
    const mountFor = (robotId: number) => {
      const lights = new RobotLights();
      const parent = new Group();
      lights.mountHeatStrip({ muzzle: mount }, new Map([['pitch', parent]]), robotId, isWebGpu);
      const mat = (parent.children[0].children[0] as Mesh).material as MeshStandardMaterial;
      return { lights, mat };
    };
    const a = mountFor(3);
    const b = mountFor(103);
    try {
      if (isWebGpu) {
        expect(a.mat.customProgramCacheKey()).toContain('speed-monitor:3');
        expect(b.mat.customProgramCacheKey()).toContain('speed-monitor:103');
        expect(a.mat.customProgramCacheKey()).not.toBe(b.mat.customProgramCacheKey());
      } else {
        expect(a.mat.customProgramCacheKey()).toBe(b.mat.customProgramCacheKey());
      }
    } finally {
      a.mat.dispose();
      b.mat.dispose();
      a.lights.resetBindings();
      b.lights.resetBindings();
    }
  });
});
