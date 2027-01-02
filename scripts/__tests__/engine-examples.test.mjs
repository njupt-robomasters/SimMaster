// The examples use loopback in actual runs. This suite opens no sockets or native processes.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { connect, receive, session } from '../engine-examples/client.mjs';
import { announcedPort, engineArgs, parse, withEngine } from '../engine-examples/run.mjs';
import { arena, sampleHil, syncArena } from '../engine-examples/simulation.mjs';
import { captureRender, framePng } from '../engine-examples/render.mjs';

const port = 31234;
const credentials = { port, token: '0123456789abcdef'.repeat(4) };
const announcement = 'SimMaster.Engine listening on http://127.0.0.1:31234 (ws://127.0.0.1:31234/ws)';

test('CLI keeps paths as arguments and fixes private headless defaults', () => {
  const config = parse(['hil', '解压 目录/SimMaster.Engine', '--assets-dir', '资料 包', '--qemu-dir', 'a b']);
  assert.equal(config.engine, resolve('解压 目录/SimMaster.Engine'));
  assert.deepEqual(config.options, ['--assets-dir', resolve('资料 包'), '--qemu-dir', resolve('a b')]);
  assert.deepEqual(engineArgs('work', config.options), [
    'serve', '--headless=new', '--mute-audio', '--port', '0', '--loopback-only', '--no-auto-mount',
    '--exit-on-stdin-eof', '--config-dir', join('work', 'config'), '--cache-dir', join('work', 'cache'),
    '--log-dir', join('work', 'logs'), ...config.options,
  ]);
  assert.equal(parse(['--help']), undefined);
  for (const args of [['step', 'engine'], ['arena'], ['render', 'engine', '--allow-lan']])
    assert.throws(() => parse(args));
});

test('accept only a complete announcement with one matching ephemeral loopback port', () => {
  assert.equal(announcedPort(announcement), port);
  for (const line of [announcement.replace('127.0.0.1', '0.0.0.0'), announcement.replace('31234', '45678'),
    announcement.replaceAll('31234', '65536'), announcement.replaceAll('31234', '0'), 'prefix ' + announcement])
    assert.equal(announcedPort(line), undefined);
});

function fakeChild(code = 0) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), exitCode: null, signalCode: null,
    kill: () => assert.fail('Normal shutdown must use EOF'),
  });
  child.stdin.once('finish', () => {
    child.exitCode = code;
    child.stdout.end();
    child.emit('close', code);
  });
  return child;
}

test('successful and failed work both close via EOF and await child completion', async () => {
  const original = process.listenerCount('SIGINT');
  for (const result of ['ok', 'error', 'nonzero']) {
    const child = fakeChild(result === 'nonzero' ? 1 : 0);
    const task = withEngine(child, async p => {
      assert.equal(p, port);
      if (result === 'error') throw Error('Example failed');
      return 'done';
    });
    child.stdout.write('prefix\n' + announcement.slice(0, 25));
    child.stdout.write(announcement.slice(25) + '\r\n');
    if (result === 'ok') assert.equal(await task, 'done');
    else await assert.rejects(task, result === 'error' ? /Example failed/ : /exit cleanly/);
    assert.equal(child.stdin.writableFinished, true);
    assert.equal(process.listenerCount('SIGINT'), original);
  }
  const child = fakeChild(1);
  const task = withEngine(child, assert.fail);
  child.stdin.end();
  await assert.rejects(task, /before announcing/);
});

test('HTTP authenticates only after verifying the expected child identity', async t => {
  const health = { ok: true, protocolVersion: 1, pid: 123, port };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.method ?? 'GET']);
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/health')) return Response.json(health);
    assert.deepEqual(init.headers, { 'X-SimMaster-Client': '1' });
    return Response.json({ token: credentials.token, engineApiVersion: 2, protocolRegistered: false });
  });
  await assert.rejects(session(0, 123), /port/);
  await assert.rejects(session(port, 456), /instance/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await session(port, 123), credentials);
  const base = 'http://127.0.0.1:' + port;
  assert.deepEqual(calls.slice(1), [[base + '/health', 'GET'], [base + '/v1/session', 'POST']]);
});

