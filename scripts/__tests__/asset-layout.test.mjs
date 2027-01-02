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

test('the five asset directories reproduce one catalog and every deployed checksum in place', async (t) => {
  const output = await fixture(t);
  const expected = JSON.parse(await fs.readFile(path.join(assets, 'manifest.json'), 'utf8'));
  const built = await buildAssets(assets, output);
  assert.deepEqual(built, expected);
  assert.deepEqual((await fs.readdir(output)).sort(), [
    'arenas', 'audio', 'environments', 'i18n', 'manifest.json', 'robots',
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

test('the venue catalog selects one isolated hall or just the default probe', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(assets, 'manifest.json'), 'utf8'));
  const { venues, bundles, files } = manifest;
  assert.deepEqual(venues.map(v => v.id), ['shenzhen_bay_sports_center_gymnasium', 'basic_studio', 'none']);
  assert.equal(venues[2].envPath, venues[0].envPath);
  assert.equal(venues[2].assetPath, undefined);
  for (const venue of venues) {
    const id = 'venue_' + venue.id;
    const bundle = bundles[id];
    assert.equal(bundle.labelKey, venue.labelKey);
    assert.equal(bundle.kind, 'venue');
    const included = new Set([id, ...bundle.dependencies]);
    const paths = files.filter(f => included.has(f.bundleId) && f.path.startsWith('environments/')).map(f => f.path);
    assert.ok(paths.includes(venue.envPath));
    if (venue.assetPath) {
      assert.ok(paths.includes(venue.assetPath));
      assert.ok(paths.every(file => file.startsWith('environments/' + venue.id + '/')));
    } else {
      assert.deepEqual(paths, [venue.envPath]);
    }
  }
  for (const bundle of Object.values(bundles).filter(b => b.kind === 'arena')) {
    assert.ok(bundle.dependencies.every(id => bundles[id].kind !== 'venue'));
  }
});

async function decodeStudio(id) {
  const pathName = 'environments/' + id + '/stadium.glb';
  const file = path.join(assets, pathName);
  const json = readGlbJson(await fs.readFile(file), pathName);
  assert.ok(json.extensionsRequired.includes('EXT_meshopt_compression'));
  assert.ok(json.extensionsRequired.includes('EXT_texture_webp'));
  assert.ok(json.images.length > 0);
  for (const image of json.images) assert.match(image.uri, /^[\w-]+\.(webp|png)$/);
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const root = (await io.read(file)).getRoot();
  const primitives = root.listMeshes().flatMap((mesh) => mesh.listPrimitives());
  assert.equal(primitives.reduce((sum, p) => sum + p.getIndices().getCount() / 3, 0),
    json.asset.extras.triangleCounts.venue.output);
  for (const primitive of primitives) {
    const count = primitive.getAttribute('POSITION').getCount();
    assert.equal(primitive.getAttribute('COLOR_0'), null);
    assert.equal(primitive.getAttribute('NORMAL').getCount(), count);
    assert.equal(primitive.getAttribute('TEXCOORD_0').getCount(), count);
    assert.ok(primitive.getIndices().getArray().every((i) => i < count));
  }
  return { root, triangles: json.asset.extras.triangleCounts.venue.output };
}

test('the classic hall retains its seat geometry and self-contained Meshopt model', async () => {
  const { root, triangles } = await decodeStudio('basic_studio');
  assert.equal(triangles, 13344);
  assert.ok(root.listMaterials().some(m => m.getName() === 'Stadium seats'));
});

test('each display has full-frame UVs and shares one texture per configured feed', async () => {
  const config = JSON.parse(await fs.readFile(path.join(root, 'cad/venue/screens.json'), 'utf8'));
  const { root: scene } = await decodeStudio('shenzhen_bay_sports_center_gymnasium');
  const maps = new Map();
  const seen = new Set();
  for (const mesh of scene.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const material = primitive.getMaterial();
      const { screen, source } = material.getExtras();
      if (!screen) continue;
      seen.add(screen);
      const feed = config.screens[screen];
      assert.equal(source, feed.source);
      const map = material.getEmissiveTexture();
      assert.equal(map, material.getBaseColorTexture());
      assert.equal(map.getURI(), 'screen-' + source + '.webp');
      assert.equal(material.getExtension('KHR_materials_emissive_strength')?.getEmissiveStrength() ?? 1, feed.brightness);
      if (maps.has(source)) assert.equal(maps.get(source), map);
      maps.set(source, map);
      const uv = primitive.getAttribute('TEXCOORD_0');
      assert.deepEqual(uv.getMin([]), [0, 0]);
      assert.deepEqual(uv.getMax([]), [1, 1]);
    }
  }
  assert.deepEqual(seen, new Set(Object.keys(config.screens)));
  assert.equal(new Set(maps.values()).size, maps.size);
});

