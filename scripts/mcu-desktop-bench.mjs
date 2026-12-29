// Optional probes for the real packaged application. Read cumulative process
// counters at the two endpoints only. A 1 kHz worker must never enumerate PIDs.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';

const execute = promisify(execFile);
const win = process.platform === 'win32';

// Keep only whitelisted JSON-RPC fields from the newest render socket. During a
// handoff the old socket can still send notifications and close after the new one.
export function observeNativeRender(state, raw, socketId) {
  if (raw === null) {
    if (state.socketId === socketId) state.closed = true;
    return;
  }
  if (!/"method"\s*:\s*"(?:session\.(?:init|ready|error|shutdown)|transport\.select|surface\.ready|settings\.apply|render\.rayFallback)"/.test(raw)) return;
  const { jsonrpc, method, params } = JSON.parse(raw);
  if (jsonrpc !== '2.0' || !params) return;
  if (method === 'session.init') {
    const { protocolVersion, switchEpoch } = params;
    Object.assign(state, {
      socketId, protocolVersion, switchEpoch, closed: false, fallback: null,
      request: null, status: null, surface: null,
    });
  }
  if (state.socketId !== socketId || state.closed || state.protocolVersion !== 2) return;
  if (method === 'session.init' || method === 'transport.select') {
    const { width, height, transport, surfaceSeq } = params;
    state.expected = { width, height, transport, surfaceSeq };
    state.surface = null;
  }
  const quality = method === 'session.init' ? params.settings?.quality :
    method === 'settings.apply' ? params.quality : null;
  if (quality) {
    const { preset, maxFps, rayTracing, rayTracingMode } = quality;
    state.request = { preset, maxFps, rayTracing, rayTracingMode };
  }
  if (method === 'session.ready') {
    const gpu = params.adapterDetails?.[params.activeAdapterIndex];
    state.status = {
      running: params.protocolVersion === 2, backendName: params.backend,
      activeGpu: gpu?.name, hwRtCapable: gpu?.hwRtCapable,
    };
    if (params.adapterFallback) state.fallback = 'adapter';
  } else if (method === 'surface.ready') {
    const { width, height, surfaceSeq, switchEpoch, kind, format } = params;
    const expected = state.expected;
    if (switchEpoch === state.switchEpoch && surfaceSeq === expected.surfaceSeq &&
        width === expected.width && height === expected.height && kind === expected.transport && format === 'BGRA8') {
      state.surface = { width, height, kind };
    }
  } else if (method === 'render.rayFallback') {
    state.fallback = params.reason || 'ray tracing';
  } else if (method === 'session.error' || method === 'session.shutdown') {
    state.closed = true;
  }
}

export function verifyNativeRender(state, expectD3D12 = win) {
  const { request, status, surface, fallback } = state;
  if (!request?.rayTracing || request.maxFps !== 60 || request.preset !== 'high' ||
      (request.rayTracingMode && request.rayTracingMode !== 'balanced') ||
      !status?.running || !status.hwRtCapable || !status.backendName || state.closed ||
      surface?.kind !== 'shm' || !(surface.width > 0 && surface.height > 0) ||
      (expectD3D12 && !/D3D12/i.test(status.backendName)) || fallback) {
    throw new Error('Expected active balanced hardware ray tracing at a 60 FPS cap: ' + JSON.stringify(state));
  }
  return { ...request, ...status, ...surface };
}

export function parseProcessTime(value) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
  if (!m) throw new Error('Invalid ps CPU time ' + value);
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

export function processTree(rows, root) {
  const ids = new Set([root]);
  for (let size = 0; size !== ids.size;) {
    size = ids.size;
    for (const row of rows) if (ids.has(row.parent)) ids.add(row.pid);
  }
  return rows.filter(row => ids.has(row.pid));
}

export function processRole(name, pid, root) {
  if (pid === root) return 'electron';
  if (/SimMaster\.Engin(?:e|$)/i.test(name)) return 'engine';
  if (/qemu-system-arm/i.test(name)) return 'qemu';
  if (/renode/i.test(name)) return 'renode';
  if (/(^|[\\/])render(\.exe)?$/i.test(name)) return 'render';
  if (/\(Renderer\)|--type=renderer/i.test(name)) return 'renderer';
  if (/\(GPU\)|--type=gpu-process/i.test(name)) return 'gpu';
  return 'helper';
}

export function processDeltas(before, after, backend, renderer) {
  const wall = (after.at - before.at) / 1000;
  if (!(wall > 0)) throw new Error('Invalid CPU interval');
  const processes = before.tree.map(p => {
    const end = after.tree.find(q => q.pid === p.pid && q.role === p.role);
    if (!end || !(end.cpu >= p.cpu)) throw new Error('Lost desktop CPU counter for ' + p.role);
    return { pid: p.pid, role: p.role, cores: (end.cpu - p.cpu) / wall };
  });
  const required = ['electron', 'renderer', 'engine', backend];
  if (renderer === 'render-shm') required.push('render');
  for (const role of required) {
    if (!processes.some(p => p.role === role)) throw new Error('Missing desktop CPU counter for ' + role);
  }
  return processes;
}

