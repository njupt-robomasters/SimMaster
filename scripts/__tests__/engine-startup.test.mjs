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
      await server.stop();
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
