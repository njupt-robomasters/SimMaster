import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { startBroker } from './broker.mjs';

const asString = text => [0, text.length, ...Buffer.from(text)];
const frame = (kind, ...body) => Buffer.from([kind, body.length, ...body]);
async function exchange(ws, packet) {
  const reply = once(ws, 'message');
  ws.send(packet);
  return [...(await reply)[0]];
}

async function connect(broker, id) {
  const ws = new WebSocket(broker.url(id), 'mqtt');
  await once(ws, 'open');
  const connect = frame(0x10, ...asString('MQTT'), 4, 2, 0, 60, ...asString(id));
  assert.deepEqual(await exchange(ws, connect), [32, 2, 0, 0]);
  const subscribe = frame(0x82, 0, 7, ...asString('foo/+/123456'), 0, ...asString('bar/#'), 0);
  assert.deepEqual(await exchange(ws, subscribe), [144, 4, 0, 7, 0, 0]);
  return ws;
}

test('loopback SUBACK, version wildcard, opaque payloads, latency, packet loss, cut and restore', { timeout: 5000 }, async t => {
  const broker = await startBroker();
  t.after(() => broker.close());
  const a = await connect(broker, 'a');
  const b = await connect(broker, 'b');
  const topic = 'foo/9.9.9/123456';
  assert.ok(broker.subscribed('b', topic));
  assert.ok(!broker.subscribed('b', 'foo/9.9.9/567890'));
  const wire = frame(0x30, ...asString(topic), 255, 0, 128);
  const incoming = once(b, 'message');
  a.send(wire);
  assert.deepEqual((await incoming)[0], wire);
  const closed = once(a, 'close');
  broker.setOnline(false, 'a');
  await closed;
  assert.deepEqual(await exchange(b, frame(0xc0)), [208, 0]);
  broker.impair(300, 0.15);
  let received = 0;
  b.on('message', () => received++);
  for (let i = 0; i < 100; i++) broker.publish('bar/test', Buffer.alloc(256, i));
  await wait(40);
  assert.equal(received, 0);
  await wait(400);
  assert.equal(received, 100 - broker.stats.dropped);
  assert.ok(received > 70 && received < 100);
  const allClosed = once(b, 'close');
  broker.setOnline(false);
  await allClosed;
  broker.setOnline(true);
  broker.setOnline(true, 'a');
  await connect(broker, 'a');
  assert.deepEqual(broker.stats.errors, []);
});
