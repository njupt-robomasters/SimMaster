import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';

const loopback = '127.0.0.1';
function checksum(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; ++i) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

export function command(id, payload = Buffer.alloc(0)) {
  const data = Buffer.alloc(24 + payload.length);
  data[0] = 0xaa;
  data.writeUInt16LE(data.length, 2);
  data.writeUInt32LE(7, 4);
  data.writeUInt16LE(id, 8);
  data.writeUInt16LE(checksum(data.subarray(0, 18)), 18);
  data.writeUInt32LE(crc32(payload), 20);
  payload.copy(data, 24);
  return data;
}
export function subscribe(state, points, imu) {
  const payload = Buffer.alloc(40);
  payload[0] = 3;
  for (const [i, port] of [state, points, imu].entries()) {
    const offset = 4 + i * 12;
    payload.set([i + 5, 0, 8, 0, 127, 0, 0, 1], offset);
    payload.writeUInt16LE(port, offset + 8);
  }
  return command(0x100, payload);
}
function validateCommand(packet, id, type = 1) {
  assert.equal(packet.readUInt16LE(2), packet.length);
  assert.equal(packet.readUInt16LE(8), id);
  assert.equal(packet[10], type);
  assert.equal(packet[11], 1);
  assert.equal(packet.readUInt16LE(18), checksum(packet.subarray(0, 18)));
  assert.equal(packet.readUInt32LE(20), crc32(packet.subarray(24)));
}
function validateData(data, type) {
  assert.equal(data.readUInt16LE(1), data.length);
  assert.equal(data[10], type);
  assert.equal(data[11], 0);
  assert.equal(data.readUInt32LE(24), crc32(data.subarray(28)));
}

export async function verifyLidarCustomLoopback(client) {
  const sockets = [];
  const open = async host => {
    const socket = createSocket('udp4');
    sockets.push(socket);
    socket.bind(0, host);
    await once(socket, 'listening');
    return socket;
  };
  const next = async socket => (await once(socket, 'message', { signal: AbortSignal.timeout(4000) }))[0];
  const apply = config => client.call('sensors.configure', config, 'sensors.status');
  try {
    // macOS only assigns 127.0.0.1 to lo0 by default; Linux and Windows support all of 127.0.0.0/8.
    const srcIp = process.platform === 'darwin' ? loopback : '127.0.0.145';
    const dstIp = process.platform === 'darwin' ? loopback : '127.0.0.50';
    const control = await open(dstIp), points = await open(dstIp);
    const targetPort = points.address().port;
    const st = await apply({
      mid360UdpEnabled: true,
      mid360SourceHost: srcIp,
      mid360TargetHost: dstIp,
      mid360TargetPort: targetPort,
    });
    assert.equal(st.mid360UdpEnabled, true, st.lidarError ?? st.lastError);
    assert.equal(st.mid360SourceHost, srcIp);
    assert.equal(st.lidarSourceIp, srcIp);
    assert.equal(st.mid360TargetHost, dstIp);
    control.send(command(0), st.lidarPorts.discovery, srcIp);
    const [reply, rinfo] = await once(control, 'message', { signal: AbortSignal.timeout(4000) });
    validateCommand(reply, 0);
    assert.equal(rinfo.address, srcIp);
    const smld = Buffer.alloc(48);
    [0x534d4c44, 1, 0, 1, 1000, 0, 9, 16].forEach((v, i) => smld.writeUInt32LE(v, i * 4));
    smld.writeFloatLE(2.5, 32);
    smld[44] = 77;
    client.ws.send(smld);
    const pkt = await next(points);
    validateData(pkt, 1);
    assert.equal(pkt.readInt32LE(36), 2500);
    assert.equal(pkt[48], 77);
    const off = await apply({ mid360UdpEnabled: false, mid360SourceHost: '', mid360TargetHost: '' });
    assert.equal(off.mid360UdpEnabled, false);
    assert.equal(off.mid360SourceHost, '');
  } finally {
    for (const socket of sockets) socket.close();
  }
}

