/** Public wire contract, exercised against the same executable as the desktop launcher. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchEngine } from './engine-startup.mjs';
import { verifyLidarCustomLoopback, verifyLidarDiscoveryParity } from './engine-lidar.mjs';
import { usbDevice } from './engine-usb.mjs';
import { connectEngineWs, createEngineSession, fetchEngineHealth } from './lib/engine-client.mjs';
import { root } from './mcu-lab.mjs';
import { robotAssetFixtures, verifyRobotAssetPlans } from './__tests__/engine-assets.mjs';

export async function startEngine(binary, work, args = [], timeout = 180000, launchOptions = {}) {
  const sockets = new Set();
  const command = launchOptions.command ?? path.resolve(binary);
  const engineArgs = [
    '--headless=new', '--mute-audio', '--port', '0',
    ...(args.includes('--ephemeral-sensors') || launchOptions.standardPorts ? [] : ['--loopback-only']),
    '--exit-on-stdin-eof', '--config-dir', path.join(work, 'config'),
    '--log-dir', path.join(work, 'logs'), '--cache-dir', path.join(work, 'cache'), ...args,
  ];
  const fullArgs = launchOptions.prefixArgs ? [...launchOptions.prefixArgs, path.resolve(binary), ...engineArgs] : engineArgs;
  const server = launchEngine(command, fullArgs, {
    timeout, startupTimeout: 15000, cwd: work, env: launchOptions.env,
  });
  const stop = async () => {
    for (const socket of sockets) socket.close();
    return server.stop();
  };
  try {
    const { base, port } = await server.ready;
    const request = (url, options) => fetch(base + url, { signal: AbortSignal.timeout(8000), ...options });
    const health = await fetchEngineHealth(base, { expectedPid: server.child.pid, expectedPort: port });
    const connect = (token, clientId, clientKind = 'browser', endpoint = base) =>
      connectEngineWs({
        endpoint,
        token,
        clientId,
        clientKind,
        appVersion: health.engineVersion,
        sockets,
      });
    const session = () => createEngineSession(base, { requireUnregistered: true });
    return { base, health, request, session, connect, stop, done: server.done };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function verifyController(engine, work, fixture) {
  const { request } = engine;
  for (const origin of ['http://localhost:8080', 'https://127.0.0.1', 'http://[::1]:5012', 'https://team.example',
    'https://simmaster.app', 'https://simmaster.app:443', 'https://preview.simmaster.app', 'https://canary.simmaster.app',
    'https://simmaster.pages.dev', 'https://a.b.simmaster.pages.dev', 'https://d67013fa.simmaster.pages.dev']) {
    const res = await request('/v1/session', { method: 'OPTIONS', headers: { origin } });
    assert.equal(res.status, 204, origin);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-private-network'), 'true');
  }
  for (const origin of ['null', 'file://', 'https://www.simmaster.app', 'https://evil.simmaster.app',
    'https://a.preview.simmaster.app', 'https://simmaster.app.example', 'https://simmaster.app:8443',
    'http://simmaster.app', 'https://simmaster.pages.dev.example', 'https://x-simmaster.pages.dev',
    'https://a.simmaster.pages.dev:8443', 'http://a.simmaster.pages.dev']) {
    const res = await request('/health', { headers: { origin } });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.has('access-control-allow-origin'), false);
  }
  assert.equal((await request('/v1/session', { method: 'POST' })).status, 403);
  assert.equal((await request('/index.html')).status, 404);
  assert.equal((await request('/v1/lan')).status, 403);
  const token = await engine.session();
  const owner = await engine.connect(token, 'A');
  const bad = await owner.call('engine.hello', { ...owner.hello, protocolVersion: 9 }, 'engine.error');
  assert.equal(bad.code, 'PROTOCOL_MISMATCH');
  const forbidden = await owner.call('engine.hello', { ...owner.hello, token: '' }, 'engine.error');
  assert.equal(forbidden.code, 'FORBIDDEN');
  const first = await owner.call('engine.hello', owner.hello, 'engine.welcome');
  assert.equal(first.hostMode, 'standalone');
  assert.equal(first.enginePid, engine.health.pid);
  assert.equal(first.lease.isSelfActiveController, true);
  assert.equal(first.lease.leaseEpoch, 1);
  assert.equal(first.capabilities.canUseNativeRender, first.render.available);
  assert.equal(first.assetsLocal, false);
  assert.ok(first.assetSession);
  assert.ok((await owner.call('engine.ping', {}, 'engine.pong')).uptimeMs >= 0);
  const retired = await owner.call('mcu.setGdb', { enabled: false }, 'engine.error');
  assert.equal(retired.code, 'UNKNOWN_MESSAGE_TYPE');
  const debug = await owner.call('mcu.openOcdToggle', { enabled: false }, 'mcu.telemetry');
  assert.ok(Array.isArray(debug.boards));
  const observer = await engine.connect(token, 'B');
  const second = await observer.call('engine.hello', observer.hello, 'engine.welcome');
  assert.equal(second.lease.isSelfActiveController, false);
  assert.equal(second.lease.connectedClientsCount, 2);
  assert.notEqual(first.assetSession, second.assetSession);
  const observerLogs = await observer.call('logs.bundleRequest', {}, 'logs.bundleResponse');
  assert.match(observerLogs.engineLogText, /role=observer clients=2 epoch=1/);
  await observer.call('logs.setPolicy', { level: 'Error' }, 'control.rejected');
  await observer.call('render.configure', { enabled: false }, 'control.rejected');
  const snapshot = await observer.call('control.takeover', { clientId: 'B' }, 'engine.statePush');
  assert.ok(snapshot.sensors && snapshot.match);
  for (const peer of [owner, observer]) {
    const { payload } = await peer.take(m => m.type === 'control.leaseChanged' && m.payload.activeControllerClientId === 'B', 'lease');
    assert.equal(payload.isSelfActiveController, peer === observer);
    assert.equal(payload.leaseEpoch, 2);
  }
  const post = (url, payload, session = second.assetSession) => request('/v1/' + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SimMaster-Client': session, Authorization: 'Bearer ' + token },
    body: JSON.stringify(payload),
  });
  assert.equal((await post('lan', { enabled: true })).status, 403);
  const data = Buffer.from('{"files":[]}');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const file = { path: 'manifest.json', sha256, size: data.length };
  const plan = { files: [file] };
  const put = body => request('/v1/assets/blobs/' + sha256, { method: 'PUT', body,
    headers: { 'X-SimMaster-Client': second.assetSession, Authorization: 'Bearer ' + token } });
  assert.equal((await post('assets/plan', plan, first.assetSession)).status, 403);
  assert.equal((await post('assets/plan', { files: [file, file] })).status, 400);
  assert.deepEqual(await (await post('assets/plan', plan)).json(), { missing: [sha256], local: false, ready: false });
  assert.equal((await put(Buffer.alloc(data.length))).status, 400);
  assert.equal((await post('assets/commit', plan)).status, 400);
  assert.equal((await put(data)).status, 204);
  assert.equal((await post('assets/commit', plan)).status, 204);
  assert.deepEqual(await (await post('assets/plan', plan)).json(), { missing: [], local: false, ready: true });
  // Use the isolated contract run's directory. The archive begins inside a
  // multiline record, so the bounded tail must start at the next full header.
  const dir = path.join(work, 'logs');
  const older = '2027-01-01 01:00:00.000 WARN  [DESKTOP] previous release\n';
  const active = '2027-01-01 02:00:00.000 INFO  [DESKTOP] active release\n';
  writeFileSync(path.join(dir, 'desktop_20270101-010000.log'), 'x'.repeat(1 << 20) + '\ncontinuation\n' + older);
  writeFileSync(path.join(dir, 'desktop.log'), active);
  writeFileSync(path.join(dir, 'not-desktop.log'), 'unrelated file\n');
  observer.send('logs.setPolicy', { level: 'Error' });
  await observer.call('mcu.stopHil', {}, 'mcu.hilStatus');
  const unavailable = await observer.call('mcu.startHil', { backend: 'unavailable' }, 'engine.error');
  assert.equal(unavailable.code, 'MCU_BACKEND_UNAVAILABLE');
  const logs = await observer.call('logs.bundleRequest', {}, 'logs.bundleResponse');
  assert.match(logs.engineLogText, /SimMaster.Engine/);
  assert.match(logs.engineLogText, /Controller assigned epoch=2/);
  assert.match(logs.engineLogText, /Asset commit completed/);
  assert.match(logs.mcuLogText, /ERROR \[MCU\] MCU_BACKEND_UNAVAILABLE/);
  assert.doesNotMatch(logs.mcuLogText, /HIL stopped reason=request/);
  assert.equal(logs.desktopLogText, older + active);
  assert.deepEqual(logs.capture, { truncated: ['desktop'], desktopReadErrors: 0, engineWriteErrors: 0 });
  assert.ok(Number.isFinite(Date.parse(logs.generatedAtIso)));
  for (const secret of [token, first.assetSession, second.assetSession]) assert.ok(!JSON.stringify(logs).includes(secret));
  observer.send('logs.setPolicy', { level: 'Info' });
  await observer.call('mcu.stopHil', {}, 'mcu.hilStatus');
  assert.match((await owner.call('logs.bundleRequest', {}, 'logs.bundleResponse')).mcuLogText, /HIL stopped reason=request/);
  console.log('OK  Origin/PNA, version, lease transfer, local management, logs, SHA-256 plan/upload/commit');
  await verifyRobotAssetPlans(engine, observer, token, second, fixture);
}

async function verifyPairing(engine) {
  const token = await engine.session();
  const local = await engine.connect(token, 'local');
  const welcome = await local.call('engine.hello', local.hello, 'engine.welcome');
  const lan = async enabled => {
    const response = await engine.request('/v1/lan', {
      headers: { Authorization: 'Bearer ' + token, 'X-SimMaster-Client': welcome.assetSession, 'Content-Type': 'application/json' },
      method: enabled == null ? 'GET' : 'POST', body: enabled == null ? undefined : JSON.stringify({ enabled }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await lan()).enabled, false);
  const { addresses, pairingCode } = await lan(true);
  assert.equal(addresses.length, 1);
  assert.match(addresses[0], /^127\.0\.0\.1:[1-9]\d*$/);
  assert.ok(/^[a-f0-9]{64}$/.test(pairingCode) && pairingCode !== token);
  const endpoint = 'http://' + addresses[0];
  assert.notEqual(endpoint, engine.base);
  for (const path of ['/', '/index.html', '/v1/lan']) {
    assert.equal((await fetch(endpoint + path, { signal: AbortSignal.timeout(4000) })).status, 404);
  }
  const remote = await engine.connect(pairingCode, 'paired', 'browser', endpoint);
  const peer = await remote.call('engine.hello', remote.hello, 'engine.welcome');
  assert.equal(peer.systemUserName, undefined);
  assert.equal(peer.lease.isSelfActiveController, false);
  assert.equal((await remote.call('logs.bundleRequest', {}, 'engine.error')).code, 'FORBIDDEN');
  await remote.call('control.takeover', {}, 'engine.statePush');
  assert.equal((await remote.call('logs.bundleRequest', {}, 'engine.error')).code, 'FORBIDDEN');
  assert.equal((await lan()).pairingCode, null);
  const disconnected = new Promise(resolve => remote.ws.addEventListener('close', resolve, { once: true }));
  assert.equal((await lan(false)).enabled, false);
  await Promise.race([disconnected, delay(4000, null, { ref: false })]);
  assert.equal(remote.ws.readyState, WebSocket.CLOSED);
  await local.take(m => m.type === 'control.leaseChanged' && m.payload.leaseEpoch >= 3 && m.payload.isSelfActiveController, 'lease return');
  const second = await lan(true);
  assert.ok(second.pairingCode && second.pairingCode !== pairingCode);
  assert.equal((await lan(false)).enabled, false);
  console.log('OK  paired loopback endpoint, local-only management, disconnect, lease return and fresh pairing code');
}

async function verifyPrivate(engine, token, fixture) {
  const headers = { 'X-SimMaster-Client': '1', origin: 'null' };
  assert.equal((await engine.request('/health', { headers })).status, 200);
  assert.equal((await engine.request('/v1/session', { method: 'POST', headers })).status, 404);
  const client = await engine.connect(token, 'private', 'electron');
  const welcome = await client.call('engine.hello', client.hello, 'engine.welcome');
  assert.equal(welcome.hostMode, 'desktop-embedded');
  assert.equal(welcome.capabilities.isElectronShell, true);
  assert.equal(welcome.assetsLocal, true);
  assert.deepEqual(welcome.mcuBoards, []);
  assert.equal((await engine.request('/v1/lan', { headers: { Authorization: 'Bearer ' + token } })).status, 404);
  console.log('OK  private endpoint, desktop IPC credential and embedded assets');
  await verifyRobotAssetPlans(engine, client, token, welcome, fixture);
}

async function verifyLinuxSensorIsolation(binary, work) {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() === 0 ||
      !existsSync('/usr/bin/pkexec')) return;
  const isolatedWork = mkdtempSync(path.join(work, 'linux-sensors-'));
  // Force PR_SET_NO_NEW_PRIVS=1 on this test engine only so native Linux /usr/bin/pkexec fails
  // deterministically without prompting, mutating host vhci_hcd state, or elevating via WSL interop.
  const helperExitPattern = /USB\/IP (?:授权取消或)?助手已退出/;
  const isolatedEnv = { ...process.env, DISPLAY: process.env.DISPLAY || ':99' };
  delete isolatedEnv.WSL_INTEROP;
  delete isolatedEnv.WSL_DISTRO_NAME;
  const engine = await startEngine(binary, isolatedWork, ['--ephemeral-sensors'], 180000, {
    command: '/usr/bin/setpriv',
    prefixArgs: ['--no-new-privs', '--'],
    env: isolatedEnv,
  });
  try {
    const client = await engine.connect(await engine.session(), 'linux-sensors');
    await client.call('engine.hello', client.hello, 'engine.welcome');
    const camFail = await client.call('sensors.configure', { enabled: true }, 'sensors.status');
    assert.equal(camFail.enabled, false);
    assert.equal(camFail.usbipListening, false);
    assert.match(camFail.lastError ?? '', helperExitPattern);

    const lidarOnly = await client.call('sensors.configure', { mid360UdpEnabled: true }, 'sensors.status');
    assert.equal(lidarOnly.mid360UdpEnabled, true, lidarOnly.lastError);
    assert.equal(lidarOnly.lastError, null);
    assert.ok(lidarOnly.lidarSourceIp);
    assert.equal((await client.call('sensors.configure', { mid360UdpEnabled: false }, 'sensors.status')).mid360UdpEnabled, false);

    // Enabling both camera and LiDAR in one configure call must still start LiDAR even when camera mount fails.
    const combined = await client.call('sensors.configure', { enabled: true, mid360UdpEnabled: true }, 'sensors.status');
    assert.equal(combined.enabled, false);
    assert.equal(combined.usbipListening, false);
    assert.equal(combined.mid360UdpEnabled, true);
    assert.match(combined.lastError ?? '', helperExitPattern);

    const beforeLogs = await client.call('logs.bundleRequest', {}, 'logs.bundleResponse');
    const countBefore = (beforeLogs.engineLogText.match(new RegExp(helperExitPattern.source, 'g')) || []).length;
    assert.equal(countBefore, 2);
    await delay(3400);
    const afterLogs = await client.call('logs.bundleRequest', {}, 'logs.bundleResponse');
    const countAfter = (afterLogs.engineLogText.match(new RegExp(helperExitPattern.source, 'g')) || []).length;
    assert.equal(countAfter, countBefore, 'Linux interactive pkexec failures must not auto-retry in the background');
    assert.equal((await client.call('sensors.configure', { mid360UdpEnabled: false }, 'sensors.status')).mid360UdpEnabled, false);

    // Virtual MID-360 IP pair shares the same Linux privileged helper and must not trigger a second pkexec.
    const virtualLidar = await client.call('sensors.configure', {
      mid360SourceHost: '198.51.100.145', mid360TargetHost: '198.51.100.50', mid360UdpEnabled: true,
    }, 'sensors.status');
    assert.equal(virtualLidar.mid360UdpEnabled, false);
    assert.equal(virtualLidar.savedMid360UdpEnabled, false);
    assert.match(virtualLidar.lidarError ?? '', helperExitPattern);

    const combinedVirtual = await client.call('sensors.configure', {
      enabled: true, mid360UdpEnabled: true,
    }, 'sensors.status');
    assert.equal(combinedVirtual.enabled, false);
    assert.equal(combinedVirtual.mid360UdpEnabled, false);
    assert.match(combinedVirtual.lastError ?? '', helperExitPattern);
    assert.match(combinedVirtual.lidarError ?? '', /请重新开启外设以授权/);

    const sharedLogs = await client.call('logs.bundleRequest', {}, 'logs.bundleResponse');
    const countShared = (sharedLogs.engineLogText.match(new RegExp(helperExitPattern.source, 'g')) || []).length;
    assert.equal(countShared, countAfter + 2, 'Combined camera + virtual MID-360 must attempt pkexec only once');
    console.log('OK  Linux sensor isolation (shared helper across USB/IP and MID-360 virtual IP pair, no retry storm)');
  } finally { await engine.stop(); }
}

async function verifyNoAutoMount(binary, work) {
  const isolatedWork = mkdtempSync(path.join(work, 'no-auto-mount-'));
  const engine = await startEngine(binary, isolatedWork, ['--ephemeral-sensors', '--no-auto-mount']);
  try {
    const client = await engine.connect(await engine.session(), 'no-auto-mount');
    await client.call('engine.hello', client.hello, 'engine.welcome');
    const st = await client.call('sensors.configure', { enabled: true, mid360UdpEnabled: true }, 'sensors.status');
    assert.equal(st.enabled, true, st.lastError);
    assert.equal(st.usbipListening, true, st.lastError);
    assert.ok(st.usbipPort > 0);
    assert.equal(st.mid360UdpEnabled, true, st.lastError);
    assert.equal(st.lastError, null);
    const off = await client.call('sensors.configure', { enabled: false, mid360UdpEnabled: false }, 'sensors.status');
    assert.equal(off.enabled, false);
    assert.equal(off.mid360UdpEnabled, false);
    console.log('OK  --no-auto-mount exposes USB/IP and MID-360 without OS auto-mount');
  } finally { await engine.stop(); }
}

async function verifyLidarIpRecovery(binary, work) {
  const isolatedWork = mkdtempSync(path.join(work, 'lidar-ip-'));
  const configDir = path.join(isolatedWork, 'config');
  mkdirSync(configDir, { recursive: true });
  const sensorsPath = path.join(configDir, 'sensors.json');
  // Seed a poisoned sensors.json state mirroring the desktop bug report (RFC 5737 TEST-NET-2 avoids host collisions).
  writeFileSync(sensorsPath, JSON.stringify({
    mid360TargetHost: '198.51.100.145',
    mid360TargetPort: 56301,
    mid360UdpEnabled: true,
  }, null, 2));
  const engine = await startEngine(binary, isolatedWork, ['--ephemeral-sensors', '--no-auto-mount']);
  try {
    const client = await engine.connect(await engine.session(), 'lidar-ip');
    await client.call('engine.hello', client.hello, 'engine.welcome');
    // Unpaired lone non-local target must be rejected AND self-heal savedMid360UdpEnabled to false.
    const rejected = await client.call('sensors.configure', { mid360UdpEnabled: true }, 'sensors.status');
    assert.equal(rejected.mid360UdpEnabled, false);
    assert.equal(rejected.savedMid360UdpEnabled, false);
    assert.match(rejected.lidarError ?? '', /MID-360 requires a paired LAN peer/);
    const healed = JSON.parse(readFileSync(sensorsPath, 'utf8'));
    assert.equal(healed.mid360UdpEnabled, false);
    // Resetting both fields restores default loopback operation immediately.
    const reset = await client.call('sensors.configure', {
      mid360SourceHost: '', mid360TargetHost: '', mid360TargetPort: 56301, mid360UdpEnabled: true,
    }, 'sensors.status');
    assert.equal(reset.mid360UdpEnabled, true, reset.lidarError ?? reset.lastError);
    assert.equal(reset.lidarError, null);
    assert.equal(JSON.parse(readFileSync(sensorsPath, 'utf8')).mid360UdpEnabled, true);
    await client.call('sensors.configure', { mid360UdpEnabled: false }, 'sensors.status');
    await verifyLidarCustomLoopback(client);
    // Reject invalid multicast / broadcast / unspecified IPv4 values without poisoning sensors.json.
    const bad = await client.call('sensors.configure', { mid360SourceHost: '224.0.0.1' }, 'sensors.status');
    assert.match(bad.lidarError ?? '', /Invalid LiDAR source IP/);
    assert.notEqual(bad.mid360SourceHost, '224.0.0.1');
    console.log('OK  MID-360 IP validation, poisoned sensors.json self-healing, and custom loopback pair');
  } finally { await engine.stop(); }
}

async function verifyLidarDiscovery(binary, work) {
  if (process.platform !== 'linux') return;
  const firstWork = mkdtempSync(path.join(work, 'lidar-disc-a-'));
  const secondWork = mkdtempSync(path.join(work, 'lidar-disc-b-'));
  const first = await startEngine(binary, firstWork, ['--no-auto-mount'], 180000, { standardPorts: true });
  let second;
  try {
    const clientA = await first.connect(await first.session(), 'lidar-disc-a');
    await clientA.call('engine.hello', clientA.hello, 'engine.welcome');
    await verifyLidarDiscoveryParity(clientA);
    const stA = await clientA.call('sensors.configure', { mid360UdpEnabled: true }, 'sensors.status');
    assert.equal(stA.mid360UdpEnabled, true, stA.lidarError ?? stA.lastError);

    // Verify `doctor lidar check --host <srcIp> --port <discPort>` discovers the simulated MID-360
    // via source port <discPort> + broadcast ACK (sampling fails cleanly here because no HIL scanner runs).
    let doctorOut = '';
    try {
      doctorOut = execFileSync(binary, ['doctor', 'lidar', 'check', '--host', stA.lidarSourceIp,
        '--port', String(stA.lidarPorts.discovery), '--duration', '0.1', '--json'],
        { encoding: 'utf8', timeout: 8000 });
    } catch (err) {
      doctorOut = String(err.stdout ?? '');
    }
    const doctorJson = JSON.parse(doctorOut);
    assert.ok(doctorJson.details?.devices?.some(d => d.ip === stA.lidarSourceIp && d.cmdPort === stA.lidarPorts.control),
      'doctor lidar must discover simulated MID-360 over unicast --host: ' + doctorOut);

    // Ensure a second non-ephemeral instance still shifts ports via offset += 10 (sockets[1..4] stay exclusive).
    second = await startEngine(binary, secondWork, ['--no-auto-mount'], 180000, { standardPorts: true });
    const clientB = await second.connect(await second.session(), 'lidar-disc-b');
    await clientB.call('engine.hello', clientB.hello, 'engine.welcome');
    const stB = await clientB.call('sensors.configure', { mid360UdpEnabled: true }, 'sensors.status');
    assert.equal(stB.mid360UdpEnabled, true, stB.lidarError ?? stB.lastError);
    assert.notEqual(stB.lidarPorts.discovery, stA.lidarPorts.discovery, 'second instance must shift port family');
    assert.notEqual(stB.lidarPorts.control, stA.lidarPorts.control);
    console.log('OK  MID-360 Linux UDP 56000 broadcast discovery parity & multi-instance port shift');
  } finally {
    if (second) await second.stop();
    await first.stop();
  }
}

async function verifyIdle(binary, work, withCamera) {
  const dir = mkdtempSync(path.join(work, 'idle-'));
  const idle = await startEngine(binary, dir, ['--idle-timeout-ms', '600', '--no-auto-mount']);
  try {
    const peer = await idle.connect(await idle.session(), 'idle');
    await peer.call('engine.hello', peer.hello, 'engine.welcome');
    if (withCamera) {
      // Keep only a loopback USB/IP client. No OS driver or real device is involved.
      const status = await peer.call('sensors.configure', { enabled: true }, 'sensors.status');
      assert.ok(status.enabled && status.usbipPort > 0, status.lastError);
      await usbDevice(status.usbipPort, '1-1', async () => {
        const closed = once(peer.ws, 'close', { signal: AbortSignal.timeout(4000) });
        peer.ws.close();
        await closed;
        await delay(850);
        assert.equal((await idle.request('/health')).status, 200, 'USB/IP client must prevent idle exit');
      });
    } else {
      await delay(850);
      await peer.call('engine.ping', {}, 'engine.pong');
      peer.ws.close();
    }
    const time = performance.now();
    const exited = await Promise.race([idle.done.then(() => true), delay(4000, false, { ref: false })]);
    const elapsed = performance.now() - time;
    assert.ok(exited && elapsed >= 550 && elapsed < 4000, 'Unexpected idle interval ' + elapsed);
    console.log('OK  idle exit after ' + (withCamera ? 'USB/IP' : 'socket') + ' close (' + Math.round(elapsed) + ' ms)');
  } finally { await idle.stop(); }
}

export async function runContractSuite(binaryPath, { parentDir = path.join(root, 'tmp', 'native') } = {}) {
  if (!binaryPath) {
    throw new Error('Usage: node scripts/engine-contract.mjs <SimMaster.Engine>');
  }
  // Both the local build and cached CI jobs exercise the exact staged CLI.
  const binary = path.resolve(binaryPath);
  mkdirSync(parentDir, { recursive: true });
  const work = mkdtempSync(path.join(parentDir, 'contract-'));
  try {
    const tests = ['engine-cli', 'engine-doctor', 'usbip'].map(name => 'scripts/__tests__/' + name + '.test.mjs');
    execFileSync(process.execPath, ['--test', '--test-concurrency=1', ...tests], {
      cwd: root, env: { ...process.env, SIMMASTER_ENGINE_CLI_BIN: binary,
        SIMMASTER_ENGINE_CLI_TMP: process.env.SIMMASTER_ENGINE_CLI_TMP ?? work },
      stdio: 'inherit', windowsHide: true, timeout: 90000,
    });
    const secret = randomBytes(32).toString('hex');
    const fixture = robotAssetFixtures(path.join(root, 'assets'));
    for (const embedded of [false, true]) {
      const engine = await startEngine(binary, work, ['--assets-dir', embedded ? path.join(root, 'assets') : path.join(work, 'missing'),
        '--allow-origin', 'https://team.example', ...(embedded ? ['--session-token', secret] : [])]);
      try {
        if (embedded) await verifyPrivate(engine, secret, fixture);
        else await verifyController(engine, work, fixture);
      } finally {
        const output = await engine.stop();
        assert.ok(!output.includes(secret));
      }
    }
    const paired = await startEngine(binary, work, ['--ephemeral-sensors']);
    try { await verifyPairing(paired); } finally { await paired.stop(); }
    await verifyLinuxSensorIsolation(binary, work);
    await verifyNoAutoMount(binary, work);
    await verifyLidarIpRecovery(binary, work);
    await verifyLidarDiscovery(binary, work);
    await verifyIdle(binary, work, false);
    await verifyIdle(binary, work, true);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  await runContractSuite(process.argv[2]);
}
