import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { buildZipBuffer } from '../__tests__/zip-fixture.mjs';
import { setup, stable, ready } from './room.mjs';
import { drive } from './motion.mjs';
import { startEngine } from '../engine-contract.mjs';
import { parseArgs } from '../build-engine.mjs';

const profile = 'layer_test';
const seats = [3, 103];
function packages(dir) {
  const folder = resolve('assets/robots/wheel_leg');
  const entries = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(item => {
      const file = join(item.parentPath, item.name);
      const name = file.slice(folder.length + 1).replaceAll('\\', '/');
      let content = readFileSync(file);
      if (name === 'robot.json' || name === 'model/materials.json') {
        content = Buffer.from(JSON.stringify({ ...JSON.parse(content), profileId: profile }));
      }
      return { name, content };
    });
  assert.ok(entries.some(e => e.name.startsWith('local/firmware/') && e.name.endsWith('.elf')));
  return ['完整', '仅车体'].map((label, i) => {
    const file = join(dir, label + ' 战车.zip');
    writeFileSync(file, buildZipBuffer(entries.filter(e => !i || !e.name.startsWith('local/'))));
    return file;
  });
}

async function drop(page, file, hasLocal) {
  await page.eval("__SIMMASTER_DIAG__.setScreen('solo-setup')");
  // A lazy screen can have layout before the compositor has presented its drop target.
  const point = await page.until(`(async () => {
    const el = document.querySelector('[data-start-match-minimap-preview]');
    if (!el || !state().commands.importRobotZip) return false;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const b = el.getBoundingClientRect(), x = b.x+b.width/2, y = b.y+b.height/2;
    if (!el.contains(document.elementFromPoint(x, y))) return false;
    window.addEventListener('dragover', e => { probe.zipOver = e; }, {capture:true, once:true});
    window.addEventListener('drop', e => {
      const file = e.dataTransfer.files[0];
      probe.zipDrop = { name: file?.name, size: file?.size, onPreview: el.contains(e.target) };
    }, {capture:true, once:true});
    return { x, y };
  })()`);
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await page.command('Input.dispatchDragEvent', { type, ...point, data: { items: [], files: [file], dragOperationsMask: 1 } });
  }
  assert.equal(await page.eval('probe.zipOver?.defaultPrevented'), true, page.name + ' did not accept dragover');
  assert.deepEqual(await page.eval('probe.zipDrop'), {
    name: basename(file), size: statSync(file).size, onPreview: true,
  }, page.name + ' did not receive the expected ZIP at the preview');
  const entry = await page.until(`state().robotCatalog.find(r => r.profileId === '${profile}' && r.isCustomImported)`);
  assert.equal(!!entry.local, hasLocal);
  await page.shot('imported');
  await page.eval("__SIMMASTER_DIAG__.setScreen('menu')");
}