export async function verifyLidarDiscoveryParity(client) {
  if (process.platform !== 'linux') return;
  const sockets = [];
  const open = async (options, port, host) => {
    const socket = createSocket(options);
    sockets.push(socket);
    socket.bind(port, host);
    await once(socket, 'listening');
    return socket;
  };
  const expectNoMessage = async (socket, ms) => {
    let saw = false;
    const onMsg = () => { saw = true; };
    socket.on('message', onMsg);
    await delay(ms);
    socket.off('message', onMsg);
    return !saw;
  };
  const waitAck = async (socket, expectedIp, expectedCtrlPort, expectedSeq, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      const [packet, rinfo] = await once(socket, 'message', { signal: AbortSignal.timeout(remaining) });
      // Ignore broadcast self-loopback (cmd_type=0, sender_type=0) and 1 Hz announcements (seq=0).
      if (packet.length < 48 || packet[0] !== 0xaa || packet[10] !== 1 || packet[11] !== 1) continue;
      if (packet.readUInt32LE(4) !== expectedSeq) continue;
      validateCommand(packet, 0, 1);
      assert.equal(rinfo.address, expectedIp);
      assert.equal(packet.subarray(24).readUInt16LE(22), expectedCtrlPort);
      return;
    }
    throw new Error('Timed out waiting for MID-360 broadcast discovery ACK seq=' + expectedSeq);
  };
  const commandWithSeq = (id, seq) => {
    const pkt = command(id);
    pkt.writeUInt32LE(seq, 4);
    pkt.writeUInt16LE(checksum(pkt.subarray(0, 18)), 18);
    return pkt;
  };
  const apply = config => client.call('sensors.configure', config, 'sensors.status');
  try {
    const st = await apply({ mid360UdpEnabled: true, mid360SourceHost: '', mid360TargetHost: '' });
    assert.equal(st.mid360UdpEnabled, true, st.lidarError ?? st.lastError);
    const srcIp = st.lidarSourceIp;
    const dstIp = st.mid360TargetHost;
    const discPort = st.lidarPorts.discovery;
    const ctrlPort = st.lidarPorts.control;
    assert.notEqual(srcIp, dstIp);

    // 1. Ephemeral source port must be silently dropped, matching real MID-360.
    const ephem = await open({ type: 'udp4' }, 0, dstIp);
    ephem.send(commandWithSeq(0, 11), discPort, srcIp);
    assert.equal(await expectNoMessage(ephem, 250), true, 'ephemeral source port must receive no discovery reply');

    // 2. Unicast-only socket on <discPort> (no broadcast listener) must receive neither ACK nor 1 Hz announcement.
    const unicast = await open({ type: 'udp4', reuseAddr: true }, discPort, dstIp);
    unicast.setBroadcast(true);
    unicast.send(commandWithSeq(0, 12), discPort, srcIp);
    assert.equal(await expectNoMessage(unicast, 1200), true, 'discovery ACK/announcement must not arrive unicast');

    // 3. Broadcast listener on 255.255.255.255:<discPort> receives ACKs for both unicast and broadcast queries,
    // and a wildcard 0.0.0.0:<discPort> listener (Livox-SDK2 style) coexists cleanly.
    const bcastRx = await open({ type: 'udp4', reuseAddr: true }, discPort, '255.255.255.255');
    bcastRx.setBroadcast(true);
    const wildcardRx = await open({ type: 'udp4', reuseAddr: true }, discPort, '0.0.0.0');
    wildcardRx.setBroadcast(true);

    unicast.send(commandWithSeq(0, 13), discPort, srcIp);
    await Promise.all([
      waitAck(bcastRx, srcIp, ctrlPort, 13),
      waitAck(wildcardRx, srcIp, ctrlPort, 13),
    ]);

    unicast.send(commandWithSeq(0, 14), discPort, '255.255.255.255');
    await Promise.all([
      waitAck(bcastRx, srcIp, ctrlPort, 14),
      waitAck(wildcardRx, srcIp, ctrlPort, 14),
    ]);

    await apply({ mid360UdpEnabled: false });
  } finally {
    for (const socket of sockets) socket.close();
  }
}

