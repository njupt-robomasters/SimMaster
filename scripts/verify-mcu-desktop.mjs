#!/usr/bin/env node
/**
 * Drive a packaged SimMaster over Chromium's loopback debugger. No state
 * injection, custom URLs, fake transports or host mouse/keyboard events.
 *
 * node scripts/verify-mcu-desktop.mjs --package path/to/SimMaster.app
 *   [--profile name] [--backend renode|qemu] [--seconds 10] [--language zh-CN|en-US] [--both-firmware]
 *   [--steady-seconds 60] [--renderer three-webgpu|render-shm] [--live-fire]
 */
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lab, launch, verifyMcuSelection } from './mcu-lab.mjs';
import { captureScene, checkControlWidths, exportScopeCsv, verifyFire } from './mcu-desktop-captures.mjs';
import { measureDesktop, observeNativeRender, verifyNativeRender } from './mcu-desktop-bench.mjs';

const { values, out: work, desk: pkg, scenarios, backends, installed } = lab('verify-mcu-desktop', {
  package: { type: 'string', default: 'latest' }, seconds: { type: 'string', default: '10' },
  language: { type: 'string' }, 'both-firmware': { type: 'boolean' }, 'live-fire': { type: 'boolean' },
  'steady-seconds': { type: 'string' }, renderer: { type: 'string', default: 'three-webgpu' },
}, { installedOnly: true });
const seconds = Number(values.seconds);
const steadySeconds = Number(values['steady-seconds'] ?? 0);
if (!Number.isInteger(steadySeconds) || steadySeconds < 0 || steadySeconds > 600) throw new Error('Invalid steady seconds');
if (!['three-webgpu', 'render-shm'].includes(values.renderer)) throw new Error('Invalid renderer');
if (values.language && !['zh-CN', 'en-US'].includes(values.language)) throw new Error('Expected --language zh-CN or en-US.');
if (!(seconds >= 5 && seconds <= 120)) throw new Error('--seconds must be in [5, 120].');
if (values.board || values['firmware-dir']) throw new Error('The desktop verification uses complete packaged robot defaults.');
await fs.access(pkg.executable);
const profiles = scenarios.map(s => s.profile);
const report = { app: pkg.executable, profiles, backends, installed, seconds, starts: [], cases: [], captures: [], errors: [] };
const start = Date.now();
let output = '', exit, socket, requestId = 0;
let status, pose, frames = 0, shots = 0, radio, firstStart;
let requestAt, requested, firstPoseAt;
const arrivalTimes = [];
const native = {};
const pending = new Map();
const scopeYaw = new Map();
const env = { ...process.env, HOME: work, XDG_CONFIG_HOME: work, TMPDIR: work, TEMP: work, TMP: work };
for (const key of ['SIMMASTER_MEM_PORT', 'SIMMASTER_CONFIG_DIR', 'SIMMASTER_MUJOCO_LIB', 'DOTNET_ROOT']) delete env[key];
const app = launch(pkg.executable, [
  '--headless=new', '--windowed', '--no-activate', '--mute-audio', '--engine-port', '0',
  ...(steadySeconds ? ['--headless-fps=60'] : []),
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  '--config-dir', path.join(work, 'config'), '--cache-dir', path.join(work, 'cache'),
  '--log-dir', path.join(work, 'logs'),
], {
  env, cwd: work, log: path.join(work, 'console.log'), onText(text) { output = text; },
  timeout: 90000 + profiles.length * backends.length * (60000 + seconds * 12000 + steadySeconds * 1000),
});
app.done.then(() => { exit = 0; }, err => { exit = err.message; });
async function stop() {
  if (process.platform === 'win32') {
    if (socket?.readyState === WebSocket.OPEN) await call('Page.close').catch(() => {});
  } else if (exit === undefined) app.child.kill('SIGTERM');
  socket?.close();
  await app.stop();
}
async function waitFor(label, check, timeout = 18000, pollMs = 100) {
  const deadline = Date.now() + timeout;
  do {
    if (exit !== undefined) throw new Error('Desktop exited while waiting for ' + label + ': ' + exit);
    const result = await check();
    if (result) return result;
    await delay(pollMs);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('CDP timed out: ' + method));
    }, 10000);
    pending.set(id, msg => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(method + ': ' + msg.error.message));
      else resolve(msg.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(fn, ...args) {
  const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
  const res = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  return res.result.value;
}
function observe(event) {
  const msg = JSON.parse(event.data);
  if (msg.id) {
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
    return;
  }
  const { method, params } = msg;
  if (method === 'Runtime.exceptionThrown') {
    report.errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
  }
  if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
    report.errors.push(params.args.map(arg => arg.value ?? arg.description).join(' '));
  }
  if (values.renderer === 'render-shm') {
    if (method === 'Network.webSocketClosed') observeNativeRender(native, null, params.requestId);
    else if ((method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') &&
             params.response.opcode === 1) observeNativeRender(native, params.response.payloadData, params.requestId);
  }
  if (method === 'Network.webSocketFrameSent' && params.response.opcode === 1 &&
      params.response.payloadData.includes('"mcu.')) {
    const { type, payload } = JSON.parse(params.response.payloadData);
    if (type === 'mcu.vt13') radio = payload;
    if (type === 'mcu.startHil') {
      firstStart ??= payload;
      requested = payload;
      requestAt = performance.now();
      firstPoseAt = undefined;
    }
  }
  if (method !== 'Network.webSocketFrameReceived' || params.response.opcode !== 1) return;
  const raw = params.response.payloadData;
  if (!raw.includes('"mcu.hil')) return;
  const { type, payload } = JSON.parse(raw);
  if (type === 'mcu.hilStatus') {
    status = payload;
    if (!status.running) { pose = null; frames = 0; scopeYaw.clear(); }
  } else if (type === 'mcu.hilPose') {
    if (!pose || pose.backend !== payload.backend || payload.mcuTimeUs < pose.mcuTimeUs) {
      scopeYaw.clear();
      frames = 0;
    }
    pose = payload;
    shots += pose.shots?.length ?? 0;
    if (steadySeconds) {
      arrivalTimes.push(performance.now());
      // A final pose from the old backend may still be on the socket.
      if (payload.running && payload.mcuTimeUs > 0 && requested?.backend === payload.backend &&
          requested.profileId === payload.profileId && requested.robotId === payload.robotId) {
        firstPoseAt ??= arrivalTimes.at(-1);
      }
    }
    for (const sample of pose.scopeSamples ?? []) scopeYaw.set(sample.mcuTimeUs, sample.gimbalYawRad);
    frames++;
  }
}
async function connect() {
  const target = await waitFor('packaged renderer', async () => {
    const port = output.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (!port) return;
    const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(3000) });
    return (await response.json()).find(item => item.type === 'page' && item.url.includes('index.html'));
  });
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open');
  socket.addEventListener('message', observe);
  for (const domain of ['Page', 'Runtime', 'Network']) await call(domain + '.enable');
  report.rendererMs = Date.now() - start;
}
const exists = selector => evaluate(sel => !!document.querySelector(sel), selector);
async function targetPoint(selector, pattern = '') {
  return waitFor(selector + ' ' + pattern, () => evaluate((sel, text) => {
    const matches = new RegExp(text, 'i');
    for (const el of document.querySelectorAll(sel)) {
      if (!matches.test((el.innerText ?? el.textContent ?? '').trim()) || el.disabled || el.ariaDisabled === 'true') continue;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (r.width && r.height && el.contains(document.elementFromPoint(x, y))) return { x, y };
    }
  }, selector, pattern));
}
async function point(selector, text = '', hover = false) {
  const coords = await targetPoint(selector, text);
  const send = (type, opts = {}) => call('Input.dispatchMouseEvent', { type, ...coords, ...opts });
  await send('mouseMoved');
  if (hover) return;
  await send('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
  await send('mouseReleased', { button: 'left', clickCount: 1 });
}
const screenshot = (name, check) => captureScene({ call, evaluate, work, report }, name, check);

const panel = '[data-quick-sim-popover]';
const profileSelect = panel + ' select[data-quick-sim-profile]';
const backendTabs = '[data-mcu-backends] [role=tab]';
const toolbar = '[data-top-chrome-capsule] > button:first-child';
async function openPanel() {
  if (!await exists(panel)) await point(toolbar);
  await waitFor('vehicle controls', () => exists(profileSelect));
}
async function enterArena() {
  await waitFor('Start Match menu', () => exists('[data-app-version]'));
  await waitFor('rendered menu', () => exists('[data-arena-visual-ready=true]'));
  if (values.language) {
    await point('nav[aria-label="Main Menu"] button', '^(Settings|系统设置)');
    await point('[data-system-tab-panel="general"] [role=tab]', values.language === 'zh-CN' ? '^简体中文$' : '^English$');
    await waitFor('selected locale', () => evaluate(lang => document.documentElement.lang === lang, values.language));
    await point('[data-system-preferences-page] [data-page-breadcrumb-bar] button');
    await waitFor('return to menu', async () => !await exists('[data-system-preferences-page]'));
  }
  await screenshot('menu');
  await point('button', '^(Start Match|开始比赛)');
  await waitFor('offline setup', () => exists('[data-start-match-minimap-preview]'));
  await point('button', '^(Start Match|开始进入)$');
  await waitFor('spectator HUD', () => exists('[data-arena-hud-root]'));
  await waitFor('arena', () => exists('[data-arena-visual-ready=true]'));
  if (steadySeconds || values.renderer === 'render-shm') {
    await point('[data-top-chrome-fps]');
    const menu = '[data-quick-graphics-popover]';
    await point(menu + ' button', '^60$');
    if (values.renderer === 'render-shm') {
      // High + hardware RT maps to the native renderer's balanced preset.
      await point(menu + ' button', '^(高|High)$');
      await point(menu + ' [role=tab]', '^(硬件光追|Hardware)');
    }
    else await point(menu + ' [role=tab]', '^WebGPU');
    await waitFor('requested renderer ' + values.renderer, () => evaluate(expected =>
      window.__SIMMASTER_DIAG__.getState().renderStats?.backendId === expected, values.renderer), 90000);
    await screenshot('quality');
    await point('[data-top-chrome-fps]');
  }
}

async function select(selector, value) {
  await waitFor(selector, () => exists(selector));
  // Native OS drop-downs are excluded from headless CDP. Dispatch the
  // change event after selecting an enabled option in the renderer.
  await evaluate((sel, v) => {
    const control = document.querySelector(sel);
    if (control.value === v) return;
    if (control.disabled || !Array.from(control.options).some(o => o.value === v && !o.disabled)) {
      throw new Error('This option is unavailable: ' + v);
    }
    control.value = v;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
  await waitFor(value + ' selection', () => evaluate((sel, v) =>
    document.querySelector(sel)?.value === v, selector, value));
}

async function enterSeat(robotId) {
  if (!await exists('[data-login-logout-btn]')) {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, code: 'KeyP', key: 'p', windowsVirtualKeyCode: 80 });
    }
  }
  await waitFor('login form', () => exists('[data-login-seat-select]'));
  await delay(280);
  await select('[data-login-seat-select]', String(robotId));
  await delay(180);
  const selected = await evaluate(() => document.querySelector('[data-login-seat-select]').value);
  if (selected !== String(robotId)) throw new Error('Seat selection changed to ' + selected);
  await point('[data-login-logout-btn]', '^登录$');
  await waitFor('player login', async () => !await exists('[data-login-logout-btn]') && await exists('[data-my-robot-panel]'));
  await openPanel();
}

