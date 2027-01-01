import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomDirectoryEntry } from '@/contracts';
import { APP_VERSION, VERSION_TOPIC } from '../ProtoCodec';
import { MqttLobbyDirectory } from '../MqttLobbyDirectory';

const bus = vi.hoisted(() => ({
  publish: vi.fn(), close: vi.fn(), topics: [] as string[],
  receive: (_name: string, _bytes: Uint8Array) => {},
  ready: (_value: boolean) => {},
}));

vi.mock('../DumbMqttBus', async importOriginal => ({
  ...await importOriginal<typeof import('../DumbMqttBus')>(),
  DumbMqttBus: class {
    constructor(_urls: string[], topics: string[], receive: typeof bus.receive, ready: typeof bus.ready) {
      Object.assign(bus, { topics, receive, ready });
    }
    publish = bus.publish;
    close = bus.close;
  },
}));

const room = { roomName: '试验', format: 'LAB', hasPassword: true, memberCount: 23 };
const entry = { protocolVersion: APP_VERSION, roomCode: '123456', ...room };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const query = 'simmaster/v1/lobby/query';
const topic = 'simmaster/v1/lobby/' + VERSION_TOPIC + '/123456';

describe('public lobby directory', () => {
  let directory: MqttLobbyDirectory;
  const rooms = vi.fn<(rooms: RoomDirectoryEntry[]) => void>();
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
    directory = new MqttLobbyDirectory(['broker']);
  });
  afterEach(() => {
    directory.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('subscribes by versioned path, publishes just four fields and deduplicates broker queries', () => {
    expect(bus.topics).toEqual([query, 'simmaster/v1/lobby/+/+']);
    directory.publishRoom(entry);
    expect(bus.publish).toHaveBeenCalledWith(topic, JSON.stringify(room));
    const request = encode({ id: 'same-query' });
    bus.receive(query, request);
    bus.receive(query, request);
    expect(bus.publish).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3000);
    expect(bus.publish).toHaveBeenCalledTimes(3);
    directory.publishRoom(null);
    expect(bus.publish).toHaveBeenLastCalledWith(topic, '');
    vi.advanceTimersByTime(3000);
    bus.receive(query, encode({ id: 'other' }));
    expect(bus.publish).toHaveBeenCalledTimes(4);
  });

  it('recognizes encoded release metadata without treating + as a wildcard', () => {
    directory.startDiscovery(rooms);
    bus.receive('simmaster/v1/lobby/v1.0.0-alpha.1%2Bci.12/123456', encode(room));
    expect(rooms).toHaveBeenLastCalledWith([expect.objectContaining({ protocolVersion: 'v1.0.0-alpha.1+ci.12' })]);
  });

  it('never decodes or parses foreign bytes, keeps only the path and deduplicates beacons', () => {
    directory.startDiscovery(rooms);
    bus.ready(true);
    expect(bus.publish).toHaveBeenLastCalledWith(query, expect.any(String));
    const parse = vi.spyOn(JSON, 'parse');
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    const junk = Uint8Array.of(255, 0, 245);
    bus.receive('simmaster/v1/lobby/9.9.9/654321', junk);
    bus.receive('simmaster/v1/lobby/9.9.9/654321', encode(room));
    bus.receive('simmaster/v1/lobby/9.9.9/invalid', junk);
    expect(decode).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expect(rooms).toHaveBeenCalledTimes(2);
    expect(rooms).toHaveBeenLastCalledWith([{
      roomCode: '654321', protocolVersion: '9.9.9', roomName: '', format: '', hasPassword: false, memberCount: 0,
    }]);
  });

  it('updates changed rooms, expires stalled beacons, withdraws immediately and queries again on reconnect', () => {
    directory.startDiscovery(rooms);
    expect(rooms).toHaveBeenLastCalledWith([]);
    bus.receive(topic, encode({ ...room, roomCode: '654321', hostName: 'not a field' }));
    bus.receive(topic, encode(room));
    expect(rooms).toHaveBeenLastCalledWith([entry]);
    expect(rooms).toHaveBeenCalledTimes(2);
    bus.receive(topic, encode({ ...room, hasPassword: false }));
    expect(rooms).toHaveBeenLastCalledWith([{ ...entry, hasPassword: false }]);
    bus.receive(topic, new Uint8Array());
    expect(rooms).toHaveBeenLastCalledWith([]);
    bus.receive(topic, encode(room));
    vi.advanceTimersByTime(9000);
    expect(rooms).toHaveBeenLastCalledWith([entry]);
    vi.advanceTimersByTime(3000);
    expect(rooms).toHaveBeenLastCalledWith([]);
    bus.ready(false);
    bus.ready(true);
    expect(bus.publish).toHaveBeenCalledTimes(2);
    directory.refreshNow();
    expect(bus.publish).toHaveBeenCalledTimes(3);
  });

  it('never accepts bad lobby fields or malformed payloads', () => {
    bus.receive(topic, encode(room));
    directory.startDiscovery(rooms);
    for (const bad of [null, {}, { format: 'unknown' }, { hasPassword: 1 }, { memberCount: -1 }, { roomName: 1 },
      { roomName: '' }, { roomName: '  ' }, { roomName: 'A\nB' }, { roomName: '车'.repeat(49) }]) {
      bus.receive(topic, encode(bad && Object.keys(bad).length ? { ...room, ...bad } : bad));
    }
    bus.receive(topic, Uint8Array.of(255));
    expect(rooms).toHaveBeenCalledTimes(1);
    expect(rooms).toHaveBeenLastCalledWith([]);
  });
});
