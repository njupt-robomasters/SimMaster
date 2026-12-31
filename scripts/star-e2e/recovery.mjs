import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { drive } from './motion.mjs';
import { cleanHistory, noBlocking, reload, setup, stable } from './room.mjs';

const trigger = '[data-room-capsule-trigger] > span:last-child';

/** A guest loses both MQTT and application traffic. The host and its PC remain alive. */
export async function guestOffline(ctx) {
  const [host, guest] = ctx.players;
  await setup(ctx);
  const epoch = await host.eval('room().epoch');
  const remote = `room().members.find(m=>m.uid==='${guest.uid}')`;
  const badge = `document.querySelector('[data-member-link-badge="${guest.uid}"]')?.textContent`;
  await host.click(trigger);
  await host.click('[data-room-tab="members"]');
  await host.until(`${badge}?.includes('局域网直连')`);
  await cleanHistory(ctx.players);
  const start = Date.now();
  await guest.eval('probe.cut=true');
  for (const broker of ctx.brokers) broker.setOnline(false, guest.name);
  await host.until(`${remote}?.isOnline === false && ${badge} === '重连中'`, 4200);
  const offlineMs = Date.now() - start;
  assert.ok(offlineMs > 2400 && offlineMs < 3500);
  await host.shot('guest-offline');
  await guest.until(`document.querySelector('[data-room-dialog="signal"]')?.innerText.includes('无法连接信令服务器')`, 5000);
  await guest.shot('guest-frozen');
  const frozenMs = Date.now() - start;
  assert.ok(frozenMs >= 5950 && frozenMs < 7000);
  assert.ok(await guest.eval('mp.isMutationFrozen() && probe.dropped > 0'));
  const restored = Date.now();
  for (const broker of ctx.brokers) broker.setOnline(true, guest.name);
  // A real browser can recover MQTT before the first new data-channel packet arrives.
  await guest.until('!mp.isMutationFrozen()', 2500);
  await wait(170);
  await guest.eval('probe.cut=false');
  await stable(ctx.players, [3,103], 4500);
  await host.until(`${remote}.connectionPath==='lan' && /局域网直连.*ms/.test(${badge})`);
  const recoveryMs = Date.now() - restored;
  const { isOnline, connectionPath, rttMs } = await host.eval(remote);
  ctx.record('guestOutage', { offlineMs, frozenMs, recoveryMs, isOnline, connectionPath, rttMs });
  assert.ok(isOnline && Number.isFinite(rttMs) && rttMs >= 0);
  for (const p of ctx.players) assert.ok(await p.eval(
    `room().epoch === ${epoch} && probe.notices.every(n=>n.host==='${host.uid}' && n.epoch===${epoch})`));
  await noBlocking([host], true);
  await host.shot('guest-back');
  await host.click(trigger);
  const before = await host.eval('probe.fireReports');
  await drive(ctx, ctx.players, [3,103], 3500);
  assert.ok(await host.eval('probe.fireReports') > before);
}

/** Reload the original owner in the same tab while its successor keeps playing. */
export async function ownerReload(ctx) {
  const [owner, next, third] = ctx.players;
  const code = await setup(ctx, [3,103,1], 'owner826');
  const epoch = await owner.eval('room().epoch');
  const seq = await owner.eval('pilot().joinSeq');
  await cleanHistory([next, third]);
  const start = Date.now();
  await reload(owner, code, 'owner826');
  const order = [next, owner, third], seats = [103,3,1];
  await stable(order, seats);
  const promoted = await next.eval(`probe.notices.find(n=>n.host==='${next.uid}')?.at`);
  ctx.record('ownerReload', { promotedMs: promoted-start, rejoinMs: Date.now()-start });
  assert.ok(promoted >= start && promoted-start < 2000);
  for (const p of order) assert.ok(await p.eval(
    `room().ownerUid === '${owner.uid}' && room().epoch === ${epoch+1} && room().isHost === ${p === next}`));
  assert.equal(await owner.eval('pilot().joinSeq'), seq);
  await noBlocking([next, third], true);
  await owner.click(trigger);
  await owner.until(`document.querySelector('[data-reclaim-host]')?.innerText==='收回房主'`);
  await owner.shot('owner-as-guest');
  await owner.click(trigger);
  const before = await next.eval('probe.fireReports');
  await drive(ctx, order, seats, 3000);
  assert.ok(await next.eval('probe.fireReports') > before);
}
