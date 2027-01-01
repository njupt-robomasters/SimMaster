import { drive, game } from './motion.mjs';
import { exchange, revival, automatic } from './referee.mjs';
import { admin } from './admin.mjs';
import { actingHost, roomNames } from './management.mjs';
import { settings } from './settings.mjs';
import { checkDiagnostics, checkReclaimed, guestOffline, lag, ownerReload } from './recovery.mjs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import {
  host, lobby, submit, join, seat, setup, stable, members, closeTab,
  noBlocking, cleanHistory, open, reload, ready,
} from './room.mjs';

const invalid = Buffer.from([0xff, 0, 0x80, 0x90]);
async function lobbyUI(ctx) {
  const [owner, guest] = ctx.players;
  const code = await host(owner, 'star');
  await lobby(guest);
  await guest.until(`!!document.querySelector('[data-lobby-room-row="${code}"]')`);
  const summary = '[data-lobby-other-versions] > summary';
  const row = '[data-lobby-other-room="654321"]';
  assert.equal(await guest.eval(`!!document.querySelector('${summary}')`), false);
  for (const b of ctx.brokers) b.publish('simmaster/v1/lobby/9.9.9/654321', invalid);
  await guest.until(`!!document.querySelector('${summary}')`);
  assert.equal(await guest.eval(`document.querySelector('[data-lobby-other-versions]').open`), false);
  await guest.click(summary);
  await guest.until(`document.querySelector('${row} button')?.disabled`);
  const ui = await guest.eval(`({
    other: document.querySelector('${row}').innerText,
    primary: [...document.querySelectorAll('[data-lobby-room-row]')].map(e => e.dataset.lobbyRoomRow),
    count: document.querySelector('[data-lobby-member-count]').innerText,
    text: document.body.innerText,
  })`);
  assert.deepEqual(ui.primary, [code]);
  assert.match(ui.other, /#654321 · v9\.9\.9/);
  assert.match(ui.count, /^1 人在线$/);
  assert.match(ui.text, /NAT/);
  assert.doesNotMatch(ui.text, /1\s*\/\s*14/);
  await guest.shot('lobby');
  const version = await owner.eval('state().currentRoom.protocolVersion');
  ctx.published = (broker, { topic }) => {
    if (topic === 'simmaster/v1/room/' + encodeURIComponent(version) + '/654321') broker.publish('simmaster/v1/room/9.9.9/654321', invalid);
  };
  const entered = await submit(guest, '654321');
  await guest.until(`document.body.innerText.includes('房间版本 (v9.9.9) 与当前客户端 (${version}) 不一致，无法加入')`, 1200, 10);
  const versionMs = Date.now() - entered;
  ctx.record('versionMismatchMs', versionMs);
  assert.ok(versionMs < 500);
  await guest.shot('other-version');
  const wrong = await submit(guest, code, 'wrong');
  await guest.until(`document.body.innerText.includes('房间密码错误')`, 1500, 10);
  const wrongMs = Date.now() - wrong;
  ctx.record('wrongPasswordMs', wrongMs);
  assert.ok(wrongMs < 1000);
  await guest.shot('wrong-password');
  assert.equal(await owner.eval('room().members.length'), 1);
  // Leave both PCs open but withhold WELCOME so the guest times out on a stuck session.
  await guest.eval('probe.muteIncoming=true');
  await submit(guest, code, 'star');
  await guest.until(`document.querySelector('[data-room-dialog="host"]')?.innerText.includes('暂时无法连接房主')`, 12000);
  await guest.shot('connect-timeout');
  assert.ok(await guest.eval('openChannels() === 4 && probe.dropped > 0'));
  const previous = await guest.eval('probe.muteIncoming=false;probe.rtc.length');
  await guest.click('[data-room-retry]');
  await guest.until(`!document.querySelector('[data-room-dialog="host"]') && probe.rtc.length > ${previous}`, 1500);
  await guest.until(`state().screen === 'arena' && ${ready} && room().status === 'connected'`, 30000);
  await stable(ctx.players, [0,0]);
  ctx.record('retryCreatedPC', await guest.eval('probe.rtc.length') > previous);
}

async function smoke(ctx) {
  const [owner, guest] = ctx.players;
  await setup(ctx);
  await members(ctx, ...ctx.players);
  const epoch = await guest.eval('room().epoch');
  await owner.key('Escape');
  await owner.until(`document.querySelector('[data-arena-esc-message]')?.innerText.includes('移交')`);
  await owner.shot('leave');
  // Ignore the close fallback. Only the host's ordered Ch3 LEAVE can trigger immediate handover.
  await guest.eval(`[...probe.channels].find(ch=>ch.label==='ch3').onclose=null`);
  await cleanHistory([guest]);
  const start = Date.now();
  await owner.click('[data-arena-esc-confirm]');
  const promoted = await guest.until(`probe.notices.find(n=>n.host==='${guest.uid}'&&n.epoch===${epoch+1})?.at`, 1000);
  ctx.record('leavePromoteMs', promoted-start);
  assert.ok(promoted-start < 250);
  await owner.until(`state().screen==='menu' && !room().roomCode`);
  await stable([guest], [103]);
  assert.ok(await guest.eval('probe.notices.every(n=>!n.notice)'));
  await guest.shot('after-leave');
}

async function closeHost(ctx) {
  const [owner, next, ...others] = ctx.players;
  const seats = others.length ? [3,103,1] : [3,103];
  await setup(ctx, seats);
  const previous = await next.eval('room().epoch');
  const rest = [next,...others];
  await cleanHistory(rest);
  const start = await closeTab(ctx, owner);
  const promoted = await next.until(`probe.notices.find(n => n.host === '${next.uid}' && n.epoch === ${previous+1})?.at`, 5000);
  ctx.record('promoteMs', promoted - start);
  assert.ok(promoted - start < (others.length ? 2000 : 250));
  await stable(rest, seats.slice(1));
  const elapsed = Date.now() - start;
  ctx.record('convergeMs', elapsed);
  if (others.length) {
    assert.ok(elapsed < 2000);
    assert.ok(await next.eval(`probe.notices.every(n=>n.members.some(([uid,,online])=>uid==='${others[0].uid}'&&online))`),
      'Third player marked offline during handover');
  }
  await noBlocking(rest, true);
  await next.shot('promoted');
  await drive(ctx, rest, seats.slice(1), 2500);
}

async function offline(ctx) {
  const [a, b] = ctx.players;
  const code = await host(a);
  const [one, two] = ctx.brokers;
  one.setOnline(false);
  ctx.record('oneBrokerJoinMs', await join(b, code));
  await seat(a, 3);
  await seat(b, 103);
  await stable(ctx.players, [3,103]);
  await cleanHistory(ctx.players);
  await wait(2300);
  await noBlocking(ctx.players);
  const start = Date.now();
  two.setOnline(false);
  await Promise.all(ctx.players.map(p => p.until(
    `document.querySelector('[data-room-connection-hint]')?.innerText.includes('连接波动')`, 3200)));
  await b.shot('signal-warning');
  await Promise.all(ctx.players.map(p => p.until(
    `document.querySelector('[data-room-dialog="signal"]')?.innerText.includes('无法连接信令服务器')`, 5000)));
  for (const p of ctx.players) {
    const times = await p.eval(`probe.notices.filter(n=>n.notice?.reason==='signal')`);
    const yellow = times.find(n => !n.notice.blocking)?.at - start;
    const blocked = times.find(n => n.notice.blocking)?.at - start;
    ctx.record(p.name + 'SignalMs', { yellow, blocked });
    assert.ok(yellow >= 1950 && yellow < 2800 && blocked >= 5950 && blocked < 6800);
    assert.equal(await p.eval('mp.isMutationFrozen()'), true);
  }
  await a.shot('signal-blocked');
  two.setOnline(true);
  const retry = Date.now();
  await a.click('[data-room-retry]');
  await a.until('!mp.isMutationFrozen()', 1100);
  ctx.record('hostSignalRetryMs', Date.now()-retry);
  await stable(ctx.players, [3,103], 4500);
  one.setOnline(true);
  await drive(ctx, ctx.players, [3,103], 2500);
}

async function silence(ctx, long = false) {
  const [a, b, c] = ctx.players;
  const seats = [3,103,1];
  const password = 'handover47';
  const code = await setup(ctx, seats, password);
  const epoch = await b.eval('room().epoch');
  await a.eval(`probe.presence = [];
    mp.onParticipantPresence(event => {
      if (room().isHost) probe.presence.push({ kind: event.kind, robotId: event.robotId });
    }); true`);
  const cut = async value => {
    await a.eval('probe.cut=' + value);
    for (const broker of ctx.brokers) broker.setOnline(!value, a.name);
  };
  await cleanHistory(ctx.players);
  await cut(true);
  await b.until(`!!document.querySelector('[data-room-connection-hint]')`, 2500);
  await b.shot('host-warning');
  await cut(false);
  // The 1.5 s host warning can clear before the 2 s signal notice even appears.
  const topic = 'simmaster/v1/room/' + encodeURIComponent(await a.eval('state().currentRoom.protocolVersion')) + '/' + code;
  const resumed = () => ctx.brokers.some(broker => broker.subscribed(a.name, topic));
  const deadline = Date.now() + 4500;
  while (!resumed() && Date.now() < deadline) await wait(50);
  assert.ok(resumed(), 'Owner did not resubscribe between outages');
  await stable(ctx.players, seats);
  assert.equal(await b.eval('room().epoch'), epoch);
  assert.ok(await a.eval('probe.dropped > 0'));
  await noBlocking(ctx.players, true);
  await wait(1100);
  await cleanHistory(ctx.players);
  const start = Date.now();
  await cut(true);
  const promoted = await b.until(`probe.notices.find(n=>n.host==='${b.uid}'&&n.epoch===${epoch+1})?.at`, 5000);
  ctx.record('silentPromoteMs', promoted - start);
  assert.ok(promoted - start >= 2400 && promoted - start < 3500);
  await stable([b,c], seats.slice(1), 2500);
  await noBlocking([b,c], true);
  if (long) {
    await a.until(`!!document.querySelector('[data-room-dialog="signal"]')`, 4500);
    await a.shot('isolated-owner');
  }
  const recovery = Date.now();
  await cut(false);
  const reclaimed = await a.until(`probe.notices.find(n=>n.host==='${a.uid}'&&n.epoch===${epoch+2})?.at`);
  ctx.record('ownerReclaimedMs', reclaimed - recovery);
  await checkReclaimed(ctx, epoch);
  const presence = await a.eval('probe.presence');
  ctx.record('isolatedHostPresence', presence);
  assert.deepEqual(presence, [], 'The isolated host must not report its own outage as other pilots disconnecting');
  await drive(ctx, ctx.players, seats, 2400);
  await checkDiagnostics(ctx, code, password);
}

async function sessions(ctx) {
  const [a,b] = ctx.players;
  const code = await host(a, 'star');
  await seat(a, 3);
  const joins = [];
  for (let i = 0; i < 5; ++i) {
    joins.push(await join(b, code, 'star'));
    await b.eval('cmd.leaveRoom()');
    await stable([a],[3]);
  }
  ctx.record('rapidJoinsMs', joins);
  await join(b, code, 'star');
  await seat(b, 103);
  await stable(ctx.players, [3,103]);
  await a.eval(`cmd.setMemberAdmin('${b.uid}', true)`);
  await b.until('pilot()?.isAdmin');
  const seq = await b.eval('pilot().joinSeq');
  const replacement = await open(ctx.browsers[1], ctx, 'Replacement', true);
  assert.equal(replacement.uid, b.uid);
  await join(replacement, code, 'star');
  await b.until(`document.querySelector('[data-room-dialog="replaced"]')?.innerText.includes('当前身份已在其他设备登录')`);
  await b.shot('replaced');
  await stable([a,replacement], [3,103]);
  assert.ok(await replacement.eval('pilot().isAdmin'));
  assert.equal(await replacement.eval('pilot().joinSeq'), seq);
  await replacement.shot('inherited');
  const start = await closeTab(ctx, replacement);
  await stable([a],[3],4500);
  ctx.record('forcedExitMs', Date.now() - start);
  await a.shot('guest-gone');
}

async function impaired(ctx) {
  const [a,b,c] = ctx.players;
  const code = await host(a);
  for (const broker of ctx.brokers) broker.impair(300, 0.15);
  ctx.record('joinMs', await join(b, code));
  ctx.record('thirdMs', await join(c, code));
  await stable(ctx.players, [0,0,0]);
  for (const broker of ctx.brokers) broker.impair();
  const dropped = ctx.brokers.map(broker => broker.stats.dropped);
  assert.ok(dropped.reduce((n,d) => n+d, 0) > 0);
  ctx.record('dropped', dropped);
}

async function refresh(ctx) {
  const [owner, guest] = ctx.players;
  const code = await setup(ctx, [3,103], 'star');
  const pwd = 'new273';
  const seq = await guest.eval('pilot().joinSeq');
  await cleanHistory(ctx.players);
  await owner.eval(`cmd.setMemberAdmin('${guest.uid}', true); mp.setRoomAccess({password:'${pwd}'})`);
  await guest.until('pilot().isAdmin');
  await wait(1200);
  await noBlocking(ctx.players);
  const start = Date.now();
  await reload(guest, code, pwd);
  await stable(ctx.players, [3,103]);
  assert.equal(await guest.eval('pilot().joinSeq'), seq);
  assert.ok(await guest.eval('pilot().isAdmin'));
  ctx.record('refreshAndResumeMs', Date.now() - start);
  await guest.shot('reloaded');
}

async function authority(ctx) {
  const [a,b,c] = ctx.players;
  await setup(ctx, [3,103,1]);
  const epoch = await a.eval('room().epoch');
  await cleanHistory(ctx.players);
  const start = Date.now();
  assert.ok(await a.eval(`cmd.transferHost('${b.uid}')`));
  await stable([b,a,c], [103,3,1]);
  ctx.record('transferMs', Date.now() - start);
  await wait(1000);
  await noBlocking(ctx.players, true);
  for (const p of ctx.players) {
    assert.ok(await p.eval('probe.notices.every(n => n.members.filter(([, , online]) => online).length === 3)'),
      p.name + ' saw online players disappear during a manual handover');
  }
  for (const p of ctx.players) assert.ok(await p.eval(
    `room().ownerUid === '${b.uid}' && room().hostUid === '${b.uid}' && room().epoch === ${epoch+1}`));
  assert.doesNotMatch(await a.eval('document.body.innerText'), /已接任代理房主/);
  await b.eval(`cmd.kickMember('${c.uid}')`);
  await c.until(`document.querySelector('[data-room-dialog="kicked"]')?.innerText.includes('已被房主移出房间')`);
  await c.shot('kicked');
  await stable([b,a], [103,3]);
  await b.eval('mp.closeRoom()');
  await a.until(`document.querySelector('[data-room-dialog="closed"]')?.innerText.includes('房间已关闭')`);
  await a.shot('closed');
}

export const scenarios = {
  exchange: { count: 2, check: exchange },
  revival: { count: 2, check: revival },
  automatic: { count: 2, check: automatic },
  admin: { count: 2, check: admin },
  roomNames: { count: 2, check: roomNames },
  settings: { count: 1, check: settings },
  actingHost: { count: 3, check: actingHost },
  guestOffline: { count: 2, check: guestOffline },
  ownerReload: { count: 3, check: ownerReload },
  duo: { count: 2, check: game },
  game: { count: 3, check: game },
  offline: { count: 2, check: offline },
  handover: { count: 3, check: silence },
  long: { count: 3, check: ctx => silence(ctx, true) },
  sessions: { count: 2, check: sessions },
  refresh: { count: 2, check: refresh },
  authority: { count: 3, check: authority },
  lag: { count: 2, check: lag },
  loss: { count: 3, check: impaired },
  smoke: { count: 2, check: smoke },
  lobby: { count: 2, check: lobbyUI },
  pair: { count: 2, check: closeHost },
  trio: { count: 3, check: closeHost },
};