export async function verifyLidar(client, native) {
  const sockets = [];
  const open = async () => {
    const socket = createSocket('udp4');
    sockets.push(socket);
    socket.bind(0, loopback);
    await once(socket, 'listening');
    return socket;
  };
  const next = async socket => (await once(socket, 'message', { signal: AbortSignal.timeout(4000) }))[0];
  const apply = config => client.call('sensors.configure', config, 'sensors.status');
  try {
    const control = await open(), points = await open(), imu = await open(), state = await open();
    const target = points.address().port;
    const rejectedHost = await apply({ mid360UdpEnabled: false, mid360TargetHost: '127.1' });
    assert.match(rejectedHost.lastError, /Invalid LiDAR destination IPv4 address/);
    assert.notEqual(rejectedHost.mid360TargetHost, '127.1');
    const status = await apply({ mid360UdpEnabled: true, mid360TargetHost: loopback, mid360TargetPort: target });
    assert.ok(status.mid360UdpEnabled, status.lastError);
    assert.equal(status.lidarSourceIp, loopback);
    const ports = status.lidarPorts;
    assert.equal(new Set(Object.values(ports)).size, 5);
    const exchange = async (data, id, port = ports.control) => {
      control.send(data, port, loopback);
      const reply = await next(control);
      validateCommand(reply, id);
      assert.equal(reply.readUInt32LE(4), 7);
      return reply.subarray(24);
    };
    const info = await exchange(command(0), 0, ports.discovery);
    assert.equal(info[1], 9);
    assert.equal(info.readUInt16LE(22), ports.control);
    const metadata = await exchange(command(0x101, Buffer.from([2, 0, 0, 0, 0x12, 0, 0, 0x80])), 0x101);
    assert.equal(metadata.readUInt16LE(1), 2);
    const route = subscribe(state.address().port, target, imu.address().port);
    const invalid = Buffer.from(route.subarray(24));
    invalid[20] = 10;
    assert.equal((await exchange(command(0x100, invalid), 0x100))[0], 3);
    assert.equal((await exchange(route, 0x100))[0], 0);
    if (native) {
      const clouds = [], motion = [], pushes = [];
      points.on('message', data => clouds.push(data));
      imu.on('message', data => motion.push(data));
      state.on('message', data => pushes.push(data));
      await delay(1600);
      assert.ok(clouds.length >= 200 && motion.length >= 100 && pushes.length, JSON.stringify([clouds.length, motion.length, pushes.length]));
      for (const push of pushes) validateCommand(push, 0x102, 2);
      let last = 0n, hits = 0;
      for (const cloud of clouds) {
        validateData(cloud, 1);
        assert.equal(cloud.length, 1380);
        assert.equal(cloud.readUInt16LE(5), 96);
        assert.ok(cloud.readBigUInt64LE(28) > last);
        last = cloud.readBigUInt64LE(28);
        for (let i = 36; i < cloud.length; i += 14) {
          if (cloud[i + 12] > 0 && cloud.readInt32LE(i + 8) < 0) ++hits;
        }
      }
      assert.ok(hits > 0, 'No returns from the MuJoCo floor');
      for (const [i, packet] of motion.entries()) {
        validateData(packet, 0);
        assert.equal(packet.length, 60);
        assert.ok(Number.isFinite(packet.readFloatLE(56)));
        if (i) assert.ok(packet.readBigUInt64LE(28) > motion[i - 1].readBigUInt64LE(28));
      }
      const stats = await apply({});
      assert.ok(stats.lidarPointHz >= 5 && stats.lidarPointHz <= 15 && stats.lidarImuHz > 0, JSON.stringify(stats));
      console.log('OK  MID-360 CPU rays, IMU, control, state, CRC', { hits, clouds: clouds.length, imu: motion.length,
        scanHz: stats.lidarPointHz, imuHz: stats.lidarImuHz });
    } else {
      const smld = Buffer.alloc(48);
      [0x534d4c44, 1, 0, 1, 1000, 0, 5, 16].forEach((v, i) => smld.writeUInt32LE(v, i * 4));
      smld.writeFloatLE(1.25, 32);
      smld[44] = 89;
      client.ws.send(smld);
      const packet = await next(points);
      validateData(packet, 1);
      assert.equal(packet.readInt32LE(36), 1250);
      assert.equal(packet[48], 89);
      client.send('sensors.mid360Frame', { smldBase64: smld.toString('base64') });
      assert.equal((await next(points)).readInt32LE(36), 1250);
      client.send('sensors.mid360Frame', { points: [[1, 2, 3, 64, 1]], timestampNs: 42000 });
      assert.equal((await next(points)).readBigUInt64LE(28), 42000n);
      console.log('OK  SMLD and structured point ingress');
    }
    assert.equal((await apply({ mid360UdpEnabled: false })).mid360UdpEnabled, false);
  } finally {
    for (const socket of sockets) socket.close();
  }
}
