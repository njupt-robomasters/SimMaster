import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { verifyScopeClock } from '../mcu-debug-client.mjs';
import { root, seedFirmwareSlot } from '../mcu-lab.mjs';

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
