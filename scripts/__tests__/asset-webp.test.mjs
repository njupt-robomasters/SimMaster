import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import sharp from 'sharp';
import { buildAssets } from '../assets/build-assets.mjs';
import { compressGlb, createModelIO, encodeWebp, readGlbJson } from '../assets/asset-media.mjs';

const root = join(import.meta.dirname, '../..');

function texture(width, height) {
  return sharp({ create: { width, height, channels: 4, background: { r: 32, g: 120, b: 215, alpha: 0.4 } } })
    .png({ compressionLevel: 0 }).toBuffer();
}

async function scratch(t) {
  await mkdir(join(root, 'tmp'), { recursive: true });
  const dir = await mkdtemp(join(root, 'tmp', 'WebP 资产 '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('WebP conversion keeps alpha, only shrinks and rejects invalid input', async () => {
  const src = await texture(48, 96);
  for (const [limit, w, h] of [[0, 48, 96], [1024, 48, 96], [32, 16, 32]]) {
    const image = sharp(await encodeWebp(src, 85, limit));
    const { format, width, height, hasAlpha } = await image.metadata();
    assert.deepEqual([format, width, height, hasAlpha], ['webp', w, h, true]);
    assert.equal((await image.raw().toBuffer())[3], 102);
  }
  await assert.rejects(encodeWebp(Buffer.from('invalid PNG'), 85));
});

test('asset build converts eligible large PNGs but preserves lossless floor art and audio', async t => {
  const dir = await scratch(t);
  const output = join(dir, 'built'), source = join(dir, 'source');
  const previous = await buildAssets(join(root, 'assets'), output);
  await mkdir(join(source, 'arenas/shared'), { recursive: true });
  const png = await texture(520, 320);
  for (const file of ['sample.png', 'floor-print.png', 'armor-matrix.png']) {
    await writeFile(join(source, 'arenas/shared', file), png);
  }
  const current = await buildAssets(source, output);
  assert.equal(current.nir905Calibration, undefined);
  const sample = current.files.find(entry => entry.path === 'arenas/shared/sample.webp');
  assert.equal(sample.compression, 'webp');
  assert.ok(sample.sizeBytes < png.length);
  for (const file of ['floor-print.png', 'armor-matrix.png']) {
    assert.deepEqual(await readFile(join(output, 'arenas/shared', file)), png);
  }
  const sound = m => m.files.filter(f => f.path.startsWith('audio/'));
  assert.ok(sound(previous).length > 0);
  assert.deepEqual(sound(current), sound(previous));
  assert.deepEqual(await buildAssets(output, output), current);
});

test('nir905 calibration is opt-in via --nir-calibration and excluded from default production assets', async t => {
  const dir = await scratch(t);
  const defaultOut = join(dir, 'default'), optInOut = join(dir, 'optin');
  const defaultManifest = await buildAssets(join(root, 'assets'), defaultOut);
  assert.equal(defaultManifest.nir905Calibration, undefined);
  const cleanMats = JSON.parse(await readFile(join(defaultOut, 'robots/wheel_leg/model/materials.json'), 'utf8'));
  assert.equal(cleanMats.nir905CalibrationApplied, undefined);
  assert.ok(Object.values(cleanMats.materials).every(entry => entry.nir905 === undefined));

  const calPath = join(root, 'experiments/calibration/mid360-905nm/nir905-materials.json');
  const optInManifest = await buildAssets(join(root, 'assets'), optInOut, calPath);
  assert.equal(optInManifest.nir905Calibration?.sensorModel, 'livox_mid360_905nm');
  const calMats = JSON.parse(await readFile(join(optInOut, 'robots/wheel_leg/model/materials.json'), 'utf8'));
  assert.equal(calMats.nir905CalibrationApplied, true);
  assert.ok(Object.values(calMats.materials).some(entry => entry.nir905 !== undefined));
});

test('embedded textures and mesh data round-trip through the native encoder and Meshopt', async t => {
  const dir = await scratch(t);
  const item = { fullPath: join(dir, 'model.glb'), relPath: 'model.glb' };
  const doc = new Document(), buffer = doc.createBuffer();
  const points = doc.createAccessor().setType('VEC3').setArray(new Float32Array([0,0,0, 1,0,0, 1,1,0])).setBuffer(buffer);
  const uv = doc.createAccessor().setType('VEC2').setArray(new Float32Array([0,0, 1,0, 1,1])).setBuffer(buffer);
  const tex = doc.createTexture().setMimeType('image/png').setImage(await texture(520, 320));
  const primitive = doc.createPrimitive().setAttribute('POSITION', points).setAttribute('TEXCOORD_0', uv)
    .setMaterial(doc.createMaterial().setBaseColorTexture(tex));
  doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)));
  const raw = Buffer.from(await new NodeIO().writeBinary(doc));
  await writeFile(item.fullPath, raw);
  const config = JSON.parse(await readFile(join(root, 'scripts/assets/asset-pipeline.config.json')));
  const { bytes, compression } = await compressGlb(await createModelIO(), item, raw, config.glbCompression, new Set(), false);
  assert.equal(compression, 'meshopt+webp');
  const gltf = readGlbJson(bytes, item.relPath);
  assert.equal(gltf.images[0].mimeType, 'image/webp');
  assert.ok(gltf.extensionsUsed.includes('EXT_meshopt_compression'));
  assert.ok(bytes.length < raw.length);
  await MeshoptDecoder.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const decoded = (await io.readBinary(bytes)).getRoot();
  assert.equal(decoded.listMeshes()[0].listPrimitives()[0].getAttribute('POSITION').getCount(), 3);
  const { format, width, height, hasAlpha } = await sharp(decoded.listTextures()[0].getImage()).metadata();
  assert.deepEqual([format, width, height, hasAlpha], ['webp', 520, 320, true]);
});
