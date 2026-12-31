// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, preloadSettingsOverlay } from '@/App';
import type { DesktopRoomExitRequest } from '@/contracts/DesktopBridge';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import { bindMultiplayerStoreSync } from '@/app/runtime/RuntimeCommandRegistrar';
import { flushBus } from '@/net/__tests__/roomBus';
import { recoveryRoom } from '@/net/__tests__/roomRecoveryFixture';
import { CONNECT_TIMEOUT_MS, SIGNAL_OFFLINE_MS } from '@/net/netConstants';
import { APP_VERSION, RoomCommandKind } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';

vi.mock('@/app/SimMasterRuntime', () => ({
  simMasterRuntime: {
    bootstrap: async () => {},
    waitForBootAssetsReady: async () => {},
    subscribeLoadProgress: () => () => {},
    localEngine: { isPaired: () => false, getHttpClient: () => null },
    multiplayer: { startLobbyDiscovery: vi.fn() },
  },
}));

vi.mock('@/ui/ArenaViewport', async () => {
  const { ToastStack } = await import('../ToastStack');
  return {
    ArenaViewport: ({ roomDialogOpen }: { roomDialogOpen: boolean }) => (
      <div data-game-blocked={roomDialogOpen}>
        <ToastStack forceArenaBanner embeddedInStack />
      </div>
    ),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const query = (selector: string) => container.querySelector<HTMLElement>(selector);

async function mount() {
  await act(async () => root.render(<App />));
}

async function click(selector: string) {
  const button = query(selector);
  expect(button, selector).not.toBeNull();
  await act(async () => { button!.click(); });
}

function escape() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', cancelable: true }));
  });
}

function notify(reason: RoomConnectionNotice['reason'], blocking = true) {
  act(() => useAppStore.setState({ roomConnectionNotice: { reason, blocking } }));
}

beforeAll(async () => {
  await preloadSettingsOverlay();
});

