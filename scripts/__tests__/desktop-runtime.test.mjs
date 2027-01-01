import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lockFactoryImages, stageDesktopFirmware, preserveLoads } from '../desktop-firmware.mjs';
import { copyKoffiForAbi, parseArgs } from '../package-desktop.mjs';
import { copyPublishedAssets } from '../assets/published-assets.mjs';
import { createZipArchive } from '../release-archive.mjs';

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), '桌面 包-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const put = async (relative, value) => {
    const target = path.join(tmp, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, value);
    return target;
  };
  return { tmp, put };
}

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const localId = 'robot-local:demo';
const ecuPath = 'robots/demo/local/ecu.json';

function demoManifest(ecu, firmware, bytes) {
  const entry = (path, bundleId, content) =>
    ({ path, bundleId, sizeBytes: Buffer.byteLength(content), sha256: digest(content) });
  return {
    files: [
      entry('robots/demo/' + firmware, localId, bytes),
      entry(ecuPath, localId, ecu),
      entry('robots/demo/robot.json', 'robot_demo', '{}'),
      entry('robots/pure/robot.json', 'robot_pure', '{}'),
      entry('extra', 'extra', '123456789'),
    ],
    bundles: {
      robot_demo: { id: 'robot_demo', kind: 'robot', dependencies: ['core'] },
      robot_pure: { id: 'robot_pure', kind: 'robot', dependencies: ['core'] },
      [localId]: { id: localId, kind: 'robot-local', dependencies: ['robot_demo'] },
      extra: { id: 'extra' },
    },
  };
}

test('desktop ECU overlay updates the file, bundle and manifest digests and only listed paths', async t => {
  const { tmp, put } = await fixture(t);
  const root = path.join(tmp, 'assets');
  const firmware = path.join(tmp, 'build', 'fw');
  const elf = Buffer.alloc(52);
  elf.set([127, 69, 76, 70, 1, 1]);
  elf.writeUInt16LE(40, 18);
  const firmwarePath = 'local/firmware/u.elf';
  const relative = 'robots/demo/' + firmwarePath;
  const source = await put('build/fw/demo/u.elf', elf);
  const target = await put('assets/' + relative, 'x');
  const config = JSON.stringify({ schemaVersion: 2, boards: [{ boardId: 'u', firmwarePath }] });
  const ecu = await put('assets/' + ecuPath, config);
  const manifest = await put('assets/manifest.json', JSON.stringify(demoManifest(config, firmwarePath, 'x')));
  await put('assets/robots/pure/robot.json', '{}');
  await put('build/fw/pure/not-a-board.elf', elf);
  assert.deepEqual(await stageDesktopFirmware(root, firmware), [relative]);
  const staged = JSON.parse(await fs.readFile(manifest, 'utf8'));
  assert.equal(staged.files[0].sha256, crypto.createHash('sha256').update(elf).digest('hex'));
  assert.equal(staged.files[0].sizeBytes, 52);
  assert.deepEqual(await fs.readFile(target), elf);
  assert.equal((await fs.stat(target)).mode & 0o200, 0);
  assert.equal(staged.totalBytes, 61 + 4 + config.length);
  assert.equal(staged.maxSingleFileBytes, Math.max(52, config.length));
  assert.equal(staged.bundles[localId].totalBytes, config.length + 52);
  assert.equal(staged.bundles.robot_demo.totalBytes, 2);
  assert.equal(staged.bundles.robot_pure.totalBytes, 2);
  assert.equal(staged.bundles.extra.totalBytes, 9);
  const archive = path.join(tmp, 'original');
  await put('build/fw/obj/extra.elf', elf);
  await put('build/fw/demo/not-a-board.elf', elf);
  const original = Buffer.from(elf);
  original[51] = 1;
  await fs.writeFile(source, original);
  await stageDesktopFirmware(root, firmware, archive);
  const extras = JSON.parse(await fs.readFile(path.join(archive, 'manifest.json'), 'utf8'));
  assert.equal(extras.files.length, 1);
  assert.equal(extras.files[0].sha256, crypto.createHash('sha256').update(original).digest('hex'));
  assert.deepEqual(await fs.readdir(path.join(archive, 'demo')), ['u.elf']);
  const archived = path.join(archive, 'demo', 'u.elf');
  assert.deepEqual(await fs.readFile(archived), original);
  assert.equal((await fs.stat(archived)).mode & 0o200, 0);
  assert.deepEqual(await fs.readFile(target), elf);
  assert.deepEqual(JSON.parse(await fs.readFile(manifest, 'utf8')), staged);
  await fs.writeFile(source, 'broken');
  await assert.rejects(stageDesktopFirmware(root, firmware), /ARM ELF32/);
  await fs.writeFile(ecu, JSON.stringify({ boards: [{ firmwarePath: '../u.elf' }] }));
  await assert.rejects(stageDesktopFirmware(root, firmware), /Invalid or unlisted/);
  await assert.rejects(stageDesktopFirmware(root, path.join(tmp, 'build')), /No ECU firmware/);
});

