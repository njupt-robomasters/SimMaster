'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { createEmbeddedEngine } = require('../src/embedded-engine.cjs');
const { MANAGED_GPU_ENV_KEYS } = require('../src/config.cjs');

function fixture(cli = { enginePath: process.execPath }) {
  const launches = [];
  const logs = [];
  const notifications = [];
  const engine = createEmbeddedEngine({
    cli,
    roots: { repoRoot: 'repo', resourcesPath: 'resources' },
    isPackaged: false,
    configDir: 'profile',
    logDir: 'logs',
    cacheDir: 'cache',
    notify: value => notifications.push(value),
    log: (level, message) => logs.push([level, message]),
    spawnImpl(command, args, options) {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        stdin: { end: () => child.emit('exit', 0, null) },
      });
      launches.push({ child, command, args, options });
      return child;
    },
  });
  return { engine, launches, logs, notifications };
}

test('embedded engine binds a private ephemeral endpoint and handles authenticated cache clearing', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.setHeader('Connection', 'close');
    res.end(JSON.stringify({ cleared: 2 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const { engine, launches, logs, notifications } = fixture();
  assert.equal(await engine.clearCache(), null);
  engine.start();
  engine.start();
  assert.equal(launches.length, 1);
  const { child, command, args, options } = launches[0];
  const token = args[3];
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [
    '--port', '0', '--session-token', token, '--exit-on-stdin-eof',
    '--config-dir', 'profile', '--log-dir', 'logs', '--cache-dir', 'cache',
    '--assets-dir', path.join('repo', 'assets'),
  ]);
  assert.equal(options.detached, process.platform === 'linux');
  assert.equal(options.windowsHide, true);
  for (const key of MANAGED_GPU_ENV_KEYS) assert.ok(!(key in options.env));

  child.stdout.emit('data', 'boot\r\nlistening on http://127.');
  assert.equal(engine.running, true);
  assert.equal(engine.endpoint.ready, false);
  assert.equal(engine.endpoint.token, undefined);
  assert.deepEqual(notifications, []);
  child.stdout.emit('data', '0.0.1:' + port + '\r\n');
  assert.equal(engine.endpoint.ready, true);
  assert.equal(engine.endpoint.wsUrl, 'ws://127.0.0.1:' + port + '/ws');
  assert.equal(engine.endpoint.token, token);
  assert.deepEqual(notifications, [engine.endpoint]);
  assert.deepEqual(await engine.clearCache(), { cleared: 2 });
  assert.deepEqual(requests, [{ method: 'POST', url: '/api/cache/clear', auth: 'Bearer ' + token }]);
  await engine.stopGracefully();
  assert.equal(engine.running, false);
  assert.equal(engine.endpoint.token, undefined);
  assert.equal(await engine.clearCache(), null);
  assert.ok(!JSON.stringify(logs).includes(token));
});

test('retired engine events do not publish a stale session after a restart', () => {
  const { engine, launches, notifications } = fixture();
  engine.start();
  const first = launches[0].child;
  first.emit('error', new Error('launch failed'));
  assert.equal(engine.running, false);
  assert.equal(notifications.length, 1);
  engine.start();
  const second = launches[1].child;
  second.stdout.emit('data', 'listening on http://localhost:32101\n');
  assert.equal(engine.endpoint.token, launches[1].args[3]);
  assert.notEqual(engine.endpoint.token, launches[0].args[3]);
  first.stdout.emit('data', 'listening on http://localhost:32102\n');
  first.emit('exit', 1, null);
  assert.equal(engine.endpoint.port, 32101);
  assert.equal(notifications.length, 2);
  second.emit('exit', 0, null);
  assert.equal(notifications.length, 3);
  assert.equal(notifications.at(-1).ready, false);
  assert.equal(notifications.at(-1).token, undefined);
});

test('disabled and missing embedded engines leave the endpoint offline', () => {
  for (const cli of [{ noEngine: true, enginePath: process.execPath }, { enginePath: 'not-an-engine' }]) {
    const { engine, launches } = fixture(cli);
    engine.start();
    assert.deepEqual(launches, []);
    assert.equal(engine.endpoint.port, 0);
    assert.equal(engine.running, false);
  }
});
