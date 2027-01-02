// node --experimental-strip-types backend/render/tests/protocol.mjs build/<rid>/render/render [--shm] [--video] [--asset-view=<dir>] [--sustain] [--heat] [--venues] [--close-during-stream]
// Uses the production TS frame writer, renderer and (optionally) Electron's SHM reader.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { RenderFrameEncoder } from '../../../web/src/render/RenderFrameEncoder.ts';
import { NativeSharedFramebufferReader } from '../../../desktop/src/shm-bridge.cjs';

const root = resolve(import.meta.dirname, '../../..');
const out = resolve(root, 'tmp', process.env.SIMMASTER_TEST_DIR || 'render-protocol', 'render-' + process.pid);
mkdirSync(out, { recursive: true });
const executable = resolve(process.argv[2]);
const view = process.argv.find(a => a.startsWith('--asset-view='))?.slice('--asset-view='.length);
const assets = resolve(view || resolve(root, 'assets'));
const arenaId = view ? readdirSync(resolve(assets, 'arenas')).find(id =>
  existsSync(resolve(assets, 'arenas', id, 'field.glb'))) : 'rmuc2027_7v7';
const profileId = view ? readdirSync(resolve(assets, 'robots')).find(id =>
  existsSync(resolve(assets, 'robots', id, 'robot.json'))) : 'wheel_leg';
assert.ok(arenaId && profileId, 'Missing arena or robot in test view');
const nonce = randomBytes(32).toString('hex');
const listener = createServer();
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const reader = new NativeSharedFramebufferReader();
const child = spawn(executable, [
  '--host-port', String(listener.address().port), '--headless=new', '--mute-audio', '--no-activate',
  '--assets-dir', assets, '--log-dir', out, '--cache-dir', out, '--config-dir', out,
  ...(process.argv.includes('--software') ? ['--allow-software-adapter'] : []),
], { env: { ...process.env, SIMMASTER_RENDER_NONCE: nonce }, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] });
const exit = once(child, 'exit');
const timer = setTimeout(() => { child.kill('SIGKILL'); listener.close(); }, 90_000);

function png(name, data, width, height) {
  const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
  const chunk = (kind, bytes) => {
    const encoded = Buffer.concat([Buffer.from(kind), bytes]);
    return Buffer.concat([u32(bytes.length), encoded, u32(crc32(encoded))]);
  };
  const lines = Buffer.alloc(height * (1 + 3 * width));
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4, j = y * (1 + 3 * width) + 1 + 3 * x;
      lines[j] = data[i + 2];
      lines[j + 1] = data[i + 1];
      lines[j + 2] = data[i];
    }
  }
  assert.ok(lines.some(c => c >= 40), 'Received black frame');
  writeFileSync(resolve(out, name + '.png'), Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(lines)), chunk('IEND', Buffer.alloc(0)),
  ]));
}

