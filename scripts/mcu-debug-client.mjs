import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { launchEngine } from './engine-startup.mjs';
import { launch } from './mcu-lab.mjs';
import { loadSegments } from './desktop-firmware.mjs';

// The factory images in assets/ have no symbol table. Resolve the Cortex-M
// vector directly. For the stripped STM32 HAL, follow its Thumb-2 B.W to
// HAL_IncTick and read the first PC-relative literal. Require a real SRAM
// word and verify a +1 increment between two hardware hits before any write.
export function sysTickProbe(elf, memory) {
  const segments = loadSegments(elf);
  function word(address) {
    for (const { header, data } of segments) {
      const offset = address - header.readUInt32LE(12);
      if (offset >= 0 && offset + 4 <= data.length) return data.readUInt32LE(offset);
    }
    throw new Error('Missing SysTick instruction or vector in ELF at 0x' + address.toString(16));
  }
  const flash = memory.find(m => m.name === 'flash');
  const vector = word(flash.base + 15 * 4);
  assert.ok((vector & 1) && vector > flash.base && vector < flash.base + flash.size, 'Invalid Thumb SysTick vector');
  const handler = vector - 1;
  const section = elf.readUInt32LE(32), stride = elf.readUInt16LE(46);
  for (let i = 0; i < elf.readUInt16LE(48); i++) {
    if (elf.readUInt32LE(section + stride * i + 4) === 2) return { handler }; // SHT_SYMTAB
  }
  const branch = word(handler), hi = branch & 0xffff, lo = branch >>> 16;
  assert.ok((hi & 0xf800) === 0xf000 && (lo & 0xd000) === 0x9000, 'Expected stripped SysTick B.W');
  const sign = (hi >> 10) & 1;
  const i1 = 1 ^ sign ^ ((lo >> 13) & 1), i2 = 1 ^ sign ^ ((lo >> 11) & 1);
  const imm = (sign << 24) | (i1 << 23) | (i2 << 22) | ((hi & 1023) << 12) | ((lo & 2047) << 1);
  const entry = handler + 4 + ((imm << 7) >> 7); // sign extend imm25
  const ldr = word(entry) & 0xffff;
  assert.equal(ldr & 0xf800, 0x4800, 'Expected HAL tick literal load');
  const tick = word(((entry + 4) & ~3) + (ldr & 255) * 4);
  assert.ok(tick % 4 === 0 && memory.some(m => m.ram && tick >= m.base && tick + 4 <= m.base + m.size),
    'HAL tick address outside board RAM');
  return { handler, tick };
}

// The debugger owns the measurement when firmware uses only SysTick.
// Configure the simulated core while halted and restore the original
// counter, control bits and lock at the end of the test.
export async function scopeCounter(cmd, peripherals) {
  const dwt = peripherals.find(p => p.kind === 'dwt').base;
  const demcr = peripherals.find(p => p.kind === 'nvic').base + 0xdfc;
  const read = async address => {
    const value = await cmd(`read_memory 0x${address.toString(16)} 32 1`);
    assert.match(value, /^0x[0-9a-f]+$/i);
    return Number(value);
  };
  const write = async (address, value) => assert.equal(
    await cmd(`mww 0x${address.toString(16)} 0x${(value >>> 0).toString(16)}`), '');
  const ctrl = await read(dwt);
  if (ctrl & 1) return null;
  const trace = await read(demcr), cycles = await read(dwt + 4);
  const locked = (await read(dwt + 0xfb4)) & 2;
  if (locked) await write(dwt + 0xfb0, 0xc5acce55);
  await write(demcr, trace | (1 << 24));
  await write(dwt, ctrl | 1);
  assert.ok((await read(dwt)) & 1, 'DWT cycle counter unavailable');
  return async () => {
    await write(dwt, ctrl);
    await write(dwt + 4, cycles);
    await write(demcr, trace);
    if (locked) await write(dwt + 0xfb0, 0);
    assert.equal(await read(dwt + 4), cycles);
    assert.equal(await read(dwt), ctrl);
    assert.equal(await read(demcr), trace);
    assert.equal((await read(dwt + 0xfb4)) & 2, locked);
  };
}

// Compare only bytes that both ELFs actually program. A .data segment can
// have a RAM VMA but a flash LMA. Neither gaps nor NOBITS imply an erase.
export function flashDifference(source, target, { base, size }) {
  function image(elf) {
    const bytes = new Int16Array(size).fill(-1);
    for (const { header, data } of loadSegments(elf)) {
      const offset = header.readUInt32LE(12) - base; // p_paddr
      if (!data.length || offset < 0 || offset >= size) continue;
      assert.ok(offset + data.length <= size, 'ELF segment exceeds board flash');
      bytes.set(data, offset);
    }
    return bytes;
  }
  const a = image(source), b = image(target);
  const different = i => a[i] >= 0 && b[i] >= 0 && a[i] !== b[i];
  // Prefer evidence independent of the two words already sampled by mdw.
  let start = a.findIndex((_, i) => i >= 8 && different(i));
  if (start < 0) start = a.subarray(0, 8).findIndex((_, i) => different(i));
  if (start < 0) return null;
  let end = start + 1;
  while (end < start + 16 && end < size && a[end] >= 0 && b[end] >= 0) end++;
  const sample = bytes => Buffer.from(bytes.subarray(start, end)).toString('hex');
  return { address: base + start, before: sample(a), after: sample(b) };
}

