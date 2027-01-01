import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { drive } from './motion.mjs';
import { cleanHistory, noBlocking, reload, setup, stable } from './room.mjs';

const trigger = '[data-room-capsule-trigger] > span:last-child';
const { unzipSync, strFromU8 } = createRequire(new URL('../../web/package.json', import.meta.url))('fflate');

export async function checkReclaimed(ctx, epoch) {
  const [owner, next, third] = ctx.players;
  await stable(ctx.players, [3,103,1]);
  for (const p of ctx.players) assert.ok(await p.eval(
    `room().ownerUid === '${owner.uid}' && room().epoch === ${epoch+2} && room().isHost === ${p === owner}`));
  await noBlocking([next, third], true);
  await owner.click(trigger);
  await owner.click('[data-room-tab="members"]');
  const panel = await owner.until(`document.querySelector('[data-room-popover] [data-member-name]') &&
    document.querySelector('[data-room-popover]').innerText`);
  assert.doesNotMatch(panel, /收回房主|Reclaim host/i);
  assert.equal(await owner.eval(`!!document.querySelector('[data-reclaim-host]')`), false);
  await owner.shot('reclaimed');
  await owner.click(trigger);
}

/** Inspect the ZIP downloaded by the production diagnostic command. */
export async function exportDiagnostics(ctx) {
  const [owner] = ctx.players;
  await owner.eval('cmd.exportDiagnosticLogsZip()');
  const end = Date.now() + 8000;
  let file;
  do {
    file = (await readdir(ctx.dir)).find(name => /^SimMaster-diag-.*\.zip$/i.test(name));
    if (!file) await wait(80);
  } while (!file && Date.now() < end);
  assert.ok(file, 'Expected a diagnostic ZIP');
  const zip = unzipSync(await readFile(join(ctx.dir, file)));
  assert.ok(zip['SUMMARY.md']?.length, 'Missing diagnostic summary');
  const summary = strFromU8(zip['SUMMARY.md']);
  assert.match(summary, /WebGPU|WebGL/i);
  const references = [...summary.matchAll(/(events[.]jsonl|logs[/][a-z-]+[.]log):([0-9]+)/g)];
  assert.ok(references.length, 'No line references in summary');
  const lines = Object.fromEntries(Object.entries(zip).map(([name, bytes]) => [name, strFromU8(bytes).split('\n')]));
  for (const [, path, line] of references) {
    assert.ok(lines[path]?.[Number(line) - 1]?.trim(), 'Broken reference ' + path + ':' + line);
  }
  for (const [name, rows] of Object.entries(lines)) {
    const content = rows.join('\n');
    assert.equal(content.includes(ctx.dir), false, 'Test host path in ' + name);
    assert.doesNotMatch(content, /(?:[/]Users[/]|[/]home[/]|[a-z]:[\\]+Users[\\]+)[^\s/]+/i, name);
    for (const member of ctx.players) assert.equal(content.includes(member.uid), false, 'Raw UID in ' + name);
  }
  return { zip, file, summary, references: references.length };
}

export async function checkDiagnostics(ctx, code, password) {
  const { zip, file, summary } = await exportDiagnostics(ctx);
  assert.match(summary, /MQTT|ICE/i);
  const events = strFromU8(zip['events.jsonl']).trim().split('\n').map(line => JSON.parse(line));
  const net = events.filter(e => e.cat === 'NET');
  const trace = JSON.stringify(net);
  for (const key of [/MQTT/i, /JOIN/i, /lan/i, /reclaim/i]) assert.ok(key.test(trace), 'Missing NET event ' + key);
  assert.ok(strFromU8(zip['logs/frontend.log']).includes('[NET]'));
  const hash = createHash('sha256').update(code + ':' + password).digest('hex');
  for (const [name, bytes] of Object.entries(zip)) {
    const text = strFromU8(bytes);
    for (const secret of [password, hash, 'PRIVATE KEY', 'a=ice-pwd:']) {
      assert.ok(!name.includes(secret) && !text.includes(secret), 'Sensitive data in diagnostic ZIP entry ' + name);
    }
  }
  ctx.record('networkDiagnostics', { file, events: net.length });
}

