#!/usr/bin/env node
/**
 * Isolated Visual Parity Audit Harness for SimMaster-Web vs Native SimMaster.exe.
 *
 * Features:
 * - Ephemeral static HTTP server bound strictly to `127.0.0.1:0` (NEVER touches persistent preview server 18080).
 * - Launches real installed Chrome/Edge at exact `1280x720` viewport (matching `tmp/native-ref/`) via raw CDP.
 * - Modes:
 *   - `--mode stage1`: Fast Stage 1 check — `lab_flat`, `rmuc2027_7v7` Broadcast/TPV/FPV, Aimbot Low-Exp preview,
 *     plus a 2-second simulation & driving-input robot stability verification.
 *   - `--mode full`: Full Stage 2/3 sweep — Main Menu, Create Room, Join Match, 7V7 Broadcast, 7V7 Robot #3 HUD,
 *     7V7 TPV Robot #3, 7V7 FPV, Aimbot Low-Exp, Lab Flat (+ stability), ESC Pause Rail, Settings Tabs 0-2,
 *     P-Key Player Settings, Robot Popover, Graphics Popover, Console Props Tab, O-Key Supply Modal,
 *     Oscilloscope, VT13, Settlement, AND Browser Refresh State Restoration assertion.
 * - Captures ALL `console.error`, `pageerror`, same-origin failed HTTP requests (`status >= 400`),
 *   WebGL/WebGPU backend badge, measured FPS, and saves `<out>/report.json`.
 * - Automatically invokes `python scripts/stitch-parity-sheets.py --native <native> --web <out> --out <out>/sheets`.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const STITCH_SCRIPT = path.join(__dirname, 'stitch-parity-sheets.py');

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 720;

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.stl': 'model/stl',
  '.mp3': 'audio/mpeg',
  '.hdr': 'image/vnd.radiance',
  '.elf': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

const KEY_DEFS = {
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  KeyW: { key: 'w', code: 'KeyW', keyCode: 87 },
  KeyA: { key: 'a', code: 'KeyA', keyCode: 65 },
  KeyS: { key: 's', code: 'KeyS', keyCode: 83 },
  KeyD: { key: 'd', code: 'KeyD', keyCode: 68 },
  KeyO: { key: 'o', code: 'KeyO', keyCode: 79 },
  KeyP: { key: 'p', code: 'KeyP', keyCode: 80 },
  Digit1: { key: '1', code: 'Digit1', keyCode: 49 },
  Digit2: { key: '2', code: 'Digit2', keyCode: 50 },
  Digit3: { key: '3', code: 'Digit3', keyCode: 51 },
  Digit4: { key: '4', code: 'Digit4', keyCode: 52 },
  Digit5: { key: '5', code: 'Digit5', keyCode: 53 },
  F9: { key: 'F9', code: 'F9', keyCode: 120 },
  F10: { key: 'F10', code: 'F10', keyCode: 121 },
};

function printHelp() {
  console.log(`
SimMaster-Web Visual Parity Audit Harness

Usage:
  node scripts/visual-parity-audit.mjs [options]

Options:
  --mode <stage1|full>   Audit mode (default: stage1)
  --dist <dir>           Built web directory to serve (default: tmp/preview/web)
  --out <dir>            Output directory for PNGs, report.json, and sheets/ (default: tmp/parity-diff)
  --native <dir>         Native golden reference PNG directory (default: tmp/native-ref)
  --no-stitch            Skip invoking scripts/stitch-parity-sheets.py
  --strict               Exit non-zero if any view uses a fallback or refresh restoration fails
  --keep-profile         Keep temporary headless Chrome user-data-dir for debugging
  -h, --help             Show this help message
`.trim());
}

function resolveDirArg(raw, fallbackRelToRepo) {
  if (!raw) return path.join(REPO_ROOT, fallbackRelToRepo);
  const fromCwd = path.resolve(process.cwd(), raw);
  if (fs.existsSync(fromCwd)) return fromCwd;
  const fromRepo = path.resolve(REPO_ROOT, raw);
  if (fs.existsSync(fromRepo)) return fromRepo;
  return fromCwd;
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'stage1',
    distRaw: null,
    outRaw: null,
    nativeRaw: null,
    stitch: true,
    strict: false,
    keepProfile: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i].toLowerCase();
    } else if (a.startsWith('--mode=')) {
      opts.mode = a.slice('--mode='.length).toLowerCase();
    } else if (a === '--dist' && argv[i + 1]) {
      opts.distRaw = argv[++i];
    } else if (a.startsWith('--dist=')) {
      opts.distRaw = a.slice('--dist='.length);
    } else if (a === '--out' && argv[i + 1]) {
      opts.outRaw = argv[++i];
    } else if (a.startsWith('--out=')) {
      opts.outRaw = a.slice('--out='.length);
    } else if (a === '--native' && argv[i + 1]) {
      opts.nativeRaw = argv[++i];
    } else if (a.startsWith('--native=')) {
      opts.nativeRaw = a.slice('--native='.length);
    } else if (a === '--no-stitch') {
      opts.stitch = false;
    } else if (a === '--strict') {
      opts.strict = true;
    } else if (a === '--keep-profile') {
      opts.keepProfile = true;
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }

  if (opts.mode !== 'stage1' && opts.mode !== 'full') {
    throw new Error(`Invalid --mode "${opts.mode}". Expected "stage1" or "full".`);
  }

  return {
    ...opts,
    distDir: resolveDirArg(opts.distRaw, path.join('tmp', 'preview', 'web')),
    outDir: opts.outRaw ? path.resolve(process.cwd(), opts.outRaw) : path.join(REPO_ROOT, 'tmp', 'parity-diff'),
    nativeDir: resolveDirArg(opts.nativeRaw, path.join('tmp', 'native-ref')),
  };
}

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`No installed Chrome/Edge binary found. Checked:\n${CHROME_CANDIDATES.join('\n')}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const rawUrl = req.url || '/';
    const cleanUrl = decodeURIComponent(rawUrl.split('?')[0]);
    const safeNorm = path.normalize(cleanUrl).replace(/^(\.\.[/\\])+/, '');
    const rel = safeNorm.replace(/^[/\\]+/, '');

    let filePath = path.join(distDir, rel || 'index.html');
    let found = false;

    try {
      const st = await fsp.stat(filePath);
      if (st.isFile()) {
        found = true;
      } else if (st.isDirectory()) {
        const idx = path.join(filePath, 'index.html');
        if ((await fsp.stat(idx)).isFile()) {
          filePath = idx;
          found = true;
        }
      }
    } catch {
      // Fallback to repo assets/ if /assets/* is not copied into distDir
      if (rel.startsWith('assets/') || rel.startsWith('assets\\')) {
        const assetCand = path.join(ASSETS_DIR, rel.slice('assets/'.length));
        try {
          if ((await fsp.stat(assetCand)).isFile()) {
            filePath = assetCand;
            found = true;
          }
        } catch {
          // ignore
        }
      }
    }

    // SPA fallback for extensionless routes only
    if (!found && !path.extname(rel)) {
      const idx = path.join(distDir, 'index.html');
      try {
        if ((await fsp.stat(idx)).isFile()) {
          filePath = idx;
          found = true;
        }
      } catch {
        // ignore
      }
    }

    if (!found) {
      serverErrors.push({ url: rawUrl, status: 404, source: 'static-server' });
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath).toLowerCase();
    const cacheControl =
      baseName === 'index.html' || baseName === 'asset-manifest.json'
        ? 'no-cache, no-store, must-revalidate'
        : 'public, max-age=60';

    try {
      const stat = await fsp.stat(filePath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': cacheControl,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      serverErrors.push({ url: rawUrl, status: 500, source: 'static-server', error: err.message });
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Internal Error: ${err.message}`);
    }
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

function formatRemoteArg(arg) {
  if (!arg) return '';
  if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  if (arg.description) return arg.description;
  return arg.type || '';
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

async function waitForDiagReady(cdp, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await cdp.eval('Boolean(window.__SIMMASTER_DIAG__ && typeof window.__SIMMASTER_DIAG__.getState === "function")');
      if (ok) return true;
    } catch {
      // Page may still be navigating/compiling
    }
    await sleep(150);
  }
  return false;
}

async function waitForNoBlockingSplash(cdp, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const busy = await cdp.eval(`(() => {
      const splash = document.querySelector('[data-splash-overlay], [data-asset-loading-blocking="true"]');
      if (splash) return true;
      const texts = document.body ? document.body.innerText : '';
      if (texts.includes('正在加载核心资产') || texts.includes('Loading Stage 0')) return true;
      return false;
    })()`).catch(() => false);
    if (!busy) return true;
    await sleep(200);
  }
  return false;
}

async function waitFrames(cdp, count = 6) {
  await cdp.eval(`new Promise((resolve) => {
    let n = 0;
    const step = () => {
      if (++n >= ${count}) resolve(n);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })`).catch(() => {});
}

async function measureFps(cdp, durationMs = 1000) {
  const res = await cdp.eval(`new Promise((resolve) => {
    let frames = 0;
    const t0 = performance.now();
    const tick = (now) => {
      frames += 1;
      if (now - t0 >= ${durationMs}) {
        const sec = Math.max(0.001, (now - t0) / 1000);
        resolve({ frames, elapsedMs: Math.round(now - t0), fps: Number((frames / sec).toFixed(1)) });
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  })`).catch(() => ({ frames: 0, elapsedMs: durationMs, fps: 0 }));
  return res;
}

async function getDiagState(cdp) {
  return cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    if (!d || typeof d.getState !== 'function') return null;
    const st = d.getState();
    const pose = typeof d.getRobotPose === 'function' ? d.getRobotPose() : (st.robotPose ?? null);
    return { ...st, robotPose: pose };
  })()`).catch(() => null);
}

async function enterArena(cdp, arenaId, profileId = 'wheel_leg', robotId = 3, settleMs = 2400) {
  await cdp.eval(`window.__SIMMASTER_DIAG__.enterArena(${JSON.stringify(arenaId)}, ${JSON.stringify(profileId)}, ${Number(robotId)})`);
  await waitForNoBlockingSplash(cdp, 12000);
  // Wait for screen === 'arena' and canvas size > 0
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const ready = await cdp.eval(`(() => {
      const st = window.__SIMMASTER_DIAG__?.getState?.();
      const canvas = document.querySelector('canvas');
      return Boolean(st && st.screen === 'arena' && canvas && canvas.width > 0 && canvas.height > 0);
    })()`).catch(() => false);
    if (ready) break;
    await sleep(150);
  }
  await sleep(settleMs);
  await waitFrames(cdp, 6);
}

/**
 * Selects a logical camera view (`'broadcast' | 'tpv' | 'fpv'`) in a way that works
 * across BOTH current SimMaster-Web camera numbering (1=TPV, 2=FPV, 3=Orbit)
 * AND unified Native parity numbering (1=FPV, 2=TPV, 3=Broadcast).
 */
