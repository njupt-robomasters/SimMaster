import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { flashDifference, scopeCounter, sysTickProbe, verifyScopeClock } from '../mcu-debug-client.mjs';
import { root, run, seedFirmwareSlot, verifyMcuSelection } from '../mcu-lab.mjs';

test('long MCU faults retain the original exception and final frames across output truncation', async () => {
  const script = `
    process.stdout.write('x'.repeat(70000), () => {
      process.stderr.write('Unhandled exception. 无法打开 中文 空格\\n' + 'at LoadBoard\\n'.repeat(6000) + 'at Thread.StartCallback()');
      process.exitCode = 9;
    });
  `;
  await assert.rejects(run(process.execPath, ['-e', script], {}), error => {
    assert.match(error.message, /exited 9/);
    assert.match(error.message, /Unhandled exception\. 无法打开 中文 空格/);
    assert.match(error.message, /at Thread\.StartCallback\(\)$/);
    assert.ok(error.message.length < 12000);
    return true;
  });
});

test('a read-only release image seeds a writable, independent firmware slot', (t) => {
  const tmp = path.join(root, 'tmp', 'qemu-mcu-macos');
  fs.mkdirSync(tmp, { recursive: true });
  const run = fs.mkdtempSync(path.join(tmp, 'firmware-slot-'));
  const source = path.join(run, '只读 固件.elf');
  fs.writeFileSync(source, 'ELF source');
  t.after(() => {
    fs.chmodSync(source, 0o600);
    fs.rmSync(run, { recursive: true, force: true });
  });
  fs.chmodSync(source, 0o444);
  const slot = path.join(run, 'user_data', 'boards', 'controller');
  const target = seedFirmwareSlot(slot, source);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ELF source');
  assert.ok(fs.statSync(target).mode & 0o200);
  fs.writeFileSync(target, 'reprogrammed');
  assert.throws(() => seedFirmwareSlot(slot, source), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'reprogrammed');
  assert.equal(fs.readFileSync(source, 'utf8'), 'ELF source');
  assert.equal(fs.statSync(source).mode & 0o200, 0);
});

test('compare DWT to the simulated HAL time even at low RTF and counter wrap', () => {
  const first = { tick: 0xffffff80, cycles: 0xff000000 };
  const after = (ms, cycles) => ({ tick: (first.tick + ms) >>> 0, cycles: (first.cycles + cycles) >>> 0 });
  assert.equal(verifyScopeClock([first, after(400, 67200000)], 168000000), 168000000);
  assert.equal(verifyScopeClock([first, after(1000, 520000000)], 520000000), 520000000);
  assert.throws(() => verifyScopeClock([first, after(333, 520000000)], 520000000), /DWT/);
  assert.throws(() => verifyScopeClock([first, first], 520000000), /DWT/);
});

test('SysTick uses vector 15, checks stripped HAL literals, and preserves named ELF breakpoints', () => {
  const base = 0x8000000;
  const memory = [{ name: 'flash', base, size: 256 }, { ram: true, base: 0x20000000, size: 1024 }];
  const elf = Buffer.alloc(380);
  elf.writeUInt32LE(52, 28);
  elf.writeUInt16LE(32, 42);
  elf.writeUInt16LE(1, 44);
  [1, 84, base, base, 256, 256, 5, 4].forEach((v, i) => elf.writeUInt32LE(v, 52 + i * 4));
  const code = elf.subarray(84);
  code.writeUInt32LE(base + 0x81, 15 * 4);
  code.writeUInt16LE(0xf7ff, 0x80);
  code.writeUInt16LE(0xbfee, 0x82); // B.W 0x60
  code.writeUInt16LE(0x4801, 0x60); // LDR r0, [pc, #4]
  code.writeUInt32LE(0x2000000c, 0x68);
  assert.deepEqual(sysTickProbe(elf, memory), { handler: base + 0x80, tick: 0x2000000c });
  code.writeUInt32LE(0x40000000, 0x68);
  assert.throws(() => sysTickProbe(elf, memory), /outside board RAM/);
  code.writeUInt16LE(0, 0x60);
  assert.throws(() => sysTickProbe(elf, memory), /literal load/);
  code.writeUInt16LE(0, 0x80);
  assert.throws(() => sysTickProbe(elf, memory), /B.W/);
  elf.writeUInt32LE(340, 32);
  elf.writeUInt16LE(40, 46);
  elf.writeUInt16LE(1, 48);
  elf.writeUInt32LE(2, 344);
  assert.deepEqual(sysTickProbe(elf, memory), { handler: base + 0x80 });
  code.writeUInt32LE(base + 0x80, 15 * 4);
  assert.throws(() => sysTickProbe(elf, memory), /Thumb/);
});

