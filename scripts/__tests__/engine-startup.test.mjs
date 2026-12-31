import assert from 'node:assert/strict';
import processes from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { launchEngine } from '../engine-startup.mjs';

const announcement = port => `SimMaster.Engine listening on http://127.0.0.1:${port} (ws://127.0.0.1:${port}/ws)\n`;
const endpoint = port => ({ base: `http://127.0.0.1:${port}`, port, wsUrl: `ws://127.0.0.1:${port}/ws` });

// Exercise the real script launcher with in-memory pipes. No executable, network or filesystem required.
function fixture(t, options = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  child.stdin.once('finish', () => child.emit('close', 0));
  const spawn = t.mock.method(processes, 'spawn', () => child);
  syncBuiltinESMExports();
  try {
    const server = launchEngine('fixture', ['--port', '0', '--loopback-only'], options);
    t.after(async () => {
      // Only launch()'s two log listeners should survive startup, including on failure.
      const stdoutData = child.stdout.listenerCount('data');
      const stdoutErrors = child.stdout.listenerCount('error');
      if (child.listenerCount('close')) await server.stop();
      assert.equal(stdoutData, 1);
      assert.equal(stdoutErrors, 0);
      assert.equal(child.stderr.listenerCount('data'), 1);
      for (const event of ['exit', 'error', 'close']) assert.equal(child.listenerCount(event), 0, event);
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy();
    });
    return server;
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
}

test('Engine startup exposes a single HTTP and WS endpoint while retaining launcher diagnostics', async t => {
  const server = fixture(t);
  const line = announcement(49152);
  server.child.stdout.write(line);
  assert.deepEqual(await server.ready, endpoint(49152));
  server.child.stderr.write('diagnostic\n');
  server.child.stdout.write('completed\n');
  assert.equal(await server.stop(), line + 'diagnostic\ncompleted\n');
});

test('split port digits, interleaved stderr and CRLF do not publish a partial endpoint', async t => {
  const { child, ready } = fixture(t);
  child.stdout.write('初始化\nSimMaster.Engine listening on http://127.0.0.1:4');
  child.stderr.write('progress\n');
  for (const byte of '9152 (ws://127.0.0.1:49152/ws)\r\n') child.stdout.write(byte);
  assert.deepEqual(await ready, endpoint(49152));
});

test('only an entire stdout line from the Engine can announce a port', async t => {
  const { child, ready } = fixture(t);
  child.stderr.write(announcement(9000));
  child.stdout.write('Proxy listening on http://127.0.0.1:9001\n');
  child.stdout.write('x'.repeat(70000));
  child.stdout.write(announcement(9002));
  child.stdout.write(announcement(9003).trimEnd());
  child.stdout.write(' (stale)\n' + announcement(9004) + announcement(9005));
  assert.deepEqual(await ready, endpoint(9004));
});

test('only matching IPv4 loopback endpoints with valid decimal TCP ports are accepted', async t => {
  const { child, ready } = fixture(t);
  for (const host of ['0.0.0.0', '127.0.0.10', '127.1', 'localhost', '[::1]', '127.0.0.1.example']) {
    child.stdout.write(announcement(51000).replaceAll('127.0.0.1', host));
  }
  for (const port of ['', '0', '00001', '-1', '+80', '9.5', '9x', '65536', '100000']) {
    child.stdout.write(announcement(port));
  }
  child.stdout.write(announcement(8080).replace('8080/ws', '8081/ws'));
  child.stdout.write(announcement(8080).replace('ws://127.0.0.1', 'ws://localhost'));
  child.stdout.write(announcement(8080).replace('http://', 'https://'));
  child.stdout.write(announcement(65535));
  assert.deepEqual(await ready, endpoint(65535));
});

test('concurrent Engines keep independent buffers, including the minimum and HTTP default ports', async t => {
  const first = fixture(t);
  const second = fixture(t);
  const line = announcement(1);
  first.child.stdout.write(line.slice(0, -1));
  second.child.stdout.write(announcement(80));
  first.child.stdout.write('\n');
  assert.deepEqual(await Promise.all([first.ready, second.ready]), [endpoint(1), endpoint(80)]);
});

test('a clean exit with an unterminated announcement cannot pass startup', async t => {
  const { child, ready, done } = fixture(t);
  const partial = announcement(35000).trimEnd();
  child.stdout.write(partial);
  child.emit('exit', 0);
  child.emit('close', 0);
  await assert.rejects(ready, /exited before announcing/);
  assert.equal(await done, partial);
});

test('an unsuccessful exit retains the child status and original diagnostic', async t => {
  const { child, ready, done } = fixture(t);
  child.stderr.write('SimMaster.Engine: already running');
  child.emit('exit', 1);
  child.emit('close', 1);
  const details = /fixture exited 1\nSimMaster\.Engine: already running/;
  await assert.rejects(ready, details);
  await assert.rejects(done, details);
});

test('a spawn failure retains the original error', async t => {
  const { child, ready, done } = fixture(t);
  const failure = Object.assign(new Error('Executable not found'), { code: 'ENOENT' });
  child.emit('error', failure);
  child.emit('close', -2);
  await assert.rejects(ready, error => error === failure);
  await assert.rejects(done, error => error === failure);
});

test('a stdout error fails startup without losing ownership of the process', async t => {
  const { child, ready, stop } = fixture(t);
  const failure = new Error('Pipe failed');
  child.stdout.emit('error', failure);
  await assert.rejects(ready, error => error === failure);
  child.stderr.write('shutting down');
  assert.equal(await stop(), 'shutting down');
});

test('the startup deadline releases the parser and leaves late output to the launcher', async t => {
  const server = fixture(t, { startupTimeout: 5 });
  const line = announcement(50001);
  server.child.stdout.write(line.slice(0, -1));
  await assert.rejects(server.ready, /loopback endpoint after 5 ms/);
  server.child.stdout.write('\n');
  assert.equal(await server.stop(), line);
});

test('startup cancels only its own timer while the Engine is running', async t => {
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const cancel = t.mock.method(globalThis, 'clearTimeout');
  const server = fixture(t, { startupTimeout: 15000, timeout: 180000 });
  const timer = ms => schedule.mock.calls.find(call => call.arguments[1] === ms).result;
  const cleared = handle => cancel.mock.calls.some(call => call.arguments[0] === handle);
  server.child.stdout.write(announcement(50505));
  await server.ready;
  assert.equal(cleared(timer(15000)), true);
  assert.equal(cleared(timer(180000)), false);
  await server.stop();
  assert.equal(cleared(timer(180000)), true);
});
