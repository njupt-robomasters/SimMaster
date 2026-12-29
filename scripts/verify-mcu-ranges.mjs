#!/usr/bin/env node
// Run both global and CPU-context queries in a real portable Renode instance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lab, renodeProfile, run } from './mcu-lab.mjs';

const { backends, env, out, runtimes, spec } = lab('mcu-ranges', {
  backend: { type: 'string', default: 'renode' },
});
assert.deepEqual(backends, ['renode']);
const profile = renodeProfile(out, env);
fs.copyFileSync(path.join(runtimes.renode, 'f407.repl'), path.join(out, 'f407.repl'));
// The first range is deliberately outside mapped RAM, so partial unlocks
// are legal. A mapped peripheral must be locked or unlocked as a whole.
fs.writeFileSync(path.join(out, 'ranges.resc'), [
  'emulation CreateBoard "probe" false',
  'mach set "probe"',
  'machine LoadPlatformDescription @f407.repl',
  'echo "BEGIN-RANGES"',
  'sysbus IsAddressRangeLocked <0x61000000 0x1000>',
  'sysbus IsAddressRangeLocked <0x61000000 0x1000> sysbus.cpu',
  'sysbus SetAddressRangeLocked <0x61000000 0x3000> true',
  'sysbus IsAddressRangeLocked <0x61000000 0x1000>',
  'sysbus IsAddressRangeLocked <0x61000000 0x1000> sysbus.cpu',
  'sysbus SetAddressRangeLocked <0x61001000 0x1000> false',
  'sysbus IsAddressRangeLocked <0x61001000 0x1000> sysbus.cpu',
  'sysbus IsAddressRangeLocked <0x61002000 0x1000> sysbus.cpu',
  'sysbus SetAddressRangeLocked <0x61000000 0x3000> false',
  'sysbus IsAddressRangeLocked <0x61000000 0x1000> sysbus.cpu',
  'sysbus WriteDoubleWord 0x20000000 0x12345678',
  'sysbus ReadDoubleWord 0x20000000',
  'sysbus SetAddressRangeLocked <0x20000000 0x20000> true',
  'sysbus IsAddressRangeLocked <0x20000000 0x4> sysbus.cpu',
  'sysbus ReadDoubleWord 0x20000000',
  'sysbus SetAddressRangeLocked <0x20000000 0x20000> false',
  'sysbus ReadDoubleWord 0x20000000',
  'echo "END-RANGES"',
  'quit', '',
].join('\n'));
const output = await run(path.join(runtimes.renode, spec.renodeBin), [
  '--disable-gui', '--plain', '--console', '--config', profile.config, '-e', 'include @ranges.resc',
], { cwd: out, timeout: 30000, log: path.join(out, 'run.log'), env: profile.env });
const checks = output.match(/BEGIN-RANGES([\s\S]+?)END-RANGES/)?.[1];
assert.ok(checks, output);
assert.deepEqual(checks.split('\n').map(s => s.trim()).filter(s => /^(?:True|False|0x[0-9a-f]+)$/i.test(s)),
  ['False', 'False', 'True', 'True', 'False', 'True', 'False', '0x12345678', 'True', '0x00000000', '0x12345678']);
console.log('[PASS] Renode global and CPU range locks, partial unlock, SRAM access and restoration');
