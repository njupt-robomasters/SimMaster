import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';

export async function usbDevice(port, bus, callback) {
  const socket = net.connect(port, '127.0.0.1');
  socket.setTimeout(5000, () => socket.destroy(Error('USB/IP read timeout')));
  socket.on('error', () => {});
  try {
    await once(socket, 'connect');
    async function read(length) {
      for (;;) {
        const data = socket.read(length);
        if (data) return data;
        if (socket.destroyed || socket.readableEnded) throw Error('Truncated USB/IP reply');
        await once(socket, 'readable', { signal: AbortSignal.timeout(5000) });
      }
    }
    const request = Buffer.alloc(40);
    request.writeUInt32BE(0x01118003);
    request.write(bus, 8);
    socket.write(request);
    const ack = await read(8);
    assert.equal(ack.readUInt32BE(0), 0x01110003);
    assert.equal(ack.readUInt32BE(4), 0, bus);
    const descriptor = await read(312);
    let seq = 0;
    async function transfer(endpoint, inLength, data = Buffer.alloc(0), setup) {
      const h = Buffer.alloc(48);
      h.writeInt32BE(1);
      h.writeInt32BE(++seq, 4);
      h.writeInt32BE(65536 + descriptor.readInt32BE(292), 8);
      h.writeInt32BE(Number(inLength > 0), 12);
      h.writeInt32BE(endpoint, 16);
      h.writeInt32BE(inLength || data.length, 24);
      if (setup) Buffer.from(setup).copy(h, 40);
      socket.write(Buffer.concat([h, data]));
      const reply = await read(48);
      assert.equal(reply.readInt32BE(0), 3);
      assert.equal(reply.readInt32BE(4), seq);
      assert.equal(reply.readInt32BE(20), 0);
      const length = reply.readInt32BE(24);
      return inLength && length ? read(length) : Buffer.alloc(0);
    }
    const device = await transfer(0, 18, undefined, [128, 6, 0, 1, 0, 0, 18, 0]);
    assert.equal(device.readUInt16LE(8), descriptor.readUInt16BE(300));
    assert.equal(device.readUInt16LE(10), descriptor.readUInt16BE(302));
    await callback(transfer, descriptor);
  } finally { socket.destroy(); }
}
