import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { full, small, ready, setup, stable } from './room.mjs';

// A busy GPU can keep drawing to an offscreen texture indefinitely. A screenshot
// alone would accept a frozen, well-lit frame from the previous arena.
function observePresentation() {
  const counts = new WeakMap();
  const original = GPUCanvasContext.prototype.getCurrentTexture;
  GPUCanvasContext.prototype.getCurrentTexture = function() {
    const texture = original.call(this);
    if (this.canvas.dataset?.renderBackend === 'three-webgpu') {
      counts.set(this.canvas, (counts.get(this.canvas) ?? 0) + 1);
    }
    return texture;
  };
  window.presentationCount = () => counts.get(document.querySelector('canvas[data-arena-visual-ready="true"]')) ?? 0;
  window.renderIssues = [];
  addEventListener('unhandledrejection', e => renderIssues.push(String(e.reason)));

  // A live swap chain can still present the preceding map's camera pivot for just a few frames.
  window.driverSamples = [];
  function trackCamera() {
    const id = session.getLocalRobotId();
    const frame = session.getLatestRenderFrame();
    if (id && frame.cameraMode === 1 && frame.viewedRobotId === id && presentationCount() &&
        !document.querySelector('[data-asset-switch-overlay]')) {
      const p = frame.robots.find(r => r.robotId === id)?.position;
      const eye = frame.mainCamera.position;
      if (p) driverSamples.push({ at: Date.now(), arena: frame.arenaId, epoch: room().arenaEpoch,
        offset: Math.hypot(eye.x - p.x, eye.y - p.y, eye.z - p.z) });
    }
    requestAnimationFrame(trackCamera);
  }
  trackCamera();
}

async function analyze(data) {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
  bitmap.close();
  let lit = 0, sum = 0, sum2 = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const value = Math.max(pixels[i], pixels[i+1], pixels[i+2]);
    if (value > 16) lit++;
    sum += value;
    sum2 += value * value;
  }
  const n = pixels.length / 4, avg = sum / n;
  const layer = document.querySelector('canvas[data-arena-visual-ready="true"]');
  const visible = !!layer && getComputedStyle(layer).visibility === 'visible' && layer.getBoundingClientRect().width > 0;
  return {
    lit: Math.round(100 * lit / n), mean: Math.round(avg), sd: Math.round(Math.sqrt(sum2 / n - avg * avg)),
    visible, frames: presentationCount(), arena: state().arenaId, epoch: room().arenaEpoch,
    shown: state().renderStats.activeArenaId, backend: state().renderStats.backendId,
    pending: !!document.querySelector('[data-asset-switch-overlay]'), at: Date.now(),
  };
}

// Sample composited pixels below the reticle, outside the HUD and minimap.
async function sample(page) {
  const { data } = await page.command('Page.captureScreenshot', {
    fromSurface: true, format: 'png', clip: { x: 430, y: 444, width: 500, height: 148, scale: 0.2 },
  });
  return page.eval('(' + analyze.toString() + ')(' + JSON.stringify(data) + ')');
}

async function watch(ctx, page, arena, epoch, label, start) {
  const frames = [];
  const key = page.name + '-' + label;
  const current = epoch === null ? 'true' : 'room().arenaEpoch === ' + epoch;
  const done = page.until(`${current} && state().arenaId === '${arena}' && session.getArenaId() === '${arena}' &&
    state().renderStats.activeArenaId === '${arena}' && ${ready} &&
    !document.querySelector('[data-asset-switch-overlay]')`, 20000, 60);
  let settled = false;
  done.then(() => { settled = true; }, () => { settled = true; });
  try {
    do {
      const frame = await sample(page);
      frames.push(frame);
      if (frame.lit < 2 && !frames.some(f => f.black)) {
        frame.black = true;
        await page.shot(label + '-blank');
      }
      if (!settled) await wait(60);
    } while (!settled);
    await done;
    const first = await page.eval('presentationCount()');
    await wait(180);
    const final = await sample(page);
    frames.push(final);
    await page.shot(label);
    const driver = ctx.players.indexOf(page) < 2;
    const offsets = driver ? await page.eval(`driverSamples.filter(s => s.at >= ${start} && s.arena === '${arena}' &&
      (${epoch === null} || s.epoch === ${epoch})).map(s => s.offset)`) : [];
    const camera = driver ? { samples: offsets.length, maxOffsetM: Math.max(0, ...offsets) } : undefined;
    ctx.record(key, { ms: final.at - start, samples: frames.length, minLit: Math.min(...frames.map(f => f.lit)), first, final, camera });
    // The default driver's FPV mount stays within one metre of its own chassis, including suspension travel.
    if (camera) assert.ok(camera.samples && camera.maxOffsetM < 1, key + ' detached first-person camera');
    assert.equal(final.backend, 'three-webgpu');
    assert.equal(final.shown, arena);
    if (epoch !== null) assert.equal(final.epoch, epoch);
    assert.ok(final.visible && !final.pending && final.lit > 5 && final.sd >= 2, key + ' empty or hidden scene');
    assert.ok(frames.every(f => f.lit >= 2), key + ' blank presentation during switch');
    await page.until('presentationCount() >= ' + (first + 3), 3000, 50);
  } finally {
    await writeFile(join(ctx.dir, key + '.json'), JSON.stringify(frames, null, 2));
  }
}

export async function maps(ctx) {
  const { players } = ctx;
  const owner = players[0], online = players.length > 1;
  const seats = [3, 103, 0].slice(0, players.length);
  const change = arena => owner.eval(online
    ? `mp.updateArena('${arena}', undefined, {allowDirectControl:true})`
    : `void cmd.startSoloSession({ arenaId:'${arena}', venueId:state().venueId,
       profileId:state().selectedProfileId, robotId:3, team:'red', controlSource:'direct', initialCameraMode:1 })`);
  if (online) await setup(ctx, seats);
  else {
    await change(full);
    await owner.until(`state().screen==='arena' && session.getLocalRobotId()===3 && ${ready}`, 25000);
  }
  for (const p of players) {
    await p.until("state().renderStats.backendId==='three-webgpu'");
    await p.eval('(' + observePresentation.toString() + ')()');
  }
  let epoch = online ? await owner.eval('room().arenaEpoch') : null;
  async function verify(arena, label, start, changes) {
    if (online) epoch += changes;
    // Finish collecting evidence from every client even if only one went black.
    const checks = await Promise.allSettled(players.map(p => watch(ctx, p, arena, epoch, label, start)));
    for (const check of checks) if (check.status === 'rejected') throw check.reason;
    if (online) await stable(players, seats);
  }
  const order = [small, 'rmul2027_1v1', 'lab_flat', full, small, full];
  for (const [index, arena] of order.entries()) {
    const start = Date.now();
    await change(arena);
    await verify(arena, index + '-' + arena, start, 1);
  }
  if (online) {
    for (const delay of [45, 145, 180, 350]) {
      const start = Date.now();
      await change(small);
      await wait(delay);
      await change('lab_flat');
      await wait(delay);
      await change(full);
      await verify(full, 'burst-' + delay, start, 3);
    }
  }
  for (const p of players) assert.deepEqual(await p.eval('renderIssues'), []);
}