export async function lag(ctx) {
  const [a,b] = ctx.players;
  await setup(ctx);
  await cleanHistory(ctx.players);
  const epoch = await b.eval('room().epoch');
  await a.command('Emulation.setCPUThrottlingRate', { rate: 6 });
  await a.eval('probe.throttle = true; probe.capture = true');
  await a.key('KeyW', true);
  await wait(1100);
  await a.key('KeyW', false);
  await wait(14000);
  await a.eval('probe.throttle = false; probe.capture = false');
  await a.command('Emulation.setCPUThrottlingRate', { rate: 1 });
  const times = await a.eval('probe.frames.map(f=>f[0])');
  const fps = 1000 * (times.length - 1) / (times.at(-1) - times[0]);
  const gap = Math.max(...times.slice(1).map((t,i) => t - times[i]));
  ctx.record('throttled', { fps, maxFrameGapMs: gap });
  assert.ok(fps > 2 && fps <= 9 && gap < 1500);
  await stable(ctx.players, [3,103]);
  await noBlocking(ctx.players);
  assert.equal(await b.eval('room().epoch'), epoch);
  await a.shot('lag-recovered');
  const connections = ctx.brokers.map(broker => broker.stats.connections);
  const stalled = await b.eval(`(() => {
    const start = performance.now();
    while (performance.now()-start < 3500) { /* stall only the guest's main thread */ }
    mp.tickSelfHealing();
    return performance.now()-start;
  })()`);
  await stable(ctx.players, [3,103]);
  await wait(650);
  assert.ok(await b.eval(`room().epoch === ${epoch} && probe.notices.every(n=>!n.notice && n.epoch===${epoch})`));
  assert.deepEqual(ctx.brokers.map(broker => broker.stats.connections), connections);
  ctx.record('guestStallMs', stalled);
}

/** A guest loses both MQTT and application traffic. The host and its PC remain alive. */
export async function guestOffline(ctx) {
  const [host, guest] = ctx.players;
  await setup(ctx);
  const epoch = await host.eval('room().epoch');
  const remote = `room().members.find(m=>m.uid==='${guest.uid}')`;
  const badge = `document.querySelector('[data-member-link-badge="${guest.uid}"]')?.textContent`;
  await host.click(trigger);
  await host.click('[data-room-tab="members"]');
  await host.until(`${badge}?.includes('局域网直连')`);
  await cleanHistory(ctx.players);
  const start = Date.now();
  await guest.eval('probe.cut=true');
  for (const broker of ctx.brokers) broker.setOnline(false, guest.name);
  await host.until(`${remote}?.isOnline === false && ${badge} === '重连中'`, 4200);
  const offlineMs = Date.now() - start;
  assert.ok(offlineMs > 2400 && offlineMs < 3500);
  await host.shot('guest-offline');
  await guest.until(`document.querySelector('[data-room-dialog="signal"]')?.innerText.includes('无法连接信令服务器')`, 5000);
  await guest.shot('guest-frozen');
  const frozenMs = Date.now() - start;
  assert.ok(frozenMs >= 5950 && frozenMs < 7000);
  assert.ok(await guest.eval('mp.isMutationFrozen() && probe.dropped > 0'));
  const restored = Date.now();
  for (const broker of ctx.brokers) broker.setOnline(true, guest.name);
  // A real browser can recover MQTT before the first new data-channel packet arrives.
  await guest.until('!mp.isMutationFrozen()', 2500);
  await wait(170);
  await guest.eval('probe.cut=false');
  await stable(ctx.players, [3,103], 4500);
  await host.until(`${remote}.connectionPath==='lan' && /局域网直连.*ms/.test(${badge})`);
  const recoveryMs = Date.now() - restored;
  const { isOnline, connectionPath, rttMs } = await host.eval(remote);
  ctx.record('guestOutage', { offlineMs, frozenMs, recoveryMs, isOnline, connectionPath, rttMs });
  assert.ok(isOnline && Number.isFinite(rttMs) && rttMs >= 0);
  for (const p of ctx.players) assert.ok(await p.eval(
    `room().epoch === ${epoch} && probe.notices.every(n=>n.host==='${host.uid}' && n.epoch===${epoch})`));
  await noBlocking([host], true);
  await host.shot('guest-back');
  await host.click(trigger);
  const before = await host.eval('probe.fireReports');
  await drive(ctx, ctx.players, [3,103], 3500);
  assert.ok(await host.eval('probe.fireReports') > before);
}

/** Reload the original owner in the same tab while its successor keeps playing. */
export async function ownerReload(ctx) {
  const [owner, next, third] = ctx.players;
  const code = await setup(ctx, [3,103,1], 'owner826');
  const epoch = await owner.eval('room().epoch');
  const seq = await owner.eval('pilot().joinSeq');
  await cleanHistory([next, third]);
  const start = Date.now();
  await reload(owner, code, 'owner826', 'hosting');
  const promoted = await next.eval(`probe.notices.find(n=>n.host==='${next.uid}'&&n.epoch===${epoch+1})?.at`);
  ctx.record('ownerReload', { promotedMs: promoted-start, reclaimedMs: Date.now()-start });
  assert.ok(promoted >= start && promoted-start < 2000);
  await checkReclaimed(ctx, epoch);
  assert.equal(await owner.eval('pilot().joinSeq'), seq);
  const before = await next.eval('probe.fireReports');
  await drive(ctx, ctx.players, [3,103,1], 3000);
  assert.ok(await next.eval('probe.fireReports') > before);
}
