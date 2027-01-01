// Engine fixtures use the OS-assigned loopback port, never a pre-reserved one.
import { launch } from './mcu-lab.mjs';

// backend/engine/main.cpp prints the HTTP and WS listeners on one line with the same port.
const announcement = /^SimMaster\.Engine listening on http:\/\/127\.0\.0\.1:([1-9]\d{0,4}) \(ws:\/\/127\.0\.0\.1:\1\/ws\)\r?$/;

function waitForEndpoint({ child, done }, timeoutMs) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let pending = '';
  function read(chunk) {
    const lines = (pending + chunk).split('\n');
    // Retain the start of an unfinished line. A valid announcement is shorter than 128 bytes.
    pending = lines.pop().slice(0, 128);
    for (const line of lines) {
      const match = announcement.exec(line);
      if (!match) continue;
      const port = Number(match[1]);
      if (port > 65535) continue;
      resolve({ base: 'http://127.0.0.1:' + port, port, wsUrl: 'ws://127.0.0.1:' + port + '/ws' });
      return;
    }
  }

  // launch() already observes child errors and exit, retaining the diagnostics from both pipes.
  done.then(() => reject(Error('Engine exited before announcing its port')), reject);
  const timer = setTimeout(() => reject(Error(`No Engine loopback endpoint after ${timeoutMs} ms`)), timeoutMs);
  child.stdout.on('data', read).once('error', reject);
  return promise.finally(() => {
    clearTimeout(timer);
    child.stdout.off('data', read).off('error', reject);
  });
}

export function launchEngine(file, args, { startupTimeout = 20000, ...options }) {
  const server = launch(file, args, options);
  return { ...server, ready: waitForEndpoint(server, startupTimeout) };
}
