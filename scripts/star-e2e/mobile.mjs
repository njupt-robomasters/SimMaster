import assert from 'node:assert/strict';
import { cleanHistory, full, join, members, noBlocking, ready, seat, stable } from './room.mjs';
import { actionControls, drag, drivePhone, exists, frame, launch, layout, point, resize, stage, tap, touch } from './mobileInput.mjs';

const drawer = id => '[data-handheld-drawer="' + id + '"]';
const action = id => '[data-handheld-action="' + id + '"]';
const confirm = id => '[data-handheld-confirm="' + id + '"]';
const editor = '[data-testid="touch-layout-editor"]';
const root = 'document.documentElement';
const read = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
const noPanel = '!' + exists('[data-handheld-drawer],[data-handheld-map]');
const menu = 'nav[aria-label="Main Menu"] > button:first-child';

async function phoneProfile(ctx, page) {
  await page.until('state().handheld && navigator.maxTouchPoints >= 3 && matchMedia("(pointer: coarse)").matches');
  const profile = await page.eval(`(() => {
    const {preset, renderScale, shadows, msaa, bloom, planarReflections} = state().renderQuality;
    return {preset, renderScale, shadows, msaa, bloom, planarReflections};
  })()`);
  ctx.record('phoneProfile', profile);
  assert.deepEqual(profile, {
    preset: 'low', renderScale: 0.75, shadows: false, msaa: false, bloom: false, planarReflections: false,
  });
  assert.equal(await page.eval(root + '.hasAttribute("data-mobile-arena")'), false);
}

async function panel(page, id) {
  await point(page, drawer(id) + ' [data-handheld-close]');
  await page.until('!' + exists(stage));
  await frame(page);
  const check = await page.eval(`(() => {
    const root = ${read(drawer(id))};
    const b = root.getBoundingClientRect(), c = root.querySelector('[data-handheld-close]').getBoundingClientRect();
    const controls = [...root.querySelectorAll('button, a, [role=tab], [role=switch], option')]
      .map(el => [el.innerText, el.title, el.getAttribute('aria-label')].join(' '));
    return {
      count: document.querySelectorAll('[data-handheld-drawer]').length,
      fits: b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight &&
        b.width >= innerWidth * 0.6 && b.height >= innerHeight * 0.6 && c.width >= 44 && c.height >= 44,
      modal: root.matches('[role=dialog][aria-modal=true]'),
      hardware: controls.filter(text => /\\b(?:MCU|HIL|VT13)\\b|单片机|固件|外设|示波器|硬件在环/i.test(text)),
    };
  })()`);
  assert.deepEqual(check, { count: 1, fits: true, modal: true, hardware: [] }, id + ' drawer');
}

async function open(page, id) {
  await tap(page, launch(id));
  await panel(page, id);
}

async function close(page) {
  await tap(page, '[data-handheld-close]');
  await page.until(noPanel + ' && ' + exists(stage));
}

async function startup(page, multiplayer = false) {
  await point(page, menu, true);
  await page.shot('menu');
  if (!multiplayer) {
    await resize(page, 667, 375);
    await tap(page, '[data-handheld-menu="home"] nav > button:nth-child(2)', true);
    const code = '[data-handheld-menu="join"] [data-lobby-room-code-input]';
    await point(page, code);
    await page.fill(code, '123456');
    await point(page, '[data-lobby-join-code-btn]');
    assert.ok(await page.eval(`(() => {
      const panel = document.querySelector('.sm-direct-join-fields');
      const bounds = panel.getBoundingClientRect();
      const button = document.querySelector('[data-lobby-join-code-btn]').getBoundingClientRect();
      return panel.scrollTop === 0 && button.height >= 44 && button.bottom <= Math.min(bounds.bottom, innerHeight);
    })()`), 'The join button must fit on the first screen');
    await page.shot('join-667');
    await tap(page, '[data-lobby-back-btn]', true);
    await page.until("state().screen === 'menu'");
    await resize(page, 844, 390);
  }
  await tap(page, menu, true);
  await page.until(`state().screen === 'solo-setup' && ${exists('[data-start-match-minimap-preview="' + full + '"]')}`);
  if (multiplayer) {
    const option = '[data-match-network-mode] button:last-child';
    await tap(page, option, true);
    await page.until(exists(option + '[aria-selected="true"]'));
  }
  await point(page, '[data-start-match-confirm]', true);
  await page.shot(multiplayer ? 'host-setup' : 'solo-setup');
  await tap(page, '[data-start-match-confirm]');
  await page.until(`state().screen === 'arena' && ${ready} && ${exists(stage)}`, 30000);
  if (multiplayer) await page.until('room().isHost && room().roomCode');
  await point(page, touch('btn-camera'));
  assert.equal(await page.eval('state().selectedRobotId'), 0);
  assert.equal(await page.eval(exists([launch('robot'), touch('move-stick'), touch('btn-fire')].join(','))), false);
  await page.shot('spectator');
  await open(page, 'actions');
  assert.deepEqual(await actionKeys(page), ['P']);
  await tap(page, action('P'));
  await panel(page, 'player');
  await page.until(read('[data-login-seat-select]') + '?.value === "3"');
  await page.shot('login');
  await tap(page, '[data-login-logout-btn]', true);
  await driving(page, 3);
}

