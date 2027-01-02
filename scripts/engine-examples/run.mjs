import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { connect, session } from './client.mjs';
import { sampleHil, syncArena } from './simulation.mjs';

const usage = `Node.js 22.18+  |  SimMaster.Engine
node scripts/engine-examples/run.mjs arena|hil|render <engine> [options]
  --assets-dir DIR    Asset tree with manifest.json (default ./assets)
  --work-dir DIR      Parent for a new run directory (default ./tmp/engine-example)
  --qemu-dir DIR      Override the bundled QEMU directory
  --render-path FILE  Override the bundled render executable`;

export function parse(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean' },
    'assets-dir': { type: 'string', default: 'assets' },
    'work-dir': { type: 'string', default: 'tmp/engine-example' },
    'qemu-dir': { type: 'string' }, 'render-path': { type: 'string' },
  } });
  if (values.help) return;
  const [mode, engine] = positionals;
  if (positionals.length !== 2 || !engine || !['arena', 'hil', 'render'].includes(mode)) throw Error(usage);
  const options = ['--assets-dir', resolve(values['assets-dir'])];
  for (const key of ['qemu-dir', 'render-path']) {
    if (values[key]) options.push('--' + key, resolve(values[key]));
  }
  return { mode, engine: resolve(engine), options, parent: resolve(values['work-dir']) };
}

export function engineArgs(work, options) {
  return [
    'serve', '--headless=new', '--mute-audio', '--port', '0', '--loopback-only',
    '--no-auto-mount', '--exit-on-stdin-eof', '--config-dir', join(work, 'config'),
    '--cache-dir', join(work, 'cache'), '--log-dir', join(work, 'logs'), ...options,
  ];
}

export function announcedPort(line) {
  const match = /^SimMaster\.Engine listening on http:\/\/127\.0\.0\.1:([1-9]\d{0,4}) \(ws:\/\/127\.0\.0\.1:\1\/ws\)$/.exec(line);
  if (match && Number(match[1]) <= 65535) return Number(match[1]);
}

async function runExample(mode, work, credentials) {
  const client = await connect(credentials, 'example-controller');
  try {
    if (!client.welcome.assetsLocal) throw Error('Missing local assets/manifest.json, check --assets-dir');
    if (mode === 'arena') return await syncArena(client, credentials);
    if (mode === 'hil') return await sampleHil(client);
    const { captureRender } = await import('./render.mjs');
    const { png, ...result } = await captureRender(client);
    const output = join(work, 'frame.png');
    await writeFile(output, png, { flag: 'wx' });
    return { ...result, output };
  } finally {
    client.ws.close();
  }
}

// A private child avoids disrupting another controller. EOF also works if this client crashes.
export async function run({ mode, engine, parent, options }) {
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(join(parent, mode + '-'));
  const child = spawn(engine, engineArgs(work, options), {
    cwd: work, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  try {
    return await withEngine(child, async port => {
      const result = await runExample(mode, work, await session(port, child.pid));
      return { mode, port, work, ...result };
    });
  } catch (error) {
    throw Error(error.message + '\nRun directory: ' + work);
  }
}

export async function withEngine(child, visit) {
  const lines = createInterface({ input: child.stdout });
  let spawnError = null;
  const done = new Promise(resolve => {
    child.once('close', code => resolve(code));
    child.once('error', error => {
      spawnError = error;
      resolve(null);
    });
  });
  const ready = Promise.withResolvers();
  child.once('error', ready.reject);
  lines.on('line', line => {
    const port = announcedPort(line);
    if (port) ready.resolve(port);
  });
  done.then(() => {
    if (!spawnError) ready.reject(Error('Engine exited before announcing its port'));
  });
  const startup = setTimeout(() => ready.reject(Error('Engine startup timed out')), 15000);
  let deadline;
  function stop() {
    if (deadline || spawnError || child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    deadline = setTimeout(() => child.kill('SIGKILL'), 10000);
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let result, code;
  try {
    const port = await ready.promise;
    clearTimeout(startup);
    result = await visit(port);
  } finally {
    clearTimeout(startup);
    stop();
    code = await done;
    clearTimeout(deadline);
    lines.close();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (spawnError) throw spawnError;
  if (code !== 0) throw Error('Engine did not exit cleanly');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = parse(process.argv.slice(2));
    console.log(config ? JSON.stringify(await run(config), null, 2) : usage);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
