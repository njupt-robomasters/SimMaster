#!/usr/bin/env node
// After building web: node scripts/star-e2e/run.mjs [lobby pair trio offline handover sessions lag loss ...]
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createPreviewServer } from '../preview-server.mjs';
import { startBroker } from './broker.mjs';
import { launch } from './chrome.mjs';
import { open } from './room.mjs';
import { scenarios } from './scenarios.mjs';
import { maps } from './maps.mjs';

// The map stress cases require a real WebGPU swap chain. Request them explicitly
// with `node scripts/star-e2e/run.mjs soloMaps roomMaps trioMaps` on a GPU host.
const available = {
  ...scenarios,
  // The host boots with touch emulation before the first navigation. The guest retains desktop input.
  mobile: { count: 1, phoneHost: true, check: async ctx => (await import('./mobile.mjs')).mobile(ctx) },
  mobileRoom: { count: 2, phoneHost: true, check: async ctx => (await import('./mobile.mjs')).mobileRoom(ctx) },
  engineUI: { count: 2, check: async ctx => (await import('./engine.mjs')).engineUI(ctx) },
  robotLayers: { count: 2, check: async ctx => (await import('./robot-layers.mjs')).robotLayers(ctx) },
  robotLayerEngine: { count: 2, check: async ctx => (await import('./robot-layers.mjs')).robotLayerEngine(ctx) },
  soloMaps: { count: 1, check: maps },
  roomMaps: { count: 2, check: maps },
  trioMaps: { count: 3, check: maps },
};
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(scenarios);
for (const name of names) assert.ok(Object.hasOwn(available, name), 'Unknown test ' + name);
const webDir = resolve('build/web');
assert.ok(existsSync(join(webDir, 'index.html')), 'Missing build/web. Build the production web app first.');
mkdirSync('tmp/star', { recursive: true });
const output = mkdtempSync(resolve('tmp/star/e2e-'));
console.log('[L2] ' + output);
const results = {};
const save = () => writeFileSync(join(output, 'report.json'), JSON.stringify(results, null, 2));

async function run(name, { count, check, phoneHost = false }) {
  const dir = join(output, name);
  mkdirSync(dir);
  const start = Date.now();
  const server = createPreviewServer({ webDir });
  const browsers = [], brokers = [], pages = new Set();
  const result = results[name] = { errors: [], checks: {}, pages: {}, brokers: [] };
  const ctx = {
    pages, brokers, browsers, dir, players: [],
    record(test, value) {
      result.checks[test] = value;
      console.log(name, test, JSON.stringify(value));
      save();
    },
  };
  let closing;
  const cleanup = () => closing ??= shutdown();
  async function shutdown() {
    const closed = await Promise.allSettled([...browsers, ...brokers].map(item => item.close()));
    for (const r of closed) if (r.status === 'rejected') result.errors.push(String(r.reason));
    server.close();
    server.closeAllConnections();
    result.brokers = brokers.map(b => b.stats);
    for (const b of brokers) result.errors.push(...b.stats.errors);
    result.elapsedMs = Date.now() - start;
    save();
  }
  const stop = async () => {
    result.failure = 'Interrupted or timed out';
    await cleanup();
    process.exit(2);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const timeout = setTimeout(stop, 210000);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    ctx.origin = 'http://127.0.0.1:' + server.address().port + '/';
    for (const seed of [47, 11]) {
      const b = await startBroker({ seed, onPublish: event => ctx.published?.(b, event) });
      brokers.push(b);
    }
    const labels = ['Owner', 'Guest', 'Third'].slice(0, count);
    for (const label of labels) {
      browsers.push(launch(dir, label, result.errors, { phone: phoneHost && label === 'Owner' }));
    }
    console.log(name, 'Chrome PIDs', browsers.map(b => b.pid));
    ctx.players = await Promise.all(browsers.map((b, i) => open(b, ctx, labels[i])));
    await check(ctx);
    assert.deepEqual(result.errors, []);
  } catch (e) {
    console.error(name, e);
    result.failure = e.stack;
    await Promise.allSettled([...pages].map(p => p.shot('failed')));
  } finally {
    await Promise.allSettled([...pages].map(async p => {
      result.pages[p.name] = await p.eval(`({
        diag: __SIMMASTER_DIAG__?.getState(),
        roster: room().members, host: room().hostUid, epoch: room().epoch,
        robots: robots().map(r=>r.robotId), online: match().robots.filter(r=>r.isOnline).map(r=>r.robotId),
        messages: probe.messages, notices: probe.notices, rtc: probe.rtc, shots: probe.shots, hits: probe.hits,
        fireReports: probe.fireReports, impacts: probe.impacts, dropped: probe.dropped,
      })`);
    }));
    await cleanup();
    clearTimeout(timeout);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  result.ok = !result.failure && !result.errors.length;
  console.log(name, result.ok ? 'PASS' : 'FAIL', result.elapsedMs + 'ms');
  save();
  if (!result.ok) process.exitCode = 1;
}

for (const name of names) await run(name, available[name]);
console.log('[L2] report', join(output, 'report.json'));
