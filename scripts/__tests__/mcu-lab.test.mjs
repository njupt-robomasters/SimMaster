import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { flashDifference, verifyScopeClock } from '../mcu-debug-client.mjs';
import { root, seedFirmwareSlot, verifyMcuSelection } from '../mcu-lab.mjs';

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
