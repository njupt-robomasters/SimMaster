import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

export const touch = id => '[data-touch-id="' + id + '"]';
export const launch = id => '[data-handheld-open="' + id + '"]';
export const stage = '[data-testid="mobile-touch-controls"][data-handheld-preset]';
export const exists = selector => '!!document.querySelector(' + JSON.stringify(selector) + ')';

export async function frame(page) {
  await page.eval('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
}

export async function resize(page, width, height, deviceScaleFactor = 2) {
  const screenOrientation = width > height
    ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 };
  await page.command('Emulation.setDeviceMetricsOverride', {
    mobile: true, width, height, screenWidth: width, screenHeight: height, deviceScaleFactor, screenOrientation,
  });
  await page.until(`innerWidth === ${width} && innerHeight === ${height} && visualViewport.scale === 1`);
  await frame(page);
}

// Scroll only within the application's surfaces. All activations use trusted CDP touch events.
export async function point(page, selector, scroll = false) {
  return page.until(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || el.disabled || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    if (${scroll}) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const b = el.getBoundingClientRect();
    const x = Math.floor(b.x + b.width / 2), y = Math.floor(b.y + b.height / 2);
    return el.contains(document.elementFromPoint(x, y)) && {x, y};
  })()`, 5000);
}

function send(page, type, points = []) {
  return page.command('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(({ x, y }, id) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 0.7 })),
  });
}

export async function tap(page, selector, scroll = false) {
  const xy = await point(page, selector, scroll);
  await send(page, 'touchStart', [xy]);
  await send(page, 'touchEnd');
}

export async function drag(page, selector, dx, dy) {
  const { x, y } = await point(page, selector);
  await send(page, 'touchStart', [{ x, y }]);
  try {
    for (let i = 1; i <= 4; i++) {
      await send(page, 'touchMove', [{ x: x + dx * i / 4, y: y + dy * i / 4 }]);
      await wait(32);
    }
  } finally {
    await send(page, 'touchEnd');
  }
}

function measure() {
  return [...document.querySelectorAll('[data-handheld-open],[data-handheld-preset] [data-touch-id]')].map(el => {
    const { left, top, width, height, right, bottom } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return { name: el.dataset.handheldOpen ?? el.dataset.touchId, left, top, width, height, right, bottom,
      hit: el.contains(hit), visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) };
  });
}

// Sample the composited field between the thumb controls. Canvas readback misses WebGPU output.
async function sampleField(page, width, height) {
  const { data } = await page.command('Page.captureScreenshot', {
    format: 'png', fromSurface: true,
    clip: { x: width * 0.36, y: height * 0.56, width: width * 0.28, height: height * 0.16, scale: 0.25 },
  });
  return page.eval(`(async () => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(${JSON.stringify(data)}),
      c => c.charCodeAt(0))], { type: 'image/png' }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    bitmap.close();
    let lit = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 16) lit++;
    }
    return Math.round(400 * lit / pixels.length);
  })()`);
}

export async function layout(ctx, page, label, insets = {}) {
  await page.until(exists(touch('move-stick')));
  await frame(page);
  const buttons = await page.eval('(' + measure.toString() + ')()');
  const [w, h, scale, cameras, profile] = await page.eval(`[innerWidth, innerHeight, visualViewport.scale,
    state().lobbyRules.allowExtraCameras, state().robotCatalog.find(r => r.profileId === state().selectedProfileId)]`);
  const guards = await page.eval(`(() => {
    const html = document.documentElement;
    const s = getComputedStyle(html);
    return [html.hasAttribute('data-mobile-arena'), s.userSelect, s.touchAction, s.overscrollBehaviorY];
  })()`);
  assert.deepEqual(guards, [true, 'none', 'none', 'none'], 'Browser gestures can interrupt play');
  assert.ok(profile, 'Missing active robot capabilities');
  const optional = {
    'btn-camera': cameras, 'btn-jump': profile.canJump, 'btn-fold': profile.hasFold, 'btn-stance': profile.hasLegs,
  };
  const lit = await sampleField(page, w, h);
  ctx.record(label, { w, h, scale, insets, optional, buttons, lit });
  await page.shot(label);
  assert.ok(lit >= 2, label + ' blank arena');
  assert.equal(scale, 1);
  assert.equal(await page.eval(exists('[data-official-minimap-dock],[data-minimap-expand-btn]')), false);
  for (const name of ['room', 'score', 'map', 'system', 'graphics', 'robot', 'actions', 'referee',
    'move-stick', 'aim-pad', 'btn-fire', 'btn-fire-left', 'btn-spin']) {
    assert.equal(buttons.filter(b => b.name === name).length, 1, 'Missing or duplicate ' + name);
  }
  for (const [name, visible] of Object.entries(optional)) {
    assert.equal(buttons.filter(b => b.name === name).length, visible ? 1 : 0, name + ' violates permissions');
  }
  const { left = 0, right = 0, top = 0, bottom = 0 } = insets;
  for (const [i, a] of buttons.entries()) {
    assert.ok(a.hit && a.visible, a.name + ' is obscured');
    assert.ok(a.width >= 44 && a.height >= 44, a.name + ' has a small touch target');
    assert.ok(a.left >= left && a.top >= top && a.right <= w - right && a.bottom <= h - bottom,
      a.name + ' is outside the safe area');
    for (const b of buttons.slice(i + 1)) {
      // The transparent aim pad sits underneath the buttons by design. Its centre must still be hittable.
      if (a.name === 'aim-pad' || b.name === 'aim-pad') continue;
      assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top,
        a.name + ' overlaps ' + b.name);
    }
  }
}

// Observe the same input object the live simulator receives and forward every call unchanged.
function watchInput() {
  const descriptor = Object.getOwnPropertyDescriptor(session, 'pushInput');
  const original = session.pushInput;
  const data = { frames: 0, maxFingers: 0, combined: false, jumped: false, last: null };
  const active = new Set();
  const track = e => {
    if (e.pointerType !== 'touch' || !e.isTrusted) return;
    if (e.type === 'pointerdown') active.add(e.pointerId);
    else active.delete(e.pointerId);
    data.maxFingers = Math.max(data.maxFingers, active.size);
  };
  const events = ['pointerdown', 'pointerup', 'pointercancel'];
  for (const type of events) window.addEventListener(type, track, true);
  session.pushInput = function(input, sink) {
    const moving = Math.abs(input.moveForward) > 0.25;
    const aiming = Math.abs(input.gimbalYawDeltaRad) > 1e-6;
    data.frames++;
    data.last = {
      forward: input.moveForward, right: input.moveRight, fire: input.firePrimary,
      spin: input.spinTop, fold: input.crouchOrFold, jump: input.jump,
    };
    data.jumped ||= input.jump;
    data.combined ||= moving && aiming && input.firePrimary;
    return original.call(this, input, sink);
  };
  probe.phone = { data, active, restore() {
    for (const type of events) window.removeEventListener(type, track, true);
    if (descriptor) Object.defineProperty(session, 'pushInput', descriptor);
    else delete session.pushInput;
    delete probe.phone;
  } };
  return probe.shots;
}

export async function actionControls(ctx, page) {
  await page.eval('(' + watchInput.toString() + ')()');
  try {
    const exercised = [];
    for (const id of ['spin', 'fold']) {
      const button = touch('btn-' + id);
      if (!await page.eval(exists(button))) continue;
      for (const active of [true, false]) {
        await tap(page, button);
        await page.until(exists(button + '[data-pressed="' + active + '"]') +
          ' && probe.phone.data.last?.' + id + ' === ' + active);
      }
      exercised.push(id);
    }
    if (await page.eval(exists(touch('btn-jump')))) {
      await tap(page, touch('btn-jump'));
      await page.until('probe.phone.data.jumped && !probe.phone.data.last.jump');
      exercised.push('jump');
    }
    ctx.record('actions', { exercised, ...await page.eval('probe.phone.data') });
    assert.ok(exercised.includes('spin'));
  } finally {
    await page.eval('probe.phone.restore()');
  }
}

/** Two fingers drag the primary trigger to aim. Three fingers use a separate aim pad and left trigger. */
export async function drivePhone(ctx, page, fingers, label) {
  const names = fingers === 3 ? ['move-stick', 'aim-pad', 'btn-fire-left'] : ['move-stick', 'btn-fire'];
  const points = await Promise.all(names.map(id => point(page, touch(id))));
  const initialShots = await page.eval('(' + watchInput.toString() + ')()');
  try {
    await send(page, 'touchStart', points);
    try {
      await page.until(names.map(id => exists(touch(id) + '[data-pressed="true"]')).join(' && '), 3000);
      for (let i = 1; i <= 5; i++) {
        const moved = points.map(p => ({ ...p }));
        moved[0].y -= 8 * i;
        moved[1].x += 6 * i;
        await send(page, 'touchMove', moved);
        await wait(45);
      }
      await page.until('probe.phone.data.combined && probe.shots > ' + initialShots, 4500);
      await page.shot(label);
    } finally {
      await send(page, 'touchEnd');
    }
    await page.until(`probe.phone.active.size === 0 && !probe.phone.data.last.fire &&
      probe.phone.data.last.forward === 0 && probe.phone.data.last.right === 0`, 2500);
    const result = await page.eval(`({ ...probe.phone.data, shots: probe.shots - ${initialShots}, scale: visualViewport.scale })`);
    ctx.record(label, result);
    assert.equal(result.maxFingers, fingers);
    assert.equal(result.scale, 1);
  } finally {
    await page.eval('probe.phone.restore()');
  }
}