test('stripped firmware preserves each LOAD byte and separate zero-fill extents', () => {
  const elf = Buffer.alloc(124);
  elf.writeUInt32LE(0x8000001, 24);
  elf.writeUInt32LE(52, 28);
  elf.writeUInt16LE(32, 42);
  elf.writeUInt16LE(2, 44);
  elf.writeUInt32LE(1, 52);
  elf.writeUInt32LE(116, 56);
  elf.writeUInt32LE(8, 68);
  elf.writeUInt32LE(8, 72);
  elf.writeUInt32LE(1, 84);
  elf.writeUInt32LE(0x20000000, 92);
  elf.writeUInt32LE(256, 104);
  const factory = Buffer.from(elf);
  factory.writeUInt32LE(2048, 104);
  preserveLoads(elf, factory);
  assert.deepEqual(factory, elf);
  for (const byte of [24, 60, 64, 68, 72, 76, 92, 116, 123]) {
    const broken = Buffer.from(elf);
    broken[byte] ^= 1;
    assert.throws(() => preserveLoads(elf, broken), /PT_LOAD/);
  }
});

test('Koffi selects the native module for each RID and rejects missing binaries', async t => {
  const { tmp, put } = await fixture(t);
  for (const file of ['LICENSE.txt', 'index.js', 'indirect.js', 'package.json']) await put('ffi/' + file, file);
  const src = path.join(tmp, 'ffi');
  for (const [rid, abi] of [['windows-x64', 'win32_x64'], ['linux-x64', 'linux_x64'], ['macos-arm64', 'darwin_arm64']]) {
    const { spec } = parseArgs(['--rid', rid]);
    const dir = path.join(tmp, rid);
    const base = path.join(dir, 'build', 'koffi');
    await put('ffi/build/koffi/' + abi + '/koffi.lib', 'linker');
    await assert.rejects(copyKoffiForAbi(src, dir, spec.koffiAbi), /koffi\.node/);
    await put('ffi/build/koffi/' + abi + '/koffi.node', abi);
    await copyKoffiForAbi(src, dir, spec.koffiAbi);
    assert.deepEqual(await fs.readdir(base), [abi]);
    assert.deepEqual(await fs.readdir(path.join(base, abi)), ['koffi.node']);
    assert.equal(await fs.readFile(path.join(base, abi, 'koffi.node'), 'utf8'), abi);
  }
});

test('tracked factory ELF files are read-only and below 500 KB even without overrides', async t => {
  const { tmp, put } = await fixture(t);
  const firmwarePath = 'local/firmware/board.elf';
  const file = 'robots/demo/' + firmwarePath;
  const config = JSON.stringify({ schemaVersion: 2, boards: [{ boardId: 'u', firmwarePath }] });
  await put(ecuPath, config);
  const target = await put(file, Buffer.alloc(64));
  const indexed = size => JSON.stringify(demoManifest(config, firmwarePath, Buffer.alloc(size)));
  await put('manifest.json', indexed(64));
  await lockFactoryImages(tmp);
  assert.equal((await fs.stat(target)).mode & 0o200, 0);
  await fs.chmod(target, 0o644);
  await put(file, Buffer.alloc(64, 1));
  await assert.rejects(lockFactoryImages(tmp), /digest mismatch/);
  await put(file, Buffer.alloc(500000));
  await put('manifest.json', indexed(500000));
  await assert.rejects(lockFactoryImages(tmp), /Invalid factory ELF size/);
});

