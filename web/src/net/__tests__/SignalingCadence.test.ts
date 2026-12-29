import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomDirectoryEntry } from '@/contracts';
import { DEFAULT_RELAY_ENDPOINTS, loadRelayPool } from '../RelayPool';
import { mergeRoomDirectories } from '../multiplayer/roomShareAndDirectory';
import { WebRtcLobbyDirectory } from '../WebRtcLobbyDirectory';
import { DirectMqttSignalingTransport } from '../transport/DirectMqttSignalingTransport';
import { RoomSignaling } from '../transport/RoomSignaling';
import { encryptedSignals } from './fixtures/EncryptedSignals';
import { InMemoryMqttBrokerNetwork } from './fixtures/InMemoryMqttBrokerNetwork';
import { MockTrickleRtcFabric } from './fixtures/MockTrickleRtcFabric';
import { NostrRelayFixture } from './fixtures/NostrRelayFixture';

const urls = Array.from({ length: 5 }, (_, i) => `wss://broker-${i}.test/mqtt`);
const entry: RoomDirectoryEntry = {
  roomId: 'room', roomCode: '123456', roomName: 'Test', hostName: 'Host',
  arenaId: 'rmuc2027_7v7', venueId: 'default_studio', format: '7V7',
  memberCount: 1, maxMembers: 14, hasPassword: false, allowDirectControl: true,
  source: 'webrtc-public', lastSeenMs: 0,
};

