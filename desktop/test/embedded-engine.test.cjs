'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { createEmbeddedEngine } = require('../src/embedded-engine.cjs');
const { MANAGED_GPU_ENV_KEYS } = require('../src/config.cjs');

function fixture(cli = { enginePath: process.execPath }, { autoExitOnStdinEnd = true } = {}) {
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
      const stdinWritten = [];
      let stdinEnded = false;
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        signalCode: null,
        stdin: {
          on() {},
          write(chunk) {
            stdinWritten.push(String(chunk));
          },
          end() {
            stdinEnded = true;
            if (autoExitOnStdinEnd) {
              child.exitCode = 0;
              child.emit('exit', 0, null);
            }
          },
        },
      });
      launches.push({
        child,
        command,
        args,
        options,
        stdinWritten,
        isStdinEnded: () => stdinEnded,
      });
      return child;
    },
  });
  return { engine, launches, logs, notifications };
}

test('embedded engine passes token over stdin pipe (never argv) and handles authenticated cache clearing', async t => {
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
  const { child, command, args, options, stdinWritten, isStdinEnded } = launches[0];
  assert.equal(stdinWritten.length, 1);
  assert.match(stdinWritten[0], /^[a-f0-9]{64}\n$/);
  assert.equal(isStdinEnded(), false, 'stdin must remain open for --exit-on-stdin-eof');
  const token = stdinWritten[0].trim();
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [
    '--port', '0', '--session-token-stdin', '--exit-on-stdin-eof',
    '--config-dir', 'profile', '--log-dir', 'logs', '--cache-dir', 'cache',
    '--assets-dir', path.join('repo', 'assets'),
  ]);
  assert.ok(!args.includes(token), 'session token must never appear in CLI arguments');
  assert.equal(options.detached, process.platform !== 'win32');
  assert.equal(options.windowsHide, true);
  for (const key of MANAGED_GPU_ENV_KEYS) assert.ok(!(key in options.env));

  child.stdout.emit('data', Buffer.from('boot\r\nlistening on http://127.', 'utf8'));
  assert.equal(engine.running, true);
  assert.equal(engine.endpoint.ready, false);
  assert.equal(engine.endpoint.token, undefined);
  assert.deepEqual(notifications, []);
  child.stdout.emit('data', Buffer.from('0.0.1:' + port + '\r\n', 'utf8'));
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

test('embedded engine decodes split UTF-8 chunks cleanly and caps unbounded stdout lines', () => {
  const { engine, launches, logs } = fixture();
  engine.start();
  const { child } = launches[0];

  const utf8Buf = Buffer.from('路径：桌面 启动 目录\n', 'utf8');
  // Split directly inside a 3-byte UTF-8 Chinese character
  child.stdout.emit('data', utf8Buf.subarray(0, 4));
  child.stdout.emit('data', utf8Buf.subarray(4));
  assert.ok(logs.some(([, msg]) => msg === '[Engine] 路径：桌面 启动 目录'));

  const errBuf = Buffer.from('错误：配置文件缺失\n', 'utf8');
  child.stderr.emit('data', errBuf.subarray(0, 5));
  child.stderr.emit('data', errBuf.subarray(5));
  assert.ok(logs.some(([level, msg]) => level === 'WARN' && msg === '[Engine] 错误：配置文件缺失'));

  // Giant unterminated output is bounded and flushed cleanly without unbounded growth
  child.stdout.emit('data', Buffer.alloc(70 * 1024, 'a'));
  assert.ok(logs.some(([, msg]) => msg.startsWith('[Engine] aaaaa')));
});

test('stopGracefully returns immediately when engine already exited via signalCode', async () => {
  const { engine, launches } = fixture(undefined, { autoExitOnStdinEnd: false });
  engine.start();
  const { child } = launches[0];
  child.pid = 999999;
  child.exitCode = null;
  child.signalCode = 'SIGSEGV';

  const startedAt = Date.now();
  await engine.stopGracefully(4000);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 500, `stopGracefully should not wait for a signal-terminated child (took ${elapsed}ms)`);
  assert.equal(engine.running, false);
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
  assert.equal(engine.endpoint.token, launches[1].stdinWritten[0].trim());
  assert.notEqual(engine.endpoint.token, launches[0].stdinWritten[0].trim());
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