async function selectCameraView(cdp, logicalView) {
  const modeByView = { fpv: 1, tpv: 2, broadcast: 3 };
  const viaDiagOrDom = await cdp.eval(`((view, modeNum) => {
    const d = window.__SIMMASTER_DIAG__;
    if (d && typeof d.setCameraView === 'function') {
      d.setCameraView(view);
      return { method: 'diag.setCameraView', view };
    }
    const labelMap = {
      broadcast: ['导播视角', '导播斜侧', '导播', 'Broadcast', '环绕', 'Orbit'],
      tpv: ['第三人称', 'TPV', '3rd'],
      fpv: ['第一人称', 'FPV', '1st'],
    };
    const needles = labelMap[view] || [];
    const buttons = Array.from(document.querySelectorAll('button'));
    for (const btn of buttons) {
      const rect = btn.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const txt = (btn.textContent || '').trim();
      if (needles.some((k) => txt.includes(k))) {
        btn.click();
        return { method: 'dom.button', label: txt };
      }
    }
    if (d && typeof d.setCameraMode === 'function' && modeNum) {
      d.setCameraMode(modeNum);
      return { method: 'diag.setCameraMode', mode: modeNum };
    }
    // Check if bottom strip uses Native numbering (1=FPV, 2=TPV) vs legacy (1=TPV, 2=FPV)
    const bodyText = document.body?.innerText || '';
    const isNativeNumbering = bodyText.includes('1 第一人称') || bodyText.includes('2 第三人称');
    if (view === 'broadcast') return { method: 'key-fallback', key: 'Digit3' };
    if (view === 'tpv') return { method: 'key-fallback', key: isNativeNumbering ? 'Digit2' : 'Digit1' };
    if (view === 'fpv') return { method: 'key-fallback', key: isNativeNumbering ? 'Digit1' : 'Digit2' };
    return { method: 'noop' };
  })(${JSON.stringify(logicalView)}, ${JSON.stringify(modeByView[logicalView] || 0)})`).catch(() => ({ method: 'error' }));

  if (viaDiagOrDom?.method === 'key-fallback' && viaDiagOrDom.key) {
    await cdp.pressKey(viaDiagOrDom.key, 60);
  }
  await sleep(450);
  await waitFrames(cdp, 5);
  return viaDiagOrDom;
}

async function clickButtonByText(cdp, needles, scopeSelector = null) {
  return cdp.eval(`((needles, scopeSel) => {
    const root = scopeSel ? document.querySelector(scopeSel) : document;
    if (!root) return { clicked: false, reason: 'scope-not-found' };
    const candidates = Array.from(root.querySelectorAll('button, [role="tab"], [role="button"]'));
    for (const needle of needles) {
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const txt = (el.textContent || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        const title = (el.getAttribute('title') || '').trim();
        if (txt.includes(needle) || aria.includes(needle) || title.includes(needle)) {
          el.click();
          return { clicked: true, matched: needle, text: txt || aria || title };
        }
      }
    }
    return { clicked: false };
  })(${JSON.stringify(needles)}, ${JSON.stringify(scopeSelector)})`).catch(() => ({ clicked: false }));
}

