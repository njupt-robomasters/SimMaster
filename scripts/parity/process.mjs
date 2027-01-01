import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 5000,
    });
    if (result.status !== 0) child.kill('SIGKILL');
  } else {
    // detached creates a new process group for this audit only.
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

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
    killTree(child);
  };
  const closed = new Promise(resolve => child.once('close', resolve));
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
