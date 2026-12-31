import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offlineLogger } from '@/logging';
import { DumbMqttBus, readUnique } from '../DumbMqttBus';

vi.mock('@/logging', () => ({ offlineLogger: { info: vi.fn(), warn: vi.fn() } }));

class Socket {
  static clients: Socket[] = [];
  readyState = 1;
  onopen?: () => void;
  onmessage?: (ev: { data: ArrayBufferLike }) => void;
  onclose?: () => void;
  onerror?: () => void;
  sent: Uint8Array[] = [];
  constructor(readonly url: string, readonly protocol: string) {
    if (url === 'broken') throw new Error('unavailable');
    Socket.clients.push(this);
  }

  send(bytes: Uint8Array) { this.sent.push(bytes); }
  close() { this.readyState = 3; this.onclose?.(); }
  feed(...bytes: number[]) { this.onmessage?.({ data: Uint8Array.from(bytes).buffer }); }
  connect() { this.onopen?.(); this.feed(0x20, 2, 0, 0); }
  ready() { this.connect(); this.feed(0x90, 4, 0, 1, 0, 0); }
}

describe('MQTT 3.1.1 over WebSocket', () => {
  let bus: DumbMqttBus;
  const ready = vi.fn();
  const receive = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    Socket.clients = [];
    vi.stubGlobal('WebSocket', Socket);
    bus = new DumbMqttBus(['a', 'b', 'broken'], ['a/+', 'query'], receive, ready);
  });
  afterEach(() => {
    bus.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('admits only real complete SUBACKs and publishes once on every subscribed broker', () => {
    const [a, b] = Socket.clients;
    a.connect();
    b.connect();
    expect(a.protocol).toBe('mqtt');
    expect(a.sent[0][0]).toBe(0x10);
    expect([...a.sent[0].slice(10, 12)]).toEqual([0, 12]); // CONNECT keep alive in seconds
    expect([...a.sent[1]]).toEqual([0x82, 16, 0, 1, 0, 3, 97, 47, 43, 0, 0, 5, 113, 117, 101, 114, 121, 0]);
    vi.advanceTimersByTime(500);
    bus.publish('x', 'z');
    expect(a.sent).toHaveLength(2);
    expect(ready).not.toHaveBeenCalled();
    a.feed(0x90, 4, 0, 1, 0);
    expect(ready).not.toHaveBeenCalled();
    a.feed(0);
    bus.publish('x', 'z');
    expect([...a.sent.at(-1)!]).toEqual([0x30, 4, 0, 1, 120, 122]);
    expect(b.sent).toHaveLength(2);
    b.feed(0x90, 4, 0, 1, 0, 0);
    bus.publish('x', 'c');
    expect(a.sent.at(-1)).toEqual(b.sent.at(-1));
    expect(ready.mock.calls.every(([value]) => value === true)).toBe(true);
    a.close();
    expect(ready.mock.calls.some(([r]) => !r)).toBe(false);
    bus.publish('x', 'd');
    expect(b.sent.at(-1)!.at(-1)).toBe(100);
    b.close();
    expect(ready).toHaveBeenLastCalledWith(false, 0);
    vi.advanceTimersByTime(500);
    expect(Socket.clients).toHaveLength(4);
    Socket.clients[2].ready();
    expect(ready).toHaveBeenLastCalledWith(true);
  });

  it.each([
    [0x90, 4, 0, 1, 0, 0x80],
    [0x90, 4, 0, 2, 0, 0],
    [0x90, 3, 0, 1, 0],
  ])('rejects failed, mismatched or incomplete subscription grants (%i)', (...message) => {
    const [socket] = Socket.clients;
    socket.connect();
    socket.feed(...message);
    expect(ready).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(3);
  });

  it('requires CONNACK and rejects malformed headers or oversized MQTT packets', () => {
    const [a, b] = Socket.clients;
    a.feed(0x90, 4, 0, 1, 0, 0);
    b.feed(0x20, 2, 0, 5);
    expect(ready).not.toHaveBeenCalled();
    expect(Socket.clients.every(s => s.readyState === 3)).toBe(true);
    vi.advanceTimersByTime(1000);
    const [, , c, d] = Socket.clients;
    c.feed(0x30, 128, 128, 128, 128, 0);
    d.feed(0x30, 129, 128, 16);
    expect(c.readyState).toBe(3);
    expect(d.readyState).toBe(3);
  });

  it('keeps payloads binary, including split variable-length packets and merged packets', () => {
    const [a] = Socket.clients;
    a.ready();
    bus.publish('目录', 'z'.repeat(180));
    const packet = a.sent.at(-1)!;
    expect(packet[1]).toBeGreaterThan(127);
    a.feed(...packet.slice(0, 2));
    a.feed(...packet.slice(2, 10));
    expect(receive).not.toHaveBeenCalled();
    a.feed(...packet.slice(10), 0x31, 5, 0, 1, 120, 255, 254);
    expect(receive).toHaveBeenCalledTimes(2);
    expect(receive).toHaveBeenNthCalledWith(1, '目录', new TextEncoder().encode('z'.repeat(180)));
    expect(receive).toHaveBeenNthCalledWith(2, 'x', Uint8Array.of(255, 254));
    a.feed(0x30, 3, 0, 8, 1);
    expect(a.readyState).toBe(3);
  });

  it('probes once at 1500ms and backdates loss to the last response at 4500ms', () => {
    const [a, b] = Socket.clients;
    a.ready();
    b.ready();
    vi.advanceTimersByTime(1499);
    expect(a.sent).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect([...a.sent.at(-1)!]).toEqual([0xc0, 0]);
    vi.advanceTimersByTime(2999);
    expect(a.sent).toHaveLength(3);
    expect(ready).toHaveBeenLastCalledWith(true);
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenLastCalledWith(false, 4500);
  });

  it('lets queued packets drain after a 3500ms main-thread stall before judging a half-open socket', () => {
    const [a, b] = Socket.clients;
    a.ready();
    b.ready();
    vi.advanceTimersByTime(1500);
    const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
    vi.advanceTimersByTime(500);
    expect(a.sent.slice(-2)).toEqual([Uint8Array.of(0xc0, 0), Uint8Array.of(0xc0, 0)]);
    expect(ready).toHaveBeenLastCalledWith(true);
    expect(a.readyState).toBe(1);
    a.feed(0xd0, 0);
    for (const time of [5500, 6000, 6500, 7000, 7500, 8000]) {
      now.mockReturnValue(time);
      vi.advanceTimersByTime(500);
    }
    expect(a.readyState).toBe(1);
    expect(b.readyState).toBe(3);
    expect(ready).toHaveBeenLastCalledWith(true);
    now.mockRestore();
  });

  it('restarts the probe interval on application traffic and accepts a 701ms RTT', () => {
    const [a] = Socket.clients;
    a.ready();
    vi.advanceTimersByTime(1000);
    a.feed(0x30, 4, 0, 1, 120, 122);
    vi.advanceTimersByTime(1499);
    expect(a.sent).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect([...a.sent.at(-1)!]).toEqual([0xc0, 0]);
    vi.advanceTimersByTime(701);
    a.feed(0xd0, 0);
    vi.advanceTimersByTime(1499);
    expect(a.sent).toHaveLength(3);
    expect(ready).toHaveBeenLastCalledWith(true);
  });

  it('backs off each failed subscription independently and resets on a real SUBACK', () => {
    let [a, b] = Socket.clients;
    b.ready();
    for (const delay of [500, 1000, 2000, 4000, 4000]) {
      a.close();
      b.feed(0xd0, 0);
      const previous = Socket.clients.length;
      vi.advanceTimersByTime(delay / 2);
      b.feed(0xd0, 0);
      vi.advanceTimersByTime(delay / 2 - 1);
      expect(Socket.clients).toHaveLength(previous);
      vi.advanceTimersByTime(1);
      a = Socket.clients.at(-1)!;
      expect(a.url).toBe('a');
      expect(a.readyState).toBe(1);
    }
    expect(b.readyState).toBe(1);
    expect(ready.mock.calls).toEqual([[true]]);
    a.ready();
    a.close();
    vi.advanceTimersByTime(500);
    expect(Socket.clients.at(-1)).not.toBe(a);
  });

  it('manual retry clears pending reconnects, replaces stalled subscriptions and preserves healthy peers', () => {
    const [a, b] = Socket.clients;
    b.ready();
    a.close();
    vi.advanceTimersByTime(500);
    Socket.clients.at(-1)!.close();
    bus.retry();
    const pending = Socket.clients.at(-1)!;
    pending.connect();
    const lateAck = pending.onmessage!;
    bus.retry();
    expect(pending.readyState).toBe(3);
    lateAck({ data: Uint8Array.of(0x90, 4, 0, 1, 0, 0).buffer });
    expect(ready).toHaveBeenCalledTimes(1);
    const fresh = Socket.clients.at(-1)!;
    fresh.ready();
    vi.advanceTimersByTime(1000);
    expect(b.readyState).toBe(1);
    expect(Socket.clients).toHaveLength(5);
    bus.close();
    bus.retry();
    expect(Socket.clients).toHaveLength(5);
  });

  it('logs readiness and loss by broker index without exposing custom addresses or repeating failures', () => {
    bus.close();
    vi.clearAllMocks();
    bus = new DumbMqttBus(['wss://test.invalid/mqtt?key=private'], ['a/+', 'query'], receive, ready);
    const socket = Socket.clients.at(-1)!;
    socket.ready();
    socket.close();
    vi.advanceTimersByTime(500);
    Socket.clients.at(-1)!.close();
    expect(vi.mocked(offlineLogger.info).mock.calls).toEqual([['NET', 'MQTT #1 ready']]);
    expect(vi.mocked(offlineLogger.warn).mock.calls).toEqual([['NET', 'MQTT #1 offline', { phase: 'ready', reason: 'socket-close', silentMs: 0 }]]);
  });

  it('probes half-open sockets, reconnects and cancels all work on shutdown', () => {
    const [a, b] = Socket.clients;
    a.ready();
    b.ready();
    vi.advanceTimersByTime(1500);
    expect([...b.sent.at(-1)!]).toEqual([0xc0, 0]);
    b.feed(0xd0, 0);
    vi.advanceTimersByTime(3000);
    expect(a.readyState).toBe(3);
    expect(b.readyState).toBe(1);
    expect(ready.mock.calls.some(([r]) => !r)).toBe(false);
    expect(Socket.clients).toHaveLength(2);
    vi.advanceTimersByTime(500);
    expect(Socket.clients).toHaveLength(3);
    bus.close();
    expect([...b.sent.at(-1)!]).toEqual([0xe0, 0]);
    expect(Socket.clients.every(s => s.readyState === 3)).toBe(true);
    vi.advanceTimersByTime(60000);
    expect(Socket.clients).toHaveLength(3);
  });

  it('reports protocol and transport failures once per outage with fixed, address-free reasons', () => {
    const [a, b] = Socket.clients;
    a.feed(0x20, 2, 0, 5);
    b.connect();
    b.feed(0x90, 4, 0, 1, 0x80, 0);
    vi.advanceTimersByTime(500);
    const [, , c, d] = Socket.clients;
    c.ready();
    d.ready();
    c.onerror?.();
    vi.advanceTimersByTime(4500);
    expect(vi.mocked(offlineLogger.warn).mock.calls.map(([, , details]) => details)).toEqual([
      { phase: 'connect', reason: 'socket-open', silentMs: 0 },
      { phase: 'connect', reason: 'connack', silentMs: 0 },
      { phase: 'subscribe', reason: 'suback', silentMs: 0 },
      { phase: 'ready', reason: 'socket-error', silentMs: 0 },
      { phase: 'ready', reason: 'timeout', silentMs: 4500 },
    ]);
  });

  it('handles network changes once, ignores stale socket events and detaches listeners', () => {
    bus.close();
    const network = new EventTarget();
    const navigator = { onLine: true };
    vi.stubGlobal('navigator', navigator);
    vi.stubGlobal('addEventListener', network.addEventListener.bind(network));
    vi.stubGlobal('removeEventListener', network.removeEventListener.bind(network));
    bus = new DumbMqttBus(['fresh'], ['a/+', 'query'], receive, ready);
    const socket = Socket.clients.at(-1)!;
    socket.ready();
    const staleError = socket.onerror;
    navigator.onLine = false;
    network.dispatchEvent(new Event('offline'));
    expect(ready).toHaveBeenLastCalledWith(false, 0);
    vi.advanceTimersByTime(10000);
    expect(Socket.clients.at(-1)).toBe(socket);
    navigator.onLine = true;
    network.dispatchEvent(new Event('online'));
    const fresh = Socket.clients.at(-1)!;
    expect(fresh).not.toBe(socket);
    fresh.ready();
    staleError?.();
    expect(ready).toHaveBeenLastCalledWith(true);
    bus.close();
    network.dispatchEvent(new Event('online'));
    expect(Socket.clients.at(-1)).toBe(fresh);
  });

  it('bounds the duplicate window and ignores packets without a valid ID', () => {
    const seen = new Set<string>();
    const read = (id: unknown) => readUnique(new TextEncoder().encode(JSON.stringify({ id })), seen);
    expect(readUnique(Uint8Array.of(255), seen)).toBeUndefined();
    expect(read(1)).toBeUndefined();
    expect(read('')).toBeUndefined();
    expect(read('first')).toEqual({ id: 'first' });
    expect(read('first')).toBeUndefined();
    for (let i = 0; i < 1024; i++) read(String(i));
    expect(seen.size).toBe(1024);
    expect(read('first')).toEqual({ id: 'first' });
  });
});
