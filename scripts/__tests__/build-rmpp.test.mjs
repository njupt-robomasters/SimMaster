import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { patch2027, rmppTargets } from '../build-rmpp.mjs';

test('the rmpp build resolves only declared scenarios and board firmware filenames', () => {
  const all = rmppTargets();
  assert.ok(all.length > 0);
  for (const target of all) {
    assert.deepEqual(rmppTargets(target.profile, target.board), [target]);
    assert.match(target.file, /\.elf$/);
  }
  assert.throws(() => rmppTargets(undefined, 'unknown'), /requires --profile/);
  assert.throws(() => rmppTargets('unknown'), /No matching/);
});

test('the 2027 overlay leaves independent source and control logic untouched', t => {
  const temp = fileURLToPath(new URL('../../tmp/qemu-mcu-macos/', import.meta.url));
  fs.mkdirSync(temp, { recursive: true });
  const base = fs.mkdtempSync(path.join(temp, 'rmpp-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const checkout = path.join(base, 'original');
  const copy = path.join(base, 'snapshot');
  const source = 'const auto [armor_id, HP_deduction_reason] = referee.hurt_data;\nuse(armor_id, HP_deduction_reason);';
  const ref = 'app/target/referee.cpp';
  fs.mkdirSync(path.join(checkout, 'app/target'), { recursive: true });
  fs.mkdirSync(path.join(checkout, 'lib/referee'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'lib/referee/packet.hpp'), 'original');
  fs.writeFileSync(path.join(checkout, 'lib/referee/packet2027.hpp'), 'current');
  fs.writeFileSync(path.join(checkout, ref), source);
  fs.cpSync(checkout, copy, { recursive: true });
  const targets = [{ app: 'target' }];
  const changes = patch2027(copy, targets);
  assert.deepEqual(changes.map(c => c.file), ['lib/referee/packet.hpp', ref]);
  assert.equal(fs.readFileSync(path.join(checkout, ref), 'utf8'), source);
  assert.equal(fs.readFileSync(path.join(checkout, 'lib/referee/packet.hpp'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(copy, 'lib/referee/packet.hpp'), 'utf8'), 'current');
  const updated = fs.readFileSync(path.join(copy, ref), 'utf8');
  assert.match(updated, /referee\.hurt_data\.armor_id/);
  assert.match(updated, /referee\.hurt_data\.HP_deduction_reason/);
  assert.ok(updated.endsWith('use(armor_id, HP_deduction_reason);'));
  assert.deepEqual(patch2027(copy, targets), []);
});
