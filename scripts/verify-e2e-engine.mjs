import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './mcu-lab.mjs';

import { parseArgs } from './build-engine.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const { rid, publishDir, platInfo } = parseArgs([]);
const engine = path.join(publishDir, platInfo.engineBin);

export async function runLiveEngineE2E(work) {
  assert.ok(fs.existsSync(engine), 'Build SimMaster.Engine for ' + rid + ' first');
  const sockets = [];
  const listening = Promise.withResolvers();
  const server = launch(engine, [
    '--exit-on-stdin-eof', '--port', '0', '--loopback-only', '--assets-dir', path.join(REPO_ROOT, 'assets'),
    '--config-dir', path.join(work, 'config'), '--log-dir', path.join(work, 'logs'),
    '--cache-dir', path.join(work, 'cache'),
  ], {
    timeout: 60000,
    onText(text) {
      const found = text.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (found) listening.resolve(Number(found[1]));
    },
  });
  try {
    const boundPort = await Promise.race([
      listening.promise,
      server.done.then(() => { throw new Error('Engine exited before announcing its port'); }),
      sleep(20000, 0, { ref: false }),
    ]);
    assert.ok(boundPort > 0, 'Engine did not announce a loopback port');
    const base = 'http://127.0.0.1:' + boundPort;
    // 1. Probe /health + PNA header
    const healthRes = await fetch(`${base}/health`, { headers: { Origin: 'http://localhost' } });
    const healthJson = await healthRes.json();
    const pnaHeader = healthRes.headers.get('access-control-allow-private-network');
    if (!healthJson.ok || pnaHeader !== 'true') {
      throw new Error(`Engine health/PNA failed: ${JSON.stringify(healthJson)} PNA=${pnaHeader}`);
    }

    // Helper for WS JSON request/response
    const session = await fetch(`${base}/v1/session`, {
      method: 'POST', headers: { 'X-SimMaster-Client': '1' },
    });
    if (!session.ok) throw new Error('Engine session refused');
    const { token } = await session.json();
    const openWs = async (clientId, clientKind) => {
      const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws`, ['simmaster', 'auth.' + token]);
      sockets.push(ws);
      const inbox = [];
      await new Promise((res, rej) => {
        ws.addEventListener('open', res, { once: true });
        ws.addEventListener('error', rej, { once: true });
      });
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') inbox.push(JSON.parse(ev.data));
      });
      const waitMsg = async (pred, timeoutMs = 5000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const idx = inbox.findIndex(pred);
          if (idx >= 0) return inbox.splice(idx, 1)[0];
          await sleep(25);
        }
        throw new Error(`Timeout waiting for WS message on ${clientId}`);
      };
      ws.send(
        JSON.stringify({
          id: 'h1',
          type: 'engine.hello',
          payload: {
            token, protocolVersion: healthJson.protocolVersion,
            appVersion: '0.13.0',
            clientId,
            clientKind,
            clientLabel: clientId,
          },
        })
      );
      const welcome = await waitMsg((m) => m.type === 'engine.welcome');
      return { ws, waitMsg, welcome: welcome.payload, inbox };
    };

    // 2. Single-Controller Lease & Seamless Takeover (browser-A -> electron-B)
    const cliA = await openWs('browser-A', 'browser');
    const cliB = await openWs('electron-B', 'electron');
    assert.equal(cliA.welcome.lease.isSelfActiveController, true);
    assert.equal(cliB.welcome.lease.isSelfActiveController, false);
    cliA.ws.send(JSON.stringify({ id: 'p1', type: 'engine.ping', payload: {} }));
    await cliA.waitMsg(m => m.id === 'p1' && m.type === 'engine.pong');

    // Request takeover from electron-B
    cliB.ws.send(JSON.stringify({ id: 'tk1', type: 'control.takeover', payload: { clientId: 'electron-B', reason: 'e2e' } }));
    const leaseChangedB = await cliB.waitMsg((m) => m.type === 'control.leaseChanged' && m.payload.activeControllerClientId === 'electron-B');
    const leaseChangedA = await cliA.waitMsg((m) => m.type === 'control.leaseChanged' && m.payload.activeControllerClientId === 'electron-B');
    if (!leaseChangedB.payload.isSelfActiveController || leaseChangedA.payload.isSelfActiveController) {
      throw new Error('Lease takeover visibility mismatch!');
    }

    // 3. Binary SMIC industrial camera frame ingestion (RGBA8 4x4)
    const rgbaPayload = new Uint8Array(4 * 4 * 4).fill(180);
    const smic = new Uint8Array(32 + rgbaPayload.length);
    const dv = new DataView(smic.buffer);
    dv.setUint32(0, 0x534d4943, true); // SMIC
    dv.setUint32(4, 3, true); // Rgba8
    dv.setUint32(8, 4, true);
    dv.setUint32(12, 4, true);
    dv.setBigUint64(16, 123456789n, true);
    dv.setUint32(24, 1, true);
    dv.setUint32(28, rgbaPayload.length, true);
    smic.set(rgbaPayload, 32);
    cliB.ws.send(smic);

    // The loopback-only test must never open a LAN listener, even on a paired controller.
    assert.equal((await fetch(base + '/v1/lan')).status, 403);
    const headers = { Authorization: 'Bearer ' + token, 'X-SimMaster-Client': cliB.welcome.assetSession };
    const lan = await fetch(base + '/v1/lan', { headers });
    assert.equal(lan.status, 200);
    assert.equal((await lan.json()).enabled, false);
    const rejected = await fetch(base + '/v1/lan', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(rejected.status, 403);
    assert.equal((await fetch(base + '/index.html')).status, 404);

    cliB.ws.send(JSON.stringify({ id: 'log1', type: 'logs.bundleRequest', payload: {} }));
    const logs = await cliB.waitMsg(m => m.id === 'log1');
    assert.equal(logs.type, 'logs.bundleResponse');
    assert.ok(logs.payload.engineLogText?.length > 20, 'Empty Engine log');
    assert.ok(!cliB.inbox.some(m => m.type === 'engine.error'), 'Engine rejected the SMIC frame');
    assert.equal((await fetch(base + '/v1/exit', { method: 'POST', headers })).status, 204);
    console.log('[E2E-ENGINE] Verified loopback, origin, controller takeover, SMIC, LAN isolation and logs.');
  } finally {
    for (const socket of sockets) socket.close();
    await server.stop();
  }
}
