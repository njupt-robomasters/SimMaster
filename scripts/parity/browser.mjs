import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPreviewServer } from '../preview-server.mjs';
import { CdpClient } from './cdp.mjs';
import { VIEWPORT } from './options.mjs';
import { withProcess } from './process.mjs';

export function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const binary = candidates.find(file => file && existsSync(file));
  if (!binary) throw Error('Chrome or Edge was not found. Set CHROME_BIN to the installed executable.');
  return path.resolve(binary);
}

export function chromeArgs(profile) {
  return [
    '--headless=new', '--mute-audio', '--remote-debugging-pipe',
    '--user-data-dir=' + profile, `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    '--no-first-run', '--no-default-browser-check', '--disable-default-apps',
    '--no-proxy-server', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-extensions', '--disable-breakpad', '--disable-crash-reporter',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--enable-gpu', '--enable-webgl', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
    '--use-gl=angle', '--autoplay-policy=no-user-gesture-required', '--lang=zh-CN', 'about:blank',
  ];
}

// Executed only in a fresh audit profile. Keep the production graphics and simulation defaults.
function configureLoopback(origin, relayUrl) {
  if (location.origin !== origin) return;
  const relays = [{ id: 'local', kind: 'mqtt', url: relayUrl, enabled: true }];
  localStorage.setItem('simmaster.relays.v1', JSON.stringify(relays));
  localStorage.setItem('simmaster.language', 'zh-CN');
  const fetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = new URL(input?.url ?? input, location.href);
    // Do not probe a running desktop Engine or request public TURN credentials.
    if (url.hostname === '127.0.0.1' && url.port !== location.port) return Promise.reject(new TypeError('Offline'));
    if (url.pathname === '/api/turn-credentials') return Promise.resolve(Response.json({ iceServers: [] }));
    return fetch(input, init);
  };
}

async function withPreview(webDir, run) {
  const { startBroker } = await import('../star-e2e/broker.mjs');
  const server = createPreviewServer({ webDir });
  const serverErrors = [];
  server.on('request', (req, res) => {
    res.on('finish', () => {
      if (res.statusCode >= 400) serverErrors.push({ url: req.url, status: res.statusCode, source: 'static-server' });
    });
  });
  let broker;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    broker = await startBroker();
    const result = await run({ baseUrl, serverErrors }, broker.url('parity'));
    if (broker.stats.errors.length) throw Error('Local MQTT: ' + broker.stats.errors.join(', '));
    return result;
  } finally {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await Promise.all([closed, broker?.close()]);
  }
}

export async function withBrowser(opts, chromePath, run) {
  const { directory, signal } = opts;
  const profile = await mkdtemp(path.join(directory, 'chrome-'));
  try {
    return await withPreview(opts.distDir, async (server, relayUrl) => {
      console.log(`[parity] Serving ${opts.distDir} at ${server.baseUrl}`);
      const stdio = ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'];
      return withProcess(chromePath, chromeArgs(profile), { directory, stdio, signal }, async child => {
        const cdp = new CdpClient(child.stdio[3], child.stdio[4]);
        child.once('exit', (code, reason) => cdp.disconnect(Error(`Chrome exited (${reason ?? code})`)));
        await cdp.attach(VIEWPORT);
        const source = `(${configureLoopback})(${JSON.stringify(server.baseUrl)}, ${JSON.stringify(relayUrl)})`;
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
        return run(cdp, server);
      });
    });
  } finally {
    if (opts.keepProfile) console.log('[parity] Chrome profile: ' + profile);
    else await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
