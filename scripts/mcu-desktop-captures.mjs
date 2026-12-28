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
  await point('[data-scope-view] button[aria-label="关闭示波器"]');
  if (!header.startsWith('timestamp_s,') || matches !== rows.length || rows.length < 100 ||
      deltas.some(us => us !== 10000)) throw new Error(name + ': expected continuous 100 Hz MCU yaw samples');
  return scope;
}