test('both radar decks straddle the entry and their offset stairs descend away from the net', async () => {
  const { root } = await decodeStudio('shenzhen_bay_sports_center_gymnasium');
  for (const [sector, side] of [[0, 1], [4, -1]]) {
    const node = root.listNodes().find(n => n.getName() === 'Venue_Radar_' + sector);
    assert.ok(node, 'missing radar platform at sector ' + sector);
    const primitives = node.getMesh().listPrimitives();
    const positions = name => primitives.find(p => p.getMaterial().getName() === name).getAttribute('POSITION');
    // Rotate the blue end 180 degrees and measure in the local millimetres of figures 4-18/19.
    const body = positions('Venue booth');
    const points = Array.from({ length: body.getCount() }, (_, i) => {
      const [x, y, z] = body.getElement(i, []);
      return [Math.round(side * x * 1000), Math.round(y * 1000), Math.round(-side * z * 1000)];
    });
    const deck = points.filter(([, y]) => y === 2400);
    for (const u of [14415, 15575]) {
      for (const v of [-1700, 3410]) assert.ok(deck.some(([x, , z]) => x === u && z === v));
    }
    assert.equal(Math.round(positions('Venue steel').getMax([])[1] * 1000), 3500);
    const stairs = points.filter(([u, y]) => u > 15575 && y > -320);
    assert.ok(stairs.every(([, , v]) => v >= 1700 && v <= 2860));
    const levels = [...new Set(stairs.map(([, y]) => y))].sort((a, b) => b - a);
    assert.equal(levels.length, 9);
    let previous = 15575;
    for (const level of levels) {
      const edge = Math.max(...stairs.filter(([, y]) => y === level).map(([u]) => u));
      assert.ok(edge > previous, 'each lower tread must be farther from the field');
      previous = edge;
    }
  }
});

test('the packed hall preserves the camera layers, overhead height and 7V7 clearance', async () => {
  const { root, triangles } = await decodeStudio('shenzhen_bay_sports_center_gymnasium');
  assert.ok(triangles >= 20000 && triangles <= 55000);
  const layers = new Set(root.listNodes().map(node => node.getName()));
  for (const layer of ['Ceiling', 'Scoreboard', 'Flags']) assert.ok(layers.has('Venue_Overhead_' + layer));
  for (let i = 0; i < 8; i++) assert.ok(layers.has('Venue_Bowl_' + i));
  for (const i of [0, 2, 4, 6]) assert.ok(layers.has('Venue_Sideline_' + i));
  for (const node of root.listNodes()) {
    assert.deepEqual(node.getWorldMatrix(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    for (const primitive of node.getMesh().listPrimitives()) {
      const pos = primitive.getAttribute('POSITION');
      const indices = primitive.getIndices().getArray();
      for (let i = 0; i < indices.length; i += 3) {
        const t = [0, 1, 2].map(j => pos.getElement(indices[i + j], []));
        if (node.getName().startsWith('Venue_Overhead_')) assert.ok(t.every(p => p[1] >= 8.4));
        // At least one separating plane must exist between every triangle and the protected box.
        assert.ok(t.every(p => p[1] < -.25) || t.every(p => p[1] > 2.6) ||
          t.every(p => p[0] < -14.4) || t.every(p => p[0] > 14.4) ||
          t.every(p => p[2] < -7.8) || t.every(p => p[2] > 7.8), node.getName());
      }
    }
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