const closePanel = () => point(panel + ' button[data-quick-sim-close]');
const vt = control => '[data-vt13-control="' + control + '"]';
const waitUs = time => waitFor('simulated time ' + time, () => {
  if (status?.error || pose?.error) throw new Error(status?.error || pose?.error);
  return pose?.mcuTimeUs >= time;
}, 20000 + seconds * 12000, 12);
async function holdRadio(control, milliseconds, active, offset = 0, dy = 0) {
  const origin = await targetPoint(vt(control));
  const width = await evaluate(selector => document.querySelector(selector).getBoundingClientRect().width, vt(control));
  const position = { x: origin.x + width * offset, y: origin.y + width * dy };
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...origin, button: 'left', buttons: 1, clickCount: 1 });
  try {
    if (offset || dy) await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...position, buttons: 1 });
    await waitFor(control + ' input', () => radio && active(radio), 3000, 12);
    await waitUs(pose.mcuTimeUs + milliseconds * 1000);
  } finally {
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...position, button: 'left', clickCount: 1 });
  }
  await waitFor(control + ' release', () => !active(radio), 3000, 12);
}
async function driveRadio(name, motorCount, expected) {
  await closePanel();
  if (await exists('[data-vt13-collapsed-tab]')) await point('[data-vt13-collapsed-tab]');
  await point(vt('mode_C'));
  await waitFor('VT13 C', () => radio?.mode === 0);
  await waitUs(1800000);
  await point(vt('mode_N'));
  await waitFor('VT13 N', () => radio?.mode === 1);
  await waitUs(Math.max(2200000, pose.mcuTimeUs + 200000));
  const before = pose.position.z;
  await holdRadio('btn_Pause', 140, input => input.pause);
  await waitUs(Math.max(4400000, pose.mcuTimeUs + 1800000));
  const after = pose.position.z;
  const initialYaw = pose.gimbalYawRad;
  await holdRadio('stick_left', 400, input => input.leftX > .1, .1);
  await waitUs(pose.mcuTimeUs + 300000);
  const delta = pose.gimbalYawRad - initialYaw;
  const yawChange = Math.atan2(Math.sin(delta), Math.cos(delta));
  await screenshot(name + '-vt13');
  await point('[data-vt13-collapse-btn]');
  await point('button[data-hint-chip="camera-2"]');
  await waitFor('third-person camera', () => exists('[data-hint-chip="camera-2"][aria-pressed=true]'));
  await waitUs(Math.round(seconds * 1e6));
  await delay(400);
  await screenshot(name + '-vehicle');
  let steady;
  if (steadySeconds) {
    if (firstPoseAt === undefined) throw new Error('Missing first running MCU pose for ' + name);
    const warmupMs = performance.now() - firstPoseAt;
    const startMs = firstPoseAt - requestAt;
    arrivalTimes.length = 0;
    steady = { startMs, warmupMs, ...await measureDesktop({
      pid: app.child.pid, seconds: steadySeconds, call, evaluate, expectedRenderer: values.renderer, motorCount,
      read: () => ({ pose, frames, arrivalTimes }),
    }) };
    if (values.renderer === 'render-shm') steady.native = verifyNativeRender(native);
    await fs.writeFile(path.join(work, name + '-steady.json'), JSON.stringify(steady, null, 2) + '\n');
    console.log('[steady]', name, steady.rtf, steady.loadPct, steady.fps, steady.processes);
    await screenshot(name + '-steady');
  }
  const fire = values['live-fire'] ? await verifyFire(name, expected, {
    call, point, targetPoint, waitFor, evaluate, screenshot, vt, waitUs, holdRadio,
    read: () => ({ pose, radio, shots }),
  }) : undefined;
  await openPanel();
  return { before, after, yawChange, steady, fire };
}