// A shipped Engine and its proxy must resolve binaries relative to themselves.
// Keep build tools and explicit library locations only for development runs.
export function runtimeEnvironment(lab, cwd) {
  if (!lab.desk) return lab.env;
  const env = { ...lab.env };
  for (const key of Object.keys(env)) {
    if (/^(?:SIMMASTER_|DYLD_|LD_|PATH$)/i.test(key)) delete env[key];
  }
  return { ...env, HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd };
}

export async function openEngine(lab, cwd) {
  const config = path.join(cwd, 'config');
  const runtimeArgs = lab.desk ? [] : ['--qemu-dir', lab.runtimes.qemu];
  const env = runtimeEnvironment(lab, cwd);
  const server = launchEngine(lab.engine, [
    '--port', '0', '--loopback-only', '--exit-on-stdin-eof',
    '--assets-dir', lab.assets, '--config-dir', config, '--log-dir', path.join(cwd, 'log'),
    '--cache-dir', path.join(cwd, 'cache'), ...runtimeArgs,
  ], { cwd, env, log: path.join(cwd, 'engine.log'), timeout: 180000 });
  let ws;
  try {
    const { base, wsUrl } = await server.ready;
    const session = await fetch(base + '/v1/session', {
      method: 'POST', headers: { 'X-SimMaster-Client': '1' },
    });
    if (!session.ok) throw new Error('Engine session refused');
    const { token } = await session.json();
    const health = await (await fetch(base + '/health')).json();
    ws = new WebSocket(wsUrl, ['simmaster', 'auth.' + token]);
    const closed = server.done.then(() => { throw new Error('Engine stopped unexpectedly'); });
    await Promise.race([closed, once(ws, 'open', { signal: AbortSignal.timeout(10000) })]);
    const waiting = new Map();
    let index = 0, pose, boards, status;
    ws.addEventListener('close', ({ code, reason }) => {
      for (const { reject, type } of waiting.values()) {
        reject(new Error('Engine WebSocket closed during ' + type + ' (' + code + ') ' + reason));
      }
    });
    ws.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      const { id, type, payload } = JSON.parse(event.data);
      if (type === 'mcu.hilPose') pose = payload;
      if (type === 'mcu.hilStatus') status = payload;
      if (type === 'mcu.telemetry') boards = payload.boards;
      waiting.get(id)?.resolve({ type, payload });
    });
    async function call(type, payload, expected) {
      const id = String(++index);
      assert.equal(ws.readyState, WebSocket.OPEN, 'Cannot send ' + type + ' on a closed Engine WebSocket');
      const reply = new Promise((resolve, reject) => waiting.set(id, { resolve, reject, type }));
      try {
        ws.send(JSON.stringify({ id, type, payload }));
        const msg = await Promise.race([reply, closed, delay(55000, null, { ref: false })]);
        assert.ok(msg, `No response to ${type}`);
        assert.equal(msg.type, expected, JSON.stringify(msg));
        return msg.payload;
      } finally { waiting.delete(id); }
    }
    const welcome = await call('engine.hello', {
      token, protocolVersion: health.protocolVersion, appVersion: health.engineVersion, clientId: 'mcu-debug-test',
      clientKind: 'electron', clientLabel: 'MCU debug test',
    }, 'engine.welcome');
    return { config, call, welcome, get pose() { return pose; },
      get boards() { return boards; }, get status() { return status; },
      async close() { ws.close(); await server.stop(); } };
  } catch (err) {
    ws?.close();
    await server.stop().catch(() => {});
    throw err;
  }
}

// Launch external openocd_proxy decoupled from Engine, discovering user_data/swd via configDir.
export async function launchOpenOcd(proxyDir, openOcdBin, configDir, { cwd, env, log, extraArgs = [], timeout = 15000 } = {}) {
  const openocd = path.join(proxyDir, 'bin', openOcdBin);
  const args = [
    '-s', path.join(proxyDir, 'scripts'),
    '-f', 'interface/simmaster.cfg',
    ...extraArgs,
    '-c', 'gdb_port 0',
    '-c', 'tcl_port 0',
  ];
  let gdbPort = 0, tclPort = 0;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const proc = launch(openocd, args, {
    cwd,
    env: { ...env, SIMMASTER_CONFIG_DIR: configDir },
    log,
    timeout: 180000,
    onText(text) {
      if (gdbPort && tclPort) return;
      for (const line of text.split(/\r?\n/)) {
        const m = /^Info : Listening on port (\d+) for (tcl|gdb) connections/.exec(line);
        if (!m) continue;
        if (m[2] === 'tcl') tclPort = Number(m[1]);
        if (m[2] === 'gdb') gdbPort = Number(m[1]);
      }
      if (gdbPort && tclPort) resolveReady({ gdbPort, tclPort });
    },
  });
  const timer = delay(timeout, null, { ref: false }).then(() => {
    throw new Error('openocd_proxy did not publish gdb/tcl ports in time');
  });
  try {
    const ports = await Promise.race([
      ready,
      proc.done.then(() => { throw new Error('openocd_proxy exited before listening'); }),
      timer,
    ]);
    return { ...ports, stop: () => proc.stop(), done: proc.done };
  } catch (err) {
    await proc.stop().catch(() => {});
    throw err;
  }
}

