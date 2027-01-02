import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  collectRobotBundles, firmwareFilename, LOCAL_ECU, publishedLocalProfiles, robotBundleId,
} from '../assets/robot-layers.mjs';
import { scenarioImages } from '../mcu-lab.mjs';
import { packagedRobotProfiles } from '../desktop-firmware.mjs';

const assets = path.resolve(import.meta.dirname, '../../assets');
const read = file => fs.readFile(path.join(assets, file));
const json = async file => JSON.parse(await read(file));

test('every official HIL scenario retains each board while a complete body-only catalog needs no MCU', async () => {
  const scenarios = JSON.parse(await fs.readFile(new URL('../fixtures/mcu-scenarios.json', import.meta.url), 'utf8'));
  const manifest = await json('manifest.json');
  const profiles = await packagedRobotProfiles(assets, manifest);
  assert.ok(scenarios.length >= 2);
  for (const { profile, rmppApps } of scenarios) {
    assert.ok(profiles.has(profile), profile);
    const ecu = await json('robots/' + profile + '/' + LOCAL_ECU);
    assert.deepEqual(ecu.boards.map(b => b.boardId).sort(), Object.keys(rmppApps).sort());
  }
  manifest.files = manifest.files.filter(f => !f.path.includes('/local/'));
  await assert.rejects(packagedRobotProfiles(assets, manifest), /Missing local robot files/);
  for (const [id, bundle] of Object.entries(manifest.bundles)) {
    if (bundle.kind === 'robot-local') delete manifest.bundles[id];
  }
  assert.equal((await packagedRobotProfiles(assets, manifest)).size, 0);
  manifest.files = manifest.files.filter(f => !f.path.endsWith('/robot.json'));
  await assert.rejects(packagedRobotProfiles(assets, manifest), /Missing robots/);
  await assert.rejects(packagedRobotProfiles(assets, { bundles: {}, files: [] }), /at least one robot/);
});

test('published robot bodies can be used and indexed without any ECU or firmware', async () => {
  const manifest = await json('manifest.json');
  const files = manifest.files.filter(file => file.path.startsWith('robots/'));
  const items = files.map(({ path: relPath }) => ({ relPath, fullPath: path.join(assets, relPath) }));
  const all = await collectRobotBundles(items);
  assert.deepEqual(await collectRobotBundles(items.toReversed()), all);
  const body = await collectRobotBundles(items.filter(item => !item.relPath.includes('/local/')));
  const profiles = publishedLocalProfiles(manifest);
  assert.ok(Object.keys(body).length && profiles.size);
  for (const [id, spec] of Object.entries(all)) {
    const actual = manifest.bundles[id];
    const indexed = files.filter(file => file.bundleId === id);
    const totalBytes = indexed.reduce((sum, file) => sum + file.sizeBytes, 0);
    assert.deepEqual(actual, { id, ...spec, totalBytes, fileCount: indexed.length });
    if (spec.kind === 'robot') assert.deepEqual(body[id], spec);
    else assert.equal(body[id], undefined);
    for (const file of indexed) {
      assert.equal(file.stage, spec.stage);
      const data = await read(file.path);
      assert.equal(data.length, file.sizeBytes);
      assert.equal(createHash('sha256').update(data).digest('hex'), file.sha256);
    }
  }
  for (const file of files.filter(file => file.path.endsWith('/robot.json'))) {
    const robot = await json(file.path);
    const dir = path.posix.dirname(file.path) + '/';
    const xml = (await read(dir + robot.physicsPath)).toString();
    const links = Object.values((await json(dir + robot.materialsPath)).links);
    const names = tag => new Set([...xml.matchAll(new RegExp('<' + tag + '\\s[^>]*?\\bname="([^"]+)"', 'g'))]
      .map(match => match[1]));
    const joints = names('joint');
    const bodies = names('body');
    for (const joint of robot.syncJoints) {
      assert.ok(joints.has(joint), joint);
      assert.ok(links.some(link => link.joint === joint), joint);
    }
    const { industrialCameras = [], lidars = [] } = robot.mounts;
    for (const mount of [...industrialCameras, ...lidars]) assert.ok(bodies.has(mount.mountLink), mount.id);
    if (!profiles.has(robot.profileId)) continue;
    const ecu = await json(dir + LOCAL_ECU);
    for (const board of ecu.boards) {
      assert.ok(bodies.has(board.mountLink), board.boardId);
      const elf = await read(dir + board.firmwarePath);
      assert.deepEqual([...elf.subarray(0, 6)], [127, 69, 76, 70, 1, 1]);
      assert.equal(elf.readUInt16LE(18), 40);
      assert.ok(elf.length < 500000);
    }
  }
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '分层 战车-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const profile = 'custom_42';
  const body = {
    schemaVersion: 4, profileId: profile, displayNameKey: 'Custom',
    roles: ['Infantry'], capabilitySlots: ['Chassis', 'Gimbal'],
    visualPath: 'model/main.glb', materialsPath: 'model/slots.json', physicsPath: 'physics/custom.xml',
    syncJoints: ['left', 'right', 'yaw', 'pitch', 'hip', 'knee'],
    kinematics: { wheelJoints: ['left', 'right'] },
    joints: { gimbalYaw: { joint: 'yaw', offsetMj: [0, 0, 1] }, gimbalPitch: { joint: 'pitch', offsetMj: [0, 0, 0] } },
    transmissions: { leg: { wheelJoint: 'left', mirror: 1, joints: ['hip', 'knee'] } },
    launcher: { wheelRadiusM: 0.03, shotsPerRev: 2.5 },
  };
  const ecu = {
    schemaVersion: 2,
    boards: [{ boardId: 'ctl', type: 'demo', clockMHz: 168, mountLink: 'base', firmwarePath: 'local/firmware/ctrl.elf' }],
    actuators: [{ name: 'l' }, { name: 'r' }, { name: 'f' },
      { name: 'front', transmission: 'leg', transmissionInput: 'E' },
      { name: 'back', transmission: 'leg', transmissionInput: 'A' }].map(motor => ({ ...motor, driver: 'local/drivers/motor.js' })),
    launcher: { left: 'l', right: 'r', feeder: 'f' },
    transmissions: [{ name: 'leg', mirror: 1, driver: 'local/drivers/link.js', joints: ['hip', 'knee'], inputs: ['A', 'E'] }],
  };
  const item = name => ({ relPath: 'robots/' + profile + '/' + name, fullPath: path.join(dir, name) });
  const base = ['robot.json', body.visualPath, body.materialsPath, body.physicsPath].map(item);
  const local = [LOCAL_ECU, ecu.boards[0].firmwarePath, 'local/sensors/aim.bin', 'local/drivers/motor.js', 'local/drivers/link.js'].map(item);
  const save = async (name, doc) => {
    const { fullPath } = item(name);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, JSON.stringify(doc));
  };
  await save('robot.json', body);
  await save(LOCAL_ECU, ecu);
  return { profile, body, ecu, save, item, base, local, all: [...base, ...local], dir };
}

