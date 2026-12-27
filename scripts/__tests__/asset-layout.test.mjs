import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { buildAssets } from '../assets/build-assets.mjs';
import { readGlbJson } from '../assets/asset-media.mjs';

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

test('the studio decodes with Meshopt, preserves the CAD triangle count and references shared textures', async () => {
  const pathName = 'environments/default_studio/stadium.glb';
  const file = path.join(assets, pathName);
  const json = readGlbJson(await fs.readFile(file), pathName);
  assert.ok(json.extensionsRequired.includes('EXT_meshopt_compression'));
  assert.ok(json.images.length > 0);
  for (const image of json.images) assert.match(image.uri, /^\.\.\/\.\.\/textures\//);
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const root = (await io.read(file)).getRoot();
  const primitives = root.listMeshes().flatMap((mesh) => mesh.listPrimitives());
  assert.equal(primitives.reduce((sum, p) => sum + p.getIndices().getCount() / 3, 0),
    json.asset.extras.triangleCounts.venue.output);
  for (const primitive of primitives) {
    const count = primitive.getAttribute('POSITION').getCount();
    assert.equal(primitive.getAttribute('NORMAL').getCount(), count);
    assert.equal(primitive.getAttribute('TEXCOORD_0').getCount(), count);
    assert.ok(primitive.getIndices().getArray().every((i) => i < count));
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