// One in-flight operation per connection, including fallback Tcl commands.
export async function connectTcl(port) {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.setNoDelay(true);
  socket.setEncoding('utf8');
  socket.setTimeout(15000, () => socket.destroy(new Error('OpenOCD timed out')));
  let pending, response = '';
  socket.on('error', err => pending?.reject(err));
  socket.on('close', () => pending?.reject(new Error('OpenOCD closed the Tcl socket')));
  socket.on('data', data => {
    response += data;
    if (response.endsWith('\x1a')) {
      const text = response.slice(0, -1).trim();
      if (/^(EP_ERR:|Error:)/.test(text)) pending.reject(new Error(text));
      else pending.resolve(text);
      pending = null;
      response = '';
    }
  });
  await once(socket, 'connect');
  function command(script) {
    assert.ok(!pending && !socket.destroyed);
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      socket.write(script + '\x1a');
    });
  }
  async function scatter(regions) {
    // Match EmberProbe's no-echo form so this exercises the actual fast path.
    const text = await command('set _ep_rc [catch {emberprobe_read_scatter ' + regions +
      '} _ep_msg]; if {$_ep_rc} {set _ep_out "EP_ERR:${_ep_msg}"} else {set _ep_out "EP_OK:${_ep_msg}"}; return -code exit $_ep_out');
    assert.ok(text.startsWith('EP_OK:'), text);
    return text.slice(6);
  }
  return { command, scatter, close: () => socket.destroy() };
}

// Compare two firmware time sources. Wall time includes host load and is
// unsuitable for detecting an incorrect PLL divisor at less than real time.
export function verifyScopeClock(samples, frequency) {
  const start = samples[0], end = samples.at(-1);
  const ms = (end.tick - start.tick) >>> 0;
  const cycles = (end.cycles - start.cycles) >>> 0;
  const measured = cycles * 1000 / ms;
  // Allow two adjacent HAL tick boundaries plus 1% for scatter-read skew.
  assert.ok(ms > 0 && Math.abs(cycles * 1000 / frequency - ms) <= 2 + ms * 0.01,
    `DWT advanced ${cycles} cycles in ${ms} HAL ms, expected ${frequency} Hz`);
  return measured;
}

export async function sampleScope(tcl, tickAddress, cycleAddress, frequency, onSamples) {
  assert.equal(await tcl.scatter('version'), '1');
  const request = `{${tickAddress} 32 1} {${cycleAddress} 32 1}`;
  // SysTick can pause while the new image reconfigures its PLLs on boot.
  // Start the timed stream after the MCU has actually reached its control loop.
  const boot = performance.now();
  while (true) {
    const [word] = (await tcl.scatter(request)).split('\n');
    if (Buffer.from(word, 'hex').readUInt32LE() >= 750) break;
    if (performance.now() - boot > 15000) throw new Error('Firmware tick stopped after reset');
    await delay(50);
  }
  const samples = [];
  const start = performance.now();
  for (let i = 0; i <= 100; i++) {
    const wait = start + 10 * i - performance.now();
    if (wait > 0) await delay(wait);
    const sent = performance.now();
    const response = await tcl.scatter(request);
    const end = performance.now();
    assert.match(response, /^[\da-f]{8}\n[\da-f]{8}$/i);
    const [tick, cycles] = response.split('\n').map(s => Buffer.from(s, 'hex').readUInt32LE());
    samples.push({ tick, cycles, sentMs: sent - start, latencyMs: end - sent });
  }
  const hz = 100000 / (samples.at(-1).sentMs - samples[0].sentMs);
  const uniqueTicks = new Set(samples.map(x => x.tick)).size;
  const uniqueCycles = new Set(samples.map(x => x.cycles)).size;
  const p99Ms = samples.map(x => x.latencyMs).sort((a, b) => a - b)[99];
  onSamples(samples);
  assert.ok(hz >= 98 && hz <= 102 && uniqueTicks > 85 && uniqueCycles > 85,
    `Scope ${hz.toFixed(2)} Hz, ${uniqueTicks} unique uwTick, ${uniqueCycles} unique DWT samples`);
  return { hz, uniqueTicks, uniqueCycles, p99Ms, dwtHz: verifyScopeClock(samples, frequency) };
}
