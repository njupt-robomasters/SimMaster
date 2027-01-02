import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startEngine } from './engine-contract.mjs';
import { usbDevice } from './engine-usb.mjs';
import { verifyLidar } from './engine-lidar.mjs';
import { launchOpenOcd } from './mcu-debug-client.mjs';
import { parseArgs as engineArgs } from './build-engine.mjs';
import { root } from './mcu-lab.mjs';

async function tcl(port, query) {
  const socket = net.connect(port, '127.0.0.1');
  socket.setTimeout(5000, () => socket.destroy(new Error('Tcl timed out')));
  try {
    await once(socket, 'connect');
    socket.write(query + '\x1a');
    let result = '';
    for await (const chunk of socket) {
      result += chunk;
      if (result.includes('\x1a')) return result.split('\x1a')[0].trim();
    }
    throw Error('Tcl closed before reply');
  } finally { socket.destroy(); }
}

function refereeChecksum(bytes, value, polynomial) {
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; ++bit) value = (value >>> 1) ^ ((value & 1) * polynomial);
  }
  return value;
}

function refereeCapture() {
  const packets = new Map();
  const hits = [];
  return {
    receive(sample) {
      assert.ok(Array.isArray(sample.refereeFrames));
      assert.equal(sample.refereeResetSequence, 9);
      for (const bytes of sample.refereeFrames) {
        const frame = Buffer.from(bytes);
        assert.equal(frame[0], 0xa5);
        assert.equal(frame.readUInt16LE(1) + 9, frame.length);
        assert.equal(frame[4], refereeChecksum(frame.subarray(0, 4), 0xff, 0x8c));
        assert.equal(frame.readUInt16LE(frame.length - 2), refereeChecksum(frame.subarray(0, -2), 0xffff, 0x8408));
        const command = frame.readUInt16LE(5);
        const data = frame.subarray(7, -2);
        packets.set(command, data);
        if (command === 0x0206) hits.push([data[0], data.readUInt16LE(1), data.readInt16LE(3), data.readInt16LE(5)]);
      }
    },
    verify() {
      for (const cmd of [1, 3, 0x101, 0x104, 0x105, 0x201, 0x202, 0x203, 0x204, 0x208, 0x209])
        assert.ok(packets.has(cmd), 'Missing 0x' + cmd.toString(16));
      assert.ok(!packets.has(0x20b) && !packets.has(0x20d), 'Sentry data sent to infantry');
      assert.ok(Math.abs(Number(packets.get(1).readBigUInt64LE(3)) / 1000 - Date.now()) < 60000);
      assert.deepEqual([...packets.get(0x104)], [1, 0, 2]);
      assert.deepEqual([...packets.get(0x105)], [2, 0x26, 1]);
      assert.equal(packets.get(0x201)[0], 3);
      assert.equal(packets.get(0x202).readBigUInt64LE(), 0n);
      assert.equal(packets.get(0x208).readUInt16LE(6), 103);
      assert.deepEqual(hits, [[1, 1, -22, 33], [3, 2, 72, 44]]);
      return packets.size;
    },
  };
}