async function closeAllOverlaysSafe(cdp) {
  await cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    if (d) {
      if (typeof d.closeAllOverlays === 'function') {
        try { d.closeAllOverlays(); } catch {}
      }
      for (const id of ['settings', 'playerSettings', 'oscilloscope', 'vt13', 'touchEditor', 'identityModal', 'takeoverPrompt', 'pause']) {
        try { d.closeOverlay?.(id); } catch {}
      }
      try { d.openPopover?.(null); } catch {}
      try { d.openSupplyModal?.('none'); } catch {}
      try { d.closeSettlement?.(); } catch {}
    }

    // Close any open top-right GlobalTopChrome popover without pressing Escape (which toggles Pause Rail!)
    try {
      const chrome = document.querySelector('[data-global-top-chrome]');
      if (chrome && chrome.children.length > 1) {
        const evt = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 });
        document.body.dispatchEvent(evt);
      }
    } catch {}

    // Close any open HUD Supply / Remote / Respawn modal via its own button (never Escape!)
    const hudModal = document.querySelector('[data-hud-modal]');
    if (hudModal) {
      const btns = Array.from(hudModal.querySelectorAll('button'));
      const closeBtn = btns.find((b) => {
        const t = (b.textContent || '').trim();
        return t.includes('关闭面板') || t === '取消' || t.includes('关闭');
      });
      if (closeBtn) closeBtn.click();
    }

    // Close Settlement overlay if open
    const settlement = document.querySelector('[data-settlement-overlay]');
    if (settlement) {
      const btns = Array.from(settlement.querySelectorAll('button'));
      const backBtn = btns.find((b) => (b.textContent || '').includes('返回赛场'));
      if (backBtn) backBtn.click();
    }

    // Blur focused inputs/buttons so subsequent canvas hotkeys (e.g. KeyO) reach InputAdapter cleanly
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  })()`).catch(() => {});
  await sleep(180);

  // Double-check settings overlay did not re-open
  await cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    const open = d?.getState?.()?.openOverlays;
    if (open) {
      for (const [key, isOpen] of Object.entries(open)) {
        if (isOpen) {
          try { d.closeOverlay?.(key); } catch {}
        }
      }
    }
  })()`).catch(() => {});
  await waitFrames(cdp, 3);
}

async function ensureHudConsoleTab(cdp, tabLabel) {
  await cdp.eval(`((label) => {
    const collapsed = document.querySelector('[data-hud-console-collapsed] button');
    if (collapsed) collapsed.click();
  })(${JSON.stringify(tabLabel)})`).catch(() => {});
  await sleep(120);
  return clickButtonByText(cdp, [tabLabel], '[data-hud-console]');
}

/**
 * Runs a 2-second idle physics stability observation followed by real WASD driving input,
 * checking pose bounds/uprightness (when exposed by __SIMMASTER_DIAG__), continuous RAF loop,
 * non-zero HP, and canvas responsiveness without NaN/explosions.
 */
async function runStage1StabilityAndDriveCheck(cdp) {
  const samples = [];
  const sampleOnce = async (phase) => {
    const st = await cdp.eval(`(() => {
      const d = window.__SIMMASTER_DIAG__;
      const s = d?.getState?.() ?? {};
      const pose = typeof d?.getRobotPose === 'function' ? d.getRobotPose() : (s.robotPose ?? null);
      return {
        t: Math.round(performance.now()),
        screen: s.screen ?? null,
        hp: s.localRobotHp ?? null,
        fps: s.renderStats?.fps ?? null,
        localTimeScale: s.perfStats?.localRobotTimeScale ?? null,
        pose,
      };
    })()`).catch(() => ({ t: Date.now(), error: true }));
    samples.push({ phase, ...st });
    return st;
  };

  // Start RAF counter over the 2.0s idle window
  const idleStart = await sampleOnce('idle-start');
  const idleRafPromise = measureFps(cdp, 2000);
  for (let i = 1; i <= 7; i++) {
    await sleep(250);
    await sampleOnce(`idle-${i}`);
  }
  const idleRaf = await idleRafPromise;
  const idleEnd = await sampleOnce('idle-end');

  // Snapshot before driving to verify compositor visual responsiveness
  const beforeDrivePng = await cdp.screenshotBuffer();

  // Drive forward (W) for 850ms, then steer right (D) for 350ms using real CDP key events
  await cdp.dispatchKey('KeyW', 'keyDown');
  await sleep(450);
  await sampleOnce('drive-W-mid');
  await sleep(400);
  await cdp.dispatchKey('KeyW', 'keyUp');

  await cdp.dispatchKey('KeyD', 'keyDown');
  await sleep(350);
  await cdp.dispatchKey('KeyD', 'keyUp');
  await sleep(250);
  await waitFrames(cdp, 4);

  const afterDrive = await sampleOnce('drive-end');
  const afterDrivePng = await cdp.screenshotBuffer();
  const visualChangedDuringDrive = Buffer.compare(beforeDrivePng, afterDrivePng) !== 0;

  // Evaluate pose stability if pose telemetry is present
  const poseSamples = samples.filter((s) => s.pose && typeof s.pose.x === 'number');
  let poseStable = true;
  let poseMovedMeters = null;
  let maxAbsZ = null;
  let minUpZ = null;
  const issues = [];

  if (poseSamples.length > 0) {
    for (const s of poseSamples) {
      const { x, y, z, upZ } = s.pose;
      if (![x, y, z].every((n) => Number.isFinite(n))) {
        poseStable = false;
        issues.push(`Non-finite robot pose detected in phase ${s.phase}: ${JSON.stringify(s.pose)}`);
        break;
      }
      if (Math.abs(x) > 40 || Math.abs(y) > 40 || z < -1.0 || z > 6.0) {
        poseStable = false;
        issues.push(`Robot pose out of bounds in phase ${s.phase}: (${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)})`);
      }
      if (typeof upZ === 'number' && Number.isFinite(upZ)) {
        minUpZ = minUpZ === null ? upZ : Math.min(minUpZ, upZ);
        if (upZ < 0.45) {
          poseStable = false;
          issues.push(`Robot tipped over in phase ${s.phase}: upZ=${upZ.toFixed(2)}`);
        }
      }
      maxAbsZ = maxAbsZ === null ? Math.abs(z) : Math.max(maxAbsZ, Math.abs(z));
    }

    const firstPose = idleEnd.pose || idleStart.pose;
    const lastPose = afterDrive.pose;
    if (firstPose && lastPose && [firstPose.x, firstPose.y, lastPose.x, lastPose.y].every(Number.isFinite)) {
      poseMovedMeters = Number(Math.hypot(lastPose.x - firstPose.x, lastPose.y - firstPose.y).toFixed(3));
    }
  }

  if (idleRaf.frames < 10) {
    issues.push(`Render loop stalled during 2s stability window (only ${idleRaf.frames} frames)`);
  }
  if (afterDrive.screen !== 'arena') {
    issues.push(`Unexpected screen after stability check: ${afterDrive.screen}`);
  }
  if (typeof afterDrive.hp === 'number' && afterDrive.hp <= 0) {
    issues.push(`Robot HP dropped to ${afterDrive.hp} during lab_flat stability check`);
  }

  const passed = poseStable && issues.length === 0;
  return {
    passed,
    idleDurationMs: idleRaf.elapsedMs,
    idleMeasuredFps: idleRaf.fps,
    idleFrames: idleRaf.frames,
    poseTelemetryAvailable: poseSamples.length > 0,
    poseStable,
    poseMovedMeters,
    maxAbsZ,
    minUpZ,
    visualChangedDuringDrive,
    finalHp: afterDrive.hp,
    finalLocalTimeScale: afterDrive.localTimeScale,
    issues,
  };
}

