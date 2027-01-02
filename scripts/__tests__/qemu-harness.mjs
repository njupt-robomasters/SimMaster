import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { qemuPlan } from '../build-qemu.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const manifests = path.join(root, 'backend', 'engine', 'manifests');
const rid = { darwin: 'macos-arm64', win32: 'windows-x64', linux: 'linux-x64' }[process.platform];
const plan = rid && qemuPlan(rid);
const executable = plan && path.join(process.env.SIMMASTER_TEST_QEMU_DIR ?? plan.output, plan.exe);
if (process.env.SIMMASTER_REQUIRE_QEMU === '1') {
  assert.ok(executable && fs.existsSync(executable), 'Required native QEMU is missing: ' + executable);
}
export const native = {
  skip: executable && fs.existsSync(executable) ? false : 'Build the native QEMU machine first',
  timeout: 30000,
};
// The bare QEMU source archive contains no robot ECU. Feed a synthetic host clock.
export const boards = fs.readdirSync(manifests).filter(name => name.startsWith('board-') && name.endsWith('.json')).map(name => {
  const chip = JSON.parse(fs.readFileSync(path.join(manifests, name), 'utf8'));
  return { ...chip, frequency: 180_000_000 };
});

const host = '127.0.0.1';
const byte = n => Buffer.from([n]);
const u16 = n => Buffer.from([n, n >>> 8]);
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
export const u32 = n => Buffer.from([n, n >>> 8, n >>> 16, n >>> 24]);

function string(s) {
  const bytes = Buffer.from(s);
  const prefix = [];
  let size = bytes.length;
  while (size >= 128) {
    prefix.push(size | 128);
    size >>>= 7;
  }
  return Buffer.concat([Buffer.from([...prefix, size]), bytes]);
}

// One ELF32 load segment with a Thumb WFI loop, optionally preceded by
// one STR. The latter requests TX from the guest inside its first quantum.
export function elfImage(board, store) {
  const { base } = board.memory.find(m => m.name === 'flash');
  const elf = Buffer.alloc(0x140);
  elf.set([0x7f, 69, 76, 70, 1, 1, 1]);
  elf.set(u16(2), 16);
  elf.set(u16(40), 18);
  elf.set(u32(1), 20);
  elf.set(u32(base + 9), 24);
  elf.set(u32(52), 28);
  elf.set(u16(52), 40);
  elf.set(u16(32), 42);
  elf.set(u16(1), 44);
  [1, 0x100, base, base, 64, 64, 5, 4].forEach((v, i) => elf.set(u32(v), 52 + i * 4));
  const ram = board.memory.find(m => m.base === 0x20000000);
  elf.set(u32(ram.base + ram.size), 0x100);
  elf.set(u32(base + 9), 0x104);
  if (store?.code) {
    elf.set(store.code, 0x108);
    return elf;
  }
  if (store) {
    elf.set([0x02, 0x48, 0x03, 0x49, 0x01, 0x60], 0x108); // ldr r0; ldr r1; str r1,[r0]
    elf.set(u32(store.address), 0x114);
    elf.set(u32(store.value), 0x118);
  }
  elf.set([0x30, 0xbf, 0xfd, 0xe7], store ? 0x10e : 0x108);
  return elf;
}

export function stream(socket) {
  socket.setNoDelay(true);
  socket.setTimeout(5000, () => socket.destroy(new Error('QEMU loopback timed out')));
  const chunks = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function read(n) {
    assert.ok(n >= 0 && n <= 1024 * 1024, 'invalid reply size ' + n);
    while (pending.length < n) {
      const { value, done } = await chunks.next();
      assert.equal(done, false, 'QEMU closed its loopback socket');
      pending = pending.length ? Buffer.concat([pending, value]) : value;
    }
    const result = pending.subarray(0, n);
    pending = pending.subarray(n);
    return result;
  }
  return { read, send: (...buffers) => socket.write(Buffer.concat(buffers)),
    packet: async () => read((await read(4)).readUInt32LE()) };
}

function frames(packet) {
  const result = [];
  let pos = 2;
  for (let i = 0; i < packet.readUInt16LE(); ++i) {
    const n = packet[pos + 14];
    result.push({ port: packet[pos], time: Number(packet.readBigInt64LE(pos + 1)),
      id: packet.readUInt32LE(pos + 9), extended: packet[pos + 13],
      data: packet.subarray(pos + 15, pos + 15 + n) });
    pos += 15 + n;
  }
  assert.equal(pos, packet.length);
  return result;
}

