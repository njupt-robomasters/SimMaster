// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, preloadSettingsOverlay } from '@/App';
import type { DesktopRoomExitRequest } from '@/contracts/DesktopBridge';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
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
    ['host', '暂时无法联系房主'],
    ['link', '对战链路中断'],
    ['conflict', '检测到多个房主，对局已暂停'],
  ] as const)('blocks %s and only dismisses on authoritative recovery', async (reason, message) => {
    const retryRoomConnection = vi.fn();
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
    await click('[data-room-retry]');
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
    notify('link');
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
        roomId: 'one', roomName: 'Room', roomCode: '123456', hostName: 'Host',
        arenaId: 'lab_flat', venueId: 'none', format: 'LAB', memberCount: 2, maxMembers: 14,
        hasPassword: false, allowDirectControl: true, source: 'webrtc-public', lastSeenMs: 1,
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