/**
 * Verifies Browser Refresh State Restoration:
 * Reloads the page while in Arena and asserts that Stage 0 Splash is skipped
 * and the Arena restores directly (without falling back to Main Menu).
 */
async function runRefreshStateRestorationTest(cdp, outDir) {
  const preState = await getDiagState(cdp);
  const preUrl = await cdp.eval('window.location.href').catch(() => '');

  let splashObservedDuringReload = false;
  let firstObservedScreen = null;
  const observations = [];

  await cdp.send('Page.reload', { ignoreCache: false });

  // Poll rapidly right after reload to catch any transient splash or menu fallback
  const deadline = Date.now() + 8000;
  let restoredReady = false;
  while (Date.now() < deadline) {
    await sleep(120);
    const probe = await cdp.eval(`(() => {
      const splashEl = document.querySelector('[data-splash-overlay], [data-asset-loading-blocking="true"]');
      const txt = document.body?.innerText || '';
      const hasSplashText = txt.includes('正在加载核心资产') || txt.includes('Loading Stage 0');
      const d = window.__SIMMASTER_DIAG__;
      const st = d?.getState?.() ?? null;
      const canvas = document.querySelector('canvas');
      return {
        hasDiag: Boolean(st),
        screen: st?.screen ?? null,
        arenaId: st?.arenaId ?? null,
        splashVisible: Boolean(splashEl || hasSplashText),
        canvasReady: Boolean(canvas && canvas.width > 0 && canvas.height > 0),
      };
    })()`).catch(() => null);

    if (!probe) continue;
    if (probe.splashVisible) splashObservedDuringReload = true;
    if (probe.screen && !firstObservedScreen) firstObservedScreen = probe.screen;
    if (observations.length < 10) observations.push({ tMs: Date.now() - (deadline - 8000), ...probe });

    if (probe.hasDiag && !probe.splashVisible) {
      if (probe.screen === 'arena' && probe.canvasReady) {
        restoredReady = true;
        break;
      }
      // If it settled cleanly onto menu for > 1.5s, stop waiting early
      if (probe.screen === 'menu' && observations.filter((o) => o.screen === 'menu').length >= 10) {
        break;
      }
    }
  }

  await sleep(700);
  await waitFrames(cdp, 4);
  const postState = await getDiagState(cdp);
  const postUrl = await cdp.eval('window.location.href').catch(() => '');
  const shotFile = '18-web-refresh-restored.png';
  await cdp.screenshot(path.join(outDir, shotFile));

  const arenaRestored = postState?.screen === 'arena';
  const sameArenaId = Boolean(preState?.arenaId && postState?.arenaId === preState.arenaId);
  const splashSkipped = !splashObservedDuringReload;
  const passed = arenaRestored && splashSkipped && restoredReady;

  const reasons = [];
  if (!arenaRestored) reasons.push(`Expected screen="arena" after reload, got "${postState?.screen ?? 'null'}"`);
  if (!splashSkipped) reasons.push('Blocking Stage 0 splash appeared during browser refresh');
  if (!sameArenaId) reasons.push(`Arena changed across reload: pre="${preState?.arenaId}" -> post="${postState?.arenaId}"`);

  return {
    passed,
    arenaRestored,
    sameArenaId,
    splashSkipped,
    firstObservedScreen,
    preReload: { screen: preState?.screen ?? null, arenaId: preState?.arenaId ?? null, url: preUrl },
    postReload: { screen: postState?.screen ?? null, arenaId: postState?.arenaId ?? null, url: postUrl },
    screenshot: shotFile,
    reasons,
  };
}

