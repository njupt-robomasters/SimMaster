// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  type EngineWelcomePayload,
  type RoomDirectoryEntry,
} from '@/contracts';
import { bindMultiplayerStoreSync } from '@/app/runtime/RuntimeCommandRegistrar';
import { I18nProvider } from '@/i18n';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net/LocalEngineClient';
import { APP_VERSION } from '@/net/ProtoCodec';
import { RelayPool } from '@/net/RelayPool';
import { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
import {
  WebRtcLobbyDirectory,
  type MqttLobbyWebSocketConstructorLike,
  type MqttLobbyWebSocketLike,
} from '@/net/WebRtcRoomTransport';
import { useAppStore } from '@/store';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import {
  LOBBY_AUTO_REFRESH_INTERVAL_MS,
} from '@/ui/panels/lobby/LobbyRoomBrowserView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

const SAMPLE_ROOM: RoomDirectoryEntry = {
  roomId: 'room_auto_991122',
  roomCode: '991122',
  roomName: '自动发现公开赛场',
  hostName: 'AutoHost',
  arenaId: 'rmul2027_3v3',
  venueId: 'default_studio',
  format: '3V3',
  memberCount: 2,
  maxMembers: 6,
  hasPassword: false,
  allowDirectControl: true,
  source: 'webrtc-public',
  rttMs: 18,
  lastSeenMs: Date.now(),
};

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactElement): Promise<HTMLDivElement> {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  await act(async () => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
    await Promise.resolve();
    await Promise.resolve();
  });
  return hostEl;
}

function unmountMounted(): void {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
}

