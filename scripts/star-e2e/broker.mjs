// Test-only MQTT 3.1.1 loopback. No rooms, identities or application payloads.
import { once } from 'node:events';
import { WebSocketServer } from 'ws';

function matches(filter, topic) {
  const levels = topic.split('/');
  const parts = filter.split('/');
  for (const [i, value] of parts.entries()) {
    if (value === '#') return true;
    if (i >= levels.length || (value !== '+' && value !== levels[i])) return false;
  }
  return parts.length === levels.length;
}

function publishPacket(topic, payload) {
  const name = Buffer.from(topic);
  const data = Buffer.from(payload);
  const header = [0x30];
  let size = 2 + name.length + data.length;
  do {
    header.push((size & 127) | (size > 127 ? 128 : 0));
    size >>>= 7;
  } while (size);
  header.push(name.length >> 8, name.length & 255);
  return Buffer.concat([Buffer.from(header), name, data]);
}

function readPacket(bytes, client, publish) {
  let pos = 0;
  const word = () => { pos += 2; return bytes.readUInt16BE(pos - 2); };
  const string = () => {
    const length = word();
    pos += length;
    return bytes.toString('utf8', pos - length, pos);
  };
  while (pos < bytes.length) {
    const head = bytes[pos++];
    let size = 0, shift = 0, byte;
    do {
      if (shift > 21 || pos === bytes.length) throw Error('Invalid MQTT length');
      byte = bytes[pos++];
      size |= (byte & 127) << shift;
      shift += 7;
    } while (byte & 128);
    const end = pos + size;
    if (end > bytes.length) throw Error('Incomplete MQTT packet');
    const send = (...b) => client.send(Buffer.from(b));
    switch (head) {
      case 0x10:
        if (string() !== 'MQTT' || bytes[pos] !== 4) throw Error('Expected MQTT 3.1.1');
        send(0x20, 2, 0, 0);
        break;
      case 0x82: {
        const id = word();
        const ack = [];
        while (pos < end) {
          const filter = string();
          if (bytes[pos++] !== 0) throw Error('Only QoS 0 subscriptions are supported');
          client.filters.add(filter);
          ack.push(0);
        }
        if (!ack.length || pos !== end) throw Error('Invalid SUBSCRIBE');
        send(0x90, ack.length + 2, id >> 8, id & 255, ...ack);
        break;
      }
      case 0x30: {
        const topic = string();
        if (pos > end) throw Error('Invalid topic');
        publish(topic, bytes.subarray(pos, end), client.label);
        break;
      }
      case 0xc0: send(0xd0, 0); break;
      case 0xe0: client.close(); break;
      default: throw Error('Unexpected MQTT packet ' + head.toString(16));
    }
    pos = end;
  }
}

/** Faults affect QoS 0 delivery only. Closing a broker drops its current and new connections. */
export async function startBroker({ onPublish, seed = 1 } = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
  await once(server, 'listening');
  const timers = new Set(), offline = new Set();
  const stats = { connections: 0, published: 0, delivered: 0, dropped: 0, errors: [] };
  let running = true, delayMs = 0, loss = 0;
  const online = client => running && !offline.has(client.label) && client.readyState === 1;
  function publish(topic, body, source) {
    stats.published++;
    const packet = publishPacket(topic, body);
    for (const dest of server.clients) {
      if (!online(dest) || ![...dest.filters].some(f => matches(f, topic))) continue;
      // Seeded per broker so a failing packet sequence is reproducible.
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      if (seed / 2 ** 32 < loss) { stats.dropped++; continue; }
      const deliver = () => {
        if (!online(dest)) return;
        dest.send(packet);
        stats.delivered++;
      };
      if (!delayMs) deliver();
      else {
        const timer = setTimeout(() => { timers.delete(timer); deliver(); }, delayMs);
        timers.add(timer);
      }
    }
    if (source) onPublish?.({ source, topic, body });
  }
  server.on('connection', (ws, request) => {
    ws.label = new URL(request.url, 'ws://127.0.0.1').searchParams.get('client') ?? 'anonymous';
    ws.filters = new Set();
    ws.on('error', () => ws.terminate());
    if (!online(ws)) return ws.close(1012);
    stats.connections++;
    ws.on('message', bytes => {
      if (!online(ws)) return;
      try { readPacket(bytes, ws, publish); }
      catch (e) { stats.errors.push(e.message); ws.close(1002); }
    });
  });
  return {
    stats, publish,
    url: label => 'ws://127.0.0.1:' + server.address().port + '/mqtt?client=' + encodeURIComponent(label),
    subscribed: (label, topic) => [...server.clients].some(c =>
      c.label === label && online(c) && [...c.filters].some(f => matches(f, topic))),
    setOnline(value, label) {
      if (!label) running = value;
      else if (value) offline.delete(label);
      else offline.add(label);
      for (const client of server.clients) if (!online(client)) client.close(1012);
    },
    impair(delay = 0, rate = 0) { delayMs = delay; loss = rate; },
    async close() {
      running = false;
      for (const timer of timers) clearTimeout(timer);
      for (const client of server.clients) client.terminate();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
