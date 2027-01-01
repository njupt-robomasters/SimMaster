import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { exportDiagnostics } from './recovery.mjs';
import { startEngine } from '../engine-contract.mjs';
import { parseArgs } from '../build-engine.mjs';

const dialog = '[data-desktop-handoff-overlay="engine-status"][data-engine-kind="local"]';
const action = name => dialog + ' [data-handoff-action="' + name + '"]';
const connected = 'state().capabilities.localEngineConnected';

async function inspect(page, engine, controller) {
  // Chromium is allowed to reach this test process only. Its port was assigned
  // by the OS, so normal startup discovery must not contact it accidentally.
  if (controller) {
    const panel = '[data-desktop-handoff-overlay="not-installed-fallback"]';
    await page.click('[data-desktop-action="wakeup"]');
    await page.click(panel + ' [data-handoff-action="manual"]');
    await page.eval(`probe.enginePort = '${engine.health.port}'`);
    await page.fill(panel + ' [data-engine-address]', '127.0.0.1:' + engine.health.port);
    await page.until(`!document.querySelector('${panel} [data-engine-pairing-code]') &&
      !!document.querySelector('${panel} [data-handoff-action="connect"]:enabled')`);
    await page.shot('local-manual-port');
    await page.click(panel + ' [data-handoff-action="connect"]');
  } else {
    assert.equal(await page.eval(`probe.connectEngine(${engine.health.port})`), true);
  }
  await page.until(`${connected} && state().lease.isSelfActiveController === ${controller}`);
  await page.until(`!document.querySelector('[data-desktop-handoff-overlay]') || !!document.querySelector('${dialog}')`);
  if (!await page.eval(`!!document.querySelector('${dialog}')`)) await page.click('[data-desktop-action="wakeup"]');
  await page.until(`!!document.querySelector('${action('disconnect')}')`);
  if (controller) await page.until(`!!document.querySelector('${dialog} [data-lan-enabled="false"]')`);
  else assert.equal(await page.eval(`!!document.querySelector('${dialog} [data-engine-lan]')`), false);
  assert.equal(await page.eval(`!!document.querySelector('${action('shutdown')}')`), controller);
  assert.equal(await page.eval(`!!document.querySelector('${action('toggle-lan')}:enabled')`), controller);
  await page.shot(controller ? 'local-controller' : 'local-observer');
}

export async function engineUI(ctx) {
  const [owner, observer] = ctx.players;
  const { publishDir, platInfo } = parseArgs([]);
  const work = join(ctx.dir, 'host');
  await mkdir(work);
  const engine = await startEngine(join(publishDir, platInfo.engineBin), work, ['--ephemeral-sensors', '--no-auto-mount'], 60000);
  try {
    await inspect(owner, engine, true);
    await inspect(observer, engine, false);
    await observer.click(action('disconnect'));
    await observer.until('!' + connected);
    assert.equal((await engine.request('/health')).status, 200);
    // --ephemeral-sensors restricts the pairing service to another random loopback port.
    await owner.click(action('toggle-lan'));
    await owner.until(`!!document.querySelector('${dialog} [data-lan-enabled="true"]')`);
    const address = await owner.eval(`document.querySelector('[data-engine-lan-address]').innerText`);
    assert.match(address, /^127[.]0[.]0[.]1:[0-9]+$/);
    const hidden = `document.querySelector('[data-engine-pairing-code]').value.length === 0`;
    assert.ok(await owner.eval(hidden));
    await owner.shot('pairing-hidden');
    await owner.click(action('show-code'));
    assert.equal(await owner.eval(hidden), false);
    await owner.click(action('show-code'));
    const { zip, summary, references } = await exportDiagnostics(ctx);
    const text = path => new TextDecoder().decode(zip[path]);
    const env = JSON.parse(text('state/environment.json'));
    assert.equal(env.nativeCapture.status, 'available');
    assert.ok(env.localEngineAttached);
    assert.match(text('logs/engine.log'), /SimMaster[.]Engine/);
    assert.match(summary, /logs[/]engine[.]log/);
    for (const name of Object.keys(zip)) {
      assert.equal(text(name).includes(address), false, 'Pairing endpoint in ' + name);
      assert.doesNotMatch(text(name), /PRIVATE KEY|Bearer [a-zA-Z0-9_-]{15,}/, name);
    }
    ctx.record('nativeSummary', { references, entries: Object.keys(zip), status: env.nativeCapture.status });
    await owner.click(action('toggle-lan'));
    await owner.until(`!!document.querySelector('${dialog} [data-lan-enabled="false"]')`);
    await owner.click(action('shutdown'));
    await owner.click(action('cancel-shutdown'));
    assert.equal((await engine.request('/health')).status, 200);
    await owner.click(action('shutdown'));
    await owner.click(action('confirm-shutdown'), true);
    await owner.shot('confirm-shutdown');
    await owner.click(action('confirm-shutdown'));
    await engine.done;
    await owner.until('!' + connected);
    ctx.record('engineUI', { observerDisconnected: true, cancelKeptHostAlive: true, exited: true });
  } finally {
    await engine.stop();
  }
}
