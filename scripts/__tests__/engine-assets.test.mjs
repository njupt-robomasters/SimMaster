import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { robotAssetFixtures } from './engine-assets.mjs';

const { unzipSync } = createRequire(new URL('../../web/package.json', import.meta.url))('fflate');
const assets = join(import.meta.dirname, '../../assets');
const { imported, profile, boardIds, body, extension, bodyZip, fullZip, sources } = robotAssetFixtures(assets);
const files = zip => unzipSync(sources.get(zip.sha256));

test('native body fixtures carry all public robot dependencies and no local configuration', () => {
  const contents = files(bodyZip);
  const manifest = JSON.parse(Buffer.from(contents[imported + '/robot.json']));
  assert.equal(manifest.profileId, imported);
  assert.equal(bodyZip.path, 'imports/' + imported + '.zip');
  assert.equal(body[0].path, 'manifest.json');
  assert.deepEqual(Object.keys(contents).sort(), body.slice(1).map(file =>
    file.path.replace('robots/' + profile, imported)).sort());
  assert.equal(Object.keys(contents).some(name => /\/local\/|\.elf$|\/ecu\.json$/.test(name)), false);
  for (const key of ['visualPath', 'materialsPath', 'physicsPath']) {
    assert.ok(contents[imported + '/' + manifest[key]]?.length, key);
  }
});

test('selecting native HIL adds the exact local subtree without changing the body', () => {
  const direct = files(bodyZip);
  const selected = files(fullZip);
  assert.equal(fullZip.path, bodyZip.path);
  assert.notEqual(fullZip.sha256, bodyZip.sha256);
  assert.equal(Object.keys(selected).length, Object.keys(direct).length + extension.length);
  for (const [name, bytes] of Object.entries(direct)) assert.deepEqual(selected[name], bytes, name);
  for (const entry of extension) {
    const name = entry.path.replace('robots/' + profile, imported);
    assert.deepEqual(Buffer.from(selected[name]), sources.get(entry.sha256), name);
  }
  const ecu = JSON.parse(Buffer.from(selected[imported + '/local/ecu.json']));
  assert.deepEqual(ecu.boards.map(board => board.boardId), boardIds);
  for (const board of ecu.boards) {
    assert.match(board.firmwarePath, /^local\/firmware\/[\w-][\w.-]*\.elf$/);
    const binary = selected[imported + '/' + board.firmwarePath];
    assert.deepEqual([...binary.subarray(0, 6)], [0x7f, 0x45, 0x4c, 0x46, 1, 1]);
  }
});