beforeEach(() => {
  // jsdom exposes HTMLDialogElement but omits the browser's top-layer operations.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  useAppStore.getState().resetStore();
  useAppStore.setState({ language: 'zh-CN', screen: 'arena' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAppStore.getState().resetStore();
});

describe('room connection UI', () => {
  it('distinguishes a host handover from an outage without blocking play', async () => {
    await mount();
    notify('handover', false);
    expect(query('[data-under-gold-toast-host] [data-room-connection-hint]')?.textContent).toBe('房主交接中…');
    expect(query('dialog')).toBeNull();
    expect(query('[data-game-blocked=true]')).toBeNull();
    notify('signal', false);
    expect(query('[data-room-connection-hint]')?.textContent).toBe('连接波动，正在重连…');
    act(() => useAppStore.setState({ roomConnectionNotice: null }));
    expect(query('[data-room-connection-hint]')).toBeNull();
  });

  it('keeps a short disruption in the under-gold stack without blocking play or leaving stale messages', async () => {
    await mount();
    notify('host', false);
    expect(query('[data-under-gold-toast-host] [data-room-connection-hint]')?.textContent).toBe('连接波动，正在重连…');
    expect(query('[data-game-blocked=true]')).toBeNull();
    expect(query('dialog')).toBeNull();
    act(() => useAppStore.setState({ roomConnectionNotice: null }));
    expect(query('[data-room-connection-hint]')).toBeNull();
    expect(useAppStore.getState().toastNotifications).toEqual([]);
  });

  it.each(['host', 'guest'])('shows the signal warning before blocking and resumes %s without manual retry', async role => {
    const { host, guests: [guest], advance, bus, dispose } = await recoveryRoom(['pilot']);
    const manager = role === 'host' ? host : guest;
    const uid = manager.getSelfPeerId();
    bindMultiplayerStoreSync(manager);
    await mount();
    try {
      act(() => bus.setOnline(uid, false));
      const warning = SIGNAL_OFFLINE_MS / 3;
      const step = (delta: number) => act(async () => {
        const at = advance(delta);
        // Only signaling was lost. Keep the four-channel game link alive.
        host.publishAuthoritativeMatchTick({});
        guest.sendEnvelope({ roomCommand: { kind: RoomCommandKind.HEARTBEAT } });
        await flushBus();
        manager.tickSelfHealing(at);
      });
      await step(warning - 1);
      expect(query('[data-room-connection-hint]')).toBeNull();
      await step(1);
      expect(query('[data-room-connection-hint]')?.textContent).toBe('连接波动，正在重连…');
      await step(SIGNAL_OFFLINE_MS - warning - 1);
      expect(query('dialog')).toBeNull();
      await step(1);
      expect(query('[data-room-dialog="signal"] h2')?.textContent).toBe('无法连接信令服务器');
      expect(manager.isMutationFrozen()).toBe(true);
      await act(async () => {
        bus.setOnline(uid, true);
        await flushBus();
      });
      expect(query('dialog')).toBeNull();
      expect(query('[data-game-blocked=false]')).not.toBeNull();
      expect(manager.isMutationFrozen()).toBe(false);
      expect(manager.getSnapshot().hostUid).toBe(host.getSelfPeerId());
    } finally {
      await act(async () => { await dispose(); });
    }
  });

  it('blocks an unanswered direct join only at the deadline and removes it on WELCOME', async () => {
    const { host, client, code, advance, bus, dispose } = await recoveryRoom([]);
    const guest = await client('guest');
    bindMultiplayerStoreSync(guest);
    await mount();
    try {
      bus.setOnline(host.getSelfPeerId(), false);
      let join!: ReturnType<typeof guest.joinRoomByCode>;
      await act(async () => {
        join = guest.joinRoomByCode(code);
        await flushBus();
        guest.tickSelfHealing(advance(CONNECT_TIMEOUT_MS - 1));
      });
      expect(query('dialog')).toBeNull();
      act(() => guest.tickSelfHealing(advance(1)));
      expect(query('[data-room-dialog="host"] h2')?.textContent).toBe('暂时无法连接房主');
      await act(async () => {
        bus.setOnline(host.getSelfPeerId(), true);
        await flushBus();
      });
      expect(guest.getSnapshot().status).toBe('connected');
      expect((await join).hostUid).toBe(host.getSelfPeerId());
      expect(query('dialog')).toBeNull();
    } finally {
      await act(async () => { await dispose(); });
    }
  });

  it('preserves the original toast expiry when recovery moves it between layers', async () => {
    await mount();
    vi.useFakeTimers();
    act(() => { useAppStore.getState().pushToast('success', '诊断包已导出', 3600); });
    act(() => { vi.advanceTimersByTime(2500); });
    notify('signal');
    expect(query('dialog [data-toast-kind="success"]')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1100); });
    expect(query('dialog [data-toast-kind="success"]')).toBeNull();
    expect(useAppStore.getState().toastNotifications).toEqual([]);
  });

  it.each([
    ['signal', '无法连接信令服务器'],
    ['host', '暂时无法连接房主'],
  ] as const)('blocks %s and only dismisses on authoritative recovery', async (reason, message) => {
    let finish!: () => void;
    const retryRoomConnection = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    useAppStore.getState().registerCommands({ retryRoomConnection });
    await mount();
    notify('host', false);
    notify(reason);
    expect(query('[data-room-connection-hint]')).toBeNull();
    expect(query('[data-game-blocked=true]')).not.toBeNull();
    expect(query('dialog[open] h2')?.textContent).toBe(message);
    expect(query('[data-room-retry]')?.textContent).toBe('立即重试');
    expect(query('[data-room-menu]')?.textContent).toBe('返回主界面');
    await click('[data-room-retry]');
    expect(query('[data-room-retry][disabled]')).not.toBeNull();
    await click('[data-room-retry]');
    await act(async () => finish());
    expect(query('[data-room-retry][disabled]')).toBeNull();
    expect(retryRoomConnection).toHaveBeenCalledOnce();
    escape();
    expect(query('[data-arena-esc-modal]')).toBeNull();
    expect(query('dialog[open]')).not.toBeNull();
    act(() => useAppStore.setState({ roomConnectionNotice: null }));
    expect(query('dialog')).toBeNull();
    expect(query('[data-game-blocked=false]')).not.toBeNull();
  });

  it('allows explicit reclaim with no remaining room but denies retry after a kick or shutdown', async () => {
    const retryRoomConnection = vi.fn();
    const leaveToMenu = vi.fn();
    useAppStore.getState().registerCommands({ retryRoomConnection, leaveToMenu });
    await mount();
    notify('replaced');
    expect(query('h2')?.textContent).toBe('当前身份已在其他设备登录');
    expect(query('[data-room-retry]')?.textContent).toBe('重新连接');
    expect(retryRoomConnection).not.toHaveBeenCalled();
    await click('[data-room-retry]');
    expect(retryRoomConnection).toHaveBeenCalledOnce();
    for (const reason of ['kicked', 'closed'] as const) {
      notify(reason);
      expect(query('h2')?.textContent).toBe(reason === 'kicked' ? '已被房主移出房间' : '房间已关闭');
      expect(query('[data-room-retry]')).toBeNull();
      expect(container.querySelectorAll('[data-room-card] button')).toHaveLength(1);
      await click('[data-room-menu]');
    }
    expect(leaveToMenu).toHaveBeenCalledTimes(2);
    expect(retryRoomConnection).toHaveBeenCalledOnce();
  });

  it('keeps graphics, mute, settings and log export accessible above the block', async () => {
    const exportDiagnosticLogsZip = vi.fn();
    useAppStore.getState().registerCommands({ exportDiagnosticLogsZip });
    const audio = useAppStore.getState().audioConfig.enabled;
    await mount();
    notify('signal');
    await click('[data-room-dialog] [data-top-chrome-audio-btn]');
    expect(useAppStore.getState().audioConfig.enabled).toBe(!audio);
    await click('[data-room-dialog] [data-top-chrome-fps]');
    const trigger = query('dialog [data-quick-graphics-popover] [data-desktop-hover-tip]')!;
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(720, 70, 100, 26));
    act(() => { trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    expect(query('dialog > [data-desktop-hover-popover] [data-desktop-action="wakeup"]')).not.toBeNull();
    escape();
    expect(query('[data-quick-graphics-popover]')).toBeNull();
    await click('[data-room-export]');
    await click('[data-room-settings]');
    expect(query('dialog [data-system-preferences-page]')).not.toBeNull();
    await click('dialog [data-export-logs-btn]');
    expect(exportDiagnosticLogsZip).toHaveBeenCalledTimes(2);
    escape();
    expect(query('[data-system-preferences-page]')).toBeNull();
    expect(query('dialog [data-room-retry]')).not.toBeNull();
  });

  it('gives desktop close precedence over a reconnect and waits for the room leave on confirmation', async () => {
    let request!: (request: DesktopRoomExitRequest) => void;
    const replyRoomExit = vi.fn();
    vi.stubGlobal('simmasterDesktop', {
      isElectron: true,
      setRoomActive: vi.fn(),
      replyRoomExit,
      onRoomExitRequest: (handler: typeof request) => { request = handler; return vi.fn(); },
    });
    let acknowledge!: () => void;
    const leaveRoom = vi.fn(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    useAppStore.setState({
      currentRoom: {
        protocolVersion: APP_VERSION, roomName: 'Room', roomCode: '123456',
        format: 'LAB', memberCount: 2, hasPassword: false,
      },
      commands: { leaveRoom },
    });
    await mount();
    notify('signal');
    act(() => request({ id: 1, reason: 'close' }));
    expect(query('dialog h2')?.textContent).toBe('退出房间并关闭 SimMaster？');
    expect(query('[data-room-retry]')).toBeNull();
    escape();
    expect(replyRoomExit).toHaveBeenCalledWith(1, 'cancel');
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(query('[data-room-retry]')).not.toBeNull();
    act(() => request({ id: 2, reason: 'restart' }));
    expect(query('dialog h2')?.textContent).toBe('退出房间并重启 SimMaster？');
    await click('[data-room-exit-confirm]');
    expect(query('button[disabled][data-room-exit-confirm]')).not.toBeNull();
    escape();
    expect(leaveRoom).toHaveBeenCalledOnce();
    expect(replyRoomExit).toHaveBeenLastCalledWith(2, 'leaving');
    await act(async () => acknowledge());
    expect(replyRoomExit).toHaveBeenLastCalledWith(2, 'left');
  });
});
