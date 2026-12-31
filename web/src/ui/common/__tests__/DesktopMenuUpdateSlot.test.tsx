// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type SupportedLanguage } from '@/i18n';
import { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { useAppStore } from '@/store';
import type { DesktopUpdateState } from '@/store/types';
import { DesktopMenuUpdateSlot } from '@/ui/common/DesktopMenuUpdateSlot';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { APP_BUILD_VERSION } from '@/version';

vi.mock('@/ui/ArenaViewport', () => ({
  ArenaViewport: () => React.createElement('div', { 'data-mock-arena-viewport': 'true' }),
}));

vi.mock('@/app/SimMasterRuntime', () => ({
  simMasterRuntime: {
    subscribeLoadProgress: () => () => {},
    bootstrap: () => Promise.resolve(),
    multiplayer: { startLobbyDiscovery: () => Promise.resolve() },
    cancelActiveAssetLoad: () => {},
  },
}));

import { App } from '@/App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactElement, language: SupportedLanguage = 'zh-CN'): Promise<HTMLDivElement> {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  await act(async () => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  return hostEl;
}

async function rerender(node: React.ReactElement, language: SupportedLanguage = 'zh-CN'): Promise<void> {
  expect(root).not.toBeNull();
  await act(async () => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

const SAMPLE_UPDATE_STATE: DesktopUpdateState = {
  mode: 'desktop-release',
  status: 'update-available',
  currentVersion: '0.13.0',
  latestVersion: '0.14.0',
  tagName: 'v0.14.0',
  releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
  releaseNotes: '## Updates\n- Improved physics stability',
  assetName: 'SimMaster-Desktop-v0.14.0-windows-x64.zip',
  assetUrl: 'https://example.invalid/SimMaster-Desktop-v0.14.0-windows-x64.zip',
  assetSizeBytes: 120 * 1024 * 1024,
  sha256Url: 'https://example.invalid/SHA256SUMS.txt',
  stage: 'idle',
  dismissed: false,
};

function makeFakeEngine() {
  return {
    subscribe: vi.fn(() => () => {}),
    onStatePush: vi.fn(() => () => {}),
    onMcuHilStatus: vi.fn(() => () => {}),
    probeAndConnect: vi.fn().mockResolvedValue(null),
    isConnected: vi.fn().mockReturnValue(false),
  };
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
  useAppStore.getState().setBootDecision({
    mode: 'instant-restore',
    skipSplash: true,
    manifestHash: 'test-hash',
    targetState: {
      schemaVersion: 2,
      appVersion: APP_BUILD_VERSION,
      manifestHash: 'test-hash',
      savedAtMs: 1_700_000_000_000,
      screen: 'menu',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 3,
      hadCompletedInitialLoad: true,
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  delete (window as Window & { simmasterDesktop?: unknown }).simmasterDesktop;
  useAppStore.getState().resetStore();
});

describe('DesktopMenuUpdateSlot visibility & MainMenuPanel integration', () => {
  it('stays hidden in Web mode and renders in the exact MainMenuPanel slot in Desktop mode', async () => {
    const container = await mount(<MainMenuPanel />);
    expect(container.querySelector('[data-web-desktop-actions]')).not.toBeNull();
    expect(container.querySelector('[data-desktop-menu-update-slot]')).toBeNull();

    // Direct standalone mount also returns null in Web mode
    await rerender(<DesktopMenuUpdateSlot />);
    expect(container.querySelector('[data-desktop-menu-update-slot]')).toBeNull();

    // Switch to Desktop mode -> MainMenuPanel swaps DesktopClientActions for DesktopMenuUpdateSlot
    act(() => {
      useAppStore.getState().patchCapabilities({ isElectronShell: true });
    });
    await rerender(<MainMenuPanel />);
    expect(container.querySelector('[data-web-desktop-actions]')).toBeNull();
    const slot = container.querySelector('[data-desktop-menu-update-slot]');
    expect(slot).not.toBeNull();
    expect(slot!.textContent).toContain('检查更新');
  });

  it('remains visible with update prompt & refresh even after dismissing the top startup DesktopUpdateBanner, and re-shows banner on manual refresh', async () => {
    let onUpdateStateCb: ((state: DesktopUpdateState) => void) | null = null;
    let resolveManualCheck: ((state: DesktopUpdateState) => void) | null = null;
    const checkForUpdates = vi.fn(
      () =>
        new Promise<DesktopUpdateState>((resolve) => {
          resolveManualCheck = resolve;
        }),
    );
    const downloadAndInstallUpdate = vi.fn().mockResolvedValue({ ok: true });
    const openManualDownload = vi.fn().mockResolvedValue({ ok: true });

    const fakeShell = {
      isElectron: () => true,
      hasWebGpu: () => true,
      isSecureContext: () => true,
      getPlatformLabel: () => 'electron-win32',
      queryGpuInfo: () => Promise.resolve({ currentPreference: 'auto', appliedPreference: 'auto' }),
      subscribeDeepLinks: () => () => {},
      getBridge: () => ({
        isElectron: true,
        onUpdateState: (cb: (state: DesktopUpdateState) => void) => {
          onUpdateStateCb = cb;
          return () => {};
        },
        getUpdateState: () => Promise.resolve(null),
        checkForUpdates,
        downloadAndInstallUpdate,
        openManualDownload,
        notifyRendererReady: vi.fn(),
      }),
    };

    const bridge = new LocalEngineBridge({
      localEngine: makeFakeEngine() as never,
      shell: fakeShell as never,
    });
    bridge.bind();

    const container = await mount(<App />);

    // Background startup check finds v0.14.0 -> shows BOTH startup banner AND persistent menu slot, with ZERO toasts
    act(() => {
      onUpdateStateCb?.({ ...SAMPLE_UPDATE_STATE });
    });

    expect(useAppStore.getState().toastNotifications).toHaveLength(0);
    expect(container.querySelector('[data-desktop-update-banner]')).not.toBeNull();
    const slot = container.querySelector('[data-desktop-menu-update-slot]');
    expect(slot).not.toBeNull();
    expect(slot!.textContent).toContain('发现新版本 v0.14.0');
    expect(slot!.textContent).toContain('立即更新');
    expect(slot!.textContent).toContain('检查更新');

    // Close (×) the top startup banner
    click(container.querySelector('[data-update-action="dismiss"]'));
    expect(useAppStore.getState().desktopUpdateState?.dismissed).toBe(true);
    expect(container.querySelector('[data-desktop-update-banner]')).toBeNull();

    // Persistent MainMenuPanel slot MUST remain visible with update prompt + refresh!
    const persistentSlot = container.querySelector('[data-desktop-menu-update-slot]');
    expect(persistentSlot).not.toBeNull();
    expect(persistentSlot!.textContent).toContain('发现新版本 v0.14.0');
    expect(persistentSlot!.textContent).toContain('立即更新');
    expect(persistentSlot!.textContent).toContain('检查更新');

    // Manual refresh click -> shows spinning checking state, then re-opens startup banner when update found
    click(persistentSlot!.querySelector('[data-desktop-update-refresh]'));
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-menu-update-slot]')?.textContent).toContain('检查更新中…');
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled,
    ).toBe(true);

    await act(async () => {
      resolveManualCheck?.({ ...SAMPLE_UPDATE_STATE });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useAppStore.getState().desktopUpdateState?.dismissed).toBe(false);
    expect(container.querySelector('[data-desktop-update-banner]')).not.toBeNull();
    expect(container.querySelector('[data-desktop-menu-update-slot]')?.textContent).toContain(
      '发现新版本 v0.14.0 · 立即更新',
    );

    bridge.dispose();
  });
});

describe('DesktopMenuUpdateSlot state matrix & command actions', () => {
  it('renders checking, up-to-date, offline, update-available, busy progress stages, readonly-fallback, and error states cleanly (zh-CN & en-US)', async () => {
    const checkSpy = vi.fn();
    const installSpy = vi.fn();
    const manualSpy = vi.fn();

    useAppStore.getState().patchCapabilities({ isElectronShell: true });
    useAppStore.getState().registerCommands({
      checkDesktopUpdates: checkSpy,
      downloadAndInstallDesktopUpdate: installSpy,
      openDesktopManualDownload: manualSpy,
    });

    const container = await mount(<DesktopMenuUpdateSlot />);

    // 1. null / idle
    expect(container.textContent).toContain('检查更新');
    click(container.querySelector('[data-desktop-update-refresh]'));
    expect(checkSpy).toHaveBeenCalledTimes(1);

    // 2. checking
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        mode: 'desktop-release',
        status: 'checking',
        currentVersion: '0.13.0',
        stage: 'idle',
      });
    });
    expect(container.textContent).toContain('检查更新中…');
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(true);
    expect(container.querySelector('.animate-spin')).not.toBeNull();

    // 3. up-to-date (zh-CN + en-US)
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        mode: 'desktop-release',
        status: 'up-to-date',
        currentVersion: '0.14.0',
        latestVersion: '0.14.0',
        stage: 'idle',
      });
    });
    expect(container.querySelector('[data-desktop-update-badge="up-to-date"]')?.textContent).toContain('已是最新版本');
    expect(container.textContent).toContain('检查更新');
    click(container.querySelector('[data-desktop-update-refresh]'));
    expect(checkSpy).toHaveBeenCalledTimes(2);

    await rerender(<DesktopMenuUpdateSlot />, 'en-US');
    expect(container.textContent).toContain('Up to date');
    expect(container.textContent).toContain('Check Updates');
    await rerender(<DesktopMenuUpdateSlot />, 'zh-CN');

    for (const [status, label] of [
      ['no-stable-release', '暂无正式版本'],
      ['rate-limited', '请求受限'],
      ['missing-platform', '暂无此平台安装包'],
    ] as const) {
      act(() => useAppStore.getState().setDesktopUpdateState({
        mode: 'desktop-release', status, currentVersion: '0.13.0', stage: 'idle',
      }));
      expect(container.textContent).toContain(label);
    }

    // 4. offline
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        mode: 'desktop-release',
        status: 'offline',
        currentVersion: '0.13.0',
        stage: 'idle',
      });
    });
    expect(container.textContent).toContain('网络连接异常');
    click(container.querySelector('[data-desktop-update-refresh]'));
    expect(checkSpy).toHaveBeenCalledTimes(3);

    // 5. update-available (with assetUrl -> auto-update + manual download icon + refresh)
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        dismissed: true,
      });
    });
    expect(container.textContent).toContain('发现新版本 v0.14.0 · 立即更新');
    expect(container.textContent).toContain('检查更新');
    click(container.querySelector('[data-desktop-update-action="auto-update"]'));
    expect(installSpy).toHaveBeenCalledTimes(1);
    click(container.querySelector('[data-desktop-update-action="manual-download"]'));
    expect(manualSpy).toHaveBeenCalledWith(SAMPLE_UPDATE_STATE.releaseUrl);
    click(container.querySelector('[data-desktop-update-refresh]'));
    expect(checkSpy).toHaveBeenCalledTimes(4);

    // 6. update-available WITHOUT assetUrl -> falls back to manual download on primary button
    manualSpy.mockClear();
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        assetUrl: null,
        assetName: null,
      });
    });
    expect(container.textContent).toContain('发现新版本 v0.14.0 · 下载更新');
    expect(container.querySelector('[data-desktop-update-action="auto-update"]')).toBeNull();
    click(container.querySelector('[data-desktop-update-action="manual-download"]'));
    expect(manualSpy).toHaveBeenCalledWith(SAMPLE_UPDATE_STATE.releaseUrl);

    // 7. downloading (with live percent) -> spinner + disabled refresh
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        stage: 'downloading',
        percent: 42,
      });
    });
    expect(container.textContent).toContain('下载更新 42%…');
    expect(container.querySelector('.animate-spin')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(true);

    // 8. verifying
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        stage: 'verifying',
      });
    });
    expect(container.textContent).toContain('校验中…');
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(true);

    // 9. extracting
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        stage: 'extracting',
      });
    });
    expect(container.textContent).toContain('解压中…');
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(true);

    // 10. restarting
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        stage: 'restarting',
      });
    });
    expect(container.textContent).toContain('正在重启更新…');
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(true);

    // 11. readonly-fallback -> amber manual download + enabled refresh
    manualSpy.mockClear();
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        stage: 'readonly-fallback',
      });
    });
    expect(container.textContent).toContain('手动下载 v0.14.0');
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(false);
    click(container.querySelector('[data-desktop-update-action="manual-download"]'));
    expect(manualSpy).toHaveBeenCalledWith(SAMPLE_UPDATE_STATE.releaseUrl);

    // 12. error -> red retry action + enabled refresh
    installSpy.mockClear();
    act(() => {
      useAppStore.getState().setDesktopUpdateState({
        ...SAMPLE_UPDATE_STATE,
        stage: 'error',
        errorMessage: 'SHA-256 verification failed',
      });
    });
    expect(container.textContent).toContain('重试更新 v0.14.0');
    expect(container.querySelector<HTMLButtonElement>('[data-desktop-update-refresh]')?.disabled).toBe(false);
    click(container.querySelector('[data-desktop-update-action="auto-update"]'));
    expect(installSpy).toHaveBeenCalledTimes(1);

    // Bilingual en-US check for error / update-available
    await rerender(<DesktopMenuUpdateSlot />, 'en-US');
    expect(container.textContent).toContain('Retry Update v0.14.0');
  });

  it('shows manual refresh toast only on manual checkDesktopUpdates (never on background startup check) and wires commands via RuntimeCommandRegistrar', async () => {
    const updateListener: { cb: ((state: DesktopUpdateState) => void) | null } = { cb: null };
    const checkForUpdates = vi
      .fn<() => Promise<DesktopUpdateState>>()
      .mockResolvedValueOnce({
        mode: 'desktop-release',
        status: 'up-to-date',
        currentVersion: '0.14.0',
        latestVersion: '0.14.0',
        stage: 'idle',
      })
      .mockResolvedValueOnce({
        mode: 'desktop-release',
        status: 'offline',
        currentVersion: '0.14.0',
        stage: 'idle',
      })
      .mockResolvedValueOnce({
        mode: 'desktop-release',
        status: 'up-to-date',
        currentVersion: '0.14.0',
        latestVersion: '0.14.0',
        stage: 'idle',
      });

    const fakeShell = {
      isElectron: () => true,
      hasWebGpu: () => true,
      isSecureContext: () => true,
      getPlatformLabel: () => 'electron-win32',
      queryGpuInfo: () => Promise.resolve({ currentPreference: 'auto', appliedPreference: 'auto' }),
      subscribeDeepLinks: () => () => {},
      getBridge: () => ({
        isElectron: true,
        onUpdateState: (cb: (state: DesktopUpdateState) => void) => {
          updateListener.cb = cb;
          return () => {};
        },
        getUpdateState: () => Promise.resolve(null),
        checkForUpdates,
        downloadAndInstallUpdate: vi.fn().mockResolvedValue({ ok: true }),
        openManualDownload: vi.fn().mockResolvedValue({ ok: true }),
        notifyRendererReady: vi.fn(),
      }),
    };

    const bridge = new LocalEngineBridge({
      localEngine: makeFakeEngine() as never,
      shell: fakeShell as never,
    });
    bridge.bind();

    // Background startup up-to-date & offline pushes MUST NOT spam toasts
    updateListener.cb?.({
      mode: 'desktop-release',
      status: 'up-to-date',
      currentVersion: '0.14.0',
      latestVersion: '0.14.0',
      stage: 'idle',
    });
    updateListener.cb?.({
      mode: 'desktop-release',
      status: 'offline',
      currentVersion: '0.14.0',
      stage: 'idle',
    });
    expect(useAppStore.getState().toastNotifications).toHaveLength(0);

    // Manual refresh returning up-to-date -> concise info toast
    await useAppStore.getState().commands.checkDesktopUpdates?.();
    expect(useAppStore.getState().desktopUpdateState?.status).toBe('up-to-date');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message === '当前已是最新版本'),
    ).toBe(true);

    // Manual refresh returning offline -> concise warning toast
    await useAppStore.getState().commands.checkDesktopUpdates?.();
    expect(useAppStore.getState().desktopUpdateState?.status).toBe('offline');
    expect(
      useAppStore
        .getState()
        .toastNotifications.some((t) => t.message === '暂时无法连接更新服务器'),
    ).toBe(true);

    // A successful retry must clear the old error, including when a shell
    // event arrives before the manual check resolves. Keep unrelated notices.
    const other = useAppStore.getState().pushToast('info', 'Other', 0, 'other');
    updateListener.cb?.({ ...SAMPLE_UPDATE_STATE });
    expect(useAppStore.getState().toastNotifications.map(t => t.id)).toEqual([other]);

    // Bilingual en-US manual refresh toast
    useAppStore.getState().setLanguage('en-US');
    await useAppStore.getState().commands.checkDesktopUpdates?.();
    expect(
      useAppStore
        .getState()
        .toastNotifications.some((t) => t.message === 'You are on the latest version'),
    ).toBe(true);

    checkForUpdates.mockResolvedValueOnce({ ...SAMPLE_UPDATE_STATE });
    const retry = useAppStore.getState().commands.checkDesktopUpdates?.();
    expect(useAppStore.getState().toastNotifications.map(t => t.id)).toEqual([other]);
    await retry;
    expect(useAppStore.getState().toastNotifications.map(t => t.id)).toEqual([other]);

    // Verify RuntimeCommandRegistrar also registers desktop update commands cleanly
    useAppStore.getState().clearCommands();
    const checkBridgeSpy = vi.spyOn(bridge, 'checkDesktopUpdates').mockResolvedValue(undefined);
    const installBridgeSpy = vi
      .spyOn(bridge, 'downloadAndInstallDesktopUpdate')
      .mockResolvedValue(undefined);
    const manualBridgeSpy = vi.spyOn(bridge, 'openManualDownload').mockImplementation(() => {});

    registerRuntimeCommands({
      session: {} as never,
      assets: {} as never,
      multiplayer: {} as never,
      turnResolver: {} as never,
      engineBridge: bridge,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    await useAppStore.getState().commands.checkDesktopUpdates?.();
    await useAppStore.getState().commands.downloadAndInstallDesktopUpdate?.();
    useAppStore.getState().commands.openDesktopManualDownload?.('https://example.invalid/rel');
    expect(checkBridgeSpy).toHaveBeenCalledTimes(1);
    expect(installBridgeSpy).toHaveBeenCalledTimes(1);
    expect(manualBridgeSpy).toHaveBeenCalledWith('https://example.invalid/rel');

    bridge.dispose();
  });
});