const match = { arenaId: arena.arenaId, sequence: 3, robots: [
  { robotId: 103, hp: 100 }, { robotId: arena.robotId, hp: 200, profileId: arena.profileId },
] };

function sockets(t, handler, { controller = true, qemu = true, native = true } = {}) {
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const peers = [];
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    constructor(url, protocols) {
      super();
      this.protocol = protocols[0];
      const control = this.protocol === 'simmaster';
      assert.equal(url, 'ws://127.0.0.1:' + port + (control ? '/ws' : '/render'));
      assert.deepEqual(protocols, control ? ['simmaster', 'auth.' + credentials.token] :
        ['simmaster-render-v2', 'ticket.one-use']);
      peers.push(this);
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(data) {
      const msg = typeof data === 'string' ? JSON.parse(data) : Buffer.from(data);
      const { type, payload, id } = msg;
      if (type === 'engine.hello') {
        assert.equal(payload.token, credentials.token);
        assert.equal(payload.protocolVersion, 1);
        assert.ok(payload.appVersion && payload.clientLabel);
        this.reply('engine.welcome', {
          hostMode: 'standalone', engineApiVersion: 2, protocolVersion: 1,
          lease: { isSelfActiveController: controller && peers.length === 1 },
          capabilities: { availableMcuBackends: qemu ? ['qemu'] : [], canUseNativeRender: native },
        }, id);
      } else if (type === 'sim.startArena') {
        assert.deepEqual(payload, arena);
        this.reply('engine.statePush', { match: { sequence: -1 } }); // unrelated push
        this.reply('engine.statePush', { match }, id);
      } else handler(this, msg, peers);
    }
    emit(msg) {
      const data = Buffer.isBuffer(msg) ? Uint8Array.from(msg).buffer : JSON.stringify(msg);
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    reply(type, payload, id) { this.emit({ type, payload, id }); }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  };
  return peers;
}

test('one external referee tick reaches the observer without taking over control', async t => {
  const peers = sockets(t, (ws, msg, all) => {
    assert.equal(msg.type, 'sim.refereeSync');
    assert.equal(msg.payload.robots[0].hp, 100);
    assert.equal(msg.id, undefined);
    all[1].reply('engine.statePush', { match });
    all[1].reply('engine.statePush', { match: msg.payload });
  });
  const client = await connect(credentials, 'controller');
  assert.deepEqual(await syncArena(client, credentials), { arenaId: 'lab_flat', sequence: 4, robotId: 3, hp: 199 });
  assert.equal(peers[1].readyState, 3);
  client.ws.close();
});

test('an unexpected lease closes the connection without requesting a takeover', async t => {
  const peers = sockets(t, assert.fail, { controller: false });
  await assert.rejects(connect(credentials, 'controller'), /lease/);
  assert.equal(peers[0].readyState, 3);
});

test('handshake and malformed-reply errors never echo credentials or raw payloads', async t => {
  sockets(t, (ws, msg) => {
    if (msg.type === 'bad-json') {
      ws.dispatchEvent(new MessageEvent('message', { data: credentials.token + '!' }));
    } else {
      ws.reply('engine.error', { code: 'HANDLER_ERROR', message: credentials.token }, msg.id);
    }
  });
  const client = await connect(credentials, 'controller');
  await assert.rejects(client.call('bad-json', {}, 'reply'), { message: 'Invalid message during bad-json' });
  await assert.rejects(client.call('test', {}, 'reply'), { message: 'test: HANDLER_ERROR' });
  client.ws.close();
  t.mock.method(globalThis, 'fetch', async () => new Response(credentials.token + '!'));
  await assert.rejects(session(port, 1), { message: 'Invalid JSON from /health' });
});

test('absent capabilities, closed sockets, and timeouts are explicit failures', async t => {
  sockets(t, assert.fail, { qemu: false, native: false });
  const client = await connect(credentials, 'controller');
  await assert.rejects(sampleHil(client), /QEMU unavailable/);
  await assert.rejects(captureRender(client), /Native render unavailable/);
  await assert.rejects(receive(client.ws, 'silent', () => {}, assert.fail, 1), /Timeout/);
  await assert.rejects(receive(client.ws, 'test', () => client.ws.close(), assert.fail), /Socket closed/);
});

test('HIL waits for a real clock, physics and feedback and always requests stop', async t => {
  let fault, stops = 0;
  sockets(t, (ws, { type, payload, id }) => {
    if (type === 'sim.refereeSync') return assert.deepEqual(payload, match);
    if (type === 'sim.remotePoses') return assert.equal(payload.robots.length, 1);
    if (type === 'mcu.startHil') {
      assert.equal(payload.gdbEnabled, false);
      assert.equal(payload.backend, 'qemu');
      return ws.reply('mcu.hilStatus', { running: true, backend: 'qemu', boards: [{}], activeRemoteCount: 1 }, id);
    }
    if (type === 'mcu.stopHil') {
      stops++;
      return ws.reply('mcu.hilStatus', { running: false }, id);
    }
    assert.equal(type, 'mcu.vt13');
    const sample = {
      running: true, backend: 'qemu', position: { x: 0, y: 0, z: 0.349 }, physicsStepMs: 0.2,
      boards: [{ running: true, uptimeUs: 1300000 }], motors: [{ feedbackHz: 0, online: true }], circuitBreakerTrips: 0,
    };
    ws.reply('mcu.hilPose', { ...sample, mcuTimeUs: 16000 });
    ws.reply('mcu.hilPose', { ...sample, mcuTimeUs: 1300000 });
    ws.reply('mcu.hilPose', { ...sample, motors: [{ feedbackHz: 500, online: true }], mcuTimeUs: 1316000, ...fault });
  });
  const client = await connect(credentials, 'controller');
  const result = await sampleHil(client);
  assert.equal(result.mcuTimeUs, 1316000);
  assert.equal(result.runningBoards, 1);
  fault = { boards: [{ running: true, uptimeUs: 0 }] };
  await assert.rejects(sampleHil(client), /board did not advance/);
  for (fault of [{ mcuTimeUs: 1300000 }, { mcuTimeUs: 1316001 }, { circuitBreakerTrips: 1 }, { physicsStepMs: 0 }])
    await assert.rejects(sampleHil(client), /physics|clock/);
  assert.equal(stops, 6);
  client.ws.close();
});

function image() {
  const length = 640 * 360 * 4;
  const buf = Buffer.alloc(32 + length);
  [0x534d4642, 2, 640, 360, 1, 1, 8, length].forEach((value, index) => buf.writeUInt32LE(value, index * 4));
  buf.set([3, 2, 1, 255], 32);
  buf.set([6, 5, 4, 255], buf.length - 4);
  return buf;
}

test('SMFB to PNG preserves colour, dimensions, row direction, and CRCs', () => {
  const png = framePng(image());
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 640);
  assert.equal(png.readUInt32BE(20), 360);
  let offset = 8;
  for (const type of ['IHDR', 'IDAT', 'IEND']) {
    const length = png.readUInt32BE(offset);
    const body = png.subarray(offset + 4, offset + length + 8);
    assert.equal(body.toString('ascii', 0, 4), type);
    assert.equal(crc32(body), png.readUInt32BE(offset + length + 8));
    if (type === 'IDAT') {
      const pixels = inflateSync(body.subarray(4));
      assert.deepEqual([...pixels.subarray(0, 4)], [0, 1, 2, 3]);
      assert.deepEqual([...pixels.subarray(-3)], [4, 5, 6]);
    }
    offset += length + 12;
  }
  assert.equal(offset, png.length);
});

