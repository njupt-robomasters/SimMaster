import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { setup, stable } from './room.mjs';

const capsule = '[data-room-capsule-trigger]';
const panel = '[data-room-popover]';
const menu = '[data-robot-context-menu]';

// Check the actual hit target as well as the CSS rectangle. An opaque sibling can
// cover a control while every coordinate remains within the viewport.
function layout(selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const { x, y, height, width, right, bottom } = el.getBoundingClientRect();
  const at = (px, py) => el.contains(document.elementFromPoint(px, py));
  return {
    x, y, height, width, right, bottom, label: el.innerText.slice(0, 36),
    fits: width > 0 && height > 0 && x >= 0 && y >= 0 && right <= innerWidth && bottom <= innerHeight,
    hit: at(x + width / 2, y + height / 2),
    edges: [at(x + 5, y + height / 2), at(right - 5, y + height / 2)],
  };
}
const bounds = (p, s) => p.eval('(' + layout.toString() + ')(' + JSON.stringify(s) + ')');

async function openAdmin(ctx, player, label) {
  await player.until(`!!document.querySelector('[data-referee-controls]') && !!document.querySelector('${capsule}')`, 5000);
  await wait(120);
  const trigger = await bounds(player, capsule);
  ctx.record(label + '-trigger', trigger);
  await player.shot(label + '-trigger');
  assert.ok(trigger.fits && trigger.hit && trigger.edges.every(Boolean), 'Room settings obscured');
  assert.match(trigger.label, /房间设置/);
  await player.click(capsule);
  await player.until(`!!document.querySelector('${panel}')`, 2000);
  await wait(120);
  const settings = await bounds(player, panel);
  ctx.record(label + '-panel', settings);
  await player.shot(label + '-settings');
  assert.ok(settings.fits && settings.hit, 'Clipped settings');
  for (const tab of ['members', 'formation', 'settings']) {
    const selector = '[data-room-tab="' + tab + '"]';
    const button = await bounds(player, selector);
    assert.ok(button?.fits && button.hit, 'Unreachable tab ' + tab);
    await player.click(selector);
    await player.until(`!!document.querySelector('[data-room-panel-scroll]')`);
    if (tab === 'members') await player.shot(label + '-members');
  }
  await player.click(capsule);
  await player.until(`!document.querySelector('${panel}')`, 1600);
}

async function showMenu(player, id) {
  const selector = '[data-referee-robot="' + id + '"]';
  const pos = await bounds(player, selector);
  const xy = { x: pos.x + pos.width / 2, y: pos.y + pos.height / 2 };
  await player.mouse('mouseMoved', 'none', 0, xy);
  await player.mouse('mousePressed', 'right', 2, xy);
  await player.mouse('mouseReleased', 'right', 0, xy);
  await player.until(`!!document.querySelector('${menu}')`, 2000);
  await wait(120);
  return { xy, pos };
}

async function rightMenu(ctx, player, label, id) {
  const { xy, pos } = await showMenu(player, id);
  const popover = await bounds(player, menu);
  ctx.record(label + '-menu', { xy, popover });
  await player.shot(label + '-menu');
  assert.ok(Math.abs(popover.width - 276) < 1, 'Scaled robot menu');
  assert.ok(Math.abs(popover.x + popover.width / 2 - xy.x) < 1, 'Menu shifted away from its robot');
  assert.ok(Math.abs(popover.y - pos.bottom - 6) < 1, 'Menu moved vertically');
  assert.ok(popover.fits && popover.hit && popover.edges.every(Boolean));
  const onTop = await player.eval(`(() => {
    const m = document.querySelector('${menu}');
    const a = m.getBoundingClientRect();
    const b = document.querySelector('[data-respawn-screen] > *, [data-penalty-screen] > *').getBoundingClientRect();
    const l = Math.max(a.left, b.left), r = Math.min(a.right, b.right);
    const t = Math.max(a.top, b.top), d = Math.min(a.bottom, b.bottom);
    return r > l && d > t && m.contains(document.elementFromPoint((l + r) / 2, (t + d) / 2));
  })()`);
  assert.ok(onTop, 'Menu must cover the mask at their intersection');
  await player.click(menu + ' [aria-label="关闭菜单"]');
}