async function driving(page, seat) {
  await page.until(`state().selectedRobotId === ${seat} && session.getLocalRobotId() === ${seat} &&
    robot(${seat})?.isOnline && session.getPerformanceStats().physicsHz > 0 &&
    state().cameraMode <= 2 && ${ready} && ${noPanel} && ${exists(touch('move-stick'))}`, 25000);
}

async function rotate(page, label) {
  await resize(page, 390, 844);
  await point(page, '[data-mobile-rotation]');
  assert.equal(await page.eval(exists(stage)), false);
  assert.equal(await page.eval('document.getElementById("root").inert'), true);
  await page.shot(label);
  await resize(page, 844, 390);
  await page.until('!' + exists('[data-mobile-rotation]') + ' && !document.getElementById("root").inert');
}

async function viewports(ctx, page) {
  await rotate(page, 'portrait');
  await resize(page, 667, 375);
  await layout(ctx, page, 'landscape-667');
  await open(page, 'room');
  await page.until(exists('[data-hud-room-panel] [data-room-tab="settings"]'));
  await page.shot('room-667');
  await close(page);
  await resize(page, 915, 412);
  const insets = { left: 36, right: 18, top: 0, bottom: 12 };
  await page.command('Emulation.setSafeAreaInsetsOverride', { insets });
  try {
    await page.until(read('[data-handheld-arena]') + '?.getBoundingClientRect().left === ' + insets.left);
    await layout(ctx, page, 'landscape-915-safe-area', insets);
    await open(page, 'robot');
    await page.shot('robot-915');
    await tap(page, '[data-handheld-player]', true);
    await panel(page, 'player');
    await page.shot('player-915');
    await close(page);
  } finally {
    await page.command('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  }
  await resize(page, 844, 390);
}

async function graphics(page) {
  await open(page, 'graphics');
  const toggle = '[data-quality-details-toggle]';
  if (await page.eval(read(toggle) + '.getAttribute("aria-expanded") !== "true"')) await tap(page, toggle, true);
  const half = '[data-quality-details-panel] [role=tab]:first-child';
  await page.until(read(half) + '?.textContent.trim() === "0.5×"');
  await tap(page, half, true);
  await page.until('state().renderQuality.renderScale === 0.5');
  await page.shot('graphics');
  await close(page);
  await resize(page, 1024, 768, 1.25);
  await page.until(`!state().handheld && !${root}.hasAttribute('data-mobile-arena') &&
    !${exists('[data-handheld-arena]')} && !${exists(stage)} && state().renderQuality.renderScale === 1 && ${ready}`);
  await page.shot('tablet');
  await resize(page, 844, 390);
  await page.until('state().handheld && state().renderQuality.renderScale === 0.5 && ' + exists(stage));
}

async function editControls(ctx, page) {
  await open(page, 'system');
  await page.shot('system');
  await tap(page, '[data-system-tab="network"]', true);
  await page.until(exists('[data-system-tab="network"][aria-selected="true"]'));
  await panel(page, 'system');
  await page.shot('system-network');
  await tap(page, '[data-handheld-touch-editor]');
  await page.until(exists(editor + '[data-handheld-preset="two"]') + ' && !' + exists(stage));
  await tap(page, editor + ' [data-preset-id="three"]');
  const three = '[data-handheld-preset="three"]';
  await page.until(exists(editor + three));
  const fire = editor + ' [data-editor-widget-id="btn-fire"]';
  const before = await point(page, fire);
  await drag(page, fire, 20, -8);
  await frame(page);
  const moved = await point(page, fire);
  assert.ok(moved.x > before.x + 8 && moved.y < before.y, 'Drag did not move the trigger');
  await rotate(page, 'portrait-editor');
  assert.deepEqual(await point(page, fire), moved, 'Rotation lost a pending layout change');
  await tap(page, editor + ' [data-action="tune"]');
  const opacity = editor + ' [data-tune="opacity"]';
  await point(page, opacity);
  const initial = await page.eval(read(opacity) + '.valueAsNumber');
  await tap(page, opacity);
  const tuned = await page.until(read(opacity) + '.valueAsNumber !== ' + initial + ' && ' + read(opacity) + '.valueAsNumber');
  await page.shot('layout-editor');
  await tap(page, editor + ' [data-action="tune"]');
  await tap(page, editor + ' [data-action="done"]');
  await page.until(exists(stage + three) + ' && !' + exists(editor));
  const saved = await page.eval("JSON.parse(localStorage.getItem('simmaster.handheldTouchLayout.v1'))");
  assert.equal(saved.version, 1);
  assert.equal(saved.activePresetId, 'three');
  assert.deepEqual(saved.presets.find(p => p.id === 'two').widgets, {});
  const trigger = saved.presets.find(p => p.id === 'three').widgets['btn-fire'];
  const { xPct, yPct } = trigger;
  assert.ok(xPct > 0 && xPct < 1 && yPct > 0 && yPct < 1);
  assert.equal(trigger.opacity, tuned / 100);
  assert.equal(await page.eval('Number(getComputedStyle(' + read(touch('btn-fire')) + ').opacity)'), trigger.opacity);
  const live = await point(page, touch('btn-fire'));
  assert.ok(Math.hypot(moved.x - live.x, moved.y - live.y) < 2, 'Edited position differs in play');
  ctx.record('trigger', { before, moved, live, trigger });
  await layout(ctx, page, 'three-finger-layout');
}

async function statusAndMap(page) {
  await open(page, 'score');
  await page.until(exists('[data-handheld-roster="red"]') + ' && ' + exists('[data-handheld-roster="blue"]'));
  await page.shot('score');
  await close(page);
  await tap(page, launch('map'));
  await page.until('!' + exists(stage));
  await tap(page, '[data-handheld-map] [data-bigmap-surface]');
  await page.until(exists('[data-bigmap-ping]'));
  await page.shot('map-ping');
  await close(page);
}

function actionKeys(page) {
  return page.eval("[...document.querySelectorAll('[data-handheld-action]')].map(el => el.dataset.handheldAction).sort()");
}

async function shortcuts(page) {
  for (const [key, id, title] of [['O', 'supply', '17 mm'], ['H', 'exchange', '回血'], ['I', 'supply', '42 mm']]) {
    if (key === 'I') {
      await page.eval("cmd.selectSeat(1, 0, 'direct')");
      await driving(page, 1);
    }
    await open(page, 'actions');
    assert.deepEqual(await actionKeys(page), ['H', key === 'I' ? 'I' : 'O', 'P', 'R']);
    if (key === 'O') await page.shot('actions');
    await tap(page, action(key), true);
    await panel(page, id);
    const label = await page.eval(read(drawer(id)) + '.getAttribute("aria-label")');
    assert.ok(label.includes(title), key + ' opened ' + label);
    await page.shot('action-' + key);
    if (key === 'H') {
      await page.until('!robot(3).outOfCombatSeconds');
      await tap(page, '[data-remote-card="hp"]', true);
      await point(page, confirm('supply'), true);
      assert.ok(!await page.eval('robot(3).pendingHealDelaySeconds'), 'Premature remote purchase');
      await tap(page, confirm('supply'));
      await page.until('robot(3).pendingHealDelaySeconds > 0');
    } else {
      const seat = key === 'I' ? 1 : 3;
      const ammo = 'robot(' + seat + ').ammoRemaining';
      const before = await page.eval(ammo);
      await tap(page, key === 'I' ? '[data-ammo-step="2"]' : '[data-ammo-step="20"]', true);
      await tap(page, '[data-handheld-quote]', true);
      await point(page, confirm('supply'), true);
      assert.equal(await page.eval(ammo), before, 'Premature local purchase');
      await tap(page, confirm('supply'));
      await page.until(ammo + ' === ' + (before + (key === 'I' ? 7 : 70)));
    }
    await page.until(noPanel + ' && ' + exists(stage));
  }
  await page.eval("cmd.selectSeat(3, 0, 'direct')");
  await driving(page, 3);
  await open(page, 'actions');
  await tap(page, action('R'), true);
  await point(page, confirm('R'));
  await page.shot('confirm-upright');
  await tap(page, confirm('R'));
  await page.until(noPanel + ' && ' + exists(stage));
}

async function referee(players, command, expectedStage) {
  const [owner] = players;
  if (!await owner.eval(exists(drawer('referee')))) await open(owner, 'referee');
  await tap(owner, drawer('referee') + ' [data-referee-command="' + command + '"]', true);
  await Promise.all(players.map(page => page.until('match().stage === ' + expectedStage)));
}

async function buyback(ctx, page) {
  await referee([page], 'start', 1);
  await page.shot('referee-preparation');
  await page.eval("cmd.applyRefereeCommand('start-running')");
  await page.until('match().stage === 4');
  await referee([page], 'pause-toggle', 6);
  await page.shot('referee-paused');
  await referee([page], 'pause-toggle', 4);
  if (await page.eval(exists(drawer('referee')))) await close(page);
  await page.eval("cmd.applyRefereeCommand('add-gold', 1, 400)");
  await page.until('match().redGold >= 400');
  await page.eval("cmd.applyRefereeCommand('set-hp', 3, 0)");
  await page.until('!robot(3).isAlive && ' + exists(action('F1')));
  const before = await point(page, action('F1'));
  await tap(page, action('F1'));
  const after = await point(page, confirm('F1'));
  assert.ok(Math.hypot(before.x - after.x, before.y - after.y) >= 44);
  assert.equal(await page.eval('robot(3).isAlive'), false);
  const gold = await page.eval('match().redGold');
  await page.shot('confirm-buyback');
  await tap(page, confirm('F1'));
  await page.until('robot(3).isAlive && !' + exists('[data-respawn-screen]'));
  const remaining = await page.eval('match().redGold');
  assert.ok(remaining < gold, 'Buyback did not spend team gold');
  ctx.record('buyback', { before, after, gold, remaining });
}

async function leave(page) {
  await open(page, 'system');
  await tap(page, '[data-handheld-exit]');
  await tap(page, '[data-arena-esc-cancel]');
  await page.until(exists(stage));
  await open(page, 'system');
  await tap(page, '[data-handheld-exit]');
  await point(page, '[data-arena-esc-confirm]');
  await page.shot('confirm-exit');
  await tap(page, '[data-arena-esc-confirm]');
  await page.until(`state().screen === 'menu' && ${ready} && !${root}.hasAttribute('data-mobile-arena') &&
    !${exists(stage)} && !${exists('[data-handheld-arena]')} && !document.fullscreenElement`, 30000);
  await point(page, menu, true);
  await page.shot('return-menu');
}

export async function mobile(ctx) {
  const [page] = ctx.players;
  await phoneProfile(ctx, page);
  await startup(page);
  await layout(ctx, page, 'landscape-844');
  await drivePhone(ctx, page, 2, 'two-finger-fire');
  await actionControls(ctx, page);
  await viewports(ctx, page);
  await graphics(page);
  await editControls(ctx, page);
  await drivePhone(ctx, page, 3, 'three-finger-fire');
  const camera = await page.eval('state().cameraMode');
  await tap(page, touch('btn-camera'));
  await page.until('state().cameraMode !== ' + camera);
  await statusAndMap(page);
  await shortcuts(page);
  await buyback(ctx, page);
  await leave(page);
}

export async function mobileRoom(ctx) {
  const [owner, guest] = ctx.players;
  await phoneProfile(ctx, owner);
  assert.equal(await guest.eval('state().handheld'), false);
  const seats = [3, 103];
  await startup(owner, true);
  const code = await owner.until('room().roomCode');
  await join(guest, code);
  await seat(guest, seats[1]);
  await stable(ctx.players, seats);
  await cleanHistory(ctx.players);
  await layout(ctx, owner, 'room-host');
  await open(owner, 'room');
  assert.equal(await owner.eval(read('[data-capsule-room-code]') + '.textContent.trim()'), '#' + code);
  for (const tab of ['formation', 'members']) {
    const button = '[data-room-tab="' + tab + '"]';
    await tap(owner, button);
    await owner.until(exists(button + '[data-tab-active="true"]'));
    if (tab === 'members') await owner.until(exists('[data-member-name="' + guest.uid + '"]'));
    await owner.shot('room-' + tab);
  }
  await close(owner);
  await open(owner, 'actions');
  assert.deepEqual(await actionKeys(owner), ['H', 'O', 'P']);
  await close(owner);
  const upright = '[data-room-rule="allowRobotUpright"] [role="switch"]';
  for (const allowed of [true, false]) {
    await open(owner, 'room');
    await tap(owner, '[data-room-tab="settings"]');
    await tap(owner, upright, true);
    await Promise.all(ctx.players.map(page => page.until('state().lobbyRules.allowRobotUpright === ' + allowed)));
    await owner.until(exists(upright + '[aria-checked="' + allowed + '"]'));
    if (allowed) await owner.shot('room-rules');
    await close(owner);
    await open(owner, 'actions');
    assert.equal((await actionKeys(owner)).includes('R'), allowed);
    await close(owner);
  }
  await members(ctx, guest, owner);
  const shots = await guest.eval('probe.fireReports');
  await drivePhone(ctx, owner, 2, 'host-fire');
  await guest.until('probe.fireReports > ' + shots);
  await guest.shot('desktop-guest');
  await referee(ctx.players, 'start', 1);
  await stable(ctx.players, seats);
  await noBlocking(ctx.players);
  ctx.record('crossDevice', { code, guestShots: await guest.eval('probe.fireReports') - shots });
}
