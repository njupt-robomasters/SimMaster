import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { cleanHistory, join, noBlocking, open, ready, setup, stable } from './room.mjs';

const trigger = '[data-room-capsule-trigger]';
const members = '[data-room-tab="members"]';
const input = '[data-room-name-input]';
const saved = "JSON.parse(localStorage.getItem('simmaster.prefs.v1'))?.roomName";
const pref = name => `(${saved} || '') === ${JSON.stringify(name)}`;

async function clickLabel(page, label) {
  const xy = await page.until(`(() => {
    const el = [...document.querySelectorAll('button')].find(b => b.innerText.trim() === ${JSON.stringify(label)});
    if (!el || el.disabled) return false;
    el.scrollIntoView({block: 'nearest'});
    const b = el.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    return el.contains(document.elementFromPoint(x, y)) && {x, y};
  })()`, 4000);
  await page.mouse('mouseMoved', 'none', 0, xy);
  await page.mouse('mousePressed', 'left', 1, xy);
  await page.mouse('mouseReleased', 'left', 0, xy);
}

async function openSettings(page) {
  await page.click(trigger);
  await page.click('[data-room-tab="settings"]');
}

async function createPage(page) {
  await page.click('nav[aria-label="Main Menu"] button:first-child');
  await clickLabel(page, '开放联机');
  await page.until(`!!document.querySelector('${input}')`);
}

export async function roomNames(ctx) {
  const [owner, guest] = ctx.players;
  const name = '联调 · 蓝队 03', renamed = '练习赛 🏆 / 复测';
  await createPage(owner);
  assert.equal(await owner.eval(`document.querySelector('${input}').placeholder`), 'Owner的房间');
  await owner.fill(input, name);
  await owner.shot('create-custom');
  await clickLabel(owner, '创建房间并加入');
  const code = await owner.until(`state().screen === 'arena' && ${ready} && room().isHost && room().roomCode`, 30000);
  assert.equal(await owner.eval('room().roomName'), name);
  await owner.until(pref(name));
  await join(guest, code);
  await stable(ctx.players, [0, 0]);
  await openSettings(owner);
  await openSettings(guest);
  await owner.fill(input, renamed);
  await owner.click('[data-room-name-save]');
  await owner.until(pref(renamed));
  await guest.until(`document.querySelector('[data-room-name-value]')?.textContent === ${JSON.stringify(renamed)}`);
  assert.equal(await guest.eval(`mp.renameRoom('guest edit')`), false);
  assert.equal(await guest.eval(`!!document.querySelector('${input}')`), false);
  assert.ok(await guest.eval(pref('')));
  await owner.shot('rename');
  await guest.shot('readonly');
  // Re-open the same site in a fresh tab. Its localStorage is shared but the
  // sessionStorage resume key is not. No test hook writes a name into preferences.
  const next = await open(ctx.browsers[0], ctx, 'Reopen', true);
  await createPage(next);
  assert.equal(await next.eval(`document.querySelector('${input}').value`), renamed);
  await next.shot('remembered');
  ctx.pages.delete(next);
  await next.close();
  await owner.fill(input, '');
  await owner.click('[data-room-name-save]');
  await owner.until(pref(''));
  await guest.until("room().roomName === 'Owner的房间'");
  await owner.shot('default-restored');
  await stable(ctx.players, [0, 0]);
  ctx.record('roomName', { created: name, renamed, cleared: true });
}

export async function actingHost(ctx) {
  const [owner, acting, next] = ctx.players;
  const code = await setup(ctx, [3, 103, 1]);
  const epoch = await owner.eval('room().epoch');
  await owner.eval('cmd.leaveRoom()');
  await stable([acting, next], [103, 1]);
  assert.equal(await acting.eval('room().ownerUid'), owner.uid);
  await cleanHistory([acting, next]);
  await acting.click(trigger);
  await acting.click(members);
  const action = '[data-member-transfer-btn="' + next.uid + '"]';
  await acting.click(action, true);
  assert.equal(await acting.eval(`document.querySelector('${action}').title`), '转交代理房主');
  await acting.shot('acting-transfer-hover');
  await acting.click(action);
  await stable([next, acting], [1, 103]);
  await wait(600);
  for (const p of [acting, next]) {
    assert.equal(await p.eval('room().ownerUid'), owner.uid, 'Temporary handover changed the owner');
    assert.equal(await p.eval('room().epoch'), epoch + 2);
    assert.ok(await p.eval(`probe.notices.every(n => n.members.filter(([, , online]) => online).length === 2)`));
    await p.shot('acting-transfer');
  }
  await noBlocking([acting, next], true);
  // Reclaim may finish between two UI samples. Require the final hosting state
  // even when the transient guest state was never visible to the probe.
  await join(owner, code, '', 'hosting');
  await owner.until(`room().isHost && room().epoch === ${epoch + 3}`);
  const seat = await owner.eval('session.getLocalRobotId()');
  await stable([owner, next, acting], [seat, 1, 103]);
  for (const p of ctx.players) assert.equal(await p.eval('room().ownerUid'), owner.uid);
  ctx.record('temporaryHost', { initialEpoch: epoch, finalEpoch: epoch + 3, reclaimed: true });
}