async function verifyScope(name) {
  await point('[data-quick-sim-oscilloscope-btn]');
  await waitFor('scope sampling', () => exists('[data-scope-status="sampling"]'));
  if (await exists(panel)) await closePanel();
  await select('[data-scope-select="category"]', 'motor');
  await select('[data-scope-select="packet"]', 'gimbal_motors');
  const channel = '[data-scope-add-field="gimbal_yaw_rad"]';
  if (!await exists(channel + '[data-scope-field-added=true]')) await point(channel);
  await waitFor('yaw channel', () => exists(channel + '[data-scope-field-added=true]'));
  await point('[data-scope-clear-samples]');
  await waitUs(pose.mcuTimeUs + 1200000);
  await screenshot(name + '-scope');
  return exportScopeCsv({ evaluate, point, work, scopeYaw }, name);
}

// Import via the visible path input. Use the shipped backup image and the
// isolated desktop storage so the test never touches a player's overrides.
async function verifyFirmware(name, profile, boardId) {
  const card = '[data-mcu-board-card="' + boardId + '"] ';
  const input = card + '[data-mcu-firmware-input]';
  const board = () => pose?.boards?.find(b => b.boardId === boardId);
  const factory = board().firmwarePath;
  const backup = path.join(pkg.runtime, 'firmware', 'original', profile, path.basename(factory));
  const slot = path.join(work, 'config', 'user_data', 'robots', profile, 'boards', boardId, 'firmware.elf');
  const read = sel => evaluate(s => document.querySelector(s)?.value, sel);
  const check = async (expected, custom) => {
    const b = board();
    if (!b?.running || !!b.userFirmware !== custom || path.relative(expected, b.firmwarePath)) return false;
    const source = await evaluate(s => document.querySelector(s)?.dataset.mcuFirmwareSource, card.trim());
    return source === (custom ? 'user' : 'factory');
  };
  await fs.access(backup);
  await point(card + '[data-mcu-flash-btn]');
  await waitFor('factory path', async () => await read(input) === factory);
  await point(input);
  await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', commands: ['selectAll'] });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' });
  await call('Input.insertText', { text: backup });
  await waitFor('entered backup path', async () => await read(input) === backup);
  await point(card + '[data-mcu-submit-flash-btn]');
  await waitFor('imported image', async () => await check(slot, true) && !await exists(input), 40000);
  if (!(await fs.readFile(backup)).equals(await fs.readFile(slot))) throw new Error('Imported ELF differs');
  await point(card + '[data-mcu-flash-btn]');
  await waitFor('custom path', async () => !path.relative(slot, await read(input) || '.'));
  await screenshot(name + '-' + boardId + '-imported');
  await point(card + '[data-mcu-restore-btn]');
  await point(card + '[data-mcu-restore-btn][data-confirming=true]');
  await waitFor('restored path', async () => await check(factory, false) && await read(input) === factory);
  await screenshot(name + '-' + boardId + '-restored');
  await point(card + '[data-mcu-cancel-flash-btn]');
  return { boardId, factory, backup, slot, restored: true };
}

