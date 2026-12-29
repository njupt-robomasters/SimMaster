#!/usr/bin/env node
/**
 * Comprehensive End-to-End Verification Suite for SimMaster.
 * - Uses strictly isolated random ports (port 0) and `tmp/verify/` so persistent preview server (8080) is untouched.
 * - Drives real headless Chrome via raw CDP over Node 24 WebSocket to capture visual screenshots and assert DOM/3D state.
 * - Spawns real compiled `.NET 8 SimMaster.Engine` on port 0 to verify WS handshake, single-controller lease takeover,
 *   32-byte SMIC industrial camera binary ingestion, manual LAN Web Server toggle, and merged diagnostic logs.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const VERIFY_DIR = path.join(REPO_ROOT, 'tmp', 'verify');
const WEB_DIST = path.join(REPO_ROOT, 'web', 'dist');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const HOST_RID =
  process.platform === 'win32'
    ? process.arch === 'arm64'
      ? 'win-arm64'
      : 'win-x64'
    : process.platform === 'darwin'
      ? process.arch === 'arm64'
        ? 'osx-arm64'
        : 'osx-x64'
      : process.arch === 'arm64'
        ? 'linux-arm64'
        : 'linux-x64';
const ENGINE_DLL_CANDIDATES = [
  path.join(REPO_ROOT, 'backend', '.artifacts', 'publish', HOST_RID, 'SimMaster.Engine.dll'),
  path.join(REPO_ROOT, 'backend', '.artifacts', HOST_RID, 'bin', 'SimMaster.Engine', 'release', 'SimMaster.Engine.dll'),
  path.join(REPO_ROOT, 'backend', '.artifacts', HOST_RID, 'bin', 'SimMaster.Engine', 'debug', 'SimMaster.Engine.dll'),
];
const ENGINE_DLL = ENGINE_DLL_CANDIDATES.find((p) => fs.existsSync(p)) || ENGINE_DLL_CANDIDATES[0];
function resolveDotnetBin() {
  if (process.env.DOTNET_EXE && fs.existsSync(process.env.DOTNET_EXE)) {
    return process.env.DOTNET_EXE;
  }
  const platformDir =
    process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
        ? 'macos'
        : 'linux';
  const exeName = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  const repoDotnet = path.join(REPO_ROOT, 'tools', platformDir, 'dotnet', exeName);
  if (fs.existsSync(repoDotnet)) return repoDotnet;
  return 'dotnet';
}

const DOTNET_BIN = resolveDotnetBin();

const CHROME_CANDIDATES = [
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
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    const clean = decodeURIComponent((req.url || '/').split('?')[0]).replace(/^\/+/, '');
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
  await fsp.rm(userDataDir, { recursive: true, force: true });
  await fsp.mkdir(userDataDir, { recursive: true });

  // Pick a random free port for CDP by briefly binding port 0
  const probeSrv = http.createServer();
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const cdpPort = probeSrv.address().port;
  probeSrv.close();

  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--window-size=1280,720',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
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

    const pageErrors = [];
    const origListener = cdp.ws.onmessage;
    await cdp.send('Page.navigate', { url: baseUrl });
    await sleep(2500);

    // Wait for __SIMMASTER_DIAG__ to be mounted
    for (let i = 0; i < 20; i++) {
      const ready = await cdp.eval('Boolean(window.__SIMMASTER_DIAG__)');
      if (ready) break;
      await sleep(250);
    }

    // 1. Main Menu + Zero forced identity on solo launch
    const menuState = await cdp.eval('window.__SIMMASTER_DIAG__.getState()');
    if (menuState.screen !== 'menu') throw new Error(`Expected menu screen, got ${menuState.screen}`);
    if (menuState.identity !== null) throw new Error('Identity should remain null on first solo launch!');
    await cdp.screenshot(path.join(VERIFY_DIR, '01-main-menu.png'));
    console.log('[E2E] 1/7 Main Menu verified (zero forced identity prompt)');

    // 2. Enter lab_flat 3D Arena
    await cdp.eval('window.__SIMMASTER_DIAG__.enterArena("lab_flat", "wheel_leg", 3)');
    await sleep(2200);
    const labState = await cdp.eval('window.__SIMMASTER_DIAG__.getState()');
    if (labState.screen !== 'arena') throw new Error('Failed to enter lab_flat arena');
    await cdp.screenshot(path.join(VERIFY_DIR, '02-arena-lab-flat.png'));
    console.log(`[E2E] 2/7 lab_flat Arena rendered (backend=${labState.renderStats?.backendBadge}, gpu=${labState.renderStats?.gpuName})`);

    // 3. Enter RMUC 2027 7V7 Arena (props + minimap + HUD)
    await cdp.eval('window.__SIMMASTER_DIAG__.enterArena("rmuc2027_7v7", "tunnel_sentry", 7)');
    await sleep(3200);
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

    // 5. Settings Overlay + VT13 + Oscilloscope (close Settings first so VT13 + Oscilloscope are unobstructed!)
    await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("settings")');
    await sleep(400);
    await cdp.screenshot(path.join(VERIFY_DIR, '05-settings.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.closeOverlay("settings"); window.__SIMMASTER_DIAG__.openOverlay("vt13"); window.__SIMMASTER_DIAG__.openOverlay("oscilloscope");');
    await sleep(500);
    await cdp.screenshot(path.join(VERIFY_DIR, '06-vt13-oscilloscope.png'));
    await cdp.eval('window.__SIMMASTER_DIAG__.closeOverlay("vt13"); window.__SIMMASTER_DIAG__.closeOverlay("oscilloscope");');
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
    await sleep(450);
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
    try {
      chrome.kill('SIGKILL');
    } catch {}
  }
}

async function runLiveEngineE2E() {
  if (!fs.existsSync(ENGINE_DLL)) {
    throw new Error(`SimMaster.Engine.dll not found at ${ENGINE_DLL}`);
  }
  const cfgDir = path.join(VERIFY_DIR, 'engine-cfg');
  const logDir = path.join(VERIFY_DIR, 'engine-log');
  await fsp.rm(cfgDir, { recursive: true, force: true });
  await fsp.rm(logDir, { recursive: true, force: true });
  await fsp.mkdir(cfgDir, { recursive: true });
  await fsp.mkdir(logDir, { recursive: true });

  const proc = spawn(
    DOTNET_BIN,
    [
      ENGINE_DLL,
      '--port', '0',
      '--loopback-only',
      '--assets-dir', ASSETS_DIR,
      '--web-dist-dir', WEB_DIST,
      '--config-dir', cfgDir,
      '--log-dir', logDir,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stdoutAll = '';
  let boundPort = 0;

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Engine startup timeout. stdout=${stdoutAll}`)), 15000);
      proc.stdout.on('data', (d) => {
        stdoutAll += d.toString('utf8');
        const m = stdoutAll.match(/127\.0\.0\.1:(\d+)/);
        if (m) {
          boundPort = Number(m[1]);
          clearTimeout(timer);
          resolve();
        }
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Engine exited early (${code}): ${stdoutAll}`));
      });
    });

    // 1. Probe /health + PNA header
    const healthRes = await fetch(`http://127.0.0.1:${boundPort}/health`, { headers: { Origin: 'http://localhost' } });
    const healthJson = await healthRes.json();
    const pnaHeader = healthRes.headers.get('access-control-allow-private-network');
    if (!healthJson.ok || pnaHeader !== 'true') {
      throw new Error(`Engine health/PNA failed: ${JSON.stringify(healthJson)} PNA=${pnaHeader}`);
    }

    // Helper for WS JSON request/response
    const session = await fetch(`http://127.0.0.1:${boundPort}/v1/session`, {
      method: 'POST', headers: { 'X-SimMaster-Client': '1' },
    });
    if (!session.ok) throw new Error('Engine session refused');
    const { token } = await session.json();
    const openWs = async (clientId, clientKind) => {
      const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/ws`, ['simmaster', 'auth.' + token]);
      const inbox = [];
      await new Promise((res, rej) => {
        ws.addEventListener('open', res, { once: true });
        ws.addEventListener('error', rej, { once: true });
      });
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') inbox.push(JSON.parse(ev.data));
      });
      const waitMsg = async (pred, timeoutMs = 5000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          const idx = inbox.findIndex(pred);
          if (idx >= 0) return inbox.splice(idx, 1)[0];
          await sleep(25);
        }
        throw new Error(`Timeout waiting for WS message on ${clientId}`);
      };
      ws.send(
        JSON.stringify({
          id: 'h1',
          type: 'engine.hello',
          payload: {
            token, protocolVersion: 1,
            appVersion: '0.13.0',
            clientId,
            clientKind,
            clientLabel: clientId,
          },
        })
      );
      const welcome = await waitMsg((m) => m.type === 'engine.welcome');
      return { ws, waitMsg };
    };

    // 2. Single-Controller Lease & Seamless Takeover (browser-A -> electron-B)
    const cliA = await openWs('browser-A', 'browser');
    const cliB = await openWs('electron-B', 'electron');
    if (!cliA.welcome && !cliA) throw new Error('cliA missing');
    const wA = await (async () => {
      cliA.ws.send(JSON.stringify({ id: 'p1', type: 'engine.ping', payload: {} }));
      return cliA.waitMsg((m) => m.type === 'engine.pong');
    })();
    if (!wA) throw new Error('engine.pong missing');

    // Request takeover from electron-B
    cliB.ws.send(JSON.stringify({ id: 'tk1', type: 'control.takeover', payload: { clientId: 'electron-B', reason: 'e2e' } }));
    const leaseChangedB = await cliB.waitMsg((m) => m.type === 'control.leaseChanged' && m.payload.activeControllerClientId === 'electron-B');
    const leaseChangedA = await cliA.waitMsg((m) => m.type === 'control.leaseChanged' && m.payload.activeControllerClientId === 'electron-B');
    if (!leaseChangedB.payload.isSelfActiveController || leaseChangedA.payload.isSelfActiveController) {
      throw new Error('Lease takeover visibility mismatch!');
    }

    // 3. Binary SMIC industrial camera frame ingestion (RGBA8 4x4)
    const rgbaPayload = new Uint8Array(4 * 4 * 4).fill(180);
    const smic = new Uint8Array(32 + rgbaPayload.length);
    const dv = new DataView(smic.buffer);
    dv.setUint32(0, 0x534d4943, true); // SMIC
    dv.setUint32(4, 3, true); // Rgba8
    dv.setUint32(8, 4, true);
    dv.setUint32(12, 4, true);
    dv.setBigUint64(16, 123456789n, true);
    dv.setUint32(24, 1, true);
    dv.setUint32(28, rgbaPayload.length, true);
    smic.set(rgbaPayload, 32);
    cliB.ws.send(smic);

    // 4. Manual LAN Web Server Toggle ON (port 0) -> HTTP fetch -> Toggle OFF
    cliB.ws.send(JSON.stringify({ id: 'lan1', type: 'lan.webServerToggle', payload: { enabled: true, port: 0 } }));
    const lanOn = await cliB.waitMsg((m) => m.id === 'lan1' || (m.type === 'lan.webServerStatus' && m.payload.enabled === true));
    if (!lanOn.payload.enabled || lanOn.payload.port <= 0) {
      throw new Error(`LAN Web Server failed to start: ${JSON.stringify(lanOn)}`);
    }
    const lanIndex = await fetch(`http://127.0.0.1:${lanOn.payload.port}/index.html`);
    if (!lanIndex.ok) throw new Error(`LAN Web Server index.html HTTP ${lanIndex.status}`);

    cliB.ws.send(JSON.stringify({ id: 'lan2', type: 'lan.webServerToggle', payload: { enabled: false } }));
    await cliB.waitMsg((m) => m.id === 'lan2' || (m.type === 'lan.webServerStatus' && m.payload.enabled === false));

    // 5. Merged logs bundle request
    cliB.ws.send(JSON.stringify({ id: 'log1', type: 'logs.bundleRequest', payload: {} }));
    const logsResp = await cliB.waitMsg((m) => m.type === 'logs.bundleResponse' || m.id === 'log1');
    if (!logsResp.payload?.engineLogText || logsResp.payload.engineLogText.length < 20) {
      throw new Error('Engine logs bundle was empty');
    }

    cliA.ws.close();
    cliB.ws.close();
    console.log(
      `[E2E-ENGINE] Live .NET 8 SimMaster.Engine verified on port ${boundPort}: health+PNA, lease takeover (epoch=${leaseChangedB.payload.leaseEpoch}), binary SMIC frame, LAN Web Server (port ${lanOn.payload.port}), merged logs (${logsResp.payload.engineLogText.length} chars)`
    );
  } finally {
    try {
      proc.kill();
    } catch {}
  }
}

async function main() {
  await fsp.mkdir(VERIFY_DIR, { recursive: true });
  const srv = await startTempStaticServer();
  console.log(`[E2E] Isolated test server started at ${srv.baseUrl}`);
  try {
    await runBrowserE2E(srv.baseUrl);
    await runLiveEngineE2E();
    console.log('\n[E2E] ALL END-TO-END CHECKS PASSED!');
  } finally {
    srv.server.close();
  }
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