async function runStitcher(nativeDir, outDir) {
  const sheetsDir = path.join(outDir, 'sheets');
  const pythonBin = process.env.PYTHON || 'python';
  const args = [STITCH_SCRIPT, '--native', nativeDir, '--web', outDir, '--out', sheetsDir];

  return new Promise((resolve) => {
    const child = spawn(pythonBin, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      process.stderr.write(s);
    });
    child.on('error', (err) => {
      resolve({ ok: false, exitCode: -1, error: err.message, sheetsDir, stdout, stderr });
    });
    child.on('exit', async (code) => {
      let summary = null;
      try {
        const raw = await fsp.readFile(path.join(sheetsDir, 'summary.json'), 'utf8');
        summary = JSON.parse(raw);
      } catch {
        // ignore
      }
      resolve({ ok: code === 0, exitCode: code, sheetsDir, summary, stdout, stderr });
    });
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(opts.distDir) || !fs.existsSync(path.join(opts.distDir, 'index.html'))) {
    throw new Error(
      `Dist directory missing or has no index.html: ${opts.distDir}\n` +
        'Build the web app first or pass --dist <dir>.'
    );
  }

  const chromePath = findChrome();
  await fsp.mkdir(opts.outDir, { recursive: true });

  // Clean stale web PNGs in outDir from previous runs so sheets only include this audit's shots
  for (const existing of await fsp.readdir(opts.outDir)) {
    if (existing.endsWith('.png')) {
      await fsp.rm(path.join(opts.outDir, existing), { force: true });
    }
  }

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
      `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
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

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const ignoredExternalNetworkEvents = [];
  const captures = [];
  const pendingRequests = new Map();
  let cdp = null;

  const recordCapture = async (id, fileName, actionFn) => {
    const t0 = Date.now();
    try {
      const notes = (await actionFn()) || {};
      const outFile = path.join(opts.outDir, fileName);
      const bytes = await cdp.screenshot(outFile);
      const st = await getDiagState(cdp);
      const rec = {
        id,
        file: fileName,
        ok: true,
        status: notes.status || 'captured',
        bytes,
        durationMs: Date.now() - t0,
        notes,
        stateSummary: st
          ? {
              screen: st.screen,
              arenaId: st.arenaId,
              selectedRobotId: st.selectedRobotId ?? null,
              backendBadge: st.renderStats?.backendBadge ?? null,
              fps: st.renderStats?.fps ?? null,
              openOverlays: st.openOverlays ?? null,
            }
          : null,
      };
      captures.push(rec);
      console.log(`[parity] SHOT ${fileName} (${Math.round(bytes / 1024)} KB, ${rec.durationMs}ms, status=${rec.status})`);
      return rec;
    } catch (err) {
      const rec = {
        id,
        file: fileName,
        ok: false,
        status: 'error',
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
      captures.push(rec);
      console.error(`[parity] FAIL ${fileName}: ${rec.error}`);
      return rec;
    }
  };

  let renderBackendSummary = null;
  let stage1Stability = null;
  let refreshRestoration = null;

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
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Wire telemetry listeners
    cdp.onEvent((msg) => {
      const { method, params } = msg;
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        const text = (params.args || []).map(formatRemoteArg).join(' ');
        consoleErrors.push({ source: 'console.error', text, timestamp: params.timestamp });
      } else if (method === 'Log.entryAdded' && params.entry?.level === 'error') {
        const url = params.entry.url || '';
        const isOwnOrigin = !url || url.startsWith(staticSrv.baseUrl);
        if (isOwnOrigin) {
          consoleErrors.push({
            source: `log.${params.entry.source || 'browser'}`,
            text: params.entry.text,
            url,
          });
        } else {
          ignoredExternalNetworkEvents.push({
            kind: 'log.error',
            url,
            text: params.entry.text,
          });
        }
      } else if (method === 'Runtime.exceptionThrown') {
        const d = params.exceptionDetails || {};
        pageErrors.push({
          text: d.exception?.description || d.text || 'Unhandled exception',
          url: d.url || null,
          line: d.lineNumber ?? null,
          column: d.columnNumber ?? null,
        });
      } else if (method === 'Network.requestWillBeSent') {
        pendingRequests.set(params.requestId, params.request?.url || '');
      } else if (method === 'Network.responseReceived') {
        const url = params.response?.url || pendingRequests.get(params.requestId) || '';
        const status = params.response?.status || 0;
        if (status >= 400 && !url.startsWith('data:') && !url.startsWith('blob:')) {
          const item = { url, status, statusText: params.response?.statusText || '', type: params.type || '' };
          if (url.startsWith(staticSrv.baseUrl)) {
            failedRequests.push(item);
          } else {
            ignoredExternalNetworkEvents.push({ kind: 'http-error', ...item });
          }
        }
      } else if (method === 'Network.loadingFailed') {
        const url = pendingRequests.get(params.requestId) || '';
        if (params.canceled || params.errorText === 'net::ERR_ABORTED') return;
        if (!url || url.startsWith('data:') || url.startsWith('blob:')) return;
        const item = { url, status: 0, errorText: params.errorText || 'loadingFailed', type: params.type || '' };
        if (url.startsWith(staticSrv.baseUrl)) {
          failedRequests.push(item);
        } else {
          ignoredExternalNetworkEvents.push({ kind: 'loading-failed', ...item });
        }
      }
    });

    // Navigate & wait for initial boot
    await cdp.send('Page.navigate', { url: staticSrv.baseUrl });
    const diagReady = await waitForDiagReady(cdp, 25000);
    if (!diagReady) {
      throw new Error('Timed out waiting for window.__SIMMASTER_DIAG__ to initialize.');
    }
    await waitForNoBlockingSplash(cdp, 15000);
    await sleep(900);
    await waitFrames(cdp, 5);

    if (opts.mode === 'stage1') {
      // === STAGE 1: Fast 3D Rendering, Cameras, Aimbot Low-Exp & Robot Stability ===
      await recordCapture('06-arena-lab-flat', '06-web-arena-lab-flat.png', async () => {
        await enterArena(cdp, 'lab_flat', 'wheel_leg', 3, 2200);
        return { arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3 };
      });

      console.log('[parity] Running 2-second physics stability + WASD driving test on lab_flat...');
      stage1Stability = await runStage1StabilityAndDriveCheck(cdp);
      console.log(
        `[parity] Stability check: passed=${stage1Stability.passed}, idleFPS=${stage1Stability.idleMeasuredFps}, ` +
          `visualDriveChange=${stage1Stability.visualChangedDuringDrive}, poseMoved=${stage1Stability.poseMovedMeters ?? 'n/a'}`
      );

      await recordCapture('04-arena-7v7-broadcast', '04-web-arena-7v7-broadcast.png', async () => {
        await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 2800);
        const cam = await selectCameraView(cdp, 'broadcast');
        return { arenaId: 'rmuc2027_7v7', camera: cam };
      });

      // Measure real FPS on 7V7 arena
      const fpsSample = await measureFps(cdp, 1000);
      const st7 = await getDiagState(cdp);
      renderBackendSummary = {
        activeRenderBackendId: st7?.activeRenderBackendId ?? null,
        backendBadge: st7?.renderStats?.backendBadge ?? null,
        gpuName: st7?.renderStats?.gpuName ?? null,
        reportedFps: st7?.renderStats?.fps ?? null,
        measuredFps: fpsSample.fps,
        drawCalls: st7?.renderStats?.drawCalls ?? null,
      };

      await recordCapture('05-arena-7v7-tpv', '05-web-arena-7v7-tpv-robot3.png', async () => {
        const cam = await selectCameraView(cdp, 'tpv');
        return { arenaId: 'rmuc2027_7v7', robotId: 3, camera: cam };
      });

      await recordCapture('05b-arena-7v7-fpv', '05b-web-arena-7v7-fpv.png', async () => {
        const cam = await selectCameraView(cdp, 'fpv');
        return { arenaId: 'rmuc2027_7v7', robotId: 3, camera: cam };
      });

      await recordCapture('06b-aimbot-low-exp', '06b-web-aimbot-low-exp.png', async () => {
        await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(true)');
        await sleep(650);
        await waitFrames(cdp, 5);
        return { previewAimbotCamera: true };
      });
      await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(false)').catch(() => {});
    } else {
      // === FULL MODE: Complete Stage 2/3 Parity Sweep + Browser Refresh State Restoration ===

      // 1. Main Menu
      await recordCapture('01-main-menu', '01-web-main-menu.png', async () => {
        await sleep(400);
        return { screen: 'menu' };
      });

      // 2. Create Room
      await recordCapture('02-create-room', '02-web-create-room.png', async () => {
        const clicked = await clickButtonByText(cdp, ['创建房间', 'Create Room']);
        if (!clicked.clicked) {
          await cdp.eval(`(() => {
            const d = window.__SIMMASTER_DIAG__;
            if (typeof d.openCreateRoom === 'function') d.openCreateRoom();
            else d.setScreen('solo-setup');
          })()`);
        }
        await sleep(550);
        const st = await getDiagState(cdp);
        return {
          method: clicked.clicked ? 'button' : 'diag-fallback',
          status: clicked.clicked || st?.screen === 'create' || st?.screen === 'create-room' ? 'captured' : 'fallback',
          screen: st?.screen,
        };
      });

      // 3. Join Match
      await recordCapture('03-join-match', '03-web-join-match.png', async () => {
        await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("menu")').catch(() => {});
        await sleep(250);
        const clicked = await clickButtonByText(cdp, ['加入联机', 'Join Match', '联机对战']);
        if (!clicked.clicked) {
          await cdp.eval('window.__SIMMASTER_DIAG__.setScreen("lobby")');
        }
        await sleep(550);
        const st = await getDiagState(cdp);
        return {
          method: clicked.clicked ? 'button' : 'diag.setScreen(lobby)',
          screen: st?.screen,
        };
      });

      // 4. 7V7 Broadcast (Robot #3 Infantry 200 HP)
      await recordCapture('04-arena-7v7-broadcast', '04-web-arena-7v7-broadcast.png', async () => {
        await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 2800);
        await closeAllOverlaysSafe(cdp);
        const cam = await selectCameraView(cdp, 'broadcast');
        return { arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', robotId: 3, camera: cam };
      });

      const fpsSample = await measureFps(cdp, 1000);
      const st7 = await getDiagState(cdp);
      renderBackendSummary = {
        activeRenderBackendId: st7?.activeRenderBackendId ?? null,
        backendBadge: st7?.renderStats?.backendBadge ?? null,
        gpuName: st7?.renderStats?.gpuName ?? null,
        reportedFps: st7?.renderStats?.fps ?? null,
        measuredFps: fpsSample.fps,
        drawCalls: st7?.renderStats?.drawCalls ?? null,
      };

      // 4b. 7V7 Broadcast with Robot #3 HUD
      await recordCapture('04b-arena-7v7-robot3', '04b-web-arena-7v7-robot3.png', async () => {
        await sleep(250);
        return { arenaId: 'rmuc2027_7v7', robotId: 3, view: 'broadcast-hud' };
      });

      // 5. 7V7 TPV Robot #3
      await recordCapture('05-arena-7v7-tpv', '05-web-arena-7v7-tpv-robot3.png', async () => {
        const cam = await selectCameraView(cdp, 'tpv');
        return { arenaId: 'rmuc2027_7v7', robotId: 3, camera: cam };
      });

      // 5b. 7V7 FPV
      await recordCapture('05b-arena-7v7-fpv', '05b-web-arena-7v7-fpv.png', async () => {
        const cam = await selectCameraView(cdp, 'fpv');
        return { arenaId: 'rmuc2027_7v7', robotId: 3, camera: cam };
      });

      // 6b. Aimbot Low-Exp Preview
      await recordCapture('06b-aimbot-low-exp', '06b-web-aimbot-low-exp.png', async () => {
        await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(true)');
        await sleep(600);
        await waitFrames(cdp, 4);
        return { previewAimbotCamera: true };
      });
      await cdp.eval('window.__SIMMASTER_DIAG__.toggleAimbotPreview(false)').catch(() => {});

      // 6. Lab Flat + Stability Check
      await recordCapture('06-arena-lab-flat', '06-web-arena-lab-flat.png', async () => {
        await enterArena(cdp, 'lab_flat', 'wheel_leg', 3, 2200);
        return { arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3 };
      });
      stage1Stability = await runStage1StabilityAndDriveCheck(cdp);

      // Return to 7V7 Broadcast for all native-matched overlays/modals
      await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 2400);
      await selectCameraView(cdp, 'broadcast');

      // 7. ESC Pause Rail
      await closeAllOverlaysSafe(cdp);
      await recordCapture('07-esc-pause', '07-web-esc-pause.png', async () => {
        const usedDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.openPauseRail === 'function') { d.openPauseRail(false); return true; }
          if (typeof d?.openOverlay === 'function') { d.openOverlay('settings'); return true; }
          return false;
        })()`).catch(() => false);
        if (!usedDiag) {
          await cdp.pressKey('Escape', 60);
        }
        await sleep(450);
        const st = await getDiagState(cdp);
        const opened = Boolean(st?.openOverlays?.pause || st?.openOverlays?.settings || usedDiag);
        return { method: usedDiag ? 'diag.openOverlay(settings)' : 'Escape-key', status: opened ? 'captured' : 'fallback' };
      });

      // 8. Settings Tabs 0-2 (Graphics, Audio/Controls, System)
      const settingsTabs = [
        { id: '08-settings-tab0-graphics', file: '08-web-settings-tab0-graphics.png', tabIdx: 0, labels: ['画质', '画面', 'Graphics'] },
        { id: '08b-settings-tab1-audio', file: '08b-web-settings-tab1-audio.png', tabIdx: 1, labels: ['音频', '操控', 'Audio', 'Controls', '键位'] },
        { id: '08c-settings-tab2-system', file: '08c-web-settings-tab2-system.png', tabIdx: 2, labels: ['系统', 'System'] },
      ];

      // Expand settings panel if currently on compact pause rail (only click expand btn if detail pane isn't mounted yet)
      await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay?.("settings")').catch(() => {});
      await sleep(200);
      await cdp.eval(`(() => {
        if (!document.querySelector('[data-settings-detail-pane]')) {
          const btn = document.querySelector('[data-settings-expand-btn]');
          if (btn) btn.click();
        }
      })()`).catch(() => {});
      await sleep(300);

      for (const tab of settingsTabs) {
        await recordCapture(tab.id, tab.file, async () => {
          const viaDiag = await cdp.eval(`((idx) => {
            const d = window.__SIMMASTER_DIAG__;
            if (typeof d?.openSettingsTab === 'function') { d.openSettingsTab(idx); return true; }
            return false;
          })(${tab.tabIdx})`).catch(() => false);
          let clickRes = null;
          if (!viaDiag) {
            // Ensure detail pane is expanded, then click tab strictly inside [data-settings-detail-pane]
            // (so "系统" never accidentally clicks the left rail's "系统设置 ▾" collapse button!)
            await cdp.eval(`(() => {
              if (!document.querySelector('[data-settings-detail-pane]')) {
                const btn = document.querySelector('[data-settings-expand-btn]');
                if (btn) btn.click();
              }
            })()`).catch(() => {});
            await sleep(120);
            clickRes = await clickButtonByText(cdp, tab.labels, '[data-settings-detail-pane]');
            if (!clickRes.clicked) clickRes = await clickButtonByText(cdp, tab.labels, '[role="dialog"]');
          }
          await sleep(350);
          await waitFrames(cdp, 3);
          const detailVisible = await cdp.eval('Boolean(document.querySelector("[data-settings-detail-pane]"))').catch(() => false);
          return {
            tabIdx: tab.tabIdx,
            method: viaDiag ? 'diag.openSettingsTab' : clickRes?.clicked ? `click:${clickRes.matched}` : 'fallback',
            detailVisible,
            status: (viaDiag || clickRes?.clicked) && detailVisible ? 'captured' : 'fallback',
          };
        });
      }
      await closeAllOverlaysSafe(cdp);

      // 9. P-Key Player Settings
      await closeAllOverlaysSafe(cdp);
      await recordCapture('09-player-settings', '09-web-player-settings.png', async () => {
        const viaDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.openOverlay === 'function' && d?.getState?.()?.openOverlays && 'playerSettings' in d.getState().openOverlays) {
            d.openOverlay('playerSettings');
            return true;
          }
          return false;
        })()`).catch(() => false);
        let clicked = { clicked: false };
        if (!viaDiag) {
          await cdp.pressKey('KeyP', 60);
          await sleep(250);
          const hasPanel = await cdp.eval('Boolean(document.body?.innerText?.includes("P键关闭面板") || document.body?.innerText?.includes("性能设置"))').catch(() => false);
          if (!hasPanel) {
            clicked = await clickButtonByText(cdp, ['选手设置', 'Player Settings']);
          }
        }
        await sleep(350);
        await waitFrames(cdp, 3);
        const visible = await cdp.eval('Boolean(document.body?.innerText?.includes("性能设置") || document.body?.innerText?.includes("选手设置") && document.querySelector("[role=dialog]"))').catch(() => false);
        return {
          method: viaDiag ? 'diag.openOverlay(playerSettings)' : clicked.clicked ? 'button' : 'KeyP',
          status: viaDiag || clicked.clicked || visible ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 11. Robot Popover (click top-right "战车与操控" pill cleanly with all overlays closed)
      await closeAllOverlaysSafe(cdp);
      await recordCapture('11-popover-robot', '11-web-popover-robot.png', async () => {
        const viaDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.openPopover === 'function') { d.openPopover('robot'); return true; }
          return false;
        })()`).catch(() => false);
        let clicked = viaDiag ? { clicked: true } : await clickButtonByText(cdp, ['战车与操控', 'Robot'], '[data-global-top-chrome]');
        if (!clicked.clicked) clicked = await clickButtonByText(cdp, ['战车与操控', '战车', 'Robot']);
        await sleep(350);
        await waitFrames(cdp, 3);
        const st = await getDiagState(cdp);
        const popoverVisible = await cdp.eval('Boolean(document.querySelector("[data-global-top-chrome]")?.children.length > 1)').catch(() => false);
        return {
          method: viaDiag ? 'diag.openPopover(robot)' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          popoverVisible,
          status: (viaDiag || clicked.clicked) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 12. Graphics Popover (click top-right "画质 XX FPS" pill strictly inside GlobalTopChromeView while settings is closed!)
      await closeAllOverlaysSafe(cdp);
      await recordCapture('12-popover-graphics', '12-web-popover-graphics.png', async () => {
        const viaDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.openPopover === 'function') { d.openPopover('graphics'); return true; }
          return false;
        })()`).catch(() => false);
        let clicked = viaDiag ? { clicked: true } : await clickButtonByText(cdp, ['画质', 'Graphics'], '[data-global-top-chrome]');
        if (!clicked.clicked) clicked = await clickButtonByText(cdp, ['快捷画质', '画质', 'Graphics']);
        await sleep(350);
        await waitFrames(cdp, 3);
        const st = await getDiagState(cdp);
        const popoverVisible = await cdp.eval(`(() => {
          const chrome = document.querySelector('[data-global-top-chrome]');
          if (!chrome) return false;
          const txt = chrome.innerText || '';
          return chrome.children.length > 1 && (txt.includes('渲染后端') || txt.includes('画质预设') || txt.includes('海康') || txt.includes('曝光'));
        })()`).catch(() => false);
        return {
          method: viaDiag ? 'diag.openPopover(graphics)' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          popoverVisible,
          status: (viaDiag || popoverVisible) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 13. Console Props Tab (click "场地道具" inside HudConsole while settings is closed!)
      await closeAllOverlaysSafe(cdp);
      await recordCapture('13-console-props', '13-web-console-props.png', async () => {
        const viaDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.openConsoleTab === 'function') { d.openConsoleTab('props'); return true; }
          return false;
        })()`).catch(() => false);
        const clicked = viaDiag ? { clicked: true } : await ensureHudConsoleTab(cdp, '场地道具');
        await sleep(350);
        await waitFrames(cdp, 3);
        const st = await getDiagState(cdp);
        const propsVisible = await cdp.eval(`(() => {
          const txt = document.querySelector('[data-hud-console]')?.innerText || '';
          return txt.includes('前哨站') && txt.includes('能量机关') && txt.includes('科技核心');
        })()`).catch(() => false);
        return {
          method: viaDiag ? 'diag.openConsoleTab(props)' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          propsVisible,
          status: (viaDiag || propsVisible) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      // Switch HudConsole back to default "裁判操作" tab so subsequent HUD shots & Settlement match native
      await ensureHudConsoleTab(cdp, '裁判操作');
      await closeAllOverlaysSafe(cdp);

      // 14. O-Key Supply Modal (dispatch real KeyO while settings is closed and canvas focused -> real 17mm 9-button modal!)
      await closeAllOverlaysSafe(cdp);
      await recordCapture('14-supply-ammo', '14-web-supply-ammo.png', async () => {
        const viaDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.openSupplyModal === 'function') { d.openSupplyModal('ammo'); return true; }
          return false;
        })()`).catch(() => false);
        if (!viaDiag) {
          await cdp.eval(`(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            const c = document.querySelector('canvas');
            if (c && typeof c.focus === 'function') {
              c.tabIndex = -1;
              c.focus();
            }
          })()`).catch(() => {});
          await sleep(100);
          await cdp.pressKey('KeyO', 70);
        }
        await sleep(400);
        await waitFrames(cdp, 4);
        const st = await getDiagState(cdp);
        const opened = await cdp.eval(`(() => {
          if (document.querySelector('[data-hud-modal="supply-ammo"]')) return true;
          const txt = document.body?.innerText || '';
          return txt.includes('补给兑换') && (txt.includes('17 mm') || txt.includes('42 mm'));
        })()`).catch(() => false);
        return {
          method: viaDiag ? 'diag.openSupplyModal(ammo)' : 'KeyO',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          opened,
          status: opened && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 16. Oscilloscope (close settings FIRST, then open oscilloscope cleanly over live 7V7 arena!)
      await closeAllOverlaysSafe(cdp);
      await recordCapture('16-oscilloscope', '16-web-oscilloscope.png', async () => {
        await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("oscilloscope")');
        await sleep(550);
        await waitFrames(cdp, 4);
        const st = await getDiagState(cdp);
        return {
          overlay: 'oscilloscope',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          status: Boolean(st?.openOverlays?.oscilloscope) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 17. VT13 Remote Overlay (close settings FIRST, then open vt13 cleanly over live 7V7 arena!)
      await closeAllOverlaysSafe(cdp);
      await recordCapture('17-vt13', '17-web-vt13.png', async () => {
        await cdp.eval('window.__SIMMASTER_DIAG__.openOverlay("vt13")');
        await sleep(450);
        await waitFrames(cdp, 4);
        const st = await getDiagState(cdp);
        return {
          overlay: 'vt13',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          status: Boolean(st?.openOverlays?.vt13) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 15. Settlement Overlay (close settings FIRST, then click "立即判罚" (defaults to 判红胜 -> 红方胜利 burst!) or "触发结算")
      await closeAllOverlaysSafe(cdp);
      await ensureHudConsoleTab(cdp, '裁判操作');
      await sleep(150);
      await recordCapture('15-settlement', '15-web-settlement.png', async () => {
        const viaDiag = await cdp.eval(`(() => {
          const d = window.__SIMMASTER_DIAG__;
          if (typeof d?.showSettlement === 'function') { d.showSettlement('red'); return true; }
          if (typeof d?.triggerSettlement === 'function') { d.triggerSettlement('red'); return true; }
          return false;
        })()`).catch(() => false);
        let clicked = { clicked: false };
        if (!viaDiag) {
          // Click "判定胜负" -> "判红胜" (native JudgeResultMenu), or fallback to "立即判罚" / "触发结算"
          const verdictBtn = await clickButtonByText(cdp, ['判定胜负'], '[data-hud-console]');
          if (verdictBtn.clicked) {
            await sleep(200);
            clicked = await clickButtonByText(cdp, ['判红胜'], '[data-hud-console]');
          }
          if (!clicked.clicked) {
            clicked = await clickButtonByText(cdp, ['立即判罚', '触发结算', '结束比赛', 'Settlement'], '[data-hud-console]');
          }
          if (!clicked.clicked) {
            clicked = await clickButtonByText(cdp, ['判红胜', '立即判罚', '触发结算', '结束比赛', 'Settlement']);
          }
        }
        await sleep(900);
        await waitFrames(cdp, 4);
        const st = await getDiagState(cdp);
        const visible = await cdp.eval(`(() => {
          if (document.querySelector('[data-settlement-overlay]')) return true;
          const txt = document.body?.innerText || '';
          return txt.includes('红方胜利') || txt.includes('蓝方胜利') || txt.includes('平局') || txt.includes('主裁判终止比赛');
        })()`).catch(() => false);
        return {
          method: viaDiag ? 'diag.showSettlement' : clicked.clicked ? `click:${clicked.matched}` : 'not-found',
          settingsOpen: Boolean(st?.openOverlays?.settings),
          visible,
          status: (viaDiag || visible) && !st?.openOverlays?.settings ? 'captured' : 'fallback',
        };
      });
      await closeAllOverlaysSafe(cdp);

      // 18. Browser Refresh State Restoration Verification
      console.log('[parity] Verifying Browser Refresh State Restoration (reload directly inside Arena)...');
      await enterArena(cdp, 'rmuc2027_7v7', 'wheel_leg', 3, 1800);
      refreshRestoration = await runRefreshStateRestorationTest(cdp, opts.outDir);
      console.log(
        `[parity] Refresh Restoration: passed=${refreshRestoration.passed}, ` +
          `arenaRestored=${refreshRestoration.arenaRestored}, splashSkipped=${refreshRestoration.splashSkipped}` +
          (refreshRestoration.reasons.length ? ` (${refreshRestoration.reasons.join('; ')})` : '')
      );
    }
  } finally {
    cdp?.close();
    await killProcessTree(chrome);
    staticSrv.server.close();
    if (!opts.keepProfile) {
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Merge any server-side 404/500 errors not already captured by CDP Network
  for (const se of staticSrv.serverErrors) {
    const fullUrl = `${staticSrv.baseUrl}${se.url}`;
    if (!failedRequests.some((f) => f.url === fullUrl && f.status === se.status)) {
      failedRequests.push({ url: fullUrl, status: se.status, source: se.source });
    }
  }

  // Run Pillow side-by-side stitcher
  let stitchResult = null;
  if (opts.stitch) {
    console.log('[parity] Stitching Native-vs-Web side-by-side sheets...');
    stitchResult = await runStitcher(opts.nativeDir, opts.outDir);
  }

  const blankFailures = stitchResult?.summary?.totals?.blank_failures ?? 0;
  const fallbackCount = captures.filter((c) => c.status === 'fallback').length;
  const captureErrors = captures.filter((c) => !c.ok).length;

  const corePassed =
    pageErrors.length === 0 &&
    failedRequests.length === 0 &&
    captureErrors === 0 &&
    blankFailures === 0 &&
    (stage1Stability ? stage1Stability.passed : true);

  const strictPassed =
    corePassed &&
    consoleErrors.length === 0 &&
    fallbackCount === 0 &&
    (refreshRestoration ? refreshRestoration.passed : true);

  const report = {
    timestamp: new Date().toISOString(),
    mode: opts.mode,
    distDir: opts.distDir,
    outDir: opts.outDir,
    nativeDir: opts.nativeDir,
    chromeExecutable: chromePath,
    viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
    renderBackend: renderBackendSummary,
    captures,
    stage1Stability,
    refreshRestoration,
    counts: {
      capturesTotal: captures.length,
      captureErrors,
      fallbackViews: fallbackCount,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      failedRequests: failedRequests.length,
      ignoredExternalNetworkEvents: ignoredExternalNetworkEvents.length,
      blankCanvasFailures: blankFailures,
    },
    consoleErrors,
    pageErrors,
    failedRequests,
    ignoredExternalNetworkEvents,
    stitch: stitchResult
      ? {
          ok: stitchResult.ok,
          sheetsDir: stitchResult.sheetsDir,
          totals: stitchResult.summary?.totals ?? null,
          contactSheets: stitchResult.summary?.contact_sheets ?? [],
        }
      : null,
    passed: opts.strict ? strictPassed : corePassed,
    strictPassed,
  };

  const reportPath = path.join(opts.outDir, 'report.json');
  await fsp.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n=== SimMaster-Web Visual Parity Audit Summary ===');
  console.log(`  Mode:             ${opts.mode}`);
  console.log(`  Backend / GPU:    ${renderBackendSummary?.backendBadge ?? 'n/a'} / ${renderBackendSummary?.gpuName ?? 'n/a'}`);
  console.log(`  Measured FPS:     ${renderBackendSummary?.measuredFps ?? 'n/a'} fps`);
  console.log(`  Captures:         ${captures.length} total (${captureErrors} errors, ${fallbackCount} fallbacks)`);
  console.log(`  Console/Page Err: ${consoleErrors.length} console.error, ${pageErrors.length} pageerror`);
  console.log(`  Failed HTTP >=400:${failedRequests.length}`);
  if (stage1Stability) {
    console.log(`  Stability (2s):   ${stage1Stability.passed ? 'PASS' : 'FAIL'} (idle ${stage1Stability.idleMeasuredFps} fps)`);
  }
  if (refreshRestoration) {
    console.log(
      `  Refresh Restore:  ${refreshRestoration.passed ? 'PASS' : 'FAIL'} ` +
        `(arenaRestored=${refreshRestoration.arenaRestored}, splashSkipped=${refreshRestoration.splashSkipped})`
    );
  }
  if (stitchResult?.summary?.totals) {
    const t = stitchResult.summary.totals;
    console.log(`  Stitched Sheets:  ${t.pairs} pairs, ${t.contact_sheets} 2x2 sheets -> ${stitchResult.sheetsDir}`);
  }
  console.log(`  Report:           ${reportPath}`);

  if (!report.passed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[parity] FATAL:', err);
  process.exit(1);
});
