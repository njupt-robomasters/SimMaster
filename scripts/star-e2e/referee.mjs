import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { host, join, seat, setup, small, stable } from './room.mjs';

const respawn = '[data-respawn-screen]';
const both = (ctx, expression, timeout = 5000) =>
  Promise.all(ctx.players.map(p => p.until(expression, timeout)));

async function start(ctx) {
  await ctx.players[0].eval("cmd.applyRefereeCommand('start-running')");
  await both(ctx, 'match().stage===4');
}

async function local(ctx, page, key, field, amount) {
  const before = await page.eval('match().' + field);
  await page.key(key);
  await page.until(`!!document.querySelector('[data-supply-backdrop="ammo"]')`, 3000);
  await page.shot(key + '-local');
  await page.key('Enter');
  await page.until(`!!document.querySelector('[data-supply-step2]')`, 2000);
  await page.shot(key + '-quote');
  await page.key('KeyY');
  await page.until(`!document.querySelector('[data-supply-backdrop]')`);
  await both(ctx, 'match().' + field + ' === ' + (before + amount));
  assert.ok(await page.eval('!robot(state().selectedRobotId).pendingAmmoDelaySeconds'));
  ctx.record(key, { field, before, purchased: before + amount });
}

async function remote(page, kind) {
  await page.key('KeyH');
  const selector = '[data-remote-card="' + kind + '"]';
  await page.click(selector, true);
  await page.shot(kind + '-remote');
  await page.click(selector);
  await page.until(`!!document.querySelector('[data-remote-step2]')`);
  await page.key('KeyY');
  await page.until(`!document.querySelector('[data-supply-backdrop]')`);
}

export async function exchange(ctx) {
  const [owner, guest] = ctx.players;
  await setup(ctx, [1, 103]);
  await start(ctx);
  for (const page of ctx.players) {
    ctx.record(page.name + '-zone', await page.eval(`(() => {
      const r = robot(state().selectedRobotId);
      return { mask:r.rfidMask1, zone:r.activeZoneMask, supply:r.inSupplyZone, ammo:r.ammoRemaining };
    })()`));
  }
  await local(ctx, guest, 'KeyO', 'blueAmmoPurchased', 50);
  await local(ctx, owner, 'KeyI', 'redAmmo42Purchased', 5);
  await guest.until('!(robot(103).outOfCombatSeconds > 0)', 10000);
  await remote(guest, 'ammo17');
  await both(ctx, 'robot(103).pendingAmmoAmount === 100');
  const before = await owner.eval('robot(103).ammoRemaining');
  await remote(guest, 'hp');
  await both(ctx, 'robot(103).pendingHealDelaySeconds > 0 && robot(103).pendingAmmoDelaySeconds > 0');
  await guest.shot('concurrent-orders');
  await both(ctx, '!robot(103).pendingAmmoDelaySeconds && !robot(103).pendingHealDelaySeconds', 12500);
  await both(ctx, 'robot(103).ammoRemaining === ' + (before + 100) + ' && match().blueAmmoPurchased === 150');
  await stable(ctx.players, [1, 103]);
  ctx.record('remoteDelivered', { rounds: before + 100, bought: 150 });
}

export async function revival(ctx) {
  const [owner, guest] = ctx.players;
  await setup(ctx);
  await start(ctx);
  await owner.eval("cmd.applyRefereeCommand('set-hp', 103, 0)");
  await both(ctx, 'robot(103).canBuyRespawn');
  await guest.until(`!!document.querySelector('[data-respawn-buyback-btn]:enabled')`);
  await guest.key('KeyY');
  await wait(160);
  assert.equal(await owner.eval('robot(103).hp'), 0);
  const { gold, cost } = await guest.eval('({gold:match().blueGold,cost:robot(103).buyRespawnCost})');
  assert.ok(cost > 0 && cost <= gold);
  await guest.shot('buyback-ready');
  await guest.key('F1');
  await both(ctx, 'robot(103).isAlive && robot(103).hp === robot(103).maxHp');
  await guest.until(`!document.querySelector('${respawn}')`);
  assert.equal(await owner.eval('match().blueGold'), gold - cost);
  await guest.shot('buyback-paid');
  await owner.eval("cmd.applyRefereeCommand('set-hp', 3, 0)");
  await owner.until(`!!document.querySelector('${respawn}')`);
  await owner.until(`!!document.querySelector('[data-respawn-free-btn]:enabled')`, 23000);
  await owner.shot('free-ready');
  const pre = await owner.eval('match().redGold');
  await owner.key('F1');
  await wait(200);
  assert.equal(await owner.eval('robot(3).hp'), 0);
  await owner.key('KeyY');
  await both(ctx, 'robot(3).isAlive && robot(3).hp > 0');
  assert.equal(await owner.eval('match().redGold'), pre);
  await owner.until(`!document.querySelector('${respawn}')`);
  await owner.shot('free-confirmed');
  await stable(ctx.players, [3, 103]);
  ctx.record('revival', { paid: cost, earlyFreeRejected: true, latePurchaseRejected: true });
}

export async function automatic(ctx) {
  const [owner, guest] = ctx.players;
  const code = await host(owner, '', small);
  await join(guest, code);
  await seat(owner, 3);
  await seat(guest, 103);
  await stable(ctx.players, [3, 103]);
  await start(ctx);
  for (const seconds of [5, 10]) {
    await owner.eval("cmd.applyRefereeCommand('set-hp', 103, 0)");
    await both(ctx, 'robot(103).hp === 0 && robot(103).respawnTotalSeconds === ' + seconds);
    await guest.until(`!!document.querySelector('${respawn}')`);
    await guest.shot('automatic-countdown-' + seconds);
    await guest.key('F1');
    await guest.key('KeyY');
    await wait(200);
    assert.equal(await owner.eval('robot(103).hp'), 0);
    await both(ctx, 'robot(103).isAlive && robot(103).hp > 0', seconds * 1600 + 5000);
    await guest.until(`!document.querySelector('${respawn}')`);
    await guest.shot('automatic-revived-' + seconds);
  }
  ctx.record('automatic', { delays: [5, 10] });
}
