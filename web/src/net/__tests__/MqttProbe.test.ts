import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeMqttRelay } from '../MqttProbe';
import { SIGNAL_OFFLINE_MS } from '../netConstants';

class ProbeSocket {
  static opened: ProbeSocket[] = [];
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: Uint8Array[] = [];
  constructor(readonly url: string, readonly protocol: string) {
    if (url.includes('broken')) throw new Error('Unavailable');
    ProbeSocket.opened.push(this);
  }
  open() { this.readyState = 1; this.onopen?.(); }
  send(packet: Uint8Array) { this.sent.push(packet); }
  feed(...bytes: number[]) { this.onmessage?.({ data: Uint8Array.from(bytes).buffer }); }
  close() { this.readyState = 3; this.onclose?.(); }
}

describe('isolated MQTT relay probe', () => {
  const url = 'wss://broker.invalid/mqtt';
  let controller: AbortController;
  beforeEach(() => {
    controller = new AbortController();
    ProbeSocket.opened = [];
    vi.stubGlobal('WebSocket', ProbeSocket);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    for (const socket of ProbeSocket.opened) {
      expect(socket.readyState).toBe(3);
      expect([socket.onclose, socket.onerror, socket.onmessage, socket.onopen]).toEqual([null, null, null, null]);
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function start() {
    const result = probeMqttRelay(url, controller.signal);
    const socket = ProbeSocket.opened[0];
    socket.open();
    return { result, socket };
  }

  it('checks full fragmented grants and measures only the ping round trip, without publishing', async () => {
    const { result, socket } = start();
    expect(socket.protocol).toBe('mqtt');
    expect(socket.binaryType).toBe('arraybuffer');
    expect(socket.sent[0][0]).toBe(0x10);
    vi.advanceTimersByTime(213);
    socket.feed(0x20, 2);
    expect(socket.sent).toHaveLength(1);
    socket.feed(0, 0);
    expect(socket.sent[1][0]).toBe(0x82);
    expect(new TextDecoder().decode(socket.sent[1])).toContain('simmaster/v1/probe/');
    vi.advanceTimersByTime(487);
    socket.feed(0x90, 3, 0, 1);
    expect(socket.sent).toHaveLength(2);
    socket.feed(0);
    expect([...socket.sent[2]]).toEqual([0xc0, 0]);
    vi.advanceTimersByTime(57);
    socket.feed(0xd0);
    expect(socket.readyState).toBe(1);
    socket.feed(0);
    expect(await result).toEqual({ status: 'reachable', latencyMs: 57 });
    expect(socket.sent.map(packet => packet[0])).toEqual([0x10, 0x82, 0xc0, 0xe0]);
  });

  const connack = [0x20, 2, 0, 0];
  const suback = [0x90, 3, 0, 1, 0];
  it.each([
    { replies: [[0x20, 2, 0, 5]], status: 'mqtt' },
    { replies: [[0x20, 2, 1, 0]], status: 'mqtt' },
    { replies: [[0xd0, 0]], status: 'mqtt' },
    { replies: [connack, [0x90, 3, 0, 1, 128]], status: 'subscription' },
    { replies: [connack, [0x90, 3, 0, 2, 0]], status: 'subscription' },
    { replies: [connack, suback, [0xd0, 1, 0]], status: 'mqtt' },
    { replies: [connack, suback, [0x30, 0]], status: 'mqtt' },
  ])('rejects invalid MQTT replies $replies', async ({ replies, status }) => {
    const { result, socket } = start();
    for (const bytes of replies) socket.feed(...bytes);
    expect(await result).toEqual({ status });
  });

  it.each([[0xd0], [0xd0, 0]])('rejects a preemptive PINGRESP in the SUBACK message (%i)', async (...bytes) => {
    const { result, socket } = start();
    socket.feed(...connack);
    socket.feed(...suback, ...bytes);
    expect(await result).toEqual({ status: 'mqtt' });
    expect(socket.sent.some(packet => packet[0] === 0xc0)).toBe(false);
  });

  it('does not mistake a text WebSocket server for MQTT', async () => {
    const { result, socket } = start();
    socket.onmessage?.({ data: 'ok' });
    expect(await result).toEqual({ status: 'mqtt' });
  });

  it.each(['close', 'error', 'send'])('cleans up on transport %s without reconnecting', async cause => {
    const { result, socket } = start();
    if (cause === 'close') socket.close();
    if (cause === 'error') socket.onerror?.();
    if (cause === 'send') {
      socket.send = () => { throw new Error('Closed'); };
      socket.feed(0x20, 2, 0, 0);
    }
    expect(await result).toEqual({ status: 'unreachable' });
    vi.advanceTimersByTime(2 * SIGNAL_OFFLINE_MS);
    expect(ProbeSocket.opened).toHaveLength(1);
  });

  it('times out an open WebSocket when no PINGRESP arrives', async () => {
    const { result, socket } = start();
    socket.feed(...connack);
    socket.feed(...suback);
    vi.advanceTimersByTime(SIGNAL_OFFLINE_MS - 1);
    expect(socket.readyState).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await result).toEqual({ status: 'timeout' });
  });

  it('does not dial invalid inputs or a cancelled action and handles denied WebSocket creation', async () => {
    for (const endpoint of ['ftp://invalid', 'ws://user:pass@invalid', 'wss://broken.invalid']) {
      expect(await probeMqttRelay(endpoint, controller.signal)).toEqual({ status: 'unreachable' });
    }
    controller.abort();
    expect(await probeMqttRelay(url, controller.signal)).toBeNull();
    expect(ProbeSocket.opened).toHaveLength(0);
  });

  it('cancels in-flight probes without leaving event handlers or a late result', async () => {
    const { result, socket } = start();
    const stale = socket.onmessage;
    controller.abort();
    stale?.({ data: Uint8Array.of(0x20, 2, 0, 0).buffer });
    expect(await result).toBeNull();
    expect(socket.sent).toHaveLength(1);
  });

  it('ignores a queued open and error event after cancellation during WebSocket setup', async () => {
    const result = probeMqttRelay(url, controller.signal);
    const socket = ProbeSocket.opened[0];
    const { onopen, onerror } = socket;
    controller.abort();
    onopen?.();
    onerror?.();
    expect(await result).toBeNull();
    expect(socket.sent).toHaveLength(0);
  });
});
