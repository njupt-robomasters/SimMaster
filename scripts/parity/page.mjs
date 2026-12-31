import { setTimeout as sleep } from 'node:timers/promises';

const navigationError = /Inspected target navigated|Execution context was destroyed|Cannot find context/;

/** Only suppress the frame replacement race during an actual navigation. */
export async function duringNavigation(cdp, expression) {
  try {
    return await cdp.eval(expression);
  } catch (error) {
    if (cdp.closed || !navigationError.test(error.message)) throw error;
    return null;
  }
}

async function poll(read, timeoutMs) {
  const end = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < end);
  return false;
}

export const getDiagState = cdp => cdp.eval('window.__SIMMASTER_DIAG__.getState()');

export async function waitForScreen(cdp, screen, arenaId) {
  const check = `(() => {
    const state = window.__SIMMASTER_DIAG__?.getState();
    const canvas = document.querySelector('canvas[data-arena-visual-ready="true"]');
    return state?.screen === ${JSON.stringify(screen)}
      && ${arenaId ? 'state.arenaId === ' + JSON.stringify(arenaId) : 'true'}
      && canvas?.width > 0 && canvas.height > 0
      && !document.querySelector('[data-splash-percent], [data-asset-switch-overlay]');
  })()`;
  const ready = await poll(() => duringNavigation(cdp, check), 90000);
  if (!ready) throw Error(`Timed out waiting for the first frame of ${arenaId ?? screen}`);
  await waitFrames(cdp, 5);
}

export async function waitFrames(cdp, count) {
  await cdp.eval(`new Promise(resolve => {
    let frames = 0;
    function tick() {
      if (++frames >= ${count}) resolve();
      else requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  })`);
}

export function measureFps(cdp, durationMs) {
  return cdp.eval(`new Promise(resolve => {
    let frames = 0;
    const start = performance.now();
    function tick(now) {
      frames++;
      const ms = now - start;
      if (ms >= ${durationMs}) {
        resolve({ frames, elapsedMs: Math.round(ms), fps: Number((1000 * frames / ms).toFixed(1)) });
      } else {
        requestAnimationFrame(tick);
      }
    }
    requestAnimationFrame(tick);
  })`);
}

export async function enterArena(cdp, arenaId, settleMs) {
  await cdp.eval(`window.__SIMMASTER_DIAG__.enterArena(${JSON.stringify(arenaId)}, "wheel_leg", 3)`, 90000);
  await waitForScreen(cdp, 'arena', arenaId);
  await sleep(settleMs);
  const state = await getDiagState(cdp);
  if (state.selectedRobotId !== 3) throw Error(`Robot 3 did not enter ${arenaId}`);
}

export async function selectCameraView(cdp, view) {
  const mode = { fpv: 1, tpv: 2, broadcast: 3 }[view];
  await cdp.eval(`window.__SIMMASTER_DIAG__.setCameraMode(${mode})`);
  await sleep(450);
  await waitFrames(cdp, 5);
  if ((await getDiagState(cdp)).cameraMode !== mode) throw Error(`Camera did not switch to ${view}`);
  return { method: 'diag.setCameraMode', mode };
}

export function waitVisible(cdp, selector, timeoutMs = 4000) {
  return poll(() => cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left < innerWidth && r.right > 0 && r.top < innerHeight && r.bottom > 0;
  })()`), timeoutMs);
}

export function waitRemoved(cdp, selector, timeoutMs = 4000) {
  return poll(() => cdp.eval(`document.querySelector(${JSON.stringify(selector)}) === null`), timeoutMs);
}

/** Use the browser's actual hit test. A covered button must not be activated through DOM click(). */
export async function pointAt(cdp, selector, { labels = [], hover = false } = {}) {
  const point = await poll(() => cdp.eval(`(() => {
    const labels = ${JSON.stringify(labels)};
    const candidates = document.querySelectorAll(${JSON.stringify(selector)});
    for (const el of candidates) {
      if (el.disabled || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      if (labels.length && !labels.some(s => el.textContent.includes(s) || el.getAttribute('aria-label')?.includes(s))) continue;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (el.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    return false;
  })()`), 4000);
  if (!point) return false;
  const send = (type, button, buttons) => cdp.send('Input.dispatchMouseEvent', {
    type, button, buttons, clickCount: type === 'mouseMoved' ? 0 : 1, ...point,
  });
  await send('mouseMoved', 'none', 0);
  if (hover) await sleep(300);
  else {
    await send('mousePressed', 'left', 1);
    await send('mouseReleased', 'left', 0);
  }
  return true;
}

export async function closeOverlays(cdp) {
  await cdp.eval(`(() => {
    const d = window.__SIMMASTER_DIAG__;
    for (const [id, open] of Object.entries(d.getState().openOverlays)) {
      if (open) d.closeOverlay(id);
    }
    document.querySelector('[data-supply-close-btn]')?.click();
    if (document.querySelector('[data-quick-sim-popover], [data-quick-graphics-popover]')) {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    }
    document.activeElement?.blur();
  })()`);
  await waitFrames(cdp, 3);
}