test('body-only profiles never create a reverse dependency on an optional extension', async t => {
  const { profile, base, local, all } = await fixture(t);
  const id = robotBundleId(profile, false);
  const extension = robotBundleId(profile, true);
  const pure = await collectRobotBundles(base);
  assert.deepEqual(pure, { [id]: { stage: 1, dependencies: ['core'], labelKey: 'Custom', kind: 'robot' } });
  const full = await collectRobotBundles(all);
  assert.deepEqual(full, { ...pure, [extension]: { stage: 2, dependencies: [id], labelKey: 'Custom', kind: 'robot-local' } });
  const manifest = {
    files: all.map(file => ({ path: file.relPath, bundleId: local.includes(file) ? extension : id })),
    bundles: full,
  };
  assert.deepEqual(publishedLocalProfiles(manifest).get(profile), new Set([
    LOCAL_ECU, 'local/firmware/ctrl.elf', 'local/sensors/aim.bin', 'local/drivers/motor.js', 'local/drivers/link.js',
  ]));
  full[id].dependencies.push(extension);
  assert.throws(() => publishedLocalProfiles(manifest), /Incorrect robot layer/);
});

test('mixed layout, incomplete electronics and conflicting IDs are rejected', async t => {
  const { body, base, all, local, item, save } = await fixture(t);
  for (const name of ['ecu.json', 'firmware/u.elf', 'model/a.elf', 'physics/ecu.json', 'model/motors.json',
    'physics/controller.board.json', 'model/local/config.json', 'model/Firmware/output.bin']) {
    await assert.rejects(collectRobotBundles([...base, item(name)]), /robot root|robot body/);
  }
  for (const name of ['model/%2e%2e/x', 'model/x.glb?rev', 'model/x.glb#private', 'model/tail./x',
    'model/part name.glb', 'model/AUX.glb', 'local/sensors/固件.bin', 'local/controller.cpp',
    'physics/' + 'x'.repeat(126) + '.xml']) {
    await assert.rejects(collectRobotBundles([...base, item(name)]), /Invalid robot path/);
  }
  await assert.rejects(collectRobotBundles([...all, item('local/firmware/unused.elf')]), /Undeclared firmware/);
  await assert.rejects(collectRobotBundles([...base, local[1]]), /Missing robots.*local\/ecu/);
  await assert.rejects(collectRobotBundles([...base, local[0]]), /Missing firmware/);
  await assert.rejects(collectRobotBundles([...base, base[0]]), /Duplicate robot path/);
  await assert.rejects(collectRobotBundles([...base, item('model/MAIN.GLB')]), /Duplicate robot path/);
  await assert.rejects(collectRobotBundles([...base, { relPath: 'robots/CUSTOM_42/robot.json' }]), /Duplicate robot profile/);
  await save('robot.json', { ...body, visualPath: 'local/sensors/aim.bin' });
  await assert.rejects(collectRobotBundles(all), /requires a body file/);
  await save('robot.json', { ...body, boards: [] });
  await assert.rejects(collectRobotBundles(all), /contains local field/);
  await save('robot.json', { ...body, mounts: { lidars: [{ id: 'lidar', algorithm: 'private' }] } });
  await assert.rejects(collectRobotBundles(all), /physical sensor mounts/);
  await save('robot.json', { ...body, syncJoints: body.syncJoints.slice(1) });
  await assert.rejects(collectRobotBundles(all), /syncJoints/);
});

