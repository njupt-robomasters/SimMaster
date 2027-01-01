import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';
import { combatEntry, loadScenario, newRun } from '../combat/source.mjs';
import { compareStructures } from '../combat/structures.mjs';

test('structure replay distinguishes sustained tracking from permission to fire', async (t) => {
  const run = newRun();
  t.after(() => rm(run, { recursive: true, force: true }));
  const { mod } = await loadScenario(run, 'current', 'worktree', combatEntry);
  // Exercise the replay's absolute checks in shallow CI checkouts without fetching another revision.
  const replay = compareStructures(mod, mod);
  for (const base of [replay.base, replay.baseHeavy, replay.baseClosed, replay.baseClosedHeavy]) {
    assert.equal(base.locked, 150);
    assert.ok(base.shotsAllowed > 0, 'Front-facing base armor should permit fire for both calibers');
  }
  for (const post of [replay.outpost, replay.outpostNear]) {
    assert.deepEqual(new Set(post.plates), new Set([0, 1, 2]));
    assert.ok(post.shotsAllowed > 0);
  }
});
