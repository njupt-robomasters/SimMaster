import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPreviewServer } from '../preview-server.mjs';
import { VIEWPORT } from './options.mjs';

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const KEY_DEFS = {
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  KeyW: { key: 'w', code: 'KeyW', keyCode: 87 },
  KeyD: { key: 'd', code: 'KeyD', keyCode: 68 },
  KeyO: { key: 'o', code: 'KeyO', keyCode: 79 },
  KeyP: { key: 'p', code: 'KeyP', keyCode: 80 },
  Digit1: { key: '1', code: 'Digit1', keyCode: 49 },
  Digit2: { key: '2', code: 'Digit2', keyCode: 50 },
  Digit3: { key: '3', code: 'Digit3', keyCode: 51 },
};

export function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`No installed Chrome/Edge binary found. Checked:\n${CHROME_CANDIDATES.join('\n')}`);
}

async function allocateFreePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startIsolatedStaticServer(distDir) {
  const serverErrors = [];
  const server = createPreviewServer({ webDir: distDir });
  server.on('request', (req, res) => {
    res.on('finish', () => {
      if (res.statusCode >= 400) serverErrors.push({ url: req.url, status: res.statusCode, source: 'static-server' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    serverErrors,
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) {
          try {
            fn(msg);
          } catch {
            // ignore listener error
          }
        }
      }
    });
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  send(method, params = {}, timeoutMs = 25000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, timeoutMs = 20000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Runtime.evaluate exception: ${detail}`);
    }
    return res.result?.value;
  }

  async dispatchKey(codeName, type = 'keyDown') {
    const def = KEY_DEFS[codeName] || { key: codeName, code: codeName, keyCode: 0 };
    await this.send('Input.dispatchKeyEvent', {
      type,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    });
  }

  async pressKey(codeName, holdMs = 60) {
    await this.dispatchKey(codeName, 'keyDown');
    await sleep(holdMs);
    await this.dispatchKey(codeName, 'keyUp');
  }

  async screenshotBuffer() {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, 30000);
    return Buffer.from(data, 'base64');
  }

  async screenshot(outFile) {
    const buf = await this.screenshotBuffer();
    await fsp.writeFile(outFile, buf);
    return buf.byteLength;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function killProcessTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      await new Promise((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
        killer.on('exit', resolve);
        killer.on('error', resolve);
      });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

export async function withBrowser(opts, chromePath, run) {
  const userDataDir = path.join(opts.outDir, '.chrome-profile');
  await fsp.rm(userDataDir, { recursive: true, force: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  const staticSrv = await startIsolatedStaticServer(opts.distDir);
  const cdpPort = await allocateFreePort();

  console.log(`[parity] Mode: ${opts.mode}`);
  console.log(`[parity] Serving ${opts.distDir} at ${staticSrv.baseUrl} (isolated port 0)`);
  console.log(`[parity] Output dir: ${opts.outDir}`);

  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      '--enable-webgl',
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let cdp = null;
  try {
    // Wait for Chrome CDP endpoint
    let targetWsUrl = null;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          targetWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await sleep(200);
    }
    if (!targetWsUrl) {
      throw new Error(`Chrome CDP endpoint on port ${cdpPort} did not become ready.`);
    }

    cdp = new CdpClient(targetWsUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      ...VIEWPORT,
      deviceScaleFactor: 1,
      mobile: false,
    });

    return await run(cdp, staticSrv);
  } finally {
    cdp?.close();
    await killProcessTree(chrome);
    staticSrv.server.close();
    if (!opts.keepProfile) {
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
