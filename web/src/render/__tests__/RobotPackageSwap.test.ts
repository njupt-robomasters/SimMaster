import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { robotBodyPaths, robotBodyXml } from './robotBodyFixture';
import { RobotLedState, type RenderRobotState } from '@/contracts';
import type { AssetModelLoader } from '../AssetModelLoader';
import { RobotVisualRigManager } from '../RobotVisualRig';
import { readRobotProfile } from '../rig/RobotProfile';

const robot = (robotId: number, profileId = 'custom'): RenderRobotState => ({
  robotId, profileId, team: 'red', armorNumber: 3,
  position: { x: 0, y: 0, z: 0.2 }, orientation: { x: 0, y: 0, z: 0, w: 1 },
  joints: {}, gimbalYawRad: 0, gimbalPitchRad: 0,
  hp: 200, maxHp: 200, hpRatio: 1, heatRatio: 0, isHeatLocked: false, respawnProgress: 0, ledState: RobotLedState.Normal,
  isLocalPlayer: false, isAlive: true,
});

function source(name: string, gate?: Promise<void>) {
  const body = new THREE.Group();
  body.name = name;
  const mount = new THREE.Group();
  mount.name = 'pitch_link';
  body.add(mount);
  const loadGlb = vi.fn(async () => {
    await gate;
    return { scene: body };
  });
  const dispose = vi.fn();
  const loader = {
    loadJson: async (rel: string) => rel.endsWith('robot.json')
      ? { profileId: rel.split('/')[1], ...robotBodyPaths, mounts: { fpv: { mountLink: 'pitch_link' } } }
      : { links: { pitch_link: { joint: 'pitch', axis: [0, 1, 0] } } },
    loadText: async () => robotBodyXml, loadGlb, dispose,
    loadTexture: async () => new THREE.Texture(),
  } as unknown as AssetModelLoader;
  return { loader, loadGlb, dispose };
}

it.each(['visualPath', 'materialsPath', 'physicsPath'])('blocks a renderer dependency on local/ via %s', async field => {
  const { loader, loadGlb } = source('custom');
  const json = vi.spyOn(loader, 'loadJson').mockResolvedValue({
    profileId: 'custom', ...robotBodyPaths, [field]: 'local/ecu.json',
  });
  const xml = vi.spyOn(loader, 'loadText');
  await expect(readRobotProfile(loader, 4, 'custom', loader, new AbortController().signal, vi.fn()))
    .rejects.toThrow(/body paths/);
  expect(json).toHaveBeenCalledExactlyOnceWith('robots/custom/robot.json');
  expect(loadGlb).not.toHaveBeenCalled();
  expect(xml).not.toHaveBeenCalled();
});

it('propagates missing body physics during visual loading', async () => {
  const { loader } = source('custom');
  const xml = vi.spyOn(loader, 'loadText').mockRejectedValueOnce(new Error('missing robot XML')).mockResolvedValueOnce('');
  const read = () => readRobotProfile(loader, 4, 'custom', loader, new AbortController().signal, vi.fn());
  await expect(read()).rejects.toThrow('missing robot XML');
  await expect(read()).rejects.toThrow('Empty robot XML');
  expect(xml).toHaveBeenCalledWith('robots/custom/physics/mujoco.xml');
});

it('retires a same-ID warmup and ignores late bytes without disturbing other live robots', async () => {
  let finish!: () => void;
  const old = source('old', new Promise<void>(resolve => { finish = resolve; }));
  const a = source('import-a'), b = source('import-b'), other = source('unrelated');
  const revisions = [old, a, b];
  const scene = new THREE.Scene();
  const rig = new RobotVisualRigManager(source('shared').loader, scene, false, 8, id =>
    id === 'custom' ? revisions.shift()!.loader : other.loader);
  const draw = () => rig.syncRobots([robot(3), robot(4, 'other')], 0, false, 2, false);
  try {
    const warm = rig.ensureRobotModel('custom');
    await rig.ensureRobotModel('other');
    expect(old.loadGlb).toHaveBeenCalledOnce();
    rig.invalidateRobotModel('custom');
    await Promise.all([warm, rig.ensureRobotModel('custom')]);
    draw();
    expect(old.dispose).toHaveBeenCalledOnce();
    expect(a.loadGlb).toHaveBeenCalledOnce();
    expect(scene.getObjectByName('import-a')).toBeDefined();
    const retained = scene.getObjectByName('unrelated');
    expect(retained).toBeDefined();
    rig.invalidateRobotModel('custom');
    expect(scene.getObjectByName('import-a')).toBeUndefined();
    expect(a.dispose).toHaveBeenCalledOnce();
    await rig.ensureRobotModel('custom');
    finish();
    await old.loadGlb.mock.results[0].value;
    draw();
    expect(scene.getObjectByName('old')).toBeUndefined();
    expect(scene.getObjectByName('import-b')).toBeDefined();
    expect(scene.getObjectByName('unrelated')).toBe(retained);
    expect(other.dispose).not.toHaveBeenCalled();
  } finally {
    finish();
    rig.dispose();
  }
  expect(other.dispose).toHaveBeenCalledOnce();
  expect(b.dispose).toHaveBeenCalledOnce();
});

it('uses the spectator camera target for FPV and industrial self occlusion without assigning control', async () => {
  const scene = new THREE.Scene();
  const rig = new RobotVisualRigManager(source('body').loader, scene);
  const robots = [robot(3), robot(103)];
  const root = (id: number) => scene.getObjectByName(`Robot_${id}`)!;
  const pitch = (id: number) => root(id).getObjectByName('pitch_link')!;
  try {
    await rig.ensureRobotModel('custom');
    rig.syncRobots(robots, 0, true, 1, false, 3);
    expect(pitch(3).visible).toBe(false);
    expect(pitch(103).visible).toBe(true);
    rig.syncRobots(robots, 1, true, 1, false, 103);
    expect(pitch(3).visible).toBe(true);
    expect(pitch(103).visible).toBe(false);
    expect(root(103).userData.isLocalPlayer).toBe(false);
    rig.syncRobots(robots, 2, true, 2, true, 103);
    expect(root(3).children[0].visible).toBe(true);
    expect(root(103).children[0].visible).toBe(false);
    expect(root(103).getObjectByName('RobotContactShadow')!.visible).toBe(false);
    rig.syncRobots(robots, 3, true, 3, false);
    expect(root(103).children[0].visible).toBe(true);
    expect(pitch(103).visible).toBe(true);
  } finally {
    rig.dispose();
  }
});
