import { zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { PhysicsSceneAssets } from '../../physics/PhysicsSceneAssets';
import { loadRobotZipPackageSync } from '../../RobotZipLoader';
import type { RobotManifest } from '../../types';
import { buildBodyFiles, utf8 } from './fixtures';

function loadWithGeometry(change: (body: RobotManifest) => void) {
  const files = buildBodyFiles();
  const body: RobotManifest = JSON.parse(new TextDecoder().decode(files['robot.json']));
  change(body);
  files['robot.json'] = utf8(JSON.stringify(body));
  const result = loadRobotZipPackageSync(zipSync(files));
  result.package?.dispose();
  return result;
}

describe('direct-drive motion and sensor geometry', () => {
  it('rejects a missing or misbound driven joint even when all mesh files exist', () => {
    expect(loadWithGeometry(body => {
      body.syncJoints = body.syncJoints.filter(j => j !== body.kinematics.wheelJoints[0]);
    }).errors[0].message).toMatch(/kinematics/);
    expect(loadWithGeometry(body => {
      body.joints.gimbalYaw.link = 'pitch_link';
    }).errors[0].message).toMatch(/must belong/);
    expect(loadWithGeometry(body => {
      body.joints.gimbalYaw.axisMj = [0, 0, 0];
    }).errors[0].message).toMatch(/gimbalYaw/);
    expect(loadWithGeometry(body => {
      body.kinematics.wheelJoints.fill('wheel_l_joint');
    }).errors[0].message).toMatch(/kinematics/);
  });

  it('keeps lidar and camera poses in the body and verifies their physical links', () => {
    const mount = { id: 'scan', mountLink: 'yaw_link', fovDeg: 360, localPose: { xyz: [0, 0, 0.02] as [number, number, number] } };
    const valid = loadWithGeometry(body => { body.mounts.lidars = [mount]; });
    expect(valid.valid).toBe(true);
    expect(valid.package?.manifest.mounts.lidars).toEqual([mount]);
    expect(valid.package?.local).toBeUndefined();
    expect(loadWithGeometry(body => {
      body.mounts.lidars = [{ ...mount, mountLink: 'missing' }];
    }).errors[0].message).toMatch(/mountLink/);
    expect(loadWithGeometry(body => {
      body.mounts.lidars = [mount, mount];
    }).errors[0].message).toMatch(/lidars/);
    expect(loadWithGeometry(body => {
      body.mounts.lidars = [Object.assign({}, mount, { algorithm: 'local/sensors/scan.json' })];
    }).errors[0].message).toMatch(/lidars/);
    expect(loadWithGeometry(body => {
      Object.assign(body.mounts.industrialCameras![0].localPose, { algorithmConfig: {} });
    }).errors[0].message).toMatch(/industrialCameras/);
    expect(loadWithGeometry(body => {
      Object.assign(body.mounts, { industrialCameras: [null] });
    }).errors[0].message).toMatch(/industrialCameras/);
    expect(loadWithGeometry(body => {
      Object.assign(body.mounts.industrialCameras![0].localPose, { rpyDeg: [0] });
    }).errors[0].message).toMatch(/industrialCameras/);
  });

  it('loads only body geometry through the physics source and rejects local dependencies before fetching them', async () => {
    const files = buildBodyFiles();
    const manifest: RobotManifest = JSON.parse(new TextDecoder().decode(files['robot.json']));
    let robotXml = new TextDecoder().decode(files[manifest.physicsPath]);
    const fetch = vi.fn(async (url: RequestInfo | URL) => {
      const path = String(url);
      if (path.endsWith('physics/robot.xml')) return new Response(robotXml);
      if (path.endsWith('physics/collision/base.stl')) return new Response(new Uint8Array([1, 2]));
      if (path.endsWith('arenas/lab_flat/physics/mujoco.xml')) return new Response('<mujoco/>');
      if (path.endsWith('/local/controller.js')) return new Response('', { status: 404 });
      throw new Error('Unexpected dependency ' + path);
    });
    const assets = new PhysicsSceneAssets('./assets', undefined, fetch);
    const load = () => assets.load('lab_flat', manifest, fetch, () => false);
    const loaded = await load();
    expect(loaded?.ok).toBe(true);
    expect(loaded && loaded.ok ? loaded.files.controllerSource : undefined).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(
      fetch.mock.calls.some(([path]) => String(path).includes('local/') && !String(path).endsWith('/local/controller.js')),
    ).toBe(false);
    fetch.mockClear();
    robotXml = robotXml.replace('collision/base.stl', 'local/parts.stl');
    expect((await load())?.ok).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.some(([path]) => String(path).includes('local/'))).toBe(false);
    fetch.mockClear();
    manifest.physicsPath = 'local/physics.xml';
    expect((await load())?.ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