async function waitRunning(profile, robotId, backend) {
  const name = profile + '-' + (backend ?? 'initial');
  await waitFor(name + ' running', async () => {
    const fault = await evaluate(() =>
      document.querySelector('[data-mcu-error-banner], [data-mcu-board-fault]')?.innerText);
    if (fault) throw new Error(name + ': ' + fault);
    const running = data => data?.running && data.profileId === profile && data.robotId === robotId &&
      (!backend || data.backend === backend);
    return running(status) && running(pose) && frames > 2;
  }, 40000);
}

async function runCase(profile, backend, expectedBoards, robotId, motorCount, expected) {
  const name = profile + '-' + backend;
  const selection = await evaluate(sel =>
    document.querySelector(sel + '[aria-selected=true]')?.innerText.trim(), backendTabs);
  if (selection && !selection.toLowerCase().startsWith(backend)) {
    await point(backendTabs, '^' + backend, true);
    await delay(180);
    await screenshot(name + '-hover');
    await point(backendTabs, '^' + backend);
    await waitRunning(profile, robotId, backend);
  }
  if (pose.backend !== backend || status.backend !== backend) throw new Error(name + ': engine backend mismatch');
  const vt13 = await driveRadio(name, motorCount, expected);
  const ui = await evaluate(sel => ({
    selected: document.querySelector(sel + '[aria-selected=true]')?.innerText,
    rate: document.querySelector('[data-mcu-header-rate]')?.innerText,
    load: document.querySelector('[data-mcu-header-load]')?.innerText,
    cpu: document.querySelector('[data-mcu-header-cpu]')?.innerText,
    language: document.documentElement.lang,
    boards: Array.from(document.querySelectorAll('[data-mcu-board-card]'), el => ({
      id: el.dataset.mcuBoardCard, state: el.dataset.mcuBoardState,
      status: el.querySelector('[data-mcu-board-status]')?.innerText,
    })),
    debugSwitches: document.querySelectorAll('[data-mcu-board-gdb]').length,
  }), backendTabs);
  const { x, y } = pose.orientation;
  const tilt = Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (x * x + y * y)))) * 180 / Math.PI;
  const result = { profile, robotId, backend, frames, ui, vt13, tiltDeg: tilt, simTimeSec: pose.simTimeSec,
    mcuTimeUs: pose.mcuTimeUs, pose: pose.position, rtf: pose.rtf, motors: pose.motors?.length,
    boards: pose.boards, breakerTrips: pose.circuitBreakerTrips };
  report.cases.push(result);
  console.log('[MCU]', name, ui.rate, 'tilt', tilt.toFixed(2), 'motors', result.motors, 'VT13 yaw', vt13.yawChange);
  await point('[data-mcu-flash-btn]', '', true);
  await delay(220);
  await screenshot(name + '-controls');
  await point('[data-mcu-flash-btn]');
  await waitFor('firmware drawer', () => exists('[data-mcu-flash-panel]'));
  await screenshot(name + '-drawer');
  await checkControlWidths(evaluate, panel, name);
  await point('[data-mcu-cancel-flash-btn]');
  result.scope = await verifyScope(name);
  await delay(400);
  await screenshot(name + '-arena');
  if (!(Math.abs(vt13.yawChange) > .05)) throw new Error(name + ': VT13 yaw control had no effect');
  if (!Number.isFinite(tilt) || tilt > 60) throw new Error(name + ': unstable final pose');
  if (values.language && ui.language !== values.language) throw new Error(name + ': unexpected UI language ' + ui.language);
  if (installed.length > 1 && !ui.selected?.toLowerCase().startsWith(backend)) throw new Error(name + ': renderer backend mismatch');
  if (!(parseFloat(ui.rate) > 0) || !ui.load?.includes('%') || !ui.cpu?.includes('%')) throw new Error(name + ': missing telemetry');
  if (ui.boards.length !== expectedBoards.length || ui.debugSwitches !== expectedBoards.length ||
      !expectedBoards.every(id => ui.boards.some(b => b.id === id && b.state === 'running' && b.status?.trim()) &&
        result.boards.some(b => b.boardId === id && b.running && !b.faultText && b.uptimeUs > 0))) {
    throw new Error(name + ': board or SWD controls unavailable');
  }
  if (result.motors !== motorCount || pose.motors.some(m => !m.online) || result.breakerTrips) {
    throw new Error(name + ': missing or offline motors or circuit breaker tripped');
  }
  await openPanel();
  if (values['both-firmware']) {
    result.firmware = [];
    for (const boardId of expectedBoards) result.firmware.push(await verifyFirmware(name, profile, boardId));
  }
}

