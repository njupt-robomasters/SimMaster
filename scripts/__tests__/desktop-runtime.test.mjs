import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lockFactoryImages, stageDesktopFirmware, preserveLoads } from '../desktop-firmware.mjs';
import { copyKoffiForAbi, parseArgs } from '../package-desktop.mjs';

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

test('desktop ECU overlay updates the file, bundle and manifest digests and only listed paths', async t => {
  const { tmp, put } = await fixture(t);
  const root = path.join(tmp, 'assets');
  const firmware = path.join(tmp, 'build', 'fw');
  const elf = Buffer.alloc(52);
  elf.set([127, 69, 76, 70, 1, 1]);
  elf.writeUInt16LE(40, 18);
  const relative = 'robots/demo/firmware/u.elf';
  const source = await put('build/fw/demo/u.elf', elf);
  const target = await put('assets/' + relative, 'x');
  const ecu = await put('assets/robots/demo/ecu.json', JSON.stringify({ boards: [{ firmwarePath: 'firmware/u.elf' }] }));
  const manifest = await put('assets/manifest.json', JSON.stringify({
    files: [{ path: relative, bundleId: 'demo', sizeBytes: 1 }, { path: 'extra', bundleId: 'extra', sizeBytes: 9 }],
    bundles: { demo: { id: 'demo' }, extra: { id: 'extra' } },
  }));
  assert.deepEqual(await stageDesktopFirmware(root, firmware), [relative]);
  const staged = JSON.parse(await fs.readFile(manifest, 'utf8'));
  assert.equal(staged.files[0].sha256, crypto.createHash('sha256').update(elf).digest('hex'));
  assert.equal(staged.files[0].sizeBytes, 52);
  assert.deepEqual(await fs.readFile(target), elf);
  assert.equal((await fs.stat(target)).mode & 0o200, 0);
  assert.equal(staged.totalBytes, 61);
  assert.equal(staged.maxSingleFileBytes, 52);
  assert.equal(staged.bundles.demo.totalBytes, 52);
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
  const file = 'robots/demo/firmware/board.elf';
  const target = await put(file, Buffer.alloc(64));
  await put('manifest.json', JSON.stringify({ files: [{ path: file, sizeBytes: 64 }] }));
  await lockFactoryImages(tmp);
  assert.equal((await fs.stat(target)).mode & 0o200, 0);
  await fs.chmod(target, 0o644);
  await put(file, Buffer.alloc(500000));
  await put('manifest.json', JSON.stringify({ files: [{ path: file, sizeBytes: 500000 }] }));
  await assert.rejects(lockFactoryImages(tmp), /Invalid factory ELF size/);
});
