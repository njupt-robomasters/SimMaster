import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { resources, stamp, versionInfo } from '../stamp-pe.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const icon = path.join(root, 'desktop/resources/icon.ico');

test('Windows icon group references every frame of the exact packaged ICO', async () => {
  const ico = await readFile(icon);
  const entries = resources(ico, '1.2.3');
  const [type, id, group] = entries.at(-2);
  const count = ico.readUInt16LE(4);
  assert.deepEqual([type, id, group.readUInt16LE(4)], [14, 1, count]);
  assert.equal(entries.length, count + 2);
  for (let i = 0; i < count; ++i) {
    const start = ico.readUInt32LE(18 + 16 * i);
    const len = ico.readUInt32LE(14 + 16 * i);
    assert.equal(group.readUInt16LE(18 + 14 * i), i + 1);
    assert.equal(group.readUInt32LE(14 + 14 * i), len);
    assert.deepEqual(entries[i], [3, i + 1, ico.subarray(start, start + len)]);
  }
  assert.throws(() => resources(ico.subarray(0, -1), '1.0.0'), /Invalid ICO/);
});

test('VS_VERSION_INFO preserves original numeric, locale and UTF-16 fields', () => {
  const reference = versionInfo('0.1.0');
  // Known bytes of the Windows resource used in the original desktop package.
  assert.equal(createHash('sha256').update(reference).digest('hex'),
    'e58278d173b8fcbd7d1c55ed2098c4ef0babc86362ae5233874ff3631bf71b36');
  const version = versionInfo('v3.2.1-rc.4+联调');
  assert.equal(version.readUInt16LE(), version.length);
  assert.equal(version.readUInt32LE(40), 0xfeef04bd);
  assert.equal(version.readUInt32LE(48), 0x30002);
  assert.equal(version.readUInt32LE(52), 0x10004);
  assert.ok(version.includes(Buffer.from('v3.2.1-rc.4+联调\0', 'utf16le')));
  assert.throws(() => versionInfo('20270102-0030-abcdef0'), /16-bit PE VERSIONINFO limit/);
  assert.throws(() => versionInfo('65536.0.0'), /16-bit PE VERSIONINFO limit/);
});

test('Win32 updates and reads back each resource on an isolated PE copy',
  { skip: process.platform !== 'win32' }, async t => {
    const tmp = path.join(root, 'tmp/native');
    await mkdir(tmp, { recursive: true });
    const dir = await mkdtemp(path.join(tmp, '图标 版本-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const file = path.join(dir, 'SimMaster.exe');
    await copyFile(process.execPath, file);
    stamp(file, icon, '0.1.0');
  });
