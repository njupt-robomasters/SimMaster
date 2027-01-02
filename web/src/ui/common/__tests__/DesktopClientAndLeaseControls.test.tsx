// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { useAppStore } from '@/store';
import { ControlLeaseBanner } from '@/ui/common/ControlLeaseBanner';
import { DesktopClientActions } from '@/ui/common/DesktopClientActions';
import {
  DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE,
  DesktopClientHoverTip,
} from '@/ui/common/DesktopClientHoverTip';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import {
  DESKTOP_CLIENT_DOWNLOAD_TOAST,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';
import {
  click,
  createUiTestRoot,
  makeTestIdentity,
  mockNavigatorLanguage,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

beforeEach(() => {
  restoreLanguage = mockNavigatorLanguage('zh-CN');
  resetAppStore('zh-CN');
});

afterEach(async () => {
  await unmount();
  restoreLanguage?.();
  restoreLanguage = null;
  vi.restoreAllMocks();
  resetAppStore();
});

describe('Desktop client actions, control lease banner, identity profile, and preferences i18n', () => {
  it('invokes commands.openDesktopDownload from DesktopClientHoverTip and notifyDesktopClientDownload', async () => {
    expect(DESKTOP_CLIENT_DOWNLOAD_TOAST).not.toContain('即将上线');
    expect(DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE).not.toContain('即将上线');

    const openDownloadSpy = vi.fn();
    useAppStore.getState().registerCommands({ openDesktopDownload: openDownloadSpy });

    notifyDesktopClientDownload(useAppStore.getState().pushToast);
    expect(openDownloadSpy).toHaveBeenCalledTimes(1);

    openDownloadSpy.mockClear();
    const container = await mount(
      <DesktopClientHoverTip defaultOpen>
        <button type="button" disabled>光追渲染器</button>
      </DesktopClientHoverTip>,
    );
    const dlBtn =
      document.body.querySelector('[data-desktop-action="download"]') ??
      container.querySelector('[data-desktop-action="download"]');
    await click(dlBtn);
    expect(openDownloadSpy).toHaveBeenCalledTimes(1);
  });

  it('localizes ControlLeaseBanner client kinds and errors without emitting duplicate success toasts', async () => {
    const takeoverSpy = vi.fn().mockResolvedValue(undefined);
    useAppStore.getState().patchCapabilities({ localEngineConnected: true });
    useAppStore.getState().setLease({
      activeControllerClientId: 'client-1',
      activeControllerKind: 'electron',
      activeControllerLabel: 'Unknown',
      isSelfActiveController: false,
      connectedClientsCount: 2,
      leaseEpoch: 1,
    });
    useAppStore.getState().registerCommands({ requestControlTakeover: takeoverSpy });

    const container = await mount(<ControlLeaseBanner />);
    expect(container.textContent).toContain('桌面端');
    expect(container.textContent).toContain('其他客户端');
    expect(container.textContent).not.toContain('Electron');
    expect(container.textContent).not.toContain('Unknown');

    await act(async () => {
      container.querySelector('button')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(takeoverSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toastNotifications.filter((t) => t.kind === 'success')).toHaveLength(0);

    const failingTakeover = vi.fn().mockRejectedValue(new Error('WebSocket disconnected'));
    act(() => {
      useAppStore.getState().setLease({
        activeControllerClientId: 'client-2',
        activeControllerKind: 'browser',
        activeControllerLabel: 'Chrome-2',
        isSelfActiveController: false,
        connectedClientsCount: 2,
        leaseEpoch: 2,
      });
      useAppStore.getState().registerCommands({ requestControlTakeover: failingTakeover });
    });
    await mount(<ControlLeaseBanner />);
    expect(container.textContent).toContain('网页端');
    expect(container.textContent).not.toContain('Browser');

    await act(async () => {
      container.querySelector('button')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.kind === 'error' && t.message.includes('连接已断开')),
    ).toBe(true);
  });

  it('uses objective local-key wording in IdentityModal profile tab', async () => {
    useAppStore.getState().setIdentity(makeTestIdentity({ displayName: 'PemPilot' }));
    const container = await mount(<IdentityModal isOpen defaultTab="profile" />);
    expect(container.textContent).toContain('本机私钥');
    expect(container.textContent).not.toContain('您的');
  });

  it('hides DesktopClientActions inside Electron shell, opens Releases in Web, and localizes SystemPreferencesPage in en-US', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const container = await mount(<DesktopClientActions />);
    expect(container.querySelector('[data-web-desktop-actions]')).not.toBeNull();
    expect(container.textContent).toContain('连接本地引擎');
    expect(container.textContent).toContain('下载桌面端');

    await click(container.querySelector('[data-desktop-action="download"]'));
    expect(openSpy).toHaveBeenCalledWith(DEFAULT_DESKTOP_RELEASES_URL, '_blank', 'noopener,noreferrer');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message === DESKTOP_CLIENT_DOWNLOAD_TOAST),
    ).toBe(true);

    act(() => {
      useAppStore.getState().patchCapabilities({ isElectronShell: true });
    });
    await mount(<DesktopClientActions />);
    expect(container.querySelector('[data-web-desktop-actions]')).toBeNull();

    await mount(<MainMenuPanel />);
    expect(container.querySelector('[data-app-version]')).not.toBeNull();
    expect(container.querySelector('[data-app-browser]')).toBeNull();
    expect(container.querySelector('[data-app-version]')?.textContent).not.toContain('浏览器');
    expect(container.querySelector('[data-web-desktop-actions]')).toBeNull();

    act(() => {
      useAppStore.getState().patchCapabilities({ isElectronShell: false });
    });
    await mount(<SystemPreferencesPage onClose={() => {}} defaultTab="general" />, 'en-US');
    expect(container.textContent).toContain('General & Cache');
    expect(container.textContent).toContain('Runtime Logs');
    expect(container.textContent).toContain('Resource Cache');
    expect(container.textContent).toContain('Retention');
    expect(container.textContent).toContain('Size Limit');
    expect(container.textContent).toContain('Clear Cache');

    await click(container.querySelector('[data-system-tab="network"]'));
    expect(container.textContent).toContain('Signaling Servers');
    expect(container.textContent).toContain('MQTT');
    expect(container.textContent).not.toContain('TURN Relay');
    expect(container.querySelector('[data-system-lan-share-section]')).toBeNull();
    expect(container.querySelector('[data-system-network-status-section]')).toBeNull();
  });
});