describe('relay selection and room broadcast cadence', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads only the five presets and preserves custom servers and disabled choices', () => {
    expect(DEFAULT_RELAY_ENDPOINTS.map(ep => ep.url).sort()).toEqual([
      'wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt',
      'wss://nos.lol', 'wss://relay.primal.net', 'wss://yabu.me/v2',
    ]);
    const disabled = { ...DEFAULT_RELAY_ENDPOINTS[0], enabled: false };
    const custom = { ...disabled, id: 'custom-mqtt-123', url: 'wss://private.test/mqtt', enabled: true };
    const uiEntry = { ...custom, id: 'mqtt-1234567890123-725', url: 'wss://ui.test/mqtt' };
    const stale = { ...disabled, id: 'mqtt-mosquitto', url: 'wss://offline.test/mqtt' };
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify([disabled, stale, custom, uiEntry]) });
    expect(loadRelayPool()).toEqual([disabled, custom, uiEntry]);
  });

  it('queries every unique MQTT broker on startup and coalesces repeated queries across brokers', async () => {
    const broker = new InMemoryMqttBrokerNetwork();
    const options = { mqttRelayUrls: [...urls, urls[0]], mqttWebSocketImpl: broker.createWebSocketCtor() };
    const host = new WebRtcLobbyDirectory(options);
    const guest = new WebRtcLobbyDirectory(options);
    const newcomer = new WebRtcLobbyDirectory(options);
    const messages = (kind: string) => broker.publishedMessages.filter(m => JSON.parse(m.payload).kind === kind);
    try {
      await host.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(messages('query').map(m => m.url)).toEqual(urls);
      host.setHostedRoom(entry);
      broker.publishedMessages.length = 0;
      await guest.start();
      await vi.advanceTimersByTimeAsync(5);
      expect(messages('announce').map(m => m.url)).toEqual(urls);
      expect(guest.getDiscoveredRooms()).toHaveLength(1);
      guest.queryNow();
      guest.queryNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(messages('announce')).toHaveLength(5);

      await newcomer.start();
      await vi.advanceTimersByTimeAsync(240);
      expect(messages('announce')).toHaveLength(10);
      expect(newcomer.getDiscoveredRooms()).toHaveLength(1);
      host.setHostedRoom(null);
      await vi.advanceTimersByTimeAsync(1);
      expect(newcomer.getDiscoveredRooms()).toEqual([]);
    } finally {
      await Promise.all([host.stop(), guest.stop(), newcomer.stop()]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('deduplicates room-control broadcasts across brokers and keeps departure receipts targeted', async () => {
    const broker = new InMemoryMqttBrokerNetwork();
    const receives = [vi.fn(), vi.fn(), vi.fn()];
    const peers = ['alpha', 'bravo', 'charlie'].map((selfId, i) => new RoomSignaling({
      roomCode: entry.roomCode, selfId, mqttRelayUrls: urls.slice(0, 2), password: 'room-proof', now: Date.now,
      localNatType: () => 'unknown', isStable: () => true, onSignal: () => {}, onRoomControl: receives[i],
    }));
    try {
      for (const peer of peers) peer.connect(broker.createWebSocketCtor());
      await vi.advanceTimersByTimeAsync(20);
      peers[0].sendControl('signed-summary');
      peers[0].sendControl('signed-receipt', 'bravo');
      peers[0].sendControl('x'.repeat(8193));
      await vi.advanceTimersByTimeAsync(20);
      expect(receives[0]).not.toHaveBeenCalled();
      expect(receives[1].mock.calls).toEqual([['alpha', 'signed-summary'], ['alpha', 'signed-receipt']]);
      expect(receives[2].mock.calls).toEqual([['alpha', 'signed-summary']]);
      expect(broker.publishedMessages.every(m => !m.payload.includes('signed-'))).toBe(true);
    } finally { for (const peer of peers) peer.close(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the same expiration boundary when merging the lobby after missed announcements', () => {
    expect(mergeRoomDirectories([entry], { nowMs: 44_999 })).toHaveLength(1);
    expect(mergeRoomDirectories([entry], { nowMs: 45_000 })).toEqual([]);
  });

  it('publishes actual metadata changes immediately, keeps alive every 15s and expires at 45s', async () => {
    const broker = new InMemoryMqttBrokerNetwork();
    const options = { mqttRelayUrls: [urls[0]], mqttWebSocketImpl: broker.createWebSocketCtor() };
    const host = new WebRtcLobbyDirectory(options);
    const guest = new WebRtcLobbyDirectory(options);
    const announcements = () => broker.publishedMessages.filter(m => JSON.parse(m.payload).kind === 'announce');
    try {
      await host.start();
      await guest.start();
      await vi.advanceTimersByTimeAsync(1);
      host.setHostedRoom(entry);
      host.setHostedRoom({ ...entry, lastSeenMs: Date.now() });
      expect(announcements()).toHaveLength(1);
      const updated = { ...entry, memberCount: 2 };
      host.setHostedRoom(updated);
      host.setHostedRoom({ ...updated, natSummary: { unknown: 2 } });
      expect(announcements()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(14_998);
      expect(announcements()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(announcements()).toHaveLength(4);
      expect(guest.getDiscoveredRooms()[0]).toMatchObject({ memberCount: 2, natSummary: { unknown: 2 } });
      // A final change between keepalives must move expiry to 45s after that message.
      await vi.advanceTimersByTimeAsync(1_371);
      host.setHostedRoom({ ...updated, roomName: 'New room' });
      await vi.advanceTimersByTimeAsync(0);
      expect(guest.getDiscoveredRooms()[0].roomName).toBe('New room');
      broker.dropMessage = () => true;
      await vi.advanceTimersByTimeAsync(44_999);
      expect(guest.getDiscoveredRooms()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(guest.getDiscoveredRooms()).toEqual([]);
    } finally {
      await guest.stop();
      await host.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses 3s discovery, 12s after both peers join, then fast discovery after losing a peer', async () => {
    const broker = new InMemoryMqttBrokerNetwork();
    const nostr = new NostrRelayFixture();
    const rtc = new MockTrickleRtcFabric();
    const options = {
      roomCode: entry.roomCode, mqttRelayUrls: [urls[0]], nostrRelayUrls: ['wss://nostr.test'], iceServers: [],
      wsCtor: nostr.combine(broker.createWebSocketCtor()), rtcPeerConnectionCtor: rtc.createCtor(),
    };
    const peers = ['alpha', 'bravo'].map(selfId => new DirectMqttSignalingTransport({ ...options, selfId }));
    const pendingPeer = new RoomSignaling({
      roomCode: entry.roomCode, selfId: 'charlie', mqttRelayUrls: [urls[0]], now: Date.now,
      localNatType: () => 'unknown', isStable: () => false, onSignal: () => {},
    });
    const signals = encryptedSignals(entry.roomCode);
    const presence = () => broker.publishedMessages
      .filter(m => m.topic.endsWith('/presence'))
      .map(m => signals.read(m.topic, m.payload))
      .filter(m => m.t === 'presence' && m.from === 'alpha');
    try {
      await peers[0].connect();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(presence()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(presence()).toHaveLength(2);
      await peers[1].connect();
      await vi.advanceTimersByTimeAsync(11_999);
      expect(peers[0].getPeerIds()).toEqual(['bravo']);
      expect(presence()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(presence()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(presence()).toHaveLength(4);
      expect(nostr.events).toHaveLength(0);
      // Charlie signals its presence but never negotiates a WebRTC connection.
      pendingPeer.connect(broker.createWebSocketCtor());
      await vi.advanceTimersByTimeAsync(3_000);
      expect(peers[0].getPeerIds()).toEqual(['bravo']);
      expect(peers[0].getDiagnostics().discoveredPeers).toBe(2);
      expect(presence()).toHaveLength(5);
      pendingPeer.close();
      await vi.advanceTimersByTimeAsync(11_999);
      expect(presence()).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(presence()).toHaveLength(6);
      await peers[1].close();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(presence()).toHaveLength(7);
      expect(peers[0].getPeerIds()).toEqual([]);
    } finally {
      pendingPeer.close();
      for (const peer of peers) await peer.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