test('the scope borrows an inactive cycle counter and leaves a running one alone', async () => {
  const peripherals = [{ kind: 'nvic', base: 0x1000 }, { kind: 'dwt', base: 0x3000 }];
  const initial = new Map([[0x3000, 0x40000000], [0x3004, 17], [0x1dfc, 4], [0x3fb4, 3]]);
  const state = new Map(initial);
  const writes = [];
  const cmd = async command => {
    const [op, raw, value] = command.split(' ');
    const addr = Number(raw);
    if (op === 'read_memory') return '0x' + state.get(addr).toString(16);
    assert.equal(op, 'mww');
    writes.push(addr);
    if (addr === 0x3fb0) state.set(0x3fb4, Number(value) === 0xc5acce55 ? 1 : 3);
    else if (addr < 0x3000 || state.get(0x3fb4) === 1) state.set(addr, Number(value));
    return '';
  };
  const restore = await scopeCounter(cmd, peripherals);
  assert.equal(state.get(0x1dfc), 0x1000004);
  assert.equal(state.get(0x3000), 0x40000001);
  state.set(0x3004, 1234);
  await restore();
  assert.deepEqual(state, initial);
  writes.length = 0;
  state.set(0x3000, 0x40000001);
  assert.equal(await scopeCounter(cmd, peripherals), null);
  assert.deepEqual(writes, []);
});

test('cross-programming probes shared PT_LOAD file bytes at flash LMAs, not RAM VMAs', () => {
  const flash = { base: 0x10000, size: 64 };
  const source = Buffer.alloc(100);
  source.writeUInt32LE(52, 28);
  source.writeUInt16LE(32, 42);
  source.writeUInt16LE(1, 44);
  [1, 84, 0x20000000, flash.base, 10, 16, 6, 4].forEach((v, i) => source.writeUInt32LE(v, 52 + i * 4));
  const target = Buffer.from(source);
  target[98] = 1; // Within p_memsz, outside p_filesz.
  assert.equal(flashDifference(source, target, flash), null);
  target[88] = 7;
  assert.deepEqual(flashDifference(source, target, flash),
    { address: flash.base + 4, before: '000000000000', after: '070000000000' });
  target[93] = 3;
  assert.deepEqual(flashDifference(source, target, flash),
    { address: flash.base + 9, before: '00', after: '03' });
  target.writeUInt32LE(flash.base + 16, 64);
  assert.equal(flashDifference(source, target, flash), null);
  target.writeUInt32LE(flash.base + 56, 64);
  assert.throws(() => flashDifference(source, target, flash), /exceeds board flash/);
});

test('fresh MCU startup must select QEMU before any tab click, with Renode-only fallback', () => {
  const boot = (backend, installed = ['qemu', 'renode']) => ({
    installed, saved: null, requested: backend, status: backend, pose: backend,
    tabs: installed.length === 1 ? [] : installed.map(id => ({
      label: id === 'renode' ? 'Renode 1.17.1' : 'QEMU', selected: id === backend,
    })),
  });
  const dual = boot('qemu');
  const renode = boot('renode');
  assert.equal(verifyMcuSelection(dual), 'qemu');
  assert.equal(verifyMcuSelection(boot('renode', ['renode'])), 'renode');
  assert.equal(verifyMcuSelection(boot('qemu', ['qemu'])), 'qemu');
  assert.throws(() => verifyMcuSelection({ ...dual, saved: 'qemu' }), /preference/);
  assert.throws(() => verifyMcuSelection(renode), /tabs/);
  assert.throws(() => verifyMcuSelection({ ...dual, tabs: [] }), /tabs/);
  assert.throws(() => verifyMcuSelection({ ...dual, tabs: [...dual.tabs].reverse() }), /tabs/);
  for (const field of ['requested', 'status', 'pose']) {
    assert.throws(() => verifyMcuSelection({ ...dual, [field]: 'renode' }), /start/);
  }
  assert.equal(verifyMcuSelection({ ...renode, previous: 'renode', saved: 'renode' }), 'renode');
  assert.throws(() => verifyMcuSelection({ ...dual, previous: 'renode' }), /preference/);
});