test('reject truncated, stale, incorrectly sized, and blank SMFB frames', () => {
  assert.throws(() => framePng(image().subarray(0, 16)), /SMFB/);
  assert.throws(() => framePng(image().subarray(0, 100)), /size/);
  for (const offset of [0, 4, 8, 12, 16, 20, 28]) {
    const bad = image();
    bad.writeUInt32LE(9, offset);
    assert.throws(() => framePng(bad));
  }
  assert.throws(() => framePng(image().fill(0, 32)), /non-uniform/);
});

test('render uses a one-use ticket, production SRF2 and a matching BGRA8 first frame', async t => {
  let mismatch = false, stopped = 0, shutdown = 0;
  const peers = sockets(t, (ws, msg) => {
    if (msg.type === 'render.configure') {
      assert.deepEqual([msg.payload.width, msg.payload.height], [640, 360]);
      if (!msg.payload.enabled) stopped++;
      const status = msg.payload.enabled ? { running: true, ticket: 'one-use' } : { running: false };
      return ws.reply('render.status', status, msg.id);
    }
    if (msg.method === 'session.init') {
      const { protocolVersion, transport, width, height, surfaceSeq, switchEpoch } = msg.params;
      assert.equal(transport, 'ws');
      assert.equal(protocolVersion, 2);
      ws.emit({ method: 'session.ready', params: { backend: 'test', protocolVersion } });
      return ws.emit({ method: 'surface.ready', params: {
        kind: 'ws', format: mismatch ? 'annex-b' : 'BGRA8', width, height, surfaceSeq, switchEpoch,
      } });
    }
    if (msg.method === 'session.shutdown') { shutdown++; return; }
    assert.equal(msg.readUInt32LE(0), 0x32465253);
    assert.equal(msg.readUInt32LE(4), 1);
    assert.equal(msg.readUInt32LE(8), 1);
    assert.equal(msg.readUInt16LE(14), 1);
    assert.equal(msg.readUInt16LE(72), arena.robotId);
    assert.equal(msg.toString('utf8', 79, 79 + msg.readUInt16LE(77)), arena.profileId);
    ws.emit(image());
  });
  const client = await connect(credentials, 'controller');
  const result = await captureRender(client);
  assert.equal(result.backend, 'test');
  assert.deepEqual(result.png, framePng(image()));
  mismatch = true;
  await assert.rejects(captureRender(client), /Unexpected render surface/);
  assert.equal(shutdown, 1);
  assert.equal(stopped, 2);
  assert.equal(peers[1].readyState, 3);
  assert.equal(peers[2].readyState, 3);
  client.ws.close();
});

