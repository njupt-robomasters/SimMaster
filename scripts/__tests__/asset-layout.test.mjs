import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAssets } from '../assets/build-assets.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const assets = path.join(root, 'assets');

async function fixture(t) {
  const tmp = path.join(root, 'tmp');
  await fs.mkdir(tmp, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tmp, 'asset-layout-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'assets');
}

test('the seven asset directories reproduce one catalog and every deployed checksum in place', async (t) => {
  const output = await fixture(t);
  const expected = JSON.parse(await fs.readFile(path.join(assets, 'manifest.json'), 'utf8'));
  const built = await buildAssets(assets, output);
  assert.deepEqual(built, expected);
  assert.deepEqual((await fs.readdir(output)).sort(), [
    'arenas', 'audio', 'environments', 'i18n', 'images', 'manifest.json', 'robots', 'textures',
  ]);
  assert.equal(built.files.some((f) => /(^|\/)manifest[.]json$/.test(f.path)), false);
  assert.equal(built.files.some((f) => f.path.startsWith('audio/') && f.compression !== 'none'), false);
  assert.deepEqual(await buildAssets(output, output), expected);
  for (const file of built.files) {
    const bytes = await fs.readFile(path.join(output, file.path));
    assert.equal(bytes.length, file.sizeBytes, file.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, file.path);
  }
});

test('partial CAD output preserves unrelated files and a failed validation leaves the published tree intact', async (t) => {
  const output = await fixture(t);
  const overlay = path.join(path.dirname(output), 'cad');
  await fs.mkdir(overlay);
  await buildAssets(assets, output);
  await fs.mkdir(path.join(overlay, 'i18n'));
  await fs.writeFile(path.join(overlay, 'i18n', 'sample.txt'), 'test');
  const updated = await buildAssets(overlay, output);
  assert.ok(updated.files.some((entry) => entry.path === 'i18n/sample.txt'));
  const previous = await fs.readFile(path.join(output, 'manifest.json'));
  const field = updated.arenas[0].assetPath;
  await fs.mkdir(path.dirname(path.join(overlay, field)), { recursive: true });
  await fs.writeFile(path.join(overlay, field), 'invalid');
  await assert.rejects(buildAssets(overlay, output), /Invalid GLB/);
  assert.deepEqual(await fs.readFile(path.join(output, 'manifest.json')), previous);
  assert.deepEqual(await fs.readFile(path.join(output, field)), await fs.readFile(path.join(assets, field)));
  assert.deepEqual((await fs.readdir(path.dirname(output))).sort(), ['assets', 'cad']);
});
