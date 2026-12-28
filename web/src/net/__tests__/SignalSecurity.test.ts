import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schnorr } from '@noble/secp256k1';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import {
  base64ToBytes, bytesToBase64, bytesToHex, bytesToUtf8, hexToBytes, sha256Sync, utf8ToBytes,
} from '@/identity/cryptoPrimitives';
import { buildMqttPublishPacket } from '../transport/DirectMqttLobbyClient';
import { RoomSignaling, type RoomSignal } from '../transport/RoomSignaling';
import { deriveDirectMqttRoomHash, SignalingEnvelope, SignalReplayWindow } from '../transport/SignalingEnvelope';
import { encryptedSignals } from './fixtures/EncryptedSignals';
import { InMemoryMqttBrokerNetwork } from './fixtures/InMemoryMqttBrokerNetwork';
import { NostrRelayFixture } from './fixtures/NostrRelayFixture';

const roomCode = '183725';
const password = 'test:房间';
const topic = 'peer/receiver';
const mqttUrl = 'wss://primary.test/mqtt';
const nostrUrl = 'wss://fallback.test';
const message: RoomSignal = {
  t: 'offer', id: 12, from: 'sender', to: 'receiver', gen: 1, sdp: 'v=0\r\no=rtc',
};

describe('shared room signaling without crypto.subtle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('authenticates the logical topic and a timed inner JSON with a fresh extended nonce', () => {
    const codec = new SignalingEnvelope(roomCode, password);
    const json = JSON.stringify(message);
    const wire = codec.seal(topic, json);
    expect(codec.seal(topic, json)).not.toBe(wire);
    expect(codec.open(topic, wire)).toBe(json);
    expect(codec.open('presence', wire)).toBeNull();
    expect(codec.open('peer/other', wire)).toBeNull();
    expect(new SignalingEnvelope(roomCode, 'other').open(topic, wire)).toBeNull();
    expect(new SignalingEnvelope('183726', password).open(topic, wire)).toBeNull();
    for (const bad of [json, '', '!!!!', 'xxxx', wire.slice(4), wire + 'AAAA']) {
      expect(codec.open(topic, bad)).toBeNull();
    }

    const bytes = base64ToBytes(wire);
    const secret = sha256Sync(utf8ToBytes(JSON.stringify(['simmaster:signal:aead:v1', roomCode, password])));
    expect(bytesToHex(secret)).not.toBe(deriveDirectMqttRoomHash(roomCode, password));
    const plain = xchacha20poly1305(secret, bytes.slice(0, 24), utf8ToBytes(topic)).decrypt(bytes.slice(24));
    expect(JSON.parse(bytesToUtf8(plain))).toEqual([Date.now(), json]);
    for (const index of [0, 24, bytes.length - 1]) {
      const copy = bytes.slice();
      copy[index] ^= 1;
      expect(codec.open(topic, bytesToBase64(copy))).toBeNull();
    }
  });

  it.each([-120_001, -120_000, 0, 120_000, 120_001])('checks the signed clock offset %i ms', (offset) => {
    const sender = new SignalingEnvelope(roomCode, password, () => Date.now() + offset);
    const recipient = new SignalingEnvelope(roomCode, password);
    const wire = sender.seal(topic, JSON.stringify(message));
    expect(recipient.open(topic, wire)).toBe(Math.abs(offset) <= 120_000 ? JSON.stringify(message) : null);
  });

  it('keeps duplicate IDs scoped to each sender until the full clock skew window expires', () => {
    const window = new SignalReplayWindow();
    for (const bad of [0, -1, 1.25, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(window.accept('a', bad, 0)).toBe(false);
    }
    for (let i = 1; i < 1024; i++) expect(window.accept('a', i, 0)).toBe(true);
    expect(window.accept('b', 1, 1)).toBe(true);
    expect(window.accept('a', 1, 240_000)).toBe(false);
    expect(window.accept('a', 1, 240_001)).toBe(true);
  });

  it('ignores bad authentication, stale packets and plaintext before deduplication on MQTT', async () => {
    const network = new InMemoryMqttBrokerNetwork();
    const ws = network.createWebSocketCtor();
    const onSignal = vi.fn();
    const room = new RoomSignaling({
      roomCode, password, selfId: 'receiver', mqttRelayUrls: [mqttUrl], now: Date.now,
      localNatType: () => 'unknown', isStable: () => false, onSignal,
    });
    const injector = new ws(mqttUrl);
    try {
      room.connect(ws);
      await vi.advanceTimersByTimeAsync(5);
      const signals = encryptedSignals(roomCode, password);
      const publish = (wire: string) => injector.send(buildMqttPublishPacket(signals.route(topic), wire));
      publish(JSON.stringify(message));
      publish(encryptedSignals(roomCode, 'other').seal(topic, message));
      publish(encryptedSignals(roomCode, password, () => Date.now() - 120_001).seal(topic, message));
      publish(signals.seal('presence', message));
      publish(signals.seal(topic, { ...message, to: 'somebodyElse' }));
      publish(signals.seal(topic, { ...message, gen: 0 }));
      publish(signals.seal(topic, { ...message, sdp: '' }));
      publish(signals.seal(topic, { ...message, t: 'ice-complete', candidates: [{}] }));
      await vi.advanceTimersByTimeAsync(5);
      expect(onSignal).not.toHaveBeenCalled();
      const good = signals.seal(topic, message);
      publish(good);
      publish(good);
      publish(signals.seal(topic, message));
      await vi.advanceTimersByTimeAsync(5);
      expect(onSignal).toHaveBeenCalledTimes(1);
      expect(onSignal).toHaveBeenCalledWith(message);
    } finally {
      injector.close();
      room.close();
    }
  });

  it('verifies a signed NIP-01 event and deduplicates its envelope across both drivers', async () => {
    const network = new InMemoryMqttBrokerNetwork();
    const relay = new NostrRelayFixture();
    const ws = relay.combine(network.createWebSocketCtor());
    const onSignal = vi.fn();
    const options = {
      roomCode, password, now: Date.now, nostrRelayUrls: [nostrUrl], localNatType: () => 'unknown' as const,
      isStable: () => false,
    };
    const receiver = new RoomSignaling({ ...options, mqttRelayUrls: [mqttUrl], selfId: 'receiver', onSignal });
    const sender = new RoomSignaling({ ...options, mqttRelayUrls: [], selfId: 'sender', onSignal: vi.fn() });
    const injector = new ws(mqttUrl, ['mqtt']);
    try {
      receiver.connect(ws);
      await vi.advanceTimersByTimeAsync(5);
      sender.connect(ws);
      await vi.advanceTimersByTimeAsync(5);
      expect(relay.events).toHaveLength(1);
      const [type, event] = JSON.parse(relay.events[0]);
      expect(type).toBe('EVENT');
      expect(event.kind).toBeGreaterThanOrEqual(20_000);
      expect(event.kind).toBeLessThan(30_000);
      const digest = sha256Sync(utf8ToBytes(JSON.stringify([
        0, event.pubkey, event.created_at, event.kind, event.tags, event.content,
      ])));
      expect(bytesToHex(digest)).toBe(event.id);
      expect(schnorr.verify(hexToBytes(event.sig), digest, hexToBytes(event.pubkey))).toBe(true);
      expect(onSignal).toHaveBeenCalledTimes(1);
      const signals = encryptedSignals(roomCode, password);
      const route = signals.route('presence');
      expect(signals.read(route, event.content)).toEqual(onSignal.mock.calls[0][0]);
      injector.send(buildMqttPublishPacket(route, event.content));
      await vi.advanceTimersByTimeAsync(2);
      expect(onSignal).toHaveBeenCalledTimes(1);
      sender.send('receiver', { t: 'offer', gen: 1, sdp: 'v=0' });
      expect(onSignal).toHaveBeenCalledTimes(2);
      expect(onSignal).toHaveBeenLastCalledWith(expect.objectContaining({ t: 'offer', gen: 1 }));
    } finally {
      sender.close();
      receiver.close();
      injector.close();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
