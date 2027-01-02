import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildZipBuffer } from './zip-fixture.mjs';

/** The native CI runner has no web dependencies. Use a real shipped robot for
 * both forms of transfer, preserving the complete official manifest. */
export function robotAssetFixtures(assetDir) {
  const manifest = readFileSync(join(assetDir, 'manifest.json'));
  const { files } = JSON.parse(manifest);
  const entry = files.find(file => /^robots\/[^/]+\/local\/ecu\.json$/.test(file.path));
  assert.ok(entry, 'Missing an official local controller fixture');
  const profile = entry.path.split('/')[1];
  const prefix = 'robots/' + profile + '/';
  const boardIds = JSON.parse(readFileSync(join(assetDir, entry.path))).boards.map(board => board.boardId);
  const sources = new Map();
  const blob = (path, bytes) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    sources.set(sha256, bytes);
    return { path, size: bytes.length, sha256 };
  };
  const body = [blob('manifest.json', manifest)];
  const extension = [];
  const drivers = files.filter(file => file.path.startsWith('robots/shared/drivers/'))
    .map(file => blob(file.path, readFileSync(join(assetDir, file.path))));
  const archive = [], privateEntries = [];
  const imported = 'native_import';
  for (const file of files.filter(file => file.path.startsWith(prefix))) {
    const relative = file.path.slice(prefix.length);
    const local = relative.startsWith('local/');
    const bytes = readFileSync(join(assetDir, file.path));
    const meta = blob(file.path, bytes);
    assert.equal(meta.sha256, file.sha256, file.path);
    assert.equal(meta.size, file.sizeBytes, file.path);
    (local ? extension : body).push(meta);
    const content = relative === 'robot.json'
      ? Buffer.from(JSON.stringify({ ...JSON.parse(bytes), profileId: imported }))
      : bytes;
    (local ? privateEntries : archive).push({ name: imported + '/' + relative, content });
  }
  const zip = entries => blob('imports/' + imported + '.zip', buildZipBuffer(entries));
  return {
    profile, imported, boardIds, sources, body, extension, drivers,
    bodyZip: zip(archive), fullZip: zip([...archive, ...privateEntries]),
  };
}

export async function verifyRobotAssetPlans(engine, client, token, welcome, fixture) {
  const { profile, imported, boardIds, sources, body, extension, drivers, bodyZip, fullZip } = fixture;
  const local = welcome.assetsLocal;
  const headers = { Authorization: 'Bearer ' + token, 'X-SimMaster-Client': welcome.assetSession };
  const post = (action, plan) => engine.request('/v1/assets/' + action, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(plan),
  });
  const prepare = async plan => {
    const response = await post('plan', plan);
    assert.equal(response.status, 200);
    const delta = await response.json();
    assert.equal(delta.local, local);
    for (const sha of delta.missing) {
      assert.ok(plan.files.some(file => file.sha256 === sha), 'Unexpected file requested');
      const upload = await engine.request('/v1/assets/blobs/' + sha, { method: 'PUT', headers, body: sources.get(sha) });
      assert.equal(upload.status, 204);
    }
    return delta;
  };
  const commit = async (plan, status = 204) => assert.equal((await post('commit', plan)).status, status);
  const select = async (profileId, withBoards) => {
    const state = await client.call('sim.startArena', { profileId }, 'engine.statePush');
    assert.deepEqual(state.mcuBoards, [], 'Direct selection should not instantiate boards');
    // This command operates on an idle virtual board, without starting QEMU.
    const reply = await client.call('mcu.resetBoard', { boardId: boardIds[0], action: 'Restart' },
      withBoards ? 'mcu.telemetry' : 'engine.error');
    if (withBoards) assert.deepEqual(reply.boards.map(board => board.boardId), boardIds);
    else assert.match(reply.message, /local\/ecu\.json/);
  };
  if (!local) {
    const direct = { files: body };
    const mcu = { files: [...body, ...extension, ...drivers], localRobotIds: [profile] };
    for (const localRobotIds of [undefined, [], [profile, profile], [imported], ['../invalid']]) {
      assert.equal((await post('plan', { ...mcu, localRobotIds })).status, 400);
    }
    await prepare(direct);
    await commit(direct);
    await select(profile, false);
    assert.equal((await prepare({ ...direct, localRobotIds: [] })).ready, true);
    const delta = await prepare(mcu);
    assert.deepEqual(delta.missing.sort(), [...new Set([...extension, ...drivers].map(file => file.sha256))].sort());
    await commit(direct, 400);
    await commit(mcu);
    await select(profile, true);
    const missingElf = { ...mcu, files: mcu.files.filter(file => !file.path.endsWith('.elf')) };
    await prepare(missingElf);
    await commit(missingElf, 400);
    assert.equal((await prepare(mcu)).ready, true, 'Failed commit displaced the active view');
    assert.deepEqual(await prepare(direct), { local: false, ready: false, missing: [] });
    await commit(direct);
    await select(profile, false);
  }
  const manifest = local ? [] : [body[0]];
  const shared = { files: [...manifest, bodyZip] };
  await prepare(shared);
  await commit(shared);
  await select(imported, false);
  if (local) {
    const mixed = { ...shared, localRobotIds: [profile] };
    assert.deepEqual(await prepare(mixed), { local: true, ready: false, missing: [] });
    await commit(shared, 400);
    await commit(mixed);
    await select(profile, true);
    await select(imported, false);
    const restore = { files: [], localRobotIds: [profile] };
    assert.equal((await prepare(restore)).ready, false);
    await commit(restore);
    await select(profile, true);
  } else {
    const unselected = { files: [...manifest, fullZip] };
    await prepare(unselected);
    await commit(unselected, 400);
    const selected = { files: [...manifest, fullZip, ...drivers], localRobotIds: [imported] };
    await prepare(selected);
    await commit(selected);
    await select(imported, true);
    await prepare(shared);
    await commit(shared);
    await select(imported, false);
  }
  console.log('OK  robot body, optional controllers, ZIP isolation and cache transitions', local ? 'embedded' : 'standalone');
}