let socket;
try {
  [socket] = await Promise.race([once(listener, 'connection'), exit.then(() => { throw Error('Disconnected before handshake'); })]);
  listener.close();
  const stream = socket[Symbol.asyncIterator]();
  let data = Buffer.alloc(0);
  async function read(n) {
    const bytes = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < bytes.length) {
      if (!data.length) {
        const next = await stream.next();
        assert.ok(!next.done, 'Renderer closed the channel');
        data = next.value;
      }
      const count = data.copy(bytes, offset);
      data = data.subarray(count);
      offset += count;
    }
    return bytes;
  }
  assert.equal((await read(nonce.length)).toString(), nonce);
  const send = (bytes, binary = false) => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length + (binary ? 0x80000000 : 0));
    socket.write(Buffer.concat([header, bytes]));
  };
  const call = (method, params, id) => send(Buffer.from(JSON.stringify({ jsonrpc: '2.0', method, params, id })));
  let fallback;
  async function receive(type) {
    for (;;) {
      const tag = (await read(4)).readUInt32LE();
      assert.ok((tag & 0x7fffffff) <= 34 * 1024 * 1024);
      const bytes = await read(tag & 0x7fffffff);
      if (tag & 0x80000000) {
        const kind = bytes.readUInt32LE(0);
        assert.equal(bytes.readUInt32LE(28), bytes.length - 32);
        assert.equal(kind, type, 'Unexpected binary channel');
        if (kind === smfb) assert.equal(bytes.length, 32 + bytes.readUInt32LE(8) * bytes.readUInt32LE(12) * 4);
        return bytes;
      }
      const msg = JSON.parse(bytes.toString());
      assert.ok(!msg.error && msg.method !== 'session.error', bytes.toString());
      if (msg.method === 'render.rayFallback') {
        assert.equal(typeof msg.params.hwRtCapable, 'boolean');
        assert.equal(msg.params.rayTracing, 'off');
        fallback = msg.params.reason;
        console.log('Ray mode:', msg.params);
      }
      if (msg.id === type) return msg.result;
      if (msg.method === type) return msg.params;
    }
  }

  const v = (x, y, z) => ({ x, y, z });
  const settings = {
    venueId: view ? 'none' : 'shenzhen_bay_sports_center_gymnasium',
    quality: { preset: 'high', maxFps: 60, msaa: true, shadows: true, rayTracing: true, bloom: true },
    mainImaging: { ispProfile: 'clean' }, aimbotImaging: { ispProfile: 'hikvision-low-exp' },
  };
  const origin = arenaId === 'rmuc2027_7v7' ? -7 : 0;
  const camera = { position: v(origin - 1.2, 0, .949), target: v(origin, 0, .499), up: v(0, 0, 1),
                   nearM: .02, farM: 300, fovDeg: 51 };
  const frame = {
    timestampMs: 4321, cameraMode: 3, mainCamera: camera, industrialCamera: camera,
    robots: [{ robotId: 3, team: 'red', isAlive: true, armorNumber: 3, ledState: 1,
      profileId, position: v(origin, 0, .349), orientation: { x: 0, y: 0, z: 1, w: 0 },
      gimbalYawRad: 0, gimbalPitchRad: 0, hp: 250, maxHp: 400, hpRatio: .625,
      heatRatio: .625, isHeatLocked: false,
      respawnProgress: 0, joints: { gimbal_pitch: .2 } }],
    projectiles: [42, 17, 42].map((caliberMm, i) => ({
      caliberMm, ageSeconds: 0, luminous: i !== 2, position: v(origin - .75, .20 - i * .09, .869),
      velocity: v(0, i === 0 ? 10 : 0, 0),
    })), props: {},
  };
  const encoder = new RenderFrameEncoder();
  const epoch = 15254;
  const width = 960, height = 540;
  const smfb = 0x534d4642, smvc = 0x534d5643;
  const stamp = seq => (BigInt(epoch) << 32n) | BigInt(seq);
  call('adapters.list', {}, 11);
  const [gpu] = await receive(11);
  assert.match(gpu.id, /^(metal|dxgi|vulkan):[0-9a-f]+$/);
  call('session.init', { protocolVersion: 2, switchEpoch: epoch, cameraSeq: 1,
    adapterId: view ? 'removed-adapter' : gpu.id, arenaId, width, height, transport: 'ws', surfaceSeq: 1, settings });
  send(encoder.encode(frame, epoch, 1), true);
  const session = await receive('session.ready');
  assert.equal(session.adapterFallback, Boolean(view));
  assert.deepEqual(Object.keys(session).sort(), [
    'activeAdapterIndex', 'adapterDetails', 'adapterFallback', 'backend', 'protocolVersion', 'supportsPlanarReflections',
  ]);
  assert.equal(session.supportsPlanarReflections, session.backend !== 'Metal');
  const active = session.adapterDetails[session.activeAdapterIndex];
  assert.ok(active);
  if (!view) assert.equal(active.id, gpu.id);
  assert.equal((await receive('surface.ready')).switchEpoch, epoch);
  const first = await receive(smfb);
  assert.equal(first.readBigUInt64LE(16), stamp(1));
  const image = first.subarray(32);
  png('first', image, width, height);
  // Known projection of the three test balls. This also rejects a valid tag
  // incorrectly attached to an overview camera or a vertically flipped image.
  const rgb = (x, source = image) => {
    const p = (165 * width + x) * 4;
    return [source[p + 2], source[p + 1], source[p]];
  };
  const glow = (x, source) => {
    const [r, g, b] = rgb(x, source);
    return g > r + 52 && g > b && b > r;
  };
  // Motion exposure produces a brighter, less saturated mint core than the resting shell.
  const brightTrail = (x, source) => {
    const [r, g, b] = rgb(x, source);
    return g >= 210 && g > b && b > r + 20;
  };
  function diameter(x) {
    assert.ok(glow(x), 'Missing phosphor at ' + x);
    // The halo can be just as saturated as the ball. Measure the bright
    // core independently of the transparent glow and the surface beneath it.
    const threshold = rgb(x)[1] * .9;
    const core = at => glow(at) && rgb(at)[1] >= threshold;
    let lo = x, hi = x;
    while (core(lo - 1)) --lo;
    while (core(hi + 1)) ++hi;
    return hi - lo + 1;
  }
  const large = diameter(228), small = diameter(341), white = rgb(454);
  assert.ok(!glow(287) && !brightTrail(287, image), 'Zero-age projectile left a trail behind the muzzle');
  assert.ok(large >= 48 && large <= 58 && small >= 18 && small <= 25);
  assert.ok(Math.min(...white) >= 140 && Math.max(...white) - Math.min(...white) < 20);
  console.log({ large, small, luminousRgb: rgb(228), whiteRgb: white });
  call('robot.load', { profileId }, 12);
  assert.equal((await receive(12)).ok, true);
  const disconnect = process.argv.includes('--close-during-stream');
  if (disconnect) {
    delete frame.industrialCamera;
    for (let i = 2; i <= 4; i++) send(encoder.encode(frame, epoch, i), true);
    // Disconnect mid-write, just as a cancelled page can vanish during GPU readback.
    await read(64);
    child.stdin.end();
    socket.destroy();
  } else if (process.argv.includes('--venues')) {
    Object.assign(frame, { robots: [], projectiles: [] });
    settings.quality.planarReflections = true;
    let seq = 1;
    const capture = async (name, eye, target, fovDeg) => {
      Object.assign(camera, { position: v(...eye), target: v(...target), fovDeg });
      send(encoder.encode(frame, epoch, ++seq), true);
      const shot = await receive(smfb);
      assert.equal(shot.readBigUInt64LE(16), stamp(seq));
      const pixels = shot.subarray(32);
      png(name, pixels, width, height);
      return pixels;
    };
    const panorama = async (name, id) => {
      settings.venueId = id;
      call('settings.apply', settings);
      return capture(name, [0, 11.6, 3.6], [0, 0, 4.5], 91);
    };
    const original = await panorama('venue-default', 'shenzhen_bay_sports_center_gymnasium');
    const classic = await panorama('venue-classic', 'basic_studio');
    const empty = await panorama('venue-none', 'none');
    const restored = await panorama('venue-restored', 'shenzhen_bay_sports_center_gymnasium');
    // The upper half contains the stands and rig. Ignore single-pixel ray noise.
    const changed = (a, b) => {
      let count = 0;
      for (let i = 0; i < width * height * 2; i += 4) {
        if (Math.abs(a[i] - b[i]) > 12 || Math.abs(a[i + 1] - b[i + 1]) > 12 ||
            Math.abs(a[i + 2] - b[i + 2]) > 12) count++;
      }
      return count;
    };
    const changes = [changed(original, classic), changed(classic, empty), changed(empty, restored)];
    assert.ok(changes.every(n => n > width * height * .01), 'Venue switch did not replace the stands: ' + changes);
    assert.ok(changed(original, restored) < Math.min(...changes) / 4, 'Stale venue after hot switch');
    // The same elevated sightline must see the rig only in free flight, even after changing modes.
    const rig = (mode, name) => {
      frame.cameraMode = mode;
      return capture(name, [0, 15.5, 7.51], [0, 0, 8.1], 74);
    };
    const flight = await rig(5, 'venue-flight');
    const broadcast = await rig(3, 'venue-broadcast');
    const map = await rig(4, 'venue-map');
    const reentered = await rig(5, 'venue-flight-restored');
    const difference = changed(flight, broadcast);
    assert.ok(difference > width * height * .01, 'Free flight lost the overhead fixtures');
    assert.ok(changed(broadcast, map) < difference / 4 && changed(flight, reentered) < difference / 4,
      'Camera modes inherited stale venue layers');
    frame.cameraMode = 3;
    await capture('venue-wide', [12.2, 18.4, 20], [0, 0, 0], 74);
    await capture('venue-top', [0, 4.199, 48], [0, 0, 0], 68);
    await capture('venue-oblique', [0, 34.93, 9.06], [0, 0, .35], 68);
    for (const [team, s] of [['red', 1], ['blue', -1]]) {
      await capture('venue-' + team, [s * 12.9, -s * 5.7, 4.3], [s * 19.4, 0, 1.8], 55);
      await capture('platform-' + team, [s * 18.2, -s * 6.3, 6.9], [s * 15.85, s * .85, 1.35], 40);
      await capture('stairs-' + team, [s * 18.06, s * 6.38, 3.76], [s * 16.57, s * 2.3, 1.49], 64);
      await capture('steps-' + team, [s * 17.1, s * 5.9, 1.1], [s * 16.6, s * 2.3, 1.4], 60);
      await capture('inward-' + team, [s * 18.2, -s * 6.3, 6.9], [0, 0, .35], 68);
    }
    await capture('venue-overhead', [7.9, 5, .92], [0, 0, 10], 86);
    await capture('venue-seating', [4.2, -4, 1.1], [0, -20.6, 6], 62);
    frame.cameraMode = 5;
    await capture('venue-overview', [0, 33.46, 15.2], [0, 0, 6], 76);
    await capture('venue-monitor', [15.17, 3.75, 7.26], [38.4, 0, 14.9], 38);
    const tower = (name, side, hp, opening) => {
      frame.props = { redBaseOpening: opening, blueBaseOpening: opening, redBaseHp: hp, blueBaseHp: hp,
        redOutpostHp: 1000, blueOutpostHp: 1000, blueOutpostOwner: 'blue' };
      return capture(name, [side * 10.1, -side * .1, .98], [side * 11.59, 0, .94], 41);
    };
    for (const [team, side] of [['red', 1], ['blue', -1]]) {
      const opened = await tower('pillar-' + team, side, 10000, 1);
      const damaged = await tower('damage-' + team, side, 4500, 1);
      const off = await tower('dark-' + team, side, 0, 1);
      const c = (buf, y) => {
        const i = (y * width + 480) * 4;
        return [buf[i + 2], buf[i + 1], buf[i]];
      };
      const bright = c(opened, 290);
      const unlit = c(off, 290);
      console.log(team, { bright, unlit, damaged: c(damaged, 290) });
      assert.ok(bright[1] > 130 && Math.max(...unlit) < 95 && c(damaged, 290)[1] < 95);
      assert.ok(side * (bright[0] - bright[2]) > 4, 'Incorrect core tint');
      await tower('closed-' + team, side, 10000, 0);
      await capture('outpost-' + team, [side * .88, side * 3.18, 1.1], [side * 3.1, side * 3.86, 1.125], 45);
    }
    frame.cameraMode = 3;
    settings.previewAimbotCamera = true;
    Object.assign(settings.aimbotImaging, { exposureEv: -4, exposureMs: 1, gainDb: 0 });
    call('settings.apply', settings);
    frame.mainCamera = { ...camera, position: v(0, 4, 48), target: v(0, 0, 0) };
    const sensor = await capture('venue-industrial', [8.3, -.4, .89], [11.6, 0, .71], 42);
    // The upper background lies above the active base and covers the far stand.
    const background = sensor.subarray(0, width * 100 * 4);
    const bright = background.some((value, index) => index % 4 !== 3 && value > 40);
    assert.ok(!bright, 'Bright venue artifacts in the low-exposure preview');
    await capture('venue-industrial-blue', [-4, -.3, .9], [-12, 0, .9], 56);
    await capture('venue-industrial-up', [0, 4, 1], [0, 0, 10], 73);
    await tower('ev-pillar-red', 1, 10000, 1);
    await tower('ev-pillar-blue', -1, 10000, 1);
  } else if (process.argv.includes('--heat')) {
    delete frame.industrialCamera;
    frame.projectiles = [];
    camera.position = v(origin - .15, .23, .604);
    camera.target = v(origin - .15, 0, .554);
    let seq = 1;
    for (const [name, team, heatRatio, isHeatLocked, isAlive] of [
      ['red', 'red', .5, false, true], ['blue', 'blue', .75, false, true],
      ['hot', 'blue', 1, false, true], ['locked', 'red', .25, true, true], ['off', 'blue', 1, true, false],
    ]) {
      Object.assign(frame.robots[0], { team, heatRatio, isHeatLocked, isAlive });
      send(encoder.encode(frame, epoch, ++seq), true);
      const shot = await receive(smfb);
      assert.equal(shot.readBigUInt64LE(16), stamp(seq));
      png('heat-' + name, shot.subarray(32), width, height);
    }
  } else if (process.argv.includes('--sustain')) {
    // Opt-in performance measurement only on an idle machine. Each completed
    // BGRA frame permits exactly one new SRF2 submission, with no pipelining.
    delete frame.industrialCamera;
    call('settings.apply', settings);
    const intervals = [];
    let last, finalImage;
    const warmup = 30, frames = 600;
    for (let i = 1; i <= warmup + frames; ++i) {
      frame.timestampMs += 1000 / 60;
      camera.position.y = .035 * Math.sin(i / 60);
      send(encoder.encode(frame, epoch, i + 1), true);
      const raw = await receive(smfb);
      const now = performance.now();
      assert.equal(raw.readBigUInt64LE(16), stamp(i + 1));
      assert.equal(raw.length, 32 + width * height * 4);
      finalImage = raw.subarray(32);
      assert.ok(finalImage.some((value, offset) => offset % 4 !== 3 && value > 60));
      if (i > warmup) intervals.push(now - last);
      last = now;
    }
    png('sustain', finalImage, width, height);
    const durationMs = intervals.reduce((sum, item) => sum + item, 0);
    intervals.sort((a, b) => a - b);
    const percentile = q => +intervals[Math.ceil(q * intervals.length) - 1].toFixed(3);
    const report = { backend: session.backend, gpu: active.name, arenaId, width, height,
      robots: frame.robots.length, projectiles: frame.projectiles.length, quality: settings.quality,
      rayFallback: fallback ?? null, validation: process.env.MTL_DEBUG_LAYER === '1',
      transport: 'SRF2 input, BGRA8 SMFB v2 stream on native loopback TCP, one frame in flight',
      industrial: false, warmup, frames, durationMs: +durationMs.toFixed(2),
      fps: +(1000 * frames / durationMs).toFixed(3),
      intervalP50Ms: percentile(.5), intervalP95Ms: percentile(.95), intervalP99Ms: percentile(.99) };
    writeFileSync(resolve(out, 'sustain.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(report);
  } else if (!view) {
    delete frame.industrialCamera;
    call('settings.apply', settings);
    send(encoder.encode(frame, epoch, 2), true);
    const second = await receive(smfb);
    assert.equal(second.readBigUInt64LE(16), stamp(2));
    png('robot-default', second.subarray(32), width, height);
    if (session.backend === 'Metal') {
      // Reapplying the three settings sections must preserve the package materials.
      // Average small patches to tolerate subpixel noise.
      const patch = (bgra, x0, y0, w, h) => {
        const sum = [0, 0, 0];
        for (let y = y0; y < y0 + h; y++) {
          for (let x = x0; x < x0 + w; x++) {
            const p = (y * width + x) * 4;
            for (let i = 0; i < 3; i++) sum[i] += bgra[p + 2 - i];
          }
        }
        return sum.map(v => Math.round(v / (w * h)));
      };
      const fixedPatch = (label, x, y, w, h) => {
        const before = patch(image, x, y, w, h);
        const after = patch(second.subarray(32), x, y, w, h);
        assert.ok(before.every((v, i) => Math.abs(v - after[i]) <= 4),
          `${label} changed on settings.apply (${before} -> ${after})`);
        return before;
      };
      const cover = fixedPatch('Gimbal cover', 463, 184, 34, 36);
      const linkage = fixedPatch('Thigh linkage', 382, 329, 8, 10);
      assert.ok(Math.max(...cover, ...linkage) < 80, 'Robot body lost its dark PBR materials');
      const motor = fixedPatch('Drive motor', 416, 352, 15, 28);
      const uwb = fixedPatch('UWB module', 509, 166, 10, 6);
      const housing = fixedPatch('Armor housing', 446, 385, 3, 35);
      assert.ok(Math.max(...motor, ...uwb, ...housing) < 80, 'Hardware lost its black anodized finish');
      const tire = fixedPatch('Tire', 377, 372, 10, 24);
      const roller = fixedPatch('Launcher roller', 450, 251, 15, 9);
      assert.ok(Math.max(...tire) < 45, 'Tire must be black');
      assert.ok(Math.min(...roller) > 115 && Math.max(...roller) - Math.min(...roller) < 25,
        'Launcher roller must be white');
      const number = fixedPatch('Armor matrix digit', 467, 384, 26, 38);
      const border = fixedPatch('Armor matrix border', 450, 385, 5, 35);
      for (const [red, green, blue] of [number, border]) {
        assert.ok(red > Math.max(green, blue) + 25, 'Armor digit or border lost its team color');
      }
    }

    const balls = frame.projectiles;
    settings.mainImaging = { ispProfile: 'custom', autoExposure: false, exposureMs: 10, gainDb: 4, delayMs: 40 };
    call('settings.apply', settings);
    frame.projectiles = [{ ...balls[0], ageSeconds: .01 }];
    send(encoder.encode(frame, epoch, 3), true);
    const moving = await receive(smfb);
    assert.equal(moving.readBigUInt64LE(16), stamp(3));
    const streak = moving.subarray(32);
    assert.ok(brightTrail(287, streak) && Math.max(...rgb(170, streak)) < 80,
      'Exposure trail direction, color or length');
    png('motion', streak, width, height);
    frame.projectiles = balls;
    settings.mainImaging = { ispProfile: 'clean' };
    call('settings.apply', settings);

    if (process.argv.includes('--shm')) {
      call('transport.select', { transport: 'shm', width, height, surfaceSeq: 2 });
      const surface = await receive('surface.ready');
      assert.equal(surface.kind, 'shm');
      assert.equal(surface.surfaceSeq, 2);
      assert.ok(reader.open(surface.name, width, height, surface.slotBytes, { convertToRgba: false }), reader.lastError);
      camera.position = v(-9, 1, 1.049);
      send(encoder.encode(frame, epoch, 4), true);
      let shm;
      for (let i = 0; !shm && i < 500; ++i) {
        await delay(10);
        shm = reader.tryReadLatestFrame();
      }
      assert.equal(shm?.timestampNs, String(stamp(4)));
      png('shm', shm.pixels, width, height);
    }
    call('transport.select', { transport: 'ws', width, height, surfaceSeq: 3 });
    assert.equal((await receive('surface.ready')).surfaceSeq, 3);
    call('arena.load', { arenaId: 'rmul2027_3v3' });
    encoder.reset();
    const robots = frame.robots;
    frame.robots = [];
    camera.position = v(-1.2, 0, .95);
    camera.target = v(0, 0, .50);
    frame.projectiles = [{ caliberMm: 42, ageSeconds: .05, luminous: false, position: v(-.75, 0, .87), velocity: v(0, 0, 0) }];
    send(encoder.encode(frame, epoch, 5), true);
    const third = await receive(smfb);
    assert.equal(third.readBigUInt64LE(16), stamp(5));
    png('league', third.subarray(32), width, height);
    call('arena.load', { arenaId });
    encoder.reset();
    camera.position = v(origin - 1.2, 0, .949);
    camera.target = v(origin, 0, .499);
    frame.projectiles = Array.from({ length: 1500 }, (_, i) => ({
      ...balls[i === 1 ? 2 : 0], isResting: true,
      position: v(origin - .75, i === 0 ? .2 : i === 1 ? .02 : 1 + i * .025, .869),
    }));
    let firstGreen;
    for (const seq of [6, 7, 8]) {
      frame.timestampMs += 4000;
      send(encoder.encode(frame, epoch, seq), true);
      const resting = await receive(smfb);
      assert.equal(resting.readBigUInt64LE(16), stamp(seq));
      const pixels = resting.subarray(32);
      const [red, green, blue] = rgb(228, pixels);
      const neutral = rgb(454, pixels);
      assert.ok(green > red + 50 && blue > red + 20 && green > blue, 'Lost mint 42 mm resting material');
      assert.ok(Math.min(...neutral) > 140 && Math.max(...neutral) - Math.min(...neutral) < 20);
      firstGreen ??= green;
      assert.ok(Math.abs(firstGreen - green) <= 2, 'Resting heavy phosphor should remain steady');
      if (seq === 8) png('resting', pixels, width, height);
    }

    // Exercise the same low-exposure ISP via preview. USB output is read directly
    // from the engine's device in the HIL test, never over the display socket.
    frame.industrialCamera = camera;
    settings.previewAimbotCamera = true;
    call('settings.apply', settings);
    send(encoder.encode(frame, epoch, 9), true);
    const previewFrame = await receive(smfb);
    assert.equal(previewFrame.readBigUInt64LE(16), stamp(9));
    const data = previewFrame.subarray(32);
    const [red, green, blue] = rgb(228, data);
    const neutral = rgb(454, data);
    assert.ok(green > red + 18 && green > blue && blue > red, 'Lost mint 42 mm on industrial camera');
    assert.ok(Math.max(...neutral) - Math.min(...neutral) < 15);
    png('industrial', data, width, height);

    // The mounted camera follows a spectated robot independently of local input.
    // Frame the gimbal above the chassis. Keep both shots identical except for the mount ID.
    camera.position = v(origin - .80, 0, .949);
    camera.target = v(origin, 0, .62);
    frame.robots = robots;
    frame.projectiles = [];
    const preview = async (seq, viewedRobotId) => {
      frame.viewedRobotId = viewedRobotId;
      send(encoder.encode(frame, epoch, seq), true);
      const raw = await receive(smfb);
      assert.equal(raw.readBigUInt64LE(16), stamp(seq));
      return raw.subarray(32);
    };
    const mounted = await preview(10, frame.robots[0].robotId);
    const other = await preview(11, 107);
    let changed = 0;
    for (let y = 140; y < 360; y++) for (let x = 405; x < 555; x++) {
      const i = (y * width + x) * 4;
      if (Math.abs(mounted[i + 1] - other[i + 1]) > 8) ++changed;
    }
    assert.ok(changed > 2500, 'Spectator camera did not hide the mounted robot');
    png('mounted', mounted, width, height);
    png('other', other, width, height);

    if (process.argv.includes('--video')) {
      const codecs = ['avc1.640034', 'hev1.1.6.L153.B0'];
      call('transport.select', { transport: 'ws', width, height, codecs, surfaceSeq: 4 });
      const video = await receive('surface.ready');
      assert.equal(video.format, 'annex-b');
      assert.ok(codecs.includes(video.codec) && video.encoder);
      for (let i = 1; i <= 5; ++i) {
        send(encoder.encode(frame, epoch, i + 11), true);
        const packet = await receive(smvc);
        assert.equal(packet.readUInt32LE(8), 4);
        assert.equal(packet.readBigUInt64LE(16), stamp(i + 11));
        assert.equal(packet.readUInt32LE(24), i);
        if (i === 1) assert.equal(packet.readUInt32LE(12), 1);
        assert.match(packet.subarray(32, 36).toString('hex'), /^0000(?:00)?01/);
      }
      call('transport.select', { transport: 'ws', width, height, surfaceSeq: 5 });
      assert.equal((await receive('surface.ready')).format, 'BGRA8');
      send(encoder.encode(frame, epoch, 17), true);
      assert.equal((await receive(smfb)).readBigUInt64LE(16), stamp(17));
    }

    const quality = { ...settings.quality, preset: 'low', maxFps: 0, rayTracing: true };
    call('settings.apply', { ...settings, quality });
    const low = await receive('render.rayFallback');
    assert.equal(low.rayTracing, 'off');
    if (active.hwRtCapable) assert.equal(low.hwRtCapable, true);
  }
  if (!disconnect) call('session.shutdown', {});
  assert.deepEqual(await exit, [0, null]);
  console.log(session.backend, active.name, arenaId, settings.venueId, profileId, 'verified. Screenshots in', out);
} finally {
  clearTimeout(timer);
  reader.close();
  socket?.destroy();
  listener.close();
  if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL');
  await exit;
}