test('withEngine settles immediately on spawn error without hanging when close never fires', async () => {
  const original = process.listenerCount('SIGINT');
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => assert.fail('Must not kill a process that never spawned'),
  });
  const task = withEngine(child, assert.fail);
  queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
  await assert.rejects(task, /ENOENT/);
  assert.equal(process.listenerCount('SIGINT'), original);
});

test('sampleHil and captureRender preserve the primary failure when finally cleanup also fails', async t => {
  sockets(t, (ws, msg) => {
    if (msg.type === 'sim.refereeSync' || msg.type === 'sim.remotePoses') return;
    if (msg.type === 'mcu.startHil') {
      return ws.reply('mcu.hilStatus', { running: true, backend: 'qemu', boards: [{}], activeRemoteCount: 1 }, msg.id);
    }
    if (msg.type === 'mcu.vt13') {
      return ws.reply('mcu.hilStatus', { running: false });
    }
    if (msg.type === 'mcu.stopHil') {
      return ws.reply('engine.error', { code: 'CLEANUP_FAIL', message: 'stop failed' }, msg.id);
    }
  });
  const hilClient = await connect(credentials, 'controller');
  await assert.rejects(sampleHil(hilClient), /HIL stopped before sampling/);
  hilClient.ws.close();

  sockets(t, (ws, msg) => {
    if (msg.type === 'render.configure') {
      if (msg.payload.enabled) {
        return ws.reply('render.status', { running: true, ticket: 'one-use' }, msg.id);
      }
      return ws.reply('engine.error', { code: 'CLEANUP_FAIL', message: 'stop failed' }, msg.id);
    }
    if (msg.method === 'session.init') {
      ws.emit({ method: 'session.ready', params: { backend: 'test', protocolVersion: 2 } });
      return ws.emit({ method: 'surface.ready', params: {
        kind: 'ws', format: 'annex-b', width: 640, height: 360, surfaceSeq: 1, switchEpoch: 1,
      } });
    }
  });
  const renderClient = await connect(credentials, 'controller');
  await assert.rejects(captureRender(renderClient), /Unexpected render surface/);
  renderClient.ws.close();
});