test('release staging copies only indexed bytes and omits loose private files', async t => {
  const { tmp, put } = await fixture(t);
  const src = path.join(tmp, 'src');
  const dst = path.join(tmp, 'dst');
  const body = 'robots/demo/robot.json';
  const loose = 'robots/demo/local/firmware/private.elf';
  const manifest = {
    files: [{ path: body, sizeBytes: 2, sha256: digest('{}'), bundleId: 'robot_demo' }],
    bundles: { robot_demo: { id: 'robot_demo', kind: 'robot', dependencies: ['core'] } },
  };
  await put('src/manifest.json', JSON.stringify(manifest));
  await put('src/' + loose, 'private');
  await put('src/' + body, '{}');
  await copyPublishedAssets(src, dst);
  await lockFactoryImages(dst);
  assert.deepEqual(await fs.readdir(path.join(dst, 'robots/demo')), ['robot.json']);
  assert.equal(await fs.readFile(path.join(dst, body), 'utf8'), '{}');
  await put('stale/' + loose, 'private');
  await assert.rejects(copyPublishedAssets(src, path.join(tmp, 'stale')), /Unexpected robot tree/);
  await put('src/' + body, '[]');
  await assert.rejects(copyPublishedAssets(src, path.join(tmp, 'bad')), /digest mismatch/);
  manifest.files.unshift({ path: '../outside', bundleId: 'extra' });
  await put('src/manifest.json', JSON.stringify(manifest));
  await assert.rejects(copyPublishedAssets(src, path.join(tmp, 'bad')), /Invalid published asset path/);
});

// Inspect the three entries in this ZIP32 fixture independently of the packager.
function inspectFixture(bytes) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 10), 3);
  const entries = new Map();
  for (let i = bytes.readUInt32LE(end + 16); i < end;) {
    assert.equal(bytes.readUInt32LE(i), 0x02014b50);
    const method = bytes.readUInt16LE(i + 10);
    const nameEnd = i + 46 + bytes.readUInt16LE(i + 28);
    const name = bytes.toString('utf8', i + 46, nameEnd);
    const local = bytes.readUInt32LE(i + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + bytes.readUInt32LE(i + 20));
    entries.set(name, {
      method, mode: bytes.readUInt16LE(i + 40), readonly: !!(bytes[i + 38] & 1),
      content: (method === 8 ? inflateRawSync(data) : data).toString(),
    });
    i = nameEnd + bytes.readUInt16LE(i + 30) + bytes.readUInt16LE(i + 32);
  }
  return entries;
}

test('factory and original firmware retain UNIX and Windows read-only attributes in both ZIP modes', async t => {
  const { tmp, put } = await fixture(t);
  const source = path.join(tmp, 'stage');
  const factory = 'resources/app/web/assets/robots/demo/local/firmware/ctrl.elf';
  const original = 'resources/firmware/original/demo/ctrl.elf';
  const audio = 'resources/app/web/assets/audio/demo.mp3';
  await put('stage/' + factory, 'factory');
  await put('stage/' + original, 'original');
  await put('stage/' + audio, 'untouched');
  for (const posixExec of [false, true]) {
    const file = path.join(tmp, (posixExec ? 'posix' : 'windows') + '.zip');
    await createZipArchive(source, file, { posixExec });
    const entries = inspectFixture(await fs.readFile(file));
    for (const [name, content] of [[factory, 'factory'], [original, 'original']]) {
      assert.deepEqual(entries.get(name), { method: 8, mode: 0o100444, readonly: true, content });
    }
    assert.equal(entries.get(audio).method, 0);
    assert.equal(entries.get(audio).content, 'untouched');
  }
});
