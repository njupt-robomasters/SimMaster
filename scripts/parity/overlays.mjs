import { setTimeout as sleep } from 'node:timers/promises';
import { closeOverlays, getDiagState, pointAt, waitFrames, waitVisible } from './page.mjs';

const graphicsButton = '[data-top-chrome-capsule] > button:has([data-top-chrome-fps])';
const graphicsPanel = '[data-quick-graphics-popover]';
const preferences = '[data-system-preferences-page] ';
const volumeSlider = preferences + '[data-audio-volumes] input[type="range"]';

async function panel(cdp, selector, action, settingsExpected = false) {
  const activated = await action();
  const visible = activated !== false && await waitVisible(cdp, selector);
  if (visible) {
    await sleep(350);
    await waitFrames(cdp, 3);
  }
  const settingsOpen = Boolean((await getDiagState(cdp)).openOverlays.settings);
  const shown = visible && await waitVisible(cdp, selector, 0);
  return {
    selector, settingsOpen, visible: shown,
    status: shown && settingsOpen === settingsExpected ? 'captured' : 'fallback',
  };
}

// The numeric fields reflect the committed React state. A moving slider alone is insufficient.
function readVolumes(cdp) {
  return cdp.eval(`(() => {
    const sliders = document.querySelectorAll('${volumeSlider}');
    if (sliders.length !== 2) return null;
    const [sfx, bgm] = Array.from(sliders, slider => {
      const field = slider.closest('[data-tactical-number-slider]').querySelector('input[type="text"]');
      return field.value === slider.value ? slider.valueAsNumber : null;
    });
    return sfx === null || bgm === null ? null : { sfx, bgm };
  })()`);
}

async function captureAudio(cdp, recordCapture, settingsReady) {
  let before;
  let increase;
  try {
    await recordCapture('08b-settings-tab1-audio', async () => {
      const result = await panel(cdp, volumeSlider + ':hover:focus', async () => {
        if (!settingsReady || !await pointAt(cdp, volumeSlider, { hover: true })) return false;
        before = await readVolumes(cdp);
        if (!before) return false;
        increase = before.sfx < 100;
        await cdp.eval(`document.querySelector('${volumeSlider}').focus({ preventScroll: true })`);
        await cdp.pressKey(increase ? 'ArrowRight' : 'ArrowLeft');
      }, true);
      const during = await readVolumes(cdp);
      if (!before || during?.sfx !== before.sfx + (increase ? 1 : -1) || during.bgm !== before.bgm) {
        result.status = 'fallback';
      }
      return { tabIdx: 1, method: 'system.general.audio', detailVisible: result.visible, before, during, ...result };
    });
  } finally {
    if (before) {
      if ((await readVolumes(cdp))?.sfx !== before.sfx) {
        await cdp.pressKey(increase ? 'ArrowLeft' : 'ArrowRight');
        await waitFrames(cdp, 2);
      }
      const restored = await readVolumes(cdp);
      if (restored?.sfx !== before.sfx || restored.bgm !== before.bgm) throw Error('Volume settings failed to restore');
      await cdp.eval(`document.querySelector('${volumeSlider}').blur()`);
    }
  }
}

/** Preserve the native sheet IDs while exercising each control at its current location. */
export async function captureSettings(cdp, recordCapture, settingsButton) {
  const root = preferences;
  const settingsReady = await pointAt(cdp, settingsButton) &&
    await waitVisible(cdp, root + '[data-system-tab-panel="general"]');
  const tab = (id, tabIdx, method, selector, open) => recordCapture(id, async () => {
    const result = await panel(cdp, root + selector, () => settingsReady && open(), true);
    return { tabIdx, method, detailVisible: result.visible, ...result };
  });

  await tab('08-settings-tab0-graphics', 0, 'system.graphics', graphicsPanel,
    () => pointAt(cdp, root + graphicsButton));
  if (await cdp.eval(`!!document.querySelector('${graphicsPanel}')`)) await cdp.pressKey('Escape');
  await captureAudio(cdp, recordCapture, settingsReady);
  await tab('08c-settings-tab2-system', 2, 'system.network', '[data-system-tab-panel="network"]',
    () => pointAt(cdp, root + '[data-system-tab="network"]'));
  await closeOverlays(cdp);
}

async function consoleButton(cdp, ...labels) {
  if (await cdp.eval('!!document.querySelector("[data-hud-console-collapsed]")')) {
    await pointAt(cdp, '[data-hud-console-collapsed] button');
  }
  return pointAt(cdp, '[data-hud-console] button', { labels });
}

async function redVictory(cdp) {
  if (!await consoleButton(cdp, '裁判操作')) return false;
  if (!await consoleButton(cdp, '判定胜负', 'Verdict')) return false;
  return pointAt(cdp, '[data-verdict-choice="blue-loses"]');
}

export async function captureOverlays(cdp, recordCapture) {
  async function capture(id, selector, method, open, settingsExpected = false) {
    await closeOverlays(cdp);
    await recordCapture(id, async () => ({
      method, ...await panel(cdp, selector, open, settingsExpected),
    }));
  }

  await capture('07-esc-pause', '[data-arena-esc-modal]', 'Escape', () => cdp.pressKey('Escape'), true);
  await capture('09-player-settings', '[data-player-settings-panel]', 'KeyP', () => cdp.pressKey('KeyP'));
  await capture('11-popover-robot', '[data-quick-sim-popover]', 'topChrome.robot',
    () => pointAt(cdp, '[data-top-chrome-capsule] button', { labels: ['战车与操控', 'Robot & Control'] }));
  await capture('12-popover-graphics', graphicsPanel, 'topChrome.graphics', () => pointAt(cdp, graphicsButton));
  await capture('13-console-props', '[data-hud-console] [data-prop-locate-btn]', 'console.props',
    () => consoleButton(cdp, '场地道具'));
  await consoleButton(cdp, '裁判操作');
  await capture('14-supply-ammo', '[data-hud-modal="supply-ammo"]', 'KeyO', () => cdp.pressKey('KeyO', 70));

  // These diagnostics exercise the tool windows independently of any attached MCU.
  for (const [id, overlay, selector] of [
    ['16-oscilloscope', 'oscilloscope', '[data-scope-view]'],
    ['17-vt13', 'vt13', '[data-vt13-svg]'],
  ]) {
    await capture(id, selector, 'diag.openOverlay(' + overlay + ')',
      () => cdp.eval(`window.__SIMMASTER_DIAG__.openOverlay(${JSON.stringify(overlay)})`));
  }

  await capture('15-settlement', '[data-settlement-stage="2"]', 'verdict.blue-loses', () => redVictory(cdp));
  const accessible = await cdp.eval(`(() => {
    const btn = document.querySelector('[data-settlement-reset-btn]');
    const hint = document.querySelector('[data-settlement-esc-hint]');
    const fits = el => {
      if (!el) return false;
      const b = el.getBoundingClientRect();
      return b.width > 0 && b.height > 0 && b.top >= 0 && b.left >= 0 &&
        b.bottom <= innerHeight && b.right <= innerWidth;
    };
    if (!fits(btn) || !fits(hint)) return false;
    const b = btn.getBoundingClientRect();
    return [b.top + 4, b.bottom - 4].every(y => btn.contains(document.elementFromPoint(b.x + b.width / 2, y)));
  })()`);
  if (!accessible) throw Error('Settlement footer clipped or reset action obstructed');
  if (await cdp.eval('!!document.querySelector("[data-settlement-overlay]")')) await cdp.pressKey('Escape');
  await closeOverlays(cdp);
}
