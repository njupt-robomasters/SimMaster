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
import { createRoomBus, flushBus } from '@/net/__tests__/roomBus';
import { recoveryRoom } from '@/net/__tests__/roomRecoveryFixture';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net/LocalEngineClient';
import { APP_VERSION } from '@/net/ProtoCodec';
import { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
import { useAppStore } from '@/store';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_ROOM: RoomDirectoryEntry = {
  protocolVersion: APP_VERSION,
  roomCode: '991122',
  roomName: '自动发现公开赛场',
  format: '3V3',
  memberCount: 2,
  hasPassword: false,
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
  it('queries once on mount, scans until the request finishes and supports manual refresh', async () => {
    let finish!: () => void;
    const refreshRooms = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    useAppStore.getState().registerCommands({ refreshRooms });
    useAppStore.getState().enterMultiplayer();
    const container = await mount(<UnifiedMultiplayerLobby />);
    const empty = () => container.querySelector('[data-lobby-empty-state]');
    expect(refreshRooms).toHaveBeenCalledOnce();
    expect(empty()?.getAttribute('data-lobby-empty-state')).toBe('scanning');
    expect(empty()?.textContent).toContain('正在搜索公开房间');
    expect(empty()?.textContent).not.toContain('暂未发现可用公开房间');
    await act(async () => finish());
    expect(empty()?.getAttribute('data-lobby-empty-state')).toBe('empty');
    expect(empty()?.textContent).toContain('暂未发现可用公开房间');
    act(() => container.querySelector<HTMLButtonElement>('[data-lobby-refresh-btn]')!.click());
    expect(refreshRooms).toHaveBeenCalledTimes(2);
    expect(empty()?.getAttribute('data-lobby-empty-state')).toBe('scanning');
    act(() => useAppStore.getState().setRooms([SAMPLE_ROOM]));
    expect(empty()).toBeNull();
    expect(container.querySelector('[data-lobby-join-room="991122"]')).not.toBeNull();
    await act(async () => finish());
  });

  it('queries when runtime commands arrive late and follows directory changes without UI polling', async () => {
    useAppStore.getState().registerCommands({ refreshRooms: undefined });
    useAppStore.getState().enterMultiplayer();
    const container = await mount(<UnifiedMultiplayerLobby />);
    expect(container.querySelector('[data-lobby-empty-state="scanning"]')).not.toBeNull();
    const refreshRooms = vi.fn().mockResolvedValue(undefined);
    await act(async () => useAppStore.getState().registerCommands({ refreshRooms }));
    act(() => useAppStore.getState().setRooms([SAMPLE_ROOM]));
    expect(container.querySelector('[data-lobby-member-count]')?.textContent).toBe('2 人在线');
    act(() => useAppStore.getState().setRooms([{ ...SAMPLE_ROOM, memberCount: 19 }]));
    expect(container.querySelector('[data-lobby-member-count]')?.textContent).toBe('19 人在线');
    act(() => useAppStore.getState().setRooms([]));
    expect(container.querySelector('[data-lobby-room-row]')).toBeNull();
    expect(refreshRooms).toHaveBeenCalledOnce();
  });

  it('keeps other versions collapsed, path-only and disabled, including with a matching room code', async () => {
    const joinRoom = vi.fn();
    useAppStore.getState().registerCommands({ joinRoom, refreshRooms: vi.fn() });
    useAppStore.getState().enterMultiplayer();
    const container = await mount(<UnifiedMultiplayerLobby />);
    const other = () => container.querySelector<HTMLDetailsElement>('[data-lobby-other-versions]');
    expect(other()).toBeNull();

    const foreign = { ...SAMPLE_ROOM, protocolVersion: '9.9.9', roomCode: '654321', roomName: '不可读取的房名' };
    act(() => useAppStore.getState().setRooms([
      foreign, SAMPLE_ROOM, { ...foreign, protocolVersion: '0.1.0', roomCode: SAMPLE_ROOM.roomCode },
    ]));
    const list = container.querySelector('[data-lobby-room-list]')!;
    expect(container.querySelector('[data-lobby-room-count]')?.textContent).toBe('1');
    expect(list.querySelectorAll('[data-lobby-room-row]')).toHaveLength(1);
    expect(list.textContent).not.toContain('654321');
    expect(list.querySelector<HTMLButtonElement>('[data-lobby-join-room="991122"]')!.disabled).toBe(false);
    expect(other()!.open).toBe(false);
    const summary = other()!.querySelector('summary')!;
    expect(summary.textContent).toBe('其他版本房间（2）');
    act(() => summary.click());
    expect(other()!.open).toBe(true);
    expect(other()!.querySelector('[data-lobby-other-room="654321"]')?.textContent).toContain('#654321 · v9.9.9');
    expect(other()!.textContent).not.toContain(foreign.roomName);
    const buttons = other()!.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.disabled).toBe(true);
      act(() => button.click());
    }
    expect(joinRoom).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    act(() => useAppStore.getState().setRooms([foreign]));
    expect(list.querySelector('[data-lobby-room-row]')).toBeNull();
    expect(summary.textContent).toBe('其他版本房间（1）');
    act(() => useAppStore.getState().setRooms([SAMPLE_ROOM]));
    expect(other()).toBeNull();
  });

  it('tracks visibility, password and online count from real room management through the directory', async () => {
    const { host, guests: [player], client, dispose } = await recoveryRoom(['pilot']);
    const viewer = await client('viewer');
    bindMultiplayerStoreSync(viewer);
    useAppStore.getState().registerCommands({ refreshRooms: () => viewer.refreshDiscovery() });
    useAppStore.getState().enterMultiplayer();
    const container = await mount(<UnifiedMultiplayerLobby />);
    const row = () => container.querySelector('[data-lobby-room-row]');
    try {
      expect(row()).toBeNull();
      act(() => { host.setRoomAccess({ publicVisible: true }); });
      expect(row()?.querySelector('[data-lobby-member-count]')?.textContent).toBe('2 人在线');
      expect(row()?.querySelector('[aria-label="需要密码"]')).toBeNull();
      await act(async () => {
        host.setRoomAccess({ password: 'training' });
        await flushBus();
      });
      expect(row()?.querySelector('[aria-label="需要密码"]')).not.toBeNull();
      expect(player.getSnapshot().status).toBe('connected');
      await act(async () => {
        await player.leaveRoom();
        await flushBus();
      });
      expect(row()?.querySelector('[data-lobby-member-count]')?.textContent).toBe('1 人在线');
      act(() => { host.setRoomAccess({ allowJoin: false }); });
      expect(row()).toBeNull();
    } finally {
      unmountMounted();
      await dispose();
    }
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
                  hostMode: 'desktop-embedded' as const,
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
                    width: 0,
                    height: 0,
                  },
                  sensors: {
                    enabled: false,
                    usbipPort: 3240,
                    usbipListening: false,
                    cameraMode: 'uvc-mjpeg',
                    cameraWidth: 1280,
                    cameraHeight: 720,
                    cameraFps: 60,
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
      network: createRoomBus(),
      localEngineClient: engine,
    });
    try {
      bindMultiplayerStoreSync(mgr);
      await mgr.startLobbyDiscovery();
      await engine.connectToPort(18740);
      await mgr.refreshDiscovery();
      expect(receivedTypes).toContain('engine.hello');
      expect(receivedTypes).not.toContain('lan.discover');
      expect(receivedTypes).not.toContain('lan.hostRoom');
    } finally {
      await mgr.dispose();
      engine.disconnect();
    }
  });
});
