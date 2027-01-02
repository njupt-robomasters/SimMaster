// Evidence collected from a packaged Electron renderer through its loopback debugger.
import fs from 'node:fs/promises';
import path from 'node:path';

export async function captureScene({ call, evaluate, work, report }, name, check = true) {
  const { data } = await call('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(work, name + '.png'), Buffer.from(data, 'base64'));
  if (!check) return;
  // Sample the central scene region, excluding the bright HUD and the right-hand popover.
  const stats = await evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(96, 54).getContext('2d');
    const { width, height } = bitmap;
    ctx.drawImage(bitmap, width * .24, height * .3, width * .46, height * .45, 0, 0, 96, 54);
    bitmap.close();
    const pixels = ctx.getImageData(0, 0, 96, 54).data;
    let sum = 0, square = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const y = .2126 * pixels[i] + .7152 * pixels[i + 1] + .0722 * pixels[i + 2];
      sum += y;
      square += y * y;
    }
    const count = pixels.length / 4, mean = sum / count;
    return { width, height, mean, deviation: Math.sqrt(square / count - mean * mean) };
  }, data);
  report.captures.push({ name, ...stats });
  if (stats.mean < 8 || stats.deviation < 3) throw new Error('Scene may be blank: ' + name);
}

export async function checkControlWidths(evaluate, panel, name) {
  const clipped = await evaluate(root => Array.from(document.querySelector(root).querySelectorAll(
    '[data-tactical-number-slider] > span, [data-mcu-board-card] button, [data-mcu-backends] button, [data-quick-sim-mode]',
  )).filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).map(el => el.innerText), panel);
  if (clipped.length) throw new Error(name + ': clipped control labels ' + clipped.join(', '));
}

// Exercise the visible VT13's latched trigger and feed axis. Run after
// performance sampling so no camera change or shot alters the timed window.
export async function verifyFire(name, expected, {
  call, point, targetPoint, waitFor, evaluate, screenshot, vt, waitUs, holdRadio, read,
}) {
  await point('button[data-hint-chip="camera-1"]');
  await point('[data-vt13-collapsed-tab]');
  await point(vt('mode_S'));
  await waitFor('VT13 S', () => read().radio.mode === 2);
  await waitUs(read().pose.mcuTimeUs + 1900000);
  let graphics;
  if (expected.factoryGraphics) {
    graphics = await waitFor('visible 0x0301 graphics', () => evaluate(() => {
      const canvas = document.querySelector('[data-custom-ui-canvas]');
      if (!canvas || !canvas.getClientRects().length) return;
      const count = Number(canvas.dataset.customUiCount);
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let ink = 0;
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) ink++;
      if (ink && count) return { count, ink };
    }));
    if (graphics.count !== read().pose.customUiGraphics.length) throw new Error(name + ': missing sight graphics');
  }
  async function trigger(active) {
    const coords = await targetPoint(vt('btn_Trigger'));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', { type, ...coords, button: 'right', clickCount: 1 });
    }
    await waitFor('VT13 trigger ' + active, () => read().radio.trigger === active, 3000, 12);
  }
  const before = read().shots;
  await trigger(true);
  try {
    await holdRadio('stick_left', 1700, input => input.leftY > .4, 0, -.4);
    await screenshot(name + '-fire');
  } finally {
    await trigger(false);
    await point(vt('mode_N'));
    await point('[data-vt13-collapse-btn]');
    await point('button[data-hint-chip="camera-2"]');
  }
  const { pose, shots } = read();
  const fired = shots - before;
  console.log('[fire]', name, fired, 'shots', graphics, pose.lastShotSpeedMps);
  if (!(fired > 0) || !(pose.lastShotSpeedMps > 0)) throw new Error(name + ': missing physical launcher event');
  return { fired, graphics, lastShotSpeedMps: pose.lastShotSpeedMps };
}

export async function exportScopeCsv({ evaluate, point, work, scopeYaw }, name) {
  // Intercept only the completed CSV download in this isolated renderer.
  // This avoids invoking the macOS Save As dialog and captures actual UI data.
  const capture = evaluate(() => new Promise((resolve, reject) => {
    const original = HTMLAnchorElement.prototype.click;
    const timeout = setTimeout(() => {
      HTMLAnchorElement.prototype.click = original;
      reject(new Error('No scope CSV was exported.'));
    }, 7000);
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download.startsWith('simmaster-scope-') || !this.href.startsWith('blob:')) {
        return original.call(this);
      }
      HTMLAnchorElement.prototype.click = original;
      clearTimeout(timeout);
      fetch(this.href).then(response => response.text()).then(resolve, reject);
    };
  }));
  const [csv] = await Promise.all([capture, point('[data-scope-view] button', 'CSV')]);
  await fs.writeFile(path.join(work, name + '-scope.csv'), csv);
  const [header, ...rows] = csv.trim().split(/\r?\n/);
  const column = header.split(',').indexOf('gimbal_yaw_rad');
  const samples = rows.map(row => row.split(','));
  const times = samples.map(row => Math.round(Number(row[0]) * 1e6));
  const deltas = times.slice(1).map((t, i) => t - times[i]);
  const matches = samples.filter((row, i) =>
    row[column] && Number(row[column]) === scopeYaw.get(times[i])).length;
  const scope = { rows: rows.length, matches, header, spanSec: (times.at(-1) - times[0]) / 1e6,
    minStepMs: Math.min(...deltas) / 1000, maxStepMs: Math.max(...deltas) / 1000 };
  console.log('[scope]', name, scope);
  await point('[data-scope-view] [data-scope-close-btn], [data-scope-view] > div > div:first-of-type > button');
  if (!header.startsWith('timestamp_s,') || matches !== rows.length || rows.length < 100 ||
      deltas.some(us => us !== 10000)) throw new Error(name + ': expected continuous 100 Hz MCU yaw samples');
  return scope;
}