const arena = { arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3 };
const remoteFrame = {
  robots: [{ robotId: 103, position: { x: 4, y: 0, z: 0.25 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
};

async function verifyArenaReset(client) {
  // Even with an identical seat, an explicit new match must discard old collision proxies.
  client.send('sim.remotePoses', remoteFrame);
  await client.call('sim.startArena', arena, 'engine.statePush');
  const restarted = await client.call('mcu.startHil', {
    ...arena, backend: 'qemu', gdbEnabled: false,
  }, 'mcu.hilStatus', 30000);
  assert.ok(restarted.running, restarted.error);
  assert.equal(restarted.activeRemoteCount, 0, 'A previous match leaked a collision proxy');
  assert.equal((await client.call('mcu.stopHil', {}, 'mcu.hilStatus')).running, false);
  console.log('OK  remote collision proxy retained on MCU attach and removed on new match');
}

async function verifyHil(client, debug, work, binary) {
  const selected = await client.call('sim.startArena', arena, 'engine.statePush');
  assert.deepEqual(selected.mcuBoards, [], 'Selecting the body must not load its controller');
  client.send('sim.refereeSync', {
    ...arena, resetSequence: 9, stage: 0, redFortressAmmo: 103,
    redWarning: { level: 1, offendingRobotId: 0, count: 2 }, redDartWindowSeconds: 1.01, redDartInfo: 0xff26,
  });
  // The host can send the first proxy frame while this seat is still in direct control.
  client.send('sim.remotePoses', remoteFrame);
  client.send('mcu.scopeSubscribe', { enabled: true });
  const referee = refereeCapture();
  const status = await client.call('mcu.startHil', {
    ...arena, backend: 'qemu', boardId: 'gimbal', gdbEnabled: debug,
    poseShmVersion: 1, publishHz: 60,
  }, 'mcu.hilStatus', 30000);
  assert.ok(status.running, status.error ?? JSON.stringify(status));
  assert.equal(status.backend, 'qemu');
  assert.equal(status.activeRemoteCount, 1, 'Attaching a controller dropped the initial remote collision proxy');
  assert.equal(status.poseShm?.version, 1);
  assert.ok(status.poseShm.joints.length > 0);
  assert.deepEqual(status.boards.map(b => b.boardId).sort(), ['chassis', 'gimbal']);
  for (const board of status.boards) {
    assert.equal(board.userFirmware, false);
    assert.equal(path.basename(path.dirname(board.firmwarePath)), 'firmware');
    assert.equal(path.basename(path.dirname(path.dirname(board.firmwarePath))), 'local');
  }
  client.send('mcu.triggerHit', { reason: 0, armorId: 1, hitPosXMm: -22, hitPosYMm: 33 });
  client.send('mcu.triggerHit', { reason: 0, armorId: 3, hitPosXMm: 72, hitPosYMm: 44 });
  if (debug) {
    assert.equal(status.gdbEnabled, true);
    assert.equal(status.gdbPort, 0);
    assert.equal(status.tclPort, 0);
    const configDir = path.join(work, 'config');
    const swdPort = Number(fs.readFileSync(path.join(configDir, 'swd'), 'utf8').trim());
    assert.ok(swdPort > 0 && swdPort <= 65535, 'Expected virtual SWD port in config/swd');
    const { platInfo, proxyDir } = engineArgs([]);
    const siblingProxy = path.join(path.dirname(path.resolve(binary)), 'openocd_proxy');
    const resolvedProxy = fs.existsSync(path.join(siblingProxy, 'bin', platInfo.openOcdBin)) ? siblingProxy : proxyDir;
    const ocd = await launchOpenOcd(resolvedProxy, platInfo.openOcdBin, configDir, { cwd: work, env: process.env });
    try {
      assert.ok(ocd.gdbPort > 0 && ocd.tclPort > 0 && ocd.gdbPort !== ocd.tclPort);
      assert.equal(await tcl(ocd.tclPort, 'emberprobe_read_scatter version'), '1');
      assert.equal(await tcl(ocd.tclPort, 'emberprobe_read_scatter {0xe000ed00 32 1} {0xe0042000 32 1}'), '41c20f41\n13640710');
      assert.equal(await tcl(ocd.tclPort, 'halt; poll; resume; poll'), 'halted\nrunning');
    } finally {
      await ocd.stop().catch(() => {});
    }
  }
  let previous = 0, count = 0, pose;
  client.send('mcu.vt13', { mode: 1, mouseX: 2, keys: 0 });
  while (count < 130) {
    const { payload } = await client.take(m => m.type === 'mcu.hilPose' && m.payload.scopeSamples?.length, 'HIL samples');
    pose = payload;
    assert.equal(pose.backend, 'qemu');
    assert.equal(pose.mcuTimeUs % 1000, 0);
    for (const sample of pose.scopeSamples) {
      assert.equal(sample.mcuTimeUs % 10000, 0);
      if (previous) assert.equal(sample.mcuTimeUs - previous, 10000);
      assert.ok(sample.mcuTimeUs <= pose.mcuTimeUs);
      assert.ok(Number.isFinite(sample.gimbalYawRad) && sample.motors.length > 0);
      referee.receive(sample);
      previous = sample.mcuTimeUs;
      ++count;
    }
  }
  const refereePackets = referee.verify();
  assert.ok(Object.keys(pose.joints).length > 0);
  assert.ok(Object.values(pose.position).every(Number.isFinite));
  assert.ok(pose.motors.some(m => m.feedbackHz > 0));
  assert.ok(pose.motors.every(m => m.online), 'Factory motors must receive CAN commands');
  assert.equal(pose.circuitBreakerTrips, 0);
  assert.ok(pose.memoryMb > 0);
  if (process.argv.includes('--shm')) {
    const { McuPoseReader } = await import('../desktop/src/pose-shm-bridge.cjs');
    const reader = new McuPoseReader();
    try {
      assert.equal(reader.open(status.poseShm), true);
      const sample = reader.poll();
      assert.ok(sample && sample[1] >= pose.mcuTimeUs);
      const time = sample[1];
      await delay(25);
      const next = reader.poll();
      assert.ok(next[1] > time && next[1] % 1000 === 0 && next[2] === 3);
      assert.ok(next.every(Number.isFinite));
    } finally { reader.close(); }
  }
  client.send('sim.refereeSync', { ...arena, resetSequence: 9, stage: 6, pausedFromStage: 4 });
  await client.call('engine.ping', {}, 'engine.pong');
  client.inbox.length = 0;
  const nextPose = async () => (await client.take(m => m.type === 'mcu.hilPose', 'paused pose')).payload;
  const paused = await nextPose();
  const frozen = paused.mcuTimeUs;
  assert.ok(paused.customUiGraphics.length > 0, 'Missing factory UI before board reset');
  const reset = await client.call('mcu.resetBoard', { boardId: 'gimbal', action: 'Restart' }, 'mcu.telemetry');
  assert.equal(reset.boards.find(b => b.boardId === 'gimbal').uptimeUs, 0);
  client.inbox.length = 0;
  const restarted = await nextPose();
  assert.equal(restarted.mcuTimeUs, frozen);
  assert.deepEqual(restarted.customUiGraphics, [], 'Board reset must clear even a frozen UI');
  client.send('sim.refereeSync', { ...arena, stage: 0 });
  await client.take(m => m.type === 'mcu.hilPose' && m.payload.mcuTimeUs > frozen, 'resumed pose');
  console.log('OK  dual QEMU, MuJoCo, SMP1, CAN, 100 Hz scope, pause, board reset' + (debug ? ', SWD/FastTcl' : ''), {
    count, refereePackets, rtf: pose.rtf, position: pose.position, motors: pose.motors.length,
    online: pose.motors.filter(x => x.online).length, clock: pose.mcuTimeUs,
  });
  return status;
}

function smic(width, height) {
  const data = Buffer.alloc(32 + width * height * 4, 128);
  [0x534d4943, 3, width, height, 1000000, 0, 7, data.length - 32].forEach((v, i) => data.writeUInt32LE(v, 4 * i));
  return data;
}

async function verifyCameras(client) {
  for (const mode of ['uvc-mjpeg', 'hikvision-u3v']) {
    const settings = { cameraMode: mode, cameraWidth: 128, cameraHeight: 96, cameraFps: 120,
      enabled: true, usbipPort: 0, cdcSerialEnabled: false, mid360UdpEnabled: false };
    const status = await client.call('sensors.configure', settings, 'sensors.status');
    assert.ok(status.usbipListening && status.usbipPort > 0, status.lastError);
    assert.equal(status.cameraLiveSettings.streaming, false);
    await usbDevice(status.usbipPort, '1-1', async (transfer, descriptor) => {
      const u3v = mode === 'hikvision-u3v';
      assert.equal(descriptor.readUInt32BE(300), u3v ? 0x2bdf0001 : 0x0c456366);
      const get = async () => client.call('sensors.configure', {}, 'sensors.status');
      assert.equal((await get()).cameraLiveSettings.streaming, false);
      if (u3v) {
        async function register(addr, value, bytes = 4) {
          const packet = Buffer.alloc(24);
          packet.write('U3VC');
          packet.writeUInt16LE(0x4000, 4);
          packet.writeUInt16LE(value == null ? 0x800 : 0x802, 6);
          packet.writeUInt16LE(12, 8);
          packet.writeUInt16LE(19, 10);
          packet.writeUInt32LE(addr, 12);
          if (value == null) packet.writeUInt16LE(bytes, 22);
          else packet.writeUInt32LE(value, 20);
          await transfer(1, 0, packet);
          const ack = await transfer(1, 12 + bytes);
          assert.equal(ack.subarray(0, 4).toString(), 'U3VC');
          assert.equal(ack.readUInt16LE(4), 0);
          assert.equal(ack.readUInt16LE(10), 19);
          return ack.subarray(12);
        }
        assert.equal((await register(0x4000)).readUInt32LE(), 128);
        const size = (await register(0x3018)).readUInt32LE();
        const zip = await register(0x10000, null, size);
        const offset = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
        const body = zip.subarray(offset, offset + zip.readUInt32LE(18));
        const xml = zip.readUInt16LE(8) === 8 ? inflateRawSync(body) : body;
        assert.match(xml.toString(), /RegisterDescription/);
        assert.match(xml.toString(), /AcquisitionStart/);
        await register(0x2004, 1);
        await register(0x4024, 1);
        assert.equal((await get()).cameraLiveSettings.streaming, true);
        await register(0x4024, 0);
        assert.equal((await get()).cameraLiveSettings.streaming, false);
      } else {
        const image = transfer(1, 1024 * 1024);
        await delay(60);
        client.ws.send(smic(128, 96));
        const block = await image;
        assert.equal(block.readUInt16BE(block[0]), 0xffd8);
        assert.equal(block.readUInt16BE(block.length - 2), 0xffd9);
      }
      console.log('OK  USB/IP 1.1.1', mode, u3v ? 'GenICam acquisition' : 'SMIC to MJPEG');
    });
    await client.call('sensors.configure', { enabled: false }, 'sensors.status');
  }
}

async function verifyDualCdcSerial(client) {
  const arena = { arenaId: 'lab_flat', profileId: 'tunnel_sentry', robotId: 7 };
  await client.call('sim.startArena', arena, 'engine.statePush');
  // Pre-HIL serialPorts must already expose both declared CDC ports while toggle is OFF.
  const preHil = await client.call('sensors.configure', {}, 'sensors.status');
  assert.deepEqual(preHil.serialPorts.map(p => p.key), ['main:CDC1', 'main:CDC2'], JSON.stringify(preHil.serialPorts));
  const hil = await client.call('mcu.startHil', {
    ...arena, backend: 'qemu', boardId: 'main', gdbEnabled: false,
  }, 'mcu.hilStatus', 30000);
  assert.ok(hil.running, hil.error ?? JSON.stringify(hil));
  try {
    const { payload } = await client.take(m => m.type === 'mcu.hilPose' && m.payload.profileId === arena.profileId
      && m.payload.mcuTimeUs >= 1500000, 'sentry CAN startup', 20000);
    assert.ok(payload.motors.length > 0 && payload.motors.every(m => m.online && m.feedbackHz > 0));
    assert.ok(payload.capacitor.connected && payload.capacitor.capacityJ > 0);
    assert.equal(payload.circuitBreakerTrips, 0);
    console.log('OK  sentry HIL and CAN feedback', { motors: payload.motors.length, rtf: payload.rtf });
    // 1. Default dual-CDC stays composite on 1-2 with per-port metadata exposed.
    const base = await client.call('sensors.configure', {
      enabled: false, cdcSerialEnabled: true, usbipPort: 0, mid360UdpEnabled: false,
    }, 'sensors.status');
    assert.equal(base.serialNodes.length, 2, JSON.stringify(base.serialNodes));
    assert.deepEqual(base.serialNodes.map(n => n.key), ['main:CDC1', 'main:CDC2']);
    assert.deepEqual(base.serialNodes.map(n => n.busId), ['1-2', '1-2']);
    assert.equal(base.serialPorts.length, 2);

    // 2. Per-CDC symlink on CDC2 only preserves composite 1-2 while assigning independent symlinks.
    const linked = await client.call('sensors.configure', {
      serialConfigs: {
        'main:CDC2': { symlink: '/dev/pnav_mcu' },
      },
    }, 'sensors.status');
    assert.equal(linked.serialNodes.length, 2);
    assert.deepEqual(linked.serialNodes.map(n => n.busId), ['1-2', '1-2']);
    assert.equal(linked.serialNodes[0].symlink, '');
    assert.equal(linked.serialNodes[1].symlink, '/dev/pnav_mcu');

    // 3. Independent VID:PID, product name, serial number & symlink split onto separate USB/IP buses 1-2 & 1-3.
    const split = await client.call('sensors.configure', {
      serialConfigs: {
        'main:CDC1': {
          vendorProduct: '0483:5740',
          deviceName: 'Aim MCU',
          serialNumber: 'AIM01',
          symlink: '/dev/aim_mcu',
        },
        'main:CDC2': {
          vendorProduct: '1a86:7523',
          deviceName: 'Nav MCU',
          serialNumber: 'NAV02',
          symlink: '/dev/pnav_mcu',
        },
      },
    }, 'sensors.status');
    assert.equal(split.serialNodes.length, 2);
    assert.deepEqual(split.serialNodes.map(n => n.busId), ['1-2', '1-3']);
    assert.equal(split.serialNodes[0].vendorProduct, '0483:5740');
    assert.equal(split.serialNodes[0].deviceName, 'Aim MCU');
    assert.equal(split.serialNodes[0].serialNumber, 'AIM01');
    assert.equal(split.serialNodes[0].symlink, '/dev/aim_mcu');
    assert.equal(split.serialNodes[1].vendorProduct, '1a86:7523');
    assert.equal(split.serialNodes[1].deviceName, 'Nav MCU');
    assert.equal(split.serialNodes[1].serialNumber, 'NAV02');
    assert.equal(split.serialNodes[1].symlink, '/dev/pnav_mcu');

    const readStr = async (transfer, index) => {
      const buf = await transfer(0, 255, undefined, [128, 6, index, 3, 0, 0, 255, 0]);
      return buf.subarray(2).toString('utf16le');
    };
    await usbDevice(split.usbipPort, '1-2', async (transfer, descriptor) => {
      assert.equal(descriptor.readUInt32BE(300), 0x04835740);
      assert.equal(await readStr(transfer, 2), 'Aim MCU');
      assert.equal(await readStr(transfer, 3), 'AIM01');
    });
    await usbDevice(split.usbipPort, '1-3', async (transfer, descriptor) => {
      assert.equal(descriptor.readUInt32BE(300), 0x1a867523);
      assert.equal(await readStr(transfer, 2), 'Nav MCU');
      assert.equal(await readStr(transfer, 3), 'NAV02');
    });

    // 4. Reject duplicate symlink across active CDC ports cleanly without corrupting current state.
    const dup = await client.call('sensors.configure', {
      serialConfigs: {
        'main:CDC1': { symlink: '/dev/pnav_mcu' },
      },
    }, 'sensors.status');
    assert.match(dup.lastError ?? '', /Duplicate serial symlink/);
    assert.equal(dup.serialNodes[0].symlink, '/dev/aim_mcu');

    // 5. Resetting per-CDC overrides merges cleanly back to composite 1-2.
    const reset = await client.call('sensors.configure', {
      serialConfigs: { 'main:CDC1': null, 'main:CDC2': null },
    }, 'sensors.status');
    assert.deepEqual(reset.serialNodes.map(n => n.busId), ['1-2', '1-2']);
    assert.equal((await client.call('sensors.configure', { cdcSerialEnabled: false }, 'sensors.status')).cdcSerialEnabled, false);
    console.log('OK  dual USB CDC per-port identity, symlink and USB/IP 1-2 / 1-3 descriptors');
  } finally {
    await client.call('mcu.stopHil', {}, 'mcu.hilStatus');
  }
}

const workRoot = path.join(root, 'tmp', 'native');
fs.mkdirSync(workRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(workRoot, 'hil-'));
console.log(work);
const engine = await startEngine(process.argv[2], work, ['--assets-dir', path.join(root, 'assets'),
  ...(process.argv[3] && !process.argv[3].startsWith('--') ? ['--qemu-dir', path.resolve(process.argv[3])] : [])]);
try {
  const client = await engine.connect(await engine.session(), 'hil');
  const welcome = await client.call('engine.hello', client.hello, 'engine.welcome');
  assert.ok(welcome.capabilities.availableMcuBackends.includes('qemu'));
  if (!process.argv.includes('--usb-only')) {
    await verifyHil(client, !process.argv.includes('--no-debug'), work, process.argv[2]);
    if (!process.argv.includes('--hil-only')) await verifyLidar(client, true);
    const stopped = await client.call('mcu.stopHil', {}, 'mcu.hilStatus');
    assert.equal(stopped.running, false);
    assert.deepEqual(stopped.boards, []);
    await verifyArenaReset(client);
    if (!process.argv.includes('--hil-only')) await verifyLidar(client, false);
    if (!process.argv.includes('--hil-only')) await verifyDualCdcSerial(client);
  }
  if (process.platform !== 'darwin' && !process.argv.includes('--hil-only')) await verifyCameras(client);
} finally { await engine.stop(); }