test('worldStabilizedJoints accepts 0/1/multi-level acyclic chains and rejects invalid or cyclic definitions', async t => {
  const { body, base, save } = await fixture(t);
  for (const valid of [
    [],
    [{ joint: 'yaw', sign: 1 }],
    [{ joint: 'yaw', sign: -1 }, { joint: 'pitch', parentJoint: 'yaw', sign: 1 }],
    [{ joint: 'pitch', parentJoint: 'yaw' }, { joint: 'yaw' }],
  ]) {
    await save('robot.json', { ...body, worldStabilizedJoints: valid });
    assert.ok(await collectRobotBundles(base));
  }
  for (const [invalid, reason] of [
    ['yaw', /worldStabilizedJoints/],
    [[{ joint: 'missing' }], /worldStabilizedJoints/],
    [[{ joint: 'yaw' }, { joint: 'yaw' }], /worldStabilizedJoints/],
    [[{ joint: 'yaw', parentJoint: 'missing' }], /worldStabilizedJoints/],
    [[{ joint: 'yaw', sign: 0 }], /worldStabilizedJoints/],
    [[{ joint: 'yaw', sign: 2 }], /worldStabilizedJoints/],
    [[{ joint: 'yaw', extra: true }], /worldStabilizedJoints/],
    [[{ joint: 'yaw', parentJoint: 'yaw' }], /Cyclic worldStabilizedJoints/],
    [[{ joint: 'yaw', parentJoint: 'pitch' }, { joint: 'pitch', parentJoint: 'yaw' }], /Cyclic worldStabilizedJoints/],
  ]) {
    await save('robot.json', { ...body, worldStabilizedJoints: invalid });
    await assert.rejects(collectRobotBundles(base), reason);
  }
});

test('ECU mapping relies on body launcher geometry, joint order and unique boards', async t => {
  const { all, ecu, body, save } = await fixture(t);
  for (const [fields, reason] of [
    [{ boards: [] }, /1\.\.32 boards/],
    [{ boards: [...ecu.boards, { ...ecu.boards[0], boardId: 'CTL' }] }, /duplicate board ID/],
    [{ boards: [{ ...ecu.boards[0], clockMHz: 0 }] }, /clockMHz/],
    [{ actuators: [{ ...ecu.actuators[0], driver: 'local/drivers/missing.js' }] }, /driver/],
    [{ transmissions: [{ ...ecu.transmissions[0], mirror: -1 }] }, /Transmission/],
    [{ transmissions: [{ ...ecu.transmissions[0], inputs: ['E', 'E'] }] }, /Transmission/],
    [{ transmissions: [{ ...ecu.transmissions[0], joints: ['knee', 'hip'] }] }, /Transmission/],
    [{ actuators: ecu.actuators.slice(0, -1) }, /Transmission/],
    [{ launcher: { ...ecu.launcher, wheelRadiusM: 1 } }, /launcher actuators/],
    [{ launcher: { ...ecu.launcher, feeder: 'unknown' } }, /launcher actuators/],
  ]) {
    await save(LOCAL_ECU, { ...ecu, ...fields });
    await assert.rejects(collectRobotBundles(all), reason);
  }
  await save(LOCAL_ECU, ecu);
  await save('robot.json', { ...body, launcher: undefined });
  await assert.rejects(collectRobotBundles(all), /body geometry/);
});

test('external lab images resolve by the declared local board filename', async t => {
  const { ecu, dir, profile } = await fixture(t);
  const elf = path.join(dir, profile, 'ctrl.elf');
  await fs.mkdir(path.dirname(elf));
  await fs.writeFile(elf, 'fixture');
  const scenario = { profile, boards: ecu.boards };
  assert.equal(scenarioImages(scenario, { dir }).boards[0].elf, elf);
  assert.equal(scenarioImages(scenario, { dir: '-' }), scenario);
  for (const name of ['firmware/u.elf', 'local/firmware/.elf', 'local/firmware/../u.elf', 'local/firmware/设备.elf',
    'local/firmware/LPT1.elf', 'local/firmware/' + 'x'.repeat(125) + '.elf']) {
    assert.throws(() => firmwareFilename(name), /Invalid board firmware path/);
  }
});