try {
  await connect();
  await enterArena();
  let order = backends;
  for (const { profile, robotId, boards, motorCount, expected } of scenarios) {
    await enterSeat(robotId);
    await select(profileSelect, profile);
    await screenshot(profile + '-direct');
    await checkControlWidths(evaluate, panel, profile);
    const previous = report.cases.at(-1)?.backend;
    const saved = await evaluate(() => JSON.parse(localStorage.getItem('simmaster.prefs.v1'))?.mcuBackend ?? null);
    firstStart = undefined;
    await point(panel + ' [data-quick-sim-mode="mcu"]');
    await waitFor('MCU controls', () => exists('[data-mcu-telemetry-pill]'));
    await waitRunning(profile, robotId);
    const tabs = await evaluate(sel => Array.from(document.querySelectorAll(sel), tab => ({
      label: tab.innerText, selected: tab.getAttribute('aria-selected') === 'true',
    })), backendTabs);
    const start = { profile, previous, saved, requested: firstStart?.backend, status: status.backend, pose: pose.backend, tabs };
    report.starts.push(start);
    console.log('[MCU start]', profile, verifyMcuSelection({ installed, ...start }), saved);
    for (const backend of order) await runCase(profile, backend, boards.map(b => b.boardId), robotId, motorCount, expected);
    order = [...order].reverse();
    await point(panel + ' [data-quick-sim-mode="direct"]');
    await waitFor('stopped MCU', () => status && !status.running && status.phase !== 'stopping');
    await closePanel();
  }
  if (report.errors.length) throw new Error('Renderer errors: ' + JSON.stringify(report.errors));
  console.log('[PASS]', report.cases.length, 'cases,', report.captures.length, 'screenshots');
} catch (error) {
  report.failure = String(error);
  report.lastStatus = status;
  report.lastPose = pose;
  if (socket?.readyState === WebSocket.OPEN) {
    await screenshot('failure', false).catch(() => {});
    report.body = await evaluate(() => document.body.innerText).catch(() => '');
    console.error('[DOM]', report.body.slice(0, 1500));
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  try { await stop(); } catch (err) {
    report.errors.push(String(err));
    process.exitCode = 1;
    console.error(err);
  }
  report.exit = exit;
  await fs.writeFile(path.join(work, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