async function processTimes(root) {
  const options = { timeout: 10000, windowsHide: true, maxBuffer: 8 << 20 };
  const start = performance.now();
  let rows;
  if (win) {
    // PowerShell's Get-Process CPU is rounded in a formatted table. Use the
    // kernel's cumulative user + kernel counters in 100 ns units instead.
    const names = ['SimMaster', 'SimMaster.Engine', 'renode', 'render', 'qemu-system-arm'];
    const filter = names.map(n => "Name='" + n + ".exe'").join(' OR ');
    const cmd = 'Get-CimInstance Win32_Process -Filter "' + filter + '" | ForEach-Object {' +
      ' $type = if ($_.CommandLine -match "--type=[a-z-]+") { $Matches[0] } else { "" };' +
      ' "$($_.ProcessId) $($_.ParentProcessId) $($_.UserModeTime + $_.KernelModeTime) $($_.Name) $type" }';
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], options);
    rows = stdout.trim().split(/\r?\n/).map(line => {
      const [pid, parent, ticks, name, type] = line.split(' ');
      return { pid: +pid, parent: +parent, cpu: +ticks / 1e7, name: type || name };
    });
  } else {
    const { stdout } = await execute('ps', ['-A', '-o', 'pid=,ppid=,time=,comm='], options);
    rows = stdout.split('\n').flatMap(line => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      return m ? [{ pid: +m[1], parent: +m[2], cpu: parseProcessTime(m[3]), name: m[4] }] : [];
    });
  }
  const at = (start + performance.now()) / 2;
  const children = processTree(rows, root);
  // Linux comm is limited to 15 bytes and all Chromium processes may share
  // it. Only query this application's descendants and keep the type flag.
  if (process.platform === 'linux') {
    for (const p of children) {
      const argv = await readFile('/proc/' + p.pid + '/cmdline', 'utf8');
      p.name = argv.split('\0').find(a => a.startsWith('--type=')) ?? p.name;
    }
  }
  const tree = children.map(({ pid, cpu, name }) => ({ pid, cpu, role: processRole(name, pid, root) }));
  if (!tree.some(p => p.role === 'engine')) throw new Error('Missing engine process for desktop CPU sample');
  return { tree, at };
}

const mean = values => values.reduce((sum, v) => sum + v, 0) / values.length;
const quantile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
const metrics = async call => Object.fromEntries((await call('Performance.getMetrics')).metrics
  .map(m => [m.name, m.value]));

export async function measureDesktop({ pid, seconds, evaluate, call, read, expectedRenderer, motorCount }) {
  const sample = async () => {
    const renderer = await evaluate(() => {
      const { arenaId, cameraMode, renderStats } = window.__SIMMASTER_DIAG__.getState();
      const { backendId, backendBadge, fps, frameTimeMs, renderWorkMs, drawCalls, triangles } = renderStats;
      return { arenaId, cameraMode, backendId, backendBadge, fps, frameTimeMs, renderWorkMs,
        drawCalls, triangles, width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
    });
    const { pose, frames } = read();
    if (!pose?.running || pose.error || pose.circuitBreakerTrips || renderer.arenaId !== 'rmuc2027_7v7' ||
        renderer.backendId !== expectedRenderer || !(renderer.fps > 0) || pose.motors?.length !== motorCount ||
        pose.motors.some(m => !m.online) || !pose.boards?.length || pose.boards.some(b => !b.running || b.faultText)) {
      throw new Error('Unhealthy 7v7 desktop sample ' + JSON.stringify({ renderer, error: pose?.error, boards: pose?.boards }));
    }
    return { at: performance.now(), ...renderer, frames, simUs: pose.mcuTimeUs,
      systemCpuPct: pose.systemCpuPct, loadPct: pose.loadPct, motors: pose.motors.length };
  };
  await call('Performance.enable');
  const cpuStart = await processTimes(pid);
  const before = await metrics(call);
  const first = await sample();
  const samples = [first];
  for (let i = 1; i <= seconds * 2; i++) {
    await delay(Math.max(0, first.at + i * 500 - performance.now()));
    const point = await sample();
    if (point.simUs <= samples.at(-1).simUs) throw new Error('MCU stopped during steady measurement');
    samples.push(point);
  }
  const last = samples.at(-1);
  const after = await metrics(call);
  const cpuEnd = await processTimes(pid);
  await call('Performance.disable');
  const wallMs = last.at - first.at;
  const processes = processDeltas(cpuStart, cpuEnd, read().pose.backend, expectedRenderer);
  const totalCores = processes.reduce((sum, p) => sum + p.cores, 0);
  const rendererMs = Object.fromEntries(['TaskDuration', 'ScriptDuration', 'RecalcStyleDuration', 'LayoutDuration']
    .map(key => [key, (after[key] - before[key]) * 1000]));
  const gaps = read().arrivalTimes.filter(t => t >= first.at && t <= last.at);
  const intervals = gaps.slice(1).map((t, i) => t - gaps[i]);
  const rtf = (a, b) => (b.simUs - a.simUs) / ((b.at - a.at) * 1000);
  return {
    wallMs, rtf: rtf(first, last), tenSecondRtf: samples.flatMap((s, i) => i && i % 20 === 0 ? [rtf(samples[i - 20], s)] : []),
    poseHz: (last.frames - first.frames) * 1000 / wallMs, poseP95Ms: quantile(intervals, .95), poseP99Ms: quantile(intervals, .99),
    fps: mean(samples.map(s => s.fps)), loadPct: mean(samples.map(s => s.loadPct)),
    systemCpuPct: mean(samples.map(s => s.systemCpuPct)), appCpuPct: totalCores * 100 / os.cpus().length,
    processes, totalCores, rendererMs, samples,
  };
}
