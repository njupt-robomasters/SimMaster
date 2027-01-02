import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { killProcessTree } from '../lib/cdp.mjs';

/** Own the whole child tree until exit, including startup failures, interruption and timeouts. */
export async function withProcess(file, args, { directory, stdio, signal }, run) {
  signal.throwIfAborted();
  const child = spawn(file, args, {
    cwd: directory,
    env: { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory },
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio,
  });
  let terminated = false;
  const terminate = () => {
    if (terminated) return;
    terminated = true;
    killProcessTree(child);
  };
  const closed = new Promise((resolve) => {
    child.once('close', resolve);
    child.once('error', () => resolve(-1));
  });
  process.once('exit', terminate);
  signal.addEventListener('abort', terminate, { once: true });
  try {
    await once(child, 'spawn');
    const result = await run(child, closed);
    signal.throwIfAborted();
    return result;
  } finally {
    terminate();
    await closed;
    signal.removeEventListener('abort', terminate);
    process.off('exit', terminate);
  }
}
