// node --experimental-strip-types backend/render/tests/protocol.mjs build/render/<rid>/render [--shm]
// Uses the production TS frame writer, renderer and (optionally) Electron's SHM reader.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { RenderFrameEncoder } from '../../../web/src/render/RenderFrameEncoder.ts';
import { NativeSharedFramebufferReader } from '../../../desktop/src/shm-bridge.cjs';

const root = resolve(import.meta.dirname, '../../..');
const out = resolve(root, 'tmp', 'render-protocol-' + process.pid);
mkdirSync(out, { recursive: true });
const executable = resolve(process.argv[2]);
const nonce = randomBytes(32).toString('hex');
const listener = createServer();
listener.listen(0, '127.0.0.1');
await once(listener, 'listening');
const reader = new NativeSharedFramebufferReader();
const child = spawn(executable, [
  '--host-port', String(listener.address().port), '--headless', '--mute-audio', '--no-activate',
  '--assets-dir', resolve(root, 'assets'), '--log-dir', out, '--cache-dir', out,
  ...(process.argv.includes('--software') ? ['--allow-software-adapter'] : []),
], { env: { ...process.env, SIMMASTER_RENDER_NONCE: nonce }, stdio: ['pipe', 'inherit', 'inherit'] });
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
      lines[j] = data[i + 2]; lines[j + 1] = data[i + 1]; lines[j + 2] = data[i];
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
  async function receive(type) {
    for (;;) {
      const tag = (await read(4)).readUInt32LE();
      assert.ok((tag & 0x7fffffff) <= 34 * 1024 * 1024);
      const bytes = await read(tag & 0x7fffffff);
      if (tag & 0x80000000) {
        assert.equal(bytes.readUInt32LE(0), type);
        assert.equal(bytes.readUInt32LE(28), bytes.length - 32);
        assert.equal(bytes.length, 32 + bytes.readUInt32LE(8) * bytes.readUInt32LE(12) * 4);
        return bytes;
      }
      const msg = JSON.parse(bytes.toString());
      assert.ok(!msg.error && msg.method !== 'session.error', bytes.toString());
      if (msg.method === 'render.rayFallback') console.warn(msg.params);
      if (msg.id === type) return msg.result;
      if (msg.method === type) return msg.params;
    }
  }

  const v = (x, y, z) => ({ x, y, z });
  const settings = {
    quality: { preset: 'high', maxFps: 60, msaa: true, shadows: true, rayTracing: true, bloom: true },
    appearance: { plateFinish: 'matte', cncFinish: 'raw' },
    mainImaging: { ispProfile: 'broadcast' }, aimbotImaging: { ispProfile: 'hikvision-low-exp' },
    industrial: { enabled: true, targetFps: 30, width: 320, height: 180 },
  };
  const camera = { position: v(-8.2, 0, .949), target: v(-7, 0, .499), up: v(0, 0, 1),
                   nearM: .02, farM: 300, fovDeg: 51 };
  const frame = {
    timestampMs: 4321, cameraMode: 3, mainCamera: camera, industrialCamera: camera,
    robots: [{ robotId: 3, team: 'red', isAlive: true, stickerNumber: 3, ledState: 1,
      profileId: 'wheel_leg', position: v(-7, 0, .349), orientation: { x: 0, y: 0, z: 1, w: 0 },
      gimbalYawRad: 0, gimbalPitchRad: 0, hp: 250, maxHp: 400, hpRatio: .625,
      respawnProgress: 0, joints: { gimbal_pitch: .2 } }],
    projectiles: [42, 17, 42].map((caliberMm, i) => ({
      caliberMm, luminous: i !== 2, position: v(-7.75, .20 - i * .09, .869), velocity: v(0, 0, 0),
    })), props: {},
  };
  const encoder = new RenderFrameEncoder();
  const epoch = 15254;
  const width = 960, height = 540;
  const smfb = 0x534d4642, smic = 0x534d4943;
  const stamp = seq => (BigInt(epoch) << 32n) | BigInt(seq);
  call('adapters.list', {}, 11);
  const [gpu] = await receive(11);
  assert.match(gpu.id, /^(metal|dxgi|vulkan):[0-9a-f]+$/);
  call('session.init', { protocolVersion: 2, switchEpoch: epoch, cameraSeq: 1,
    adapterId: gpu.id, arenaId: 'rmuc2027_7v7', width, height, transport: 'ws', surfaceSeq: 1, settings });
  send(encoder.encode(frame, epoch, 1), true);
  const session = await receive('session.ready');
  assert.equal(session.adapterDetails[session.activeAdapterIndex].id, gpu.id);
  assert.equal(session.adapterFallback, false);
  assert.equal((await receive('surface.ready')).switchEpoch, epoch);
  const first = await receive(smfb);
  assert.equal(first.readBigUInt64LE(16), stamp(1));
  const image = first.subarray(32);
  png('first', image, width, height);
  // Known projection of the three test balls. This also rejects a valid tag
  // incorrectly attached to an overview camera or a vertically flipped image.
  const rgb = x => {
    const p = (165 * width + x) * 4;
    return [image[p + 2], image[p + 1], image[p]];
  };
  const glow = x => {
    const [r, g, b] = rgb(x);
    return g > r + 52 && g > b && b > r;
  };
  function diameter(x) {
    assert.ok(glow(x), 'Missing phosphor at ' + x);
    let lo = x, hi = x;
    while (glow(lo - 1)) --lo;
    while (glow(hi + 1)) ++hi;
    return hi - lo + 1;
  }
  const large = diameter(228), small = diameter(341), white = rgb(454);
  assert.ok(large >= 48 && large <= 58 && small >= 18 && small <= 25);
  assert.ok(Math.min(...white) >= 140 && Math.max(...white) - Math.min(...white) < 20);
  console.log({ large, small, luminousRgb: rgb(228), whiteRgb: white });
  const sensor = await receive(smic);
  assert.equal(sensor.readUInt32LE(4), 3);
  assert.equal(sensor.readBigUInt64LE(16), 4321000000n);

  call('robot.load', { profileId: 'wheel_leg' }, 12);
  assert.equal((await receive(12)).ok, true);
  delete frame.industrialCamera;
  delete settings.industrial;
  settings.appearance = { plateFinish: 'amber', cncFinish: 'anodized' };
  call('settings.apply', settings);
  send(encoder.encode(frame, epoch, 2), true);
  const second = await receive(smfb);
  assert.equal(second.readBigUInt64LE(16), stamp(2));
  assert.ok(!first.subarray(32).equals(second.subarray(32)), 'Robot appearance was not updated');
  png('appearance', second.subarray(32), width, height);

  if (process.argv.includes('--shm')) {
    call('transport.select', { transport: 'shm', width, height, surfaceSeq: 2 });
    const surface = await receive('surface.ready');
    assert.equal(surface.kind, 'shm');
    assert.equal(surface.surfaceSeq, 2);
    assert.ok(reader.open(surface.name, width, height, surface.slotBytes, { convertToRgba: false }), reader.lastError);
    camera.position = v(-9, 1, 1.049);
    send(encoder.encode(frame, epoch, 3), true);
    let shm;
    for (let i = 0; !shm && i < 500; ++i) {
      await delay(10);
      shm = reader.tryReadLatestFrame();
    }
    assert.equal(shm?.timestampNs, String(stamp(3)));
    png('shm', shm.pixels, width, height);
  }
  call('transport.select', { transport: 'ws', width, height, surfaceSeq: 3 });
  assert.equal((await receive('surface.ready')).surfaceSeq, 3);
  call('arena.load', { arenaId: 'rmul2027_3v3' });
  encoder.reset();
  frame.robots = [];
  camera.position = v(-1.2, 0, .95);
  camera.target = v(0, 0, .50);
  frame.projectiles = [{ caliberMm: 42, luminous: false, position: v(-.75, 0, .87), velocity: v(0, 0, 0) }];
  send(encoder.encode(frame, epoch, 4), true);
  const third = await receive(smfb);
  assert.equal(third.readBigUInt64LE(16), stamp(4));
  png('league', third.subarray(32), width, height);
  call('session.shutdown', {});
  assert.deepEqual(await exit, [0, null]);
  console.log(session.backend, gpu.name, 'verified. Screenshots in', out);
} finally {
  clearTimeout(timer);
  reader.close();
  socket?.destroy();
  listener.close();
  if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL');
  await exit;
}