function encodeMqttRemainingLength(len: number): number[] {
  const out: number[] = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function encodeMqttString(text: string): Uint8Array {
  const bytes = utf8ToBytes(text);
  const out = new Uint8Array(2 + bytes.byteLength);
  out[0] = (bytes.byteLength >> 8) & 0xff;
  out[1] = bytes.byteLength & 0xff;
  out.set(bytes, 2);
  return out;
}

function buildMqttPublish(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = encodeMqttString(topic);
  const payloadBytes = utf8ToBytes(payloadUtf8);
  const bodyLen = topicBytes.byteLength + payloadBytes.byteLength;
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x30;
  for (const b of rem) out[off++] = b;
  out.set(topicBytes, off);
  off += topicBytes.byteLength;
  out.set(payloadBytes, off);
  return out;
}

function mqttTopicMatches(filter: string, topic: string): boolean {
  const fParts = filter.split('/');
  const tParts = topic.split('/');
  if (fParts.length !== tParts.length) return false;
  for (let i = 0; i < fParts.length; i += 1) {
    if (fParts[i] === '+') continue;
    if (fParts[i] !== tParts[i]) return false;
  }
  return true;
}

/**
 * Strict MQTT 3.1.1 WebSocket broker mock that simulates realistic async handshake latencies
 * (`openDelayMs` -> `connackDelayMs` -> `subackDelayMs`) and ONLY routes PUBLISH messages to
 * clients whose SUBSCRIBE has been acknowledged via SUBACK (reproducing real clustered EMQX/HiveMQ behavior!).
 */
function createStrictMqttBrokerMock(delays: {
  openDelayMs: number;
  connackDelayMs: number;
  subackDelayMs: number;
}) {
  const clients = new Set<StrictMockMqttWs>();
  const publishedBeforeSuback: Array<{ topic: string; payload: string }> = [];
  const publishedAfterSuback: Array<{ topic: string; payload: string }> = [];

  class StrictMockMqttWs implements MqttLobbyWebSocketLike {
    readyState = 0;
    binaryType = 'arraybuffer';
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    readonly activeFilters = new Set<string>();
    subackSent = false;

    constructor(readonly url: string) {
      clients.add(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.({});
      }, delays.openDelayMs);
    }

    simulateServerDrop(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.activeFilters.clear();
      this.subackSent = false;
      clients.delete(this);
      this.onclose?.({});
    }

    send(data: Uint8Array | ArrayBuffer | string): void {
      if (this.readyState !== 1 || typeof data === 'string') return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength < 2) return;
      const packetType = (bytes[0] >> 4) & 0x0f;

      // Parse variable-length remaining length
      let multiplier = 1;
      let remLen = 0;
      let pos = 1;
      while (pos < bytes.byteLength) {
        const digit = bytes[pos++];
        remLen += (digit & 0x7f) * multiplier;
        if ((digit & 0x80) === 0) break;
        multiplier *= 128;
      }
      const body = bytes.subarray(pos, pos + remLen);

      if (packetType === 1) {
        // CONNECT -> delayed CONNACK
        setTimeout(() => {
          if (this.readyState !== 1) return;
          this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]) });
        }, delays.connackDelayMs);
        return;
      }

      if (packetType === 8) {
        // SUBSCRIBE -> parse filters, activate subscriptions AFTER subackDelayMs, and send SUBACK
        const packetIdHi = body[0];
        const packetIdLo = body[1];
        const parsedFilters: string[] = [];
        let off = 2;
        while (off + 2 <= body.byteLength) {
          const len = (body[off] << 8) | body[off + 1];
          off += 2;
          parsedFilters.push(bytesToUtf8(body.subarray(off, off + len)));
          off += len + 1; // skip QoS byte
        }

        setTimeout(() => {
          if (this.readyState !== 1) return;
          for (const f of parsedFilters) this.activeFilters.add(f);
          this.subackSent = true;
          const suback = new Uint8Array(4 + parsedFilters.length);
          suback[0] = 0x90;
          suback[1] = 2 + parsedFilters.length;
          suback[2] = packetIdHi;
          suback[3] = packetIdLo;
          for (let i = 0; i < parsedFilters.length; i += 1) {
            suback[4 + i] = 0x00;
          }
          this.onmessage?.({ data: suback });
        }, delays.subackDelayMs);
        return;
      }

      if (packetType === 3) {
        // PUBLISH -> fan out ONLY to clients whose subscription is already active!
        const topicLen = (body[0] << 8) | body[1];
        const topic = bytesToUtf8(body.subarray(2, 2 + topicLen));
        const payload = bytesToUtf8(body.subarray(2 + topicLen));
        if (this.subackSent) {
          publishedAfterSuback.push({ topic, payload });
        } else {
          publishedBeforeSuback.push({ topic, payload });
        }
        const wirePacket = buildMqttPublish(topic, payload);
        for (const peer of Array.from(clients)) {
          if (peer.readyState !== 1) continue;
          const matched = Array.from(peer.activeFilters).some((f) => mqttTopicMatches(f, topic));
          if (matched) {
            queueMicrotask(() => {
              if (peer.readyState === 1) {
                peer.onmessage?.({ data: wirePacket });
              }
            });
          }
        }
      }
    }

    close(): void {
      this.readyState = 3;
      this.activeFilters.clear();
      clients.delete(this);
    }
  }

  return {
    WsCtor: StrictMockMqttWs as unknown as MqttLobbyWebSocketConstructorLike,
    clients,
    publishedBeforeSuback,
    publishedAfterSuback,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
  useAppStore.getState().setRooms([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  unmountMounted();
  useAppStore.getState().resetStore();
});

describe('Join Match Instant Auto-Discovery', () => {
  it('auto-discovers immediately on entering UnifiedMultiplayerLobby, shows scanning state without flashing empty, auto-polls, and cleans up timers on unmount', async () => {
    vi.useFakeTimers();

    let finish!: () => void;
    const refreshRoomsSpy = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    useAppStore.getState().registerCommands({ refreshRooms: refreshRoomsSpy });
    useAppStore.getState().enterMultiplayer();

    const container = await mount(<UnifiedMultiplayerLobby />);

    // 1. Auto-discovery fired IMMEDIATELY on mount WITHOUT clicking Refresh!
    expect(refreshRoomsSpy).toHaveBeenCalledTimes(1);

    // 2. While rooms=[] during initial sweep, renders clean scanning state (NOT "暂未发现可用公开房间")!
    const emptyBox = container.querySelector('[data-lobby-empty-state]');
    expect(emptyBox?.getAttribute('data-lobby-empty-state')).toBe('scanning');
    expect(emptyBox?.textContent).toContain('正在搜索公开房间');
    expect(emptyBox?.textContent).not.toContain('暂未发现可用公开房间');

    // 3. After the initial scan grace window with no rooms, transitions cleanly to empty state
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-lobby-empty-state]')?.getAttribute('data-lobby-empty-state'),
    ).toBe('empty');
    expect(container.querySelector('[data-lobby-empty-state]')?.textContent).toContain(
      '暂未发现可用公开房间',
    );

    // 4. Gentle background auto-poll fires automatically while staying on lobby
    await act(async () => {
      vi.advanceTimersByTime(LOBBY_AUTO_REFRESH_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(refreshRoomsSpy).toHaveBeenCalledTimes(2);

    // 5. When a room arrives asynchronously, it renders immediately without clicking Refresh
    await act(async () => {
      useAppStore.getState().setRooms([SAMPLE_ROOM]);
      await Promise.resolve();
    });
    expect(container.querySelector(`[data-lobby-join-room="${SAMPLE_ROOM.roomId}"]`)).not.toBeNull();
    expect(container.querySelector('[data-lobby-empty-state]')).toBeNull();

    // Old beacons still work and incompatible versions remain visible with actionable guidance.
    await act(async () => useAppStore.getState().setRooms([
      SAMPLE_ROOM,
      { ...SAMPLE_ROOM, roomId: 'newer', protocolVersion: '0.14.0' },
      { ...SAMPLE_ROOM, roomId: 'older', protocolVersion: '0.12.0' },
    ]));
    expect(container.querySelector('[data-lobby-room-row="newer"]')?.textContent).toContain('请更新客户端后加入');
    expect(container.querySelector('[data-lobby-room-row="older"]')?.textContent).toContain('请房主更新客户端');
    expect(container.querySelector<HTMLButtonElement>('[data-lobby-join-room="newer"]')?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>('[data-lobby-join-room="' + SAMPLE_ROOM.roomId + '"]')?.disabled).toBe(false);

    // 6. Unmounting cleanly clears the auto-refresh interval (zero further calls!)
    unmountMounted();
    await act(async () => {
      vi.advanceTimersByTime(LOBBY_AUTO_REFRESH_INTERVAL_MS * 4);
      await Promise.resolve();
    });
    expect(refreshRoomsSpy).toHaveBeenCalledTimes(2);
  });

  it('re-triggers auto-discovery automatically if commands.refreshRooms is registered after mount', async () => {
    vi.useFakeTimers();

    // Simulate entering lobby BEFORE runtime registers commands.refreshRooms
    useAppStore.getState().registerCommands({ refreshRooms: undefined });
    useAppStore.getState().enterMultiplayer();

    const container = await mount(<UnifiedMultiplayerLobby />);
    expect(
      container.querySelector('[data-lobby-empty-state]')?.getAttribute('data-lobby-empty-state'),
    ).toBe('scanning');

    // Runtime finishes bootstrap and registers refreshRooms shortly after mount
    const lateRefreshSpy = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      useAppStore.getState().registerCommands({ refreshRooms: lateRefreshSpy });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lateRefreshSpy).toHaveBeenCalledTimes(1);

    // Arriving room immediately clears scanning UI
    await act(async () => {
      useAppStore.getState().setRooms([SAMPLE_ROOM]);
      await Promise.resolve();
    });
    expect(container.querySelector(`[data-lobby-join-room="${SAMPLE_ROOM.roomId}"]`)).not.toBeNull();
  });

  it('keeps scanning across slow WS and SUBACK, reuses preconnection and renders the first response immediately', async () => {
    vi.useFakeTimers();
    const broker = createStrictMqttBrokerMock({ openDelayMs: 1800, connackDelayMs: 100, subackDelayMs: 1200 });
    const url = 'wss://slow.example/mqtt';
    const host = new WebRtcLobbyDirectory({ mqttRelayUrls: [url], mqttWebSocketImpl: broker.WsCtor });
    const manager = new UnifiedMultiplayerManager({
      relayPool: new RelayPool([{ id: 'slow', kind: 'mqtt', url, enabled: true, latencyMs: null, status: 'unknown' }], false),
      mqttWebSocketImpl: broker.WsCtor, enableBroadcastChannel: false,
      webrtcStrategyLoader: vi.fn(() => { throw new Error('no public WebRTC room'); }),
    });
    bindMultiplayerStoreSync(manager);
    const turn = vi.spyOn(manager['turn'], 'resolve');
    try {
      await host.start();
      await vi.advanceTimersByTimeAsync(3100);
      host.setHostedRoom(SAMPLE_ROOM);
      await manager.startLobbyDiscovery();
      useAppStore.getState().registerCommands({ refreshRooms: () => manager.refreshDiscovery() });
      useAppStore.getState().enterMultiplayer();
      const view = await mount(<UnifiedMultiplayerLobby />);
      expect(broker.clients.size).toBe(2);
      for (const ms of [1700, 1399]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
        expect(view.querySelector('[data-lobby-empty-state="scanning"]')).toBeTruthy();
        expect(view.textContent).not.toContain('暂未发现可用公开房间');
      }
      expect(broker.publishedBeforeSuback).toHaveLength(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(view.textContent).toContain(SAMPLE_ROOM.roomName);
      expect(view.querySelector('[data-lobby-empty-state]')).toBeNull();
      expect(turn).not.toHaveBeenCalled();
    } finally {
      unmountMounted();
      await manager.dispose();
      await host.stop();
    }
    expect(broker.clients.size).toBe(0);
  });

  it.each([
    { entryMs: 4400, subackMs: 4450 },
    { entryMs: 1090, subackMs: 300 },
  ])('starts the scan budget at entry ($entryMs ms), even near a menu deadline or query expiry', async ({ entryMs, subackMs }) => {
    vi.useFakeTimers();
    const broker = createStrictMqttBrokerMock({ openDelayMs: 100, connackDelayMs: 100, subackDelayMs: subackMs - 200 });
    const url = 'wss://menu.example/mqtt';
    const manager = new UnifiedMultiplayerManager({
      relayPool: new RelayPool([{ id: 'menu', kind: 'mqtt', url, enabled: true, latencyMs: null, status: 'unknown' }], false),
      mqttWebSocketImpl: broker.WsCtor, enableBroadcastChannel: false,
    });
    bindMultiplayerStoreSync(manager);
    try {
      await manager.startLobbyDiscovery();
      await vi.advanceTimersByTimeAsync(entryMs);
      useAppStore.getState().registerCommands({ refreshRooms: () => manager.refreshDiscovery() });
      useAppStore.getState().enterMultiplayer();
      const view = await mount(<UnifiedMultiplayerLobby />);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(broker.clients.size).toBe(1);
      expect(broker.publishedBeforeSuback).toHaveLength(0);
      expect(broker.publishedAfterSuback.filter(({ topic }) => topic.endsWith('/query'))).toHaveLength(subackMs < entryMs ? 2 : 1);
      expect(view.querySelector('[data-lobby-empty-state="scanning"]')).toBeTruthy();
      expect(view.textContent).not.toContain('暂未发现可用公开房间');
      await act(async () => {
        const [socket] = broker.clients;
        socket.onmessage?.({ data: buildMqttPublish('simmaster/v1/lobby/rooms/' + SAMPLE_ROOM.roomId,
          JSON.stringify({ kind: 'announce', entry: SAMPLE_ROOM })) });
      });
      expect(view.textContent).toContain(SAMPLE_ROOM.roomName);
      expect(view.querySelector('[data-lobby-empty-state]')).toBeNull();
    } finally {
      unmountMounted();
      await manager.dispose();
    }
  });

  it('gives a preconnected empty lobby only one query grace, including overlapping refreshes', async () => {
    vi.useFakeTimers();
    const broker = createStrictMqttBrokerMock({ openDelayMs: 100, connackDelayMs: 100, subackDelayMs: 100 });
    const dir = new WebRtcLobbyDirectory({ mqttRelayUrls: ['wss://a.example/mqtt'], mqttWebSocketImpl: broker.WsCtor });
    try {
      await dir.start();
      await vi.advanceTimersByTimeAsync(1000);
      for (let scan = 0; scan < 2; scan++) {
        dir.queryNow();
        const done = vi.fn();
        const pending = dir.waitForInitialScan();
        void pending.then(done);
        await vi.advanceTimersByTimeAsync(799);
        expect(done).not.toHaveBeenCalled();
        dir.queryNow();
        expect(dir.waitForInitialScan()).toBe(pending);
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toHaveBeenCalledOnce();
      }
    } finally {
      await dir.stop();
    }
  });

  it('does not count an already failed menu connection as a pending broker on entry', async () => {
    vi.useFakeTimers();
    const broker = createStrictMqttBrokerMock({ openDelayMs: 1800, connackDelayMs: 100, subackDelayMs: 100 });
    const dir = new WebRtcLobbyDirectory({
      mqttRelayUrls: ['wss://a.example/mqtt', 'wss://b.example/mqtt'], mqttWebSocketImpl: broker.WsCtor,
    });
    try {
      await dir.start();
      const [first, second] = [...broker.clients];
      first.simulateServerDrop();
      dir.queryNow();
      const done = vi.fn();
      void dir.waitForInitialScan().then(done);
      await vi.advanceTimersByTimeAsync(50);
      expect(done).not.toHaveBeenCalled();
      second.simulateServerDrop();
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledOnce();
      dir.queryNow();
      void dir.waitForInitialScan().then(done);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledTimes(2);
    } finally {
      await dir.stop();
    }
  });

  it('ends an empty scan only after the last failed broker or the post-query grace/deadline', async () => {
    vi.useFakeTimers();
    for (const mode of ['fail', 'grace', 'deadline'] as const) {
      const broker = createStrictMqttBrokerMock({
        openDelayMs: 500, connackDelayMs: 100, subackDelayMs: mode === 'deadline' ? 6000 : 1000,
      });
      const dir = new WebRtcLobbyDirectory({
        mqttRelayUrls: ['wss://a.example/mqtt', 'wss://b.example/mqtt'], mqttWebSocketImpl: broker.WsCtor,
      });
      try {
        await dir.start();
        useAppStore.getState().registerCommands({ refreshRooms: () => dir.waitForInitialScan() });
        useAppStore.getState().enterMultiplayer();
        const view = await mount(<UnifiedMultiplayerLobby />);
        const sockets = [...broker.clients];
        await act(async () => {
          if (mode === 'fail') sockets[0].simulateServerDrop();
          else await vi.advanceTimersByTimeAsync(mode === 'grace' ? 2399 : 4499);
        });
        expect(view.querySelector('[data-lobby-empty-state="scanning"]')).toBeTruthy();
        await act(async () => {
          if (mode === 'fail') sockets[1].simulateServerDrop();
          else await vi.advanceTimersByTimeAsync(1);
        });
        expect(view.querySelector('[data-lobby-empty-state="empty"]')).toBeTruthy();
      } finally {
        unmountMounted();
        await dir.stop();
      }
    }
  });

  it('waits for MQTT SUBACK on delayed async WebSocket connect so cold-start query is never dropped and delivers existing rooms automatically', async () => {
    const broker = createStrictMqttBrokerMock({
      openDelayMs: 25,
      connackDelayMs: 25,
      subackDelayMs: 60,
    });
    const mqttUrl = 'wss://mock-broker.local:8084/mqtt';

    // 1. Host opens and advertises a public room BEFORE Guest enters the lobby
    const hostDir = new WebRtcLobbyDirectory({
      mqttRelayUrls: [mqttUrl],
      mqttWebSocketImpl: broker.WsCtor,
      announceIntervalMs: 60_000, // disable periodic announce so discovery MUST succeed via Guest's SUBACK query!
    });
    await hostDir.start();
    hostDir.setHostedRoom({
      ...SAMPLE_ROOM,
      roomId: 'room_mqtt_suback_01',
      roomCode: '612345',
      roomName: 'MQTT SUBACK 联机测试房',
      lastSeenMs: Date.now(),
    });

    // Wait for Host's MQTT connection + SUBACK to settle
    await new Promise((r) => setTimeout(r, 150));

    // 2. Guest enters lobby & calls startLobbyDiscovery() via UnifiedMultiplayerManager
    //    (its WS connect + CONNACK + SUBACK takes ~110ms AFTER startLobbyDiscovery() already returned!)
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guestRelays = new RelayPool(
      [{ id: 'mock-mqtt', kind: 'mqtt', url: mqttUrl, enabled: true, latencyMs: 5, status: 'online' }],
      false,
    );
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      relayPool: guestRelays,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: async () => null,
      enableBroadcastChannel: false,
      mqttWebSocketImpl: broker.WsCtor,
      hostMigrationConfig: { enableTimers: false },
    });
    bindMultiplayerStoreSync(guestMgr);

    await guestMgr.startLobbyDiscovery();
    // Simulate an additional queryNow() while WS is still connecting/pre-SUBACK: must NOT send premature query!
    await guestMgr.refreshDiscovery();

    expect(broker.publishedBeforeSuback).toHaveLength(0);

    // Wait for Guest's delayed WS open + CONNACK + SUBACK -> automatic query -> Host reply!
    await new Promise((r) => setTimeout(r, 200));

    expect(broker.publishedBeforeSuback).toHaveLength(0);
    expect(
      guestMgr.getSnapshot().directory.some((r) => r.roomId === 'room_mqtt_suback_01'),
    ).toBe(true);
    expect(
      useAppStore.getState().rooms.some((r) => r.roomId === 'room_mqtt_suback_01'),
    ).toBe(true);

    expect(broker.publishedAfterSuback.map((m) => m.topic)).toEqual(expect.arrayContaining([
      'simmaster/v1/lobby/query', 'simmaster/v1/lobby/rooms/room_mqtt_suback_01',
    ]));
    expect(guestMgr.getSnapshot().directory[0].protocolVersion).toBe(APP_VERSION);
    // 3. Verify dead MQTT socket auto-recovers on next discovery poll
    const guestSocket = Array.from(broker.clients)[broker.clients.size - 1];
    guestSocket?.simulateServerDrop();
    expect(guestSocket?.readyState).toBe(3);

    // Host updates room name while Guest socket was dropped
    hostDir.setHostedRoom({
      ...SAMPLE_ROOM,
      roomId: 'room_mqtt_suback_02',
      roomCode: '654321',
      roomName: '断线重连后自动发现房间',
      lastSeenMs: Date.now(),
    });

    // Wait briefly so reconnect cooldown doesn't interfere with test timing, or trigger refresh
    await new Promise((r) => setTimeout(r, 2050));
    await guestMgr.refreshDiscovery();
    await new Promise((r) => setTimeout(r, 200));

    expect(
      useAppStore.getState().rooms.some((r) => r.roomId === 'room_mqtt_suback_02'),
    ).toBe(true);

    await guestMgr.dispose();
    await hostDir.stop();
  });

  it('never issues removed LAN mDNS discovery RPCs when LocalEngineClient connects during lobby browsing', async () => {
    const receivedTypes: string[] = [];

    class FakeDesktopEngineWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data) as { id?: string; type: string };
        receivedTypes.push(msg.type);
        if (msg.type === 'engine.hello') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: msg.id,
                type: 'engine.welcome',
                payload: {
                  protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
                  engineApiVersion: 2,
                  hostMode: 'standalone' as const,
                  engineVersion: APP_VERSION,
                  enginePid: 1001,
                  osPlatform: 'windows',
                  capabilities: {
                    ...DEFAULT_WEB_CAPABILITIES,
                    localEngineConnected: true,
                  },
                  lease: {
                    activeControllerClientId: 'desktop-1',
                    activeControllerKind: 'electron',
                    activeControllerLabel: 'SimMaster Desktop',
                    isSelfActiveController: true,
                    connectedClientsCount: 1,
                    leaseEpoch: 1,
                  },
                  gpus: [],
                  render: {
                    available: false,
                    running: false,
                    shmName: '',
                    width: 0,
                    height: 0,
                    backendName: '',
                    activeGpu: '',
                  },
                  sensors: {
                    enabled: false,
                    usbipPort: 3240,
                    usbipListening: false,
                    cameraMode: 'uvc-mjpeg',
                    cameraWidth: 1280,
                    cameraHeight: 720,
                    cameraFps: 60,
                    cameraSource: 'threejs-stream',
                    cameraBandwidthMbps: 0,
                    cdcSerialAttached: false,
                    mid360UdpEnabled: false,
                    mid360TargetHost: '127.0.0.1',
                    mid360TargetPort: 56301,
                    mid360PointsPerSec: 0,
                    selectedWslDistro: '',
                    availableWslDistros: [],
                    lastError: null,
                  },
                  mcuBoards: [],
                } satisfies EngineWelcomePayload,
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const engine = new LocalEngineClient({
      clientKind: 'electron',
      WebSocketImpl: FakeDesktopEngineWs,
    });
    const mgr = new UnifiedMultiplayerManager({
      identityService: new IdentityService({ storage: new MemoryStorage() }),
      relayPool: new RelayPool([], false),
      localEngineClient: engine,
      webrtcStrategyLoader: async () => null,
      enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false },
    });
    bindMultiplayerStoreSync(mgr);

    await mgr.startLobbyDiscovery();
    await engine.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 40));

    expect(receivedTypes).toContain('engine.hello');
    expect(receivedTypes).not.toContain('lan.discover');
    expect(receivedTypes).not.toContain('lan.hostRoom');

    await mgr.dispose();
    engine.disconnect();
  });
});