async function ejection(ctx, host, guest) {
  await showMenu(host, 103);
  await host.click(menu + ' [data-action="red-card"]');
  await host.click(menu + ' [data-action="confirm-red-card"]', true);
  await host.shot('red-card-confirmation');
  await host.click(menu + ' [data-action="confirm-red-card"]');
  await guest.until(`!!document.querySelector('[data-penalty-screen="red"]')`, 4000);
  const sample = `(() => {
    const c = document.querySelector('[data-ejected-frame]');
    if (!c) return null;
    const tmp = document.createElement('canvas');
    tmp.width = 48;
    tmp.height = 24;
    const g = tmp.getContext('2d');
    g.drawImage(c, 0, 0, 48, 24);
    const rgb = g.getImageData(0, 0, 48, 24).data;
    return { state:c.dataset.ejectedFrame, width:c.width,
      colors: new Set(rgb).size, sample:tmp.toDataURL() };
  })()`;
  const before = await guest.eval(sample);
  await guest.shot('red-card');
  assert.ok(before?.state === 'held' && before.width > 200 && before.colors > 20, 'No pre-ejection picture');
  await openAdmin(ctx, guest, 'red-card');
  await rightMenu(ctx, guest, 'red-card', 101);
  await wait(400);
  const after = await guest.eval(sample);
  assert.deepEqual(after, before, 'Red card leaked a newer image');
  ctx.record('redCard', { width: before.width, colors: before.colors, frozen: true });
}

async function speed(ctx, player) {
  await player.eval('__SIMMASTER_DIAG__.triggerTestSlowdown(true)');
  try {
    for (const [width, height] of [[1366, 768], [1024, 576], [844, 390]]) {
      await player.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await player.until("!!document.querySelector('[data-slowdown-status]')");
      await wait(200);
      const a = await bounds(player, '[data-slowdown-status]');
      const b = await bounds(player, '[data-top-chrome-capsule]');
      ctx.record('slowdown-' + width, { a, b });
      await player.shot('slowdown-' + width);
      assert.ok(a.fits && b.fits && (a.right <= b.x || b.right <= a.x || a.y >= b.bottom || b.y >= a.bottom));
    }
  } finally {
    await player.eval('__SIMMASTER_DIAG__.triggerTestSlowdown(false)');
  }
}

export async function admin(ctx) {
  const [host, guest] = ctx.players;
  await setup(ctx);
  await host.eval(`cmd.setMemberAdmin('${guest.uid}', true)`);
  await guest.until('pilot()?.isAdmin');
  await host.eval("cmd.applyRefereeCommand('start-running')");
  for (const p of ctx.players) await p.until('match().stage===4', 6000);
  await speed(ctx, host);
  for (const [i, player] of ctx.players.entries()) {
    const id = i ? 103 : 3;
    const size = i ? { width: 1280, height: 720, deviceScaleFactor: 1.25 } :
      { width: 1366, height: 768, deviceScaleFactor: 1 };
    await player.command('Emulation.setDeviceMetricsOverride', { ...size, mobile: false });
    await wait(200);
    await host.eval(`cmd.applyRefereeCommand('set-hp',${id},0)`);
    await player.until("!!document.querySelector('[data-respawn-screen]')", 4500);
    await openAdmin(ctx, player, player.name + '-death');
    await rightMenu(ctx, player, player.name + '-death', i ? 101 : 1);
    await host.eval(`cmd.applyRefereeCommand('set-hp',${id},200)`);
    await player.until("!document.querySelector('[data-respawn-screen]')", 3000);
    await host.eval(`cmd.applyRefereeCommand('yellow-card',${id})`);
    await player.until("!!document.querySelector('[data-penalty-screen]')", 3000);
    await openAdmin(ctx, player, player.name + '-yellow');
    await rightMenu(ctx, player, player.name + '-yellow', i ? 101 : 1);
    assert.ok(await player.eval('!!document.querySelector("[data-penalty-screen]")'));
  }
  await stable(ctx.players, [3, 103]);
  await ejection(ctx, host, guest);
}
