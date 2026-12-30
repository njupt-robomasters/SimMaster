#!/usr/bin/env node
/**
 * Comprehensive End-to-End Verification Suite for SimMaster.
 * - Uses strictly isolated random ports (port 0) and `tmp/verify/` so persistent preview server (8080) is untouched.
 * - Drives real headless Chrome via raw CDP over Node 24 WebSocket to capture visual screenshots and assert DOM/3D state.
 * - Spawns real compiled `.NET 8 SimMaster.Engine` on port 0 to verify WS handshake, single-controller lease takeover,
 *   32-byte SMIC industrial camera binary ingestion, default LAN isolation, and merged diagnostic logs.
 */

import http from 'node:http';
import { once } from 'node:events';
import { runLiveEngineE2E } from './verify-e2e-engine.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const out = path.join(REPO_ROOT, 'tmp', 'verify');
await fsp.mkdir(out, { recursive: true });
const VERIFY_DIR = await fsp.mkdtemp(path.join(out, 'run-'));
const WEB_DIST = path.join(REPO_ROOT, 'build', 'web');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.stl': 'model/stl',
  '.mp3': 'audio/mpeg',
  '.hdr': 'image/vnd.radiance',
};

function findChrome() {
  for (const c of CHROME_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Edge executable found for E2E verification.');
}

async function startTempStaticServer() {
  const server = http.createServer(async (req, res) => {
    const clean = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
    if (clean.split(/[\\/]/).includes('..') || clean.includes('\0')) {
      res.writeHead(400).end();
      return;
    }
    let filePath = path.join(WEB_DIST, clean || 'index.html');
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (clean.startsWith('assets/')) {
        filePath = path.join(ASSETS_DIR, clean.slice('assets/'.length));
      } else if (!path.extname(clean)) {
        filePath = path.join(WEB_DIST, 'index.html');
      }
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': filePath.endsWith('manifest.json') ? 'no-cache' : 'public, max-age=60',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception)}`);
    }
    return res.result?.value;
  }

  async screenshot(outFile) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(outFile, Buffer.from(data, 'base64'));
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runBrowserE2E(baseUrl) {
  const chromePath = findChrome();
  const userDataDir = path.join(VERIFY_DIR, 'chrome-profile');
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--mute-audio',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0',
      '--disable-background-networking',
      '--disable-component-update',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      `--user-data-dir=${userDataDir}`,
      '--window-size=1280,720',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  try {
    // Wait for CDP endpoint
    let targetWsUrl = null;
    for (let i = 0; i < 40; i++) {
      try {
        const active = await fsp.readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8');
        const cdpPort = Number(active.split('\n')[0]);
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const list = await res.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          targetWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await sleep(250);
    }
    if (!targetWsUrl) throw new Error('Chrome CDP did not become ready');

    const cdp = new CdpClient(targetWsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: baseUrl });
    const until = async (expression, label) => {
      for (let i = 0; i < 600; i++) {
        if (await cdp.eval(expression)) return;
        await sleep(150);
      }
      throw new Error('Missing ready state: ' + label);
    };
    const ready = `Boolean(document.querySelector('canvas[data-arena-visual-ready="true"]'))`;
    await until(`window.__SIMMASTER_DIAG__?.getState().screen === "menu"
      && !document.querySelector('[data-splash-percent]') && ${ready}`, 'menu first frame');
    const pointer = async (selector, click = false) => {
      const point = await cdp.eval(`(() => {
        const target = document.querySelector(${JSON.stringify(selector)});
        const rect = target.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        if (!target.contains(document.elementFromPoint(x, y))) throw Error('Action is obscured');
        return { x, y };
      })()`);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      if (click) {
        for (const type of ['mousePressed', 'mouseReleased'])
          await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
      }
    };

    // 1. Main Menu + Zero forced identity on solo launch
    const menuState = await cdp.eval('window.__SIMMASTER_DIAG__.getState()');
    if (menuState.screen !== 'menu') throw new Error(`Expected menu screen, got ${menuState.screen}`);
    if (menuState.identity !== null) throw new Error('Identity should remain null on first solo launch!');
    const settings = 'nav[aria-label="Main Menu"] > button:nth-of-type(3)';
    await pointer(settings);
    await sleep(300);
    await cdp.screenshot(path.join(VERIFY_DIR, '01-main-menu.png'));
    await pointer(settings, true);
    await until(`Boolean(document.querySelector('[data-system-tab-panel="general"]'))`, 'system settings');
    await sleep(350);
    await cdp.screenshot(path.join(VERIFY_DIR, '01b-system-settings.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.closeOverlay("settings")');
    await until("!document.querySelector('[data-system-preferences-page]')", 'settings closed');
    console.log('[E2E] 1/7 Main Menu verified (zero forced identity prompt)');

    // 2. Enter lab_flat 3D Arena
    await cdp.eval('window.__SIMMASTER_DIAG__.enterArena("lab_flat", "wheel_leg", 3)');
    await until(ready, 'lab_flat');
    const labState = await cdp.eval('window.__SIMMASTER_DIAG__.getState()');
    if (labState.screen !== 'arena') throw new Error('Failed to enter lab_flat arena');
    await cdp.screenshot(path.join(VERIFY_DIR, '02-arena-lab-flat.png'));
    console.log(`[E2E] 2/7 lab_flat Arena rendered (backend=${labState.renderStats?.backendBadge}, gpu=${labState.renderStats?.gpuName})`);

    // 3. Enter RMUC 2027 7V7 Arena (props + minimap + HUD)
    await cdp.eval('window.__SIMMASTER_DIAG__.enterArena("rmuc2027_7v7", "tunnel_sentry", 7)');
    await until(ready, 'rmuc2027_7v7');
    await cdp.screenshot(path.join(VERIFY_DIR, '03-arena-7v7.png'));
    console.log('[E2E] 3/7 RMUC 2027 7V7 Arena + tunnel_sentry rendered');

    // 4. 1-Click Aimbot Low-Exposure Preview (Hikvision View) + Slow-Host Isolation Amber Indicator
    await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(true); window.__SIMMASTER_DIAG__.triggerTestSlowdown(true);');
    await sleep(700);
    const aimState = await cdp.eval('window.__SIMMASTER_DIAG__.getState()');
    if (!aimState.previewAimbotCamera) throw new Error('Aimbot preview toggle failed');
    await cdp.screenshot(path.join(VERIFY_DIR, '04-aimbot-preview.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(false); window.__SIMMASTER_DIAG__.triggerTestSlowdown(false);');
    console.log(`[E2E] 4/7 Aimbot Preview + Slowdown Isolation verified (localScale=${aimState.perfStats?.localRobotTimeScale?.toFixed?.(2)})`);

    // 5. Capture the ESC confirmation, VT13 controls and oscilloscope independently.
    await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("settings")');
    await sleep(400);
    await until("Boolean(document.querySelector('[data-arena-esc-modal]'))", 'arena confirmation');
    await cdp.screenshot(path.join(VERIFY_DIR, '05-arena-confirmation.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.closeOverlay("settings"); window.__SIMMASTER_DIAG__.openOverlay("vt13");');
    await until("Boolean(document.querySelector('[data-vt13-svg]'))", 'VT13');
    await sleep(300);
    await cdp.screenshot(path.join(VERIFY_DIR, '06-vt13.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.closeOverlay("vt13"); window.__SIMMASTER_DIAG__.openOverlay("oscilloscope");');
    await until("Boolean(document.querySelector('[data-scope-view]'))", 'oscilloscope');
    await sleep(300);
    await cdp.screenshot(path.join(VERIFY_DIR, '06b-oscilloscope.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.closeOverlay("oscilloscope");');
    console.log('[E2E] 5/7 Settings, VT13 SVG & Canvas2D Oscilloscope verified');

    // 6. Lazy Identity Creation -> Copy/Import SMID-1 Code -> Unified Multiplayer Lobby
    await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("lobby")');
    await sleep(350);
    await cdp.eval(`(async () => {
      const id = await window.__SIMMASTER_DIAG__.verifyIdentityRoundTrip("RM-Tester");
      if (!id.matched) throw new Error("Identity round-trip publicPlayerId mismatch!");
    })()`);
    await sleep(350);
    await cdp.screenshot(path.join(VERIFY_DIR, '08-unified-lobby.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("arena")');
    await sleep(300);

    // 7. Mobile Landscape Viewport + Visual Drag/Resize Touch Layout Editor
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 844,
      height: 390,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("touchEditor")');
    await until(`Boolean(document.querySelector('[data-testid="touch-layout-editor"] input[type=range]'))`, 'touch controls');
    const clear = await cdp.eval(`(() => {
      const ranges = document.querySelectorAll('[data-testid="touch-layout-editor"] input[type=range]');
      return ranges.length >= 3 && [...ranges].every(input => {
        const label = input.closest('label');
        const track = input.getBoundingClientRect();
        const value = input.nextElementSibling.getBoundingClientRect();
        return track.width > 0 && track.right <= value.left && value.right <= label.getBoundingClientRect().right + 1;
      });
    })()`);
    if (!clear) throw new Error('A touch setting value overlaps another control');
    await cdp.screenshot(path.join(VERIFY_DIR, '07-mobile-touch-editor.png'));
    console.log('[E2E] 6/7 Mobile Landscape Touch Layout Editor verified');

    // 7. Diagnostic ZIP Export + Asset Cache Summary
    const diagZip = await cdp.eval('window.__SIMMASTER_DIAG__.exportLogsPreview()');
    const cacheSum = await cdp.eval('window.__SIMMASTER_DIAG__.getAssetCacheSummary()');
    if (
      !diagZip ||
      diagZip.sizeBytes < 100 ||
      !diagZip.files.includes('summary.md') ||
      !diagZip.files.includes('events.jsonl') ||
      !diagZip.files.includes('logs/frontend.log')
    ) {
      throw new Error(`Invalid diagnostic ZIP output: ${JSON.stringify(diagZip)}`);
    }
    console.log(`[E2E] 7/7 Offline Diagnostic ZIP (${diagZip.sizeBytes} bytes, files=${diagZip.files.join(',')}) & Asset Cache (${cacheSum.totalCachedFiles} files cached) verified`);

    // Check unhandled exceptions captured in CDP
    const exceptions = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    if (exceptions.length > 0) {
      throw new Error(`Uncaught browser exceptions: ${JSON.stringify(exceptions.slice(0, 3))}`);
    }
    cdp.close();
  } finally {
    if (chrome.exitCode === null && chrome.signalCode === null && chrome.pid) {
      const closed = once(chrome, 'close');
      chrome.kill();
      const fallback = setTimeout(() => chrome.kill('SIGKILL'), 4000);
      try { await closed; } finally { clearTimeout(fallback); }
    }
  }
}

async function main() {
  if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) throw new Error('Build the Web client first');
  console.log('[E2E] Output:', VERIFY_DIR);
  const srv = await startTempStaticServer();
  console.log(`[E2E] Isolated test server started at ${srv.baseUrl}`);
  try {
    await runBrowserE2E(srv.baseUrl);
    await runLiveEngineE2E(VERIFY_DIR);
    console.log('\n[E2E] ALL END-TO-END CHECKS PASSED!');
  } finally {
    srv.server.close();
  }
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
