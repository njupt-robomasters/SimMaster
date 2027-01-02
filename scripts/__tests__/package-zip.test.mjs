import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import path from 'node:path';
import { readZipMetadata } from '../../desktop/src/update-archive.cjs';
import { createZipArchive } from '../release-archive.mjs';
import { extractEngineArchive } from '../verify-engine-package.mjs';

async function workspace(t) {
  const base = path.resolve(import.meta.dirname, '../../tmp/native');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'ZIP 中文-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const src = path.join(dir, 'package');
  await fs.mkdir(src);
  return { src, zip: path.join(dir, 'archive.zip'), target: path.join(dir, 'target') };
}

// Use the local headers rather than the writer's compression policy to inspect the actual bytes.
function payloads(bytes) {
  const files = new Map();
  let pos = 0;
  while (bytes.readUInt32LE(pos) === 0x04034b50) {
    const size = bytes.readUInt32LE(pos + 18);
    const nameEnd = pos + 30 + bytes.readUInt16LE(pos + 26);
    const start = nameEnd + bytes.readUInt16LE(pos + 28);
    const name = bytes.toString('utf8', pos + 30, nameEnd);
    files.set(name, { method: bytes.readUInt16LE(pos + 8), data: bytes.subarray(start, start + size) });
    pos = start + size;
  }
  assert.equal(bytes.readUInt32LE(pos), 0x02014b50);
  return files;
}

for (const posixExec of [true, false]) {
  test('programs use DEFLATE 6, audio is stored unaltered, POSIX=' + posixExec, async t => {
    const { src, zip, target } = await workspace(t);
    const audio = 'resources/app/web/assets/audio/原始 音效.wav';
    const program = Buffer.from(Array.from({ length: 36000 }, (_, i) => 'code-' + (i % 271) + '-' + (i % 137)).join('\n'));
    await fs.mkdir(path.dirname(path.join(src, audio)), { recursive: true });
    await fs.writeFile(path.join(src, audio), 'unaltered bytes');
    await fs.writeFile(path.join(src, 'SimMaster.Engine'), program);
    await fs.writeFile(path.join(src, '空文件'), '');
    await createZipArchive(src, zip, { posixExec });
    const files = payloads(await fs.readFile(zip));
    assert.equal(files.size, 3);
    assert.equal(files.get(audio).method, 0);
    assert.equal(files.get(audio).data.toString(), 'unaltered bytes');
    assert.equal(files.get('SimMaster.Engine').method, 8);
    assert.deepEqual(files.get('SimMaster.Engine').data, deflateRawSync(program, { level: 6 }));
    await extractEngineArchive(zip, target);
    assert.deepEqual(await fs.readFile(path.join(target, 'SimMaster.Engine')), program);
    assert.equal((await fs.stat(path.join(target, '空文件'))).size, 0);
  });
}

test('all archives mark factory firmware read-only for both the shell and the package verifier', async t => {
  const { src, zip } = await workspace(t);
  const entry = 'resources/app/assets/robots/example/local/firmware/board.elf';
  await fs.mkdir(path.dirname(path.join(src, entry)), { recursive: true });
  await fs.writeFile(path.join(src, entry), 'ELF');
  for (const posixExec of [false, true]) {
    await createZipArchive(src, zip, { posixExec });
    const bytes = await fs.readFile(zip);
    const directory = bytes.readUInt32LE(bytes.length - 6);
    assert.equal(bytes.readUInt32LE(directory), 0x02014b50);
    assert.equal(bytes.readUInt16LE(directory + 4), 0x0314);
    assert.equal(bytes.readUInt16LE(directory + 38), 1);
    assert.equal(bytes.readUInt16LE(directory + 40), 0o100444);
    assert.equal(payloads(bytes).get(entry).method, 8);
  }
});

test('ZIP DOS timestamps are encoded deterministically in UTC across timezones', async t => {
  const { src, zip } = await workspace(t);
  const target = path.join(src, 'utc-check.txt');
  await fs.writeFile(target, 'utc');
  const fixed = new Date(Date.UTC(2027, 0, 2, 16, 30, 12)); // 2027-01-02 16:30:12 UTC
  await fs.utimes(target, fixed, fixed);
  await createZipArchive(src, zip, { posixExec: false });
  const bytes = await fs.readFile(zip);
  const expectedTime = (16 << 11) | (30 << 5) | (12 >> 1);
  const expectedDate = ((2027 - 1980) << 9) | (1 << 5) | 2;
  assert.equal(bytes.readUInt16LE(10), expectedTime);
  assert.equal(bytes.readUInt16LE(12), expectedDate);
  // Regular file in non-POSIX archive stays pure MS-DOS (versionMadeBy = 20, upper external_attr = 0).
  const directory = bytes.readUInt32LE(bytes.length - 6);
  assert.equal(bytes.readUInt16LE(directory + 4), 20);
  assert.equal(bytes.readUInt16LE(directory + 40), 0);
});

test('QEMU metadata requires exactly one uncorrupted NOTICE', async t => {
  const { src, zip } = await workspace(t);
  const match = name => name.endsWith('NOTICE');
  await fs.writeFile(path.join(src, 'NOTICE'), 'Source SHA-256 fixture');
  await createZipArchive(src, zip);
  assert.equal((await readZipMetadata(zip, match)).toString(), 'Source SHA-256 fixture');
  const bytes = await fs.readFile(zip);
  const directory = bytes.readUInt32LE(bytes.length - 6);
  bytes[directory + 16] ^= 1;
  await fs.writeFile(zip, bytes);
  await assert.rejects(readZipMetadata(zip, match), /integrity/);
  await fs.writeFile(path.join(src, 'other-NOTICE'), 'also a match');
  await createZipArchive(src, zip);
  await assert.rejects(readZipMetadata(zip, match), /Expected one/);
});

test('POSIX bundles preserve framework links, firmware modes and keep last good package on failure',
  { skip: process.platform === 'win32' }, async t => {
    const { src, zip, target } = await workspace(t);
    const bin = 'SimMaster Engine.app/Contents/MacOS/SimMaster Engine';
    const firmware = 'robots/example/local/firmware/main.elf';
    for (const name of [bin, firmware]) {
      await fs.mkdir(path.dirname(path.join(src, name)), { recursive: true });
      await fs.writeFile(path.join(src, name), name);
    }
    await fs.symlink('SimMaster Engine.app/Contents/MacOS', path.join(src, 'current'));
    await createZipArchive(src, zip, { posixExec: true });
    await extractEngineArchive(zip, target);
    assert.equal((await fs.stat(path.join(target, bin))).mode & 0o777, 0o755);
    assert.equal((await fs.stat(path.join(target, firmware))).mode & 0o777, 0o444);
    assert.equal(await fs.readFile(path.join(target, 'current', 'SimMaster Engine'), 'utf8'), bin);
    const good = await fs.readFile(zip);
    await fs.symlink('../archive.zip', path.join(src, 'outside'));
    await assert.rejects(createZipArchive(src, zip, { posixExec: true }), /Unsafe archive symlink/);
    assert.deepEqual(await fs.readFile(zip), good);
    assert.equal((await fs.readdir(path.dirname(zip))).some(s => s.includes('.tmp-')), false);
  });