async function toggleRobot(page, id) {
  await page.click('[data-top-chrome-capsule] button:first-child');
  await page.until("!!document.querySelector('[data-quick-sim-profile]')");
  if (id) await page.eval(`(() => {
      const s = document.querySelector('[data-quick-sim-profile]');
      if (s.disabled) throw Error("Seat locked");
      s.value = '${id}';
      if (s.value !== '${id}') throw Error("Missing vehicle option");
      s.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
}

async function switched(players, index, profileId) {
  const id = seats[index];
  await Promise.all(players.map(page => page.until(`
    room().members.some(m => m.robotId === ${id} && m.profileId === '${profileId}') &&
    session.getSeatProfile(${id}) === '${profileId}' && ${ready}`, 20000)));
  await players[index].until(`session.getLocalProfileId() === '${profileId}' &&
    state().controlSource === 'direct' && session.getPerformanceStats().physicsHz > 0`);
  await stable(players, seats);
}

async function closePanel(page) {
  if (await page.eval("!!document.querySelector('[data-quick-sim-close]')")) {
    await page.click('[data-quick-sim-close]');
  }
  await page.until("!document.querySelector('[data-quick-sim-popover]')");
}

// Observe the real HTTP requests. Never copy headers, credentials, file contents or query strings.
function observeAssets() {
  performance.setResourceTimingBufferSize(4096);
  const fetch = window.fetch.bind(window);
  probe.plans = [];
  probe.localRequests = [];
  probe.controllerRequests = [];
  window.fetch = (target, init) => {
    const path = new URL(target?.url ?? target, location.href).pathname;
    if (path.includes('/robots/') && (path.includes('/local/') || path.includes('/firmware/'))) {
      if (path.endsWith('/local/controller.js')) probe.controllerRequests.push(path);
      else probe.localRequests.push(path);
    }
    if (path === '/v1/assets/plan' || path === '/v1/assets/commit') {
      const { localRobotIds = [], files } = JSON.parse(init.body);
      const local = files.map(f => f.path).filter(p => p.includes('/local/')).sort();
      const archives = Object.fromEntries(files.filter(f => f.path.startsWith('imports/')).map(f => [f.path, f.size]));
      return fetch(target, init).then(response => {
        if (response.ok) probe.plans.push({ path, localRobotIds, local, archives });
        return response;
      });
    }
    return fetch(target, init);
  };
}

async function observe(players) {
  await Promise.all(players.map(p => p.eval('(' + observeAssets.toString() + ')()')));
}

async function requests(page) {
  return page.eval(`[...new Set([...probe.localRequests, ...performance.getEntriesByType('resource')
    .map(r => new URL(r.name).pathname).filter(s => s.includes('/robots/') &&
      (s.includes('/local/') || s.includes('/firmware/')) && !s.endsWith('/local/controller.js'))])]`);
}

async function controllerRequests(page) {
  return page.eval(`[...new Set([...probe.controllerRequests, ...performance.getEntriesByType('resource')
    .map(r => new URL(r.name).pathname).filter(s => s.includes('/robots/') && s.endsWith('/local/controller.js'))])]`);
}

/** Two independent imports share the same vehicle identity, never an ECU or firmware. */
export async function robotLayers(ctx) {
  const { players } = ctx;
  await observe(players);
  const files = packages(ctx.dir);
  await Promise.all(players.map((p, i) => drop(p, files[i], i === 0)));
  await setup(ctx, seats);
  await switched(players, 0, 'wheel_leg');
  await toggleRobot(players[1], 'tunnel_sentry');
  await switched(players, 1, 'tunnel_sentry');
  await closePanel(players[1]);
  await wait(500);
  await Promise.all(players.map(p => p.shot('official')));
  for (const [i, page] of players.entries()) {
    await toggleRobot(page, profile);
    await switched(players, i, profile);
    await closePanel(page);
    await toggleRobot(page);
    const mcu = await page.eval(`!!document.querySelector('[data-quick-sim-mode="mcu"]')`);
    assert.equal(mcu, i === 0, 'MCU selection must reflect the locally imported package');
    await page.shot('control');
    await closePanel(page);
    ctx.record(page.name + 'Local', { mcu });
  }
  await wait(600);
  await drive(ctx, players, seats, 3600);
  const [owner, guest] = players;
  await owner.eval(`cmd.transferHost('${guest.uid}',true)`);
  await stable([guest, owner], [103, 3]);
  for (const p of players) {
    await p.until(`session.getLocalProfileId() === '${profile}' &&
      room().members.every(m => m.profileId === '${profile}')`);
    const localRequests = await requests(p);
    assert.deepEqual(localRequests, [], 'Direct control fetched a local extension');
    await p.shot('handover');
    ctx.record(p.name + 'Handover', { localRequests, epoch: await p.eval('room().epoch'), rtc: await p.eval('probe.messages') });
  }
}

async function startHil(ctx, id, archiveBytes) {
  const [owner, guest] = ctx.players;
  const first = await owner.eval('probe.plans.length');
  await toggleRobot(owner);
  await owner.click('[data-quick-sim-mode="mcu"]');
  const rtf = await owner.until(`state().controlSource === 'mcu' && state().mcuRuntime.phase === 'running' &&
    state().mcuRuntime.rtf > 0 && state().mcuRuntime.rtf`, 45000, 100);
  await guest.until(`session.getSeatProfile(3) === '${id}' && state().controlSource === 'direct'`);
  const plans = await owner.eval('probe.plans.slice(' + first + ')');
  const expected = JSON.parse(readFileSync('assets/manifest.json', 'utf8')).files
    .map(f => f.path)
    .filter(p => p.startsWith('robots/' + id + '/local/') && !p.endsWith('/local/controller.js'))
    .sort();
  if (!archiveBytes) assert.ok(expected.some(path => path.endsWith('/ecu.json')) && expected.some(path => path.endsWith('.elf')));
  for (const endpoint of ['plan', 'commit']) {
    const set = plans.filter(p => p.path === '/v1/assets/' + endpoint && p.localRobotIds.length);
    assert.ok(set.length, 'Missing local ' + endpoint + ' for ' + id);
    for (const item of set) {
      assert.deepEqual(item.localRobotIds, [id]);
      assert.deepEqual(item.local, expected);
      if (archiveBytes) assert.equal(item.archives['imports/' + id + '.zip'], archiveBytes);
    }
  }
  assert.deepEqual(await requests(guest), [], 'Observer fetched an extension');
  const guestControllers = await controllerRequests(guest);
  assert.equal(
    guestControllers.some(p => p.endsWith('/robots/' + id + '/local/controller.js')),
    false,
    'Observer fetched remote driver controller.js',
  );
  await Promise.all(ctx.players.map(p => p.shot(id + '-hil')));
  const switching = await owner.eval('probe.plans.length');
  if (!await owner.eval("!!document.querySelector('[data-quick-sim-mode]')")) await toggleRobot(owner);
  await owner.click('[data-quick-sim-mode="direct"]');
  await owner.until("state().controlSource === 'direct' && state().mcuRuntime.phase === 'idle'");
  await closePanel(owner);
  await switched(ctx.players, 0, id);
  const direct = await owner.until(`probe.plans.slice(${switching}).find(p => p.path === '/v1/assets/commit' &&
    !p.localRobotIds.length && !p.local.length)`, 15000);
  if (archiveBytes) {
    const bodyBytes = direct.archives['imports/' + id + '.zip'];
    assert.ok(bodyBytes > 0 && bodyBytes !== archiveBytes, 'Direct control must restore the stripped archive');
  }
  ctx.record(id, { rtf, plans, direct, guestLocalRequests: await requests(guest) });
}

/** Cold engine: no packaged assets. Each HIL session must deliver just its own extension. */
export async function robotLayerEngine(ctx) {
  const { players } = ctx;
  const [owner, guest] = players;
  const { publishDir, platInfo } = parseArgs([]);
  const work = join(ctx.dir, 'host');
  mkdirSync(work);
  const engine = await startEngine(join(publishDir, platInfo.engineBin), work,
    ['--no-auto-mount', '--assets-dir', join(work, 'missing')], 90000);
  try {
    await observe(players);
    const files = packages(ctx.dir);
    await Promise.all(players.map((p, i) => drop(p, files[i], i === 0)));
    assert.equal(await owner.eval(`probe.connectEngine(${engine.health.port})`), true);
    await owner.until('state().capabilities.localEngineConnected && state().lease.isSelfActiveController');
    await setup(ctx, seats);
    await switched(players, 0, 'wheel_leg');
    for (const p of players) assert.deepEqual(await requests(p), []);
    await startHil(ctx, 'wheel_leg');
    await toggleRobot(owner, 'tunnel_sentry');
    await switched(players, 0, 'tunnel_sentry');
    await closePanel(owner);
    await startHil(ctx, 'tunnel_sentry');
    for (const [i, page] of players.entries()) {
      await toggleRobot(page, profile);
      await switched(players, i, profile);
      await closePanel(page);
    }
    await startHil(ctx, profile, statSync(files[0]).size);
    await stable(players, seats);
    assert.deepEqual(await guest.eval('probe.plans'), []);
    await Promise.all(players.map(p => p.shot('restored-direct')));
  } finally {
    await engine.stop();
  }
}