export async function probe(t, board, { store, directory, linked = 0, trace, profile = false } = {}) {
  const temp = path.join(root, 'tmp', 'native', 'qemu');
  fs.mkdirSync(temp, { recursive: true });
  const dir = directory ?? fs.mkdtempSync(path.join(temp, 'qemu 测试-'));
  const manifest = path.join(dir, 'board.json');
  const elf = path.join(dir, '出厂 固件.elf');
  fs.writeFileSync(manifest, JSON.stringify(board));
  fs.writeFileSync(elf, elfImage(board, store));
  const server = net.createServer();
  let child, wire, swd, exit;
  async function close() {
    swd?.destroy();
    wire?.end();
    if (server.listening) server.close();
    if (child && exit) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      try {
        const [code, signal] = await exit;
        assert.equal(code, 0, 'QEMU exit ' + (signal ?? code));
      } finally {
        clearTimeout(timer);
        child = null;
      }
    }
  }
  t.after(async () => {
    try { await close(); } finally {
      if (!directory) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  server.listen(0, host);
  await once(server, 'listening');
  const port = server.address().port;
  const machine = 'simmaster-stm32,port=' + port + (linked ? ',can-sync=' + linked : '');
  const env = { ...process.env, SIMMASTER_BOARD: manifest };
  if (trace === true) env.SIMMASTER_QEMU_TRACE = '1';
  if (trace === false) delete env.SIMMASTER_QEMU_TRACE;
  if (profile) env.SIMMASTER_QEMU_PROFILE = '1';
  child = spawn(executable, ['-M', machine, '-nodefaults', '-nographic', '-serial', 'none',
    '-monitor', 'none', '-icount', 'shift=3,sleep=off'], {
    cwd: dir, env,
    stdio: ['ignore', 'ignore', profile ? 'pipe' : 'inherit'], windowsHide: true,
  });
  const stderr = [];
  if (profile) child.stderr.setEncoding('utf8').on('data', s => stderr.push(s));
  exit = once(child, 'close');
  const ready = once(server, 'connection', { signal: AbortSignal.timeout(5000) });
  [wire] = await Promise.race([ready, exit.then(() => { throw new Error('QEMU did not start'); })]);
  server.close();
  const active = board.peripherals.filter(p => p.enabled);
  const uarts = active.filter(p => p.kind === 'uart');
  const can = active.filter(p => ['can', 'fdcan'].includes(p.kind));
  const bus = stream(wire);
  bus.send(byte(1), string('test'), string(board.platform), string(dir), string(elf),
    byte(uarts.length), ...uarts.map(p => string(p.name)), byte(0), byte(can.length),
    ...can.flatMap((p, i) => [string(p.name), byte(i)]));
  const handshake = await bus.read(16);
  assert.deepEqual([4, 8, 12].map(i => handshake.readUInt32LE(i)), [7, 1000, board.defaultMips]);
  async function select(action) {
    const socket = net.createConnection(handshake.readUInt32LE(), host);
    const target = stream(socket);
    try {
      target.send(byte(action));
      return (await target.read(4)).readUInt32LE();
    } finally {
      socket.destroy();
    }
  }
  const swdPort = await select(0);
  swd = net.createConnection(swdPort, host);
  const debug = stream(swd);
  async function transfer(addr, n, bytes) {
    debug.send(byte(bytes ? 2 : 1), u32(addr), u16(n), bytes ?? Buffer.alloc(0));
    if ((await debug.read(1))[0]) {
      const length = (await debug.read(1))[0];
      throw new Error((await debug.read(length)).toString());
    }
    if (!bytes) return debug.read(n);
  }
  let tick = 0;
  async function step({ imu = Buffer.alloc(12), uart = [], can = [], fragment = false } = {}) {
    const time = i64(tick);
    if (fragment) {
      bus.send(time.subarray(0, 3));
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    bus.send(fragment ? time.subarray(3) : time, imu, u16(uart.length),
      ...uart.flatMap(p => [byte(p.port), u16(p.data.length), p.data]), u16(can.length),
      ...can.flatMap(p => [byte(p.port), i64(p.time ?? tick * 1000), u32(p.id),
        byte(p.extended), byte(p.data.length), p.data]));
    const arrivals = frames(await bus.packet());
    const state = await bus.packet();
    assert.equal(state.readBigInt64LE(), BigInt(++tick * 1000), 'quantum drift');
    assert.equal(state.readUInt32LE(25), 0, 'CAN overflow');
    const serial = [];
    let pos = 34;
    for (let i = 0; i < state.readUInt32LE(30); ++i) {
      const n = state.readUInt16LE(pos + 9);
      serial.push({ port: state[pos], data: state.subarray(pos + 11, pos + 11 + n) });
      pos += 11 + n;
    }
    assert.equal(pos, state.length);
    return { arrivals, serial, submitted: linked ? frames(await bus.packet()) : [],
      offline: Boolean(state[24]), instructions: Number(state.readBigUInt64LE(8)) };
  }
  const read = (address, n) => transfer(address, n);
  const write = (address, data) => transfer(address, data.length, data);
  const register = async (addr, value) => value === undefined
    ? (await read(addr, 4)).readUInt32LE() : write(addr, u32(value));
  return { step, read, write, register, can, uarts, dir, close, select, debug, swdPort, stderr };
}
