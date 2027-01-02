import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { configure, observe } from './probes.mjs';

export const full = 'rmuc2027_7v7', small = 'rmul2027_3v3';
export const ready = `!document.querySelector('[data-splash-percent]') && !!document.querySelector('canvas[data-arena-visual-ready="true"]')`;
export const clear = `!document.querySelector('[data-room-dialog],[data-room-connection-hint]') && !room().connectionNotice`;

export async function open(browser, ctx, name, duplicate = false) {
  const page = await browser.page(name);
  ctx.pages.add(page);
  const urls = ctx.brokers.map(b => b.url(name));
  await page.command('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + configure.toString() + ')(' + JSON.stringify(urls) + ')',
  });
  await page.command('Page.navigate', { url: ctx.origin });
  await page.until(`window.__SIMMASTER_DIAG__?.getState().screen === 'menu' && ${ready}`, 80000, 200);
  await page.eval('(' + observe.toString() + ')()');
  if (!duplicate) {
    const id = await page.eval(`__SIMMASTER_DIAG__.verifyIdentityRoundTrip(${JSON.stringify(name)})`);
    assert.ok(id.matched);
  }
  page.uid = await page.until('state().identity?.publicPlayerId');
  return page;
}

export async function reload(page, code, password, status = 'connected') {
  const expected = createHash('sha256').update(code + ':' + password).digest('hex');
  await page.until(`JSON.parse(sessionStorage.getItem('SIMMASTER_SESSION_V2'))?.pwdHash === '${expected}'`);
  assert.equal(await page.eval(`JSON.stringify(sessionStorage).includes('${password}') ||
    JSON.stringify(localStorage).includes('${expected}') || JSON.stringify(localStorage).includes('${password}')`), false);
  await page.command('Page.reload', { ignoreCache: false });
  await page.until(`performance.getEntriesByType('navigation')[0]?.type === 'reload' &&
    window.__SIMMASTER_DIAG__?.getState().screen === 'arena' && ${ready}`, 65000, 200, true);
  await page.eval('(' + observe.toString() + ')()');
  await page.until(`room().roomCode === '${code}' && room().status === '${status}' && pilot()?.isOnline`);
}

export async function lobby(page) {
  await page.eval(`__SIMMASTER_DIAG__.setScreen('lobby')`);
  await page.until(`!!document.querySelector('[data-lobby-room-code-input]')`);
}

export async function host(page, password = '', arenaId = full) {
  const params = { roomName: '星型联机测试', arenaId, venueId: arenaId === full ? 'shenzhen_bay_sports_center_gymnasium' : 'none',
    password, rules: { allowDirectControl: true } };
  await page.eval(`cmd.createRoom(${JSON.stringify(params)})`);
  return page.until(`state().screen === 'arena' && ${ready} && room().isHost && room().roomCode`, 30000);
}

export async function submit(page, code, password = '') {
  await page.fill('[data-lobby-room-code-input]', code);
  await page.fill('[data-lobby-room-password-input]', password);
  const start = Date.now();
  await page.click('[data-lobby-join-code-btn]');
  return start;
}

export async function join(page, code, password = '', status = 'connected') {
  await lobby(page);
  const start = await submit(page, code, password);
  await page.until(`state().screen === 'arena' && ${ready} && room().roomCode === '${code}' &&
    room().status === '${status}' && pilot()?.isOnline && ${clear}`, 30000);
  return Date.now() - start;
}

export async function seat(page, robotId) {
  await page.eval(`cmd.selectSeat(${robotId}, ${robotId ? 0 : 1}, 'direct')`);
  await page.until(`state().selectedRobotId === ${robotId} && session.getLocalRobotId() === ${robotId} &&
    pilot()?.robotId === ${robotId} && ${ready}`, 25000);
  if (robotId) {
    await page.until(`state().cameraMode <= 2 && robot(${robotId})?.isOnline && session.getPerformanceStats().physicsHz > 0`);
  }
}

/** Check the actual renderer and referee as well as the online list, including vacant seats. */
export async function stable(players, seats, budget = 15000) {
  const expected = JSON.stringify(seats.filter(Boolean).sort((a,b) => a-b).join(','));
  const uids = JSON.stringify(players.map(p => p.uid).sort().join(','));
  const test = `(() => {
    const ids = xs => xs.map(r=>r.robotId).filter(Boolean).sort((a,b)=>a-b).join(',');
    const list = room().members.filter(m=>m.isOnline);
    return ${clear} && room().hostUid === '${players[0].uid}' &&
      list.map(m=>m.uid).sort().join(',') === ${uids} && ids(list) === ${expected} &&
      ids(match().robots.filter(r=>r.isOnline)) === ${expected} && ids(robots()) === ${expected};
  })()`;
  await Promise.all(players.map((p, i) => p.until(`${test} && openChannels() === ${i ? 4 : 4 * (players.length-1)} &&
    session.getLocalRobotId() === ${seats[i]} && state().selectedRobotId === ${seats[i]}`, budget)));
}

export async function setup(ctx, seats = [3,103], password = '') {
  const players = ctx.players;
  const code = await host(players[0], password);
  for (const player of players.slice(1)) await join(player, code, password);
  for (const [i, id] of seats.entries()) if (id) await seat(players[i], id);
  await stable(players, seats);
  await wait(300);
  return code;
}

export async function members(ctx, page, guest) {
  const link = '[data-member-link-badge="' + guest.uid + '"]';
  await page.click('[data-room-capsule-trigger] > span:last-child');
  await page.click('[data-room-tab="members"]');
  await page.until(`/ms/i.test(document.querySelector('${link}')?.textContent ?? '')`);
  const text = await page.eval(`document.querySelector('[data-room-popover]').innerText`);
  assert.doesNotMatch(text, /拓扑|重连中/);
  await page.until(`document.querySelectorAll('[data-member-nat]').length >= 2`);
  const route = await page.eval(`room().members.find(m=>m.uid==='${guest.uid}')`);
  assert.equal(route.connectionPath, 'lan');
  assert.ok(Number.isFinite(route.rttMs));
  ctx.record('memberPath', { path: route.connectionPath, rttMs: route.rttMs });
  await page.click('[data-member-name="' + guest.uid + '"]', true);
  await page.until(`!!document.querySelector('[data-member-uid-popover="${guest.uid}"]')`);
  await page.shot('members-hover');
  await page.click('[data-room-capsule-trigger] > span:last-child');
  await page.until(`!document.querySelector('[data-room-popover]')`);
}

export async function closeTab(ctx, page) {
  ctx.pages.delete(page);
  const start = Date.now();
  await page.close();
  return start;
}

export async function cleanHistory(players) {
  await Promise.all(players.map(p => p.eval('probe.notices.length=0')));
}

export async function noBlocking(players, transientAllowed = false) {
  for (const p of players) {
    const match = transientAllowed ? 'x.notice?.blocking' :
      `x.notice || x.members.filter(([, , online])=>online).length !== ${players.length}`;
    const issues = await p.eval(`probe.notices.filter(x=>${match})`);
    assert.deepEqual(issues, [], p.name + ' showed a disruption: ' + JSON.stringify(issues.slice(0, 3)));
  }
}
