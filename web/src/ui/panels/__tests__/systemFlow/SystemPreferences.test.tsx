// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { click, mount, pressEscape, setInputValue, unmount } from './panelHarness';
import { assetDirectory } from './scenarioData';
import { assetManager } from '@/assets';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { buildAssetDirTree } from '@/ui/panels/AssetCacheInspector';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SettingsOverlay } from '@/ui/panels/SettingsOverlay';
import { App } from '@/App';

async function openGeneralSettings() {
  const exportLogsSpy = vi.fn().mockResolvedValue(undefined);
  const syncLogPolicySpy = vi.fn();
  const clearLoggerSpy = vi.spyOn(offlineLogger, 'clear').mockResolvedValue(undefined);
  vi.spyOn(offlineLogger, 'getStats').mockResolvedValue({
    totalRecords: 0,
    estimatedBytes: 0,
    maxBytes: 10 * 1024 * 1024,
    retentionDays: 7,
    currentLevel: 'Info',
    oldestTimestampMs: null,
    newestTimestampMs: null,
  });
  vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockResolvedValue(assetDirectory());
  useAppStore.getState().registerCommands({
    exportDiagnosticLogsZip: exportLogsSpy,
    syncLogPolicy: syncLogPolicySpy,
  });
  useAppStore.getState().setLogStats({
    totalRecords: 128,
    estimatedBytes: 42_000,
    maxBytes: 10 * 1024 * 1024,
    retentionDays: 7,
    currentLevel: 'Info',
    oldestTimestampMs: null,
    newestTimestampMs: null,
  });
  useAppStore.getState().setAssetCacheSummary({
    totalCachedBytes: 3_800_000,
    totalCachedFiles: 4,
    bundles: [],
  });
  const container = await mount(<SettingsOverlay isOpen />);
  return { container, exportLogsSpy, syncLogPolicySpy, clearLoggerSpy };
}

async function commitInput(input: HTMLInputElement, value: string, method: 'enter' | 'blur') {
  act(() => input.focus());
  await setInputValue(input, value);
  await act(async () => {
    if (method === 'enter') {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    } else {
      input.blur();
    }
  });
  expect(document.activeElement).not.toBe(input);
}

describe('General settings and cached assets', () => {
  it('shows the general settings and confirms cache cleanup without clearing identity', async () => {
    const { container } = await openGeneralSettings();
    const page = container.querySelector('[data-system-preferences-page]');
    expect(page).not.toBeNull();
    const text = page!.textContent ?? '';

    const tabBar = page!.querySelector('[data-system-prefs-tabs]');
    expect(tabBar).not.toBeNull();
    const generalTab = page!.querySelector('[data-system-tab="general"]');
    const identityTab = page!.querySelector('[data-system-tab="identity"]');
    const networkTab = page!.querySelector('[data-system-tab="network"]');
    expect(generalTab?.textContent).toContain('常规与缓存');
    expect(identityTab?.textContent).toContain('选手身份');
    expect(networkTab?.textContent).toContain('工具与网络');
    expect(generalTab?.getAttribute('aria-selected')).toBe('true');

    expect(text).toContain('界面语言');
    expect(text).toContain('跟随系统');
    expect(text).toContain('简体中文');
    expect(text).toContain('English');
    expect(text).toContain('资源缓存');
    expect(text).toContain('运行日志');
    expect(text).toContain('日志级别');
    expect(text).toContain('保留周期');
    expect(text).toContain('天');
    expect(text).toContain('大小上限');
    expect(text).toContain('MB');
    expect(text).toContain('Error');
    expect(text).toContain('Warn');
    expect(text).toContain('Info');
    expect(text).toContain('Debug');
    expect(text).toContain('已占 41.0 KB / 10 MB');
    expect(text).toContain('导出诊断包 (ZIP)');
    expect(text).toContain('清空日志');

    expect(text).not.toContain('离线资产');
    expect(text).not.toContain('离线日志');
    expect(text).not.toContain('本地日志条数');
    expect(text).not.toContain('清空资产');
    expect(text).not.toContain('清空全部网页缓存');
    expect(text).not.toContain('资产源地址');
    expect(text).not.toContain('资产清单');
    expect(text).not.toContain('本地存储引擎');
    expect(text).not.toContain('键位绑定');
    expect(text).not.toContain('触控布局编辑器');
    expect(text).not.toContain('音效与裁判提示音');
    expect(text).not.toContain('战车板材');

    const clearCacheButtons = container.querySelectorAll('[data-clear-all-web-caches-btn]');
    expect(clearCacheButtons.length).toBe(1);
    expect(container.querySelector('[data-cache-clear-confirm]')).toBeNull();
    await click(clearCacheButtons[0]);
    const confirmBar = container.querySelector('[data-cache-clear-confirm]');
    expect(confirmBar).not.toBeNull();
    expect(confirmBar!.textContent).toContain('不会清除选手身份与 UID');
    await click(container.querySelector('[data-cancel-clear-cache-btn]'));
    expect(container.querySelector('[data-cache-clear-confirm]')).toBeNull();
  });

  it('commits retention and size by Enter or blur and reverts invalid input', async () => {
    const { container, syncLogPolicySpy } = await openGeneralSettings();
    const setRetentionDaysSpy = vi.spyOn(offlineLogger, 'setRetentionDays').mockResolvedValue(0);
    const setMaxBytesSpy = vi.spyOn(offlineLogger, 'setMaxBytes').mockResolvedValue(0);
    const retentionInput = container.querySelector<HTMLInputElement>('[data-log-retention-input]');
    const sizeLimitInput = container.querySelector<HTMLInputElement>('[data-log-size-limit-input]');
    expect(retentionInput).not.toBeNull();
    expect(sizeLimitInput).not.toBeNull();
    expect(retentionInput!.value).toBe('7');
    expect(sizeLimitInput!.value).toBe('10');
    await commitInput(retentionInput!, '30', 'enter');
    expect(setRetentionDaysSpy).toHaveBeenCalledWith(30);
    expect(setRetentionDaysSpy).toHaveBeenCalledTimes(1);
    expect(syncLogPolicySpy).toHaveBeenCalledWith({ retentionDays: 30 });
    await commitInput(retentionInput!, '999', 'blur');
    expect(setRetentionDaysSpy).toHaveBeenCalledWith(365);
    expect(retentionInput!.value).toBe('365');
    const callsBeforeInvalid = setRetentionDaysSpy.mock.calls.length;
    await commitInput(retentionInput!, '', 'blur');
    expect(setRetentionDaysSpy).toHaveBeenCalledTimes(callsBeforeInvalid);
    expect(retentionInput!.value).toBe('365');
    await commitInput(sizeLimitInput!, '64', 'blur');
    expect(setMaxBytesSpy).toHaveBeenCalledWith(64 * 1024 * 1024);
    expect(syncLogPolicySpy).toHaveBeenCalledWith({ maxBytes: 64 * 1024 * 1024 });
    await commitInput(sizeLimitInput!, '2048', 'enter');
    expect(setMaxBytesSpy).toHaveBeenCalledWith(1024 * 1024 * 1024);
    expect(setMaxBytesSpy).toHaveBeenCalledTimes(2);
    expect(sizeLimitInput!.value).toBe('1024');
  });

  it('exports logs and refreshes storage usage after clearing them', async () => {
    const { container, exportLogsSpy, clearLoggerSpy } = await openGeneralSettings();
    const actions = container.querySelector('[data-log-actions]');
    expect(actions?.classList.contains('justify-end')).toBe(true);
    expect(actions?.querySelector('[data-export-logs-btn]')).not.toBeNull();
    expect(actions?.querySelector('[data-clear-logs-btn]')).not.toBeNull();
    await click(container.querySelector('[data-export-logs-btn]'));
    expect(exportLogsSpy).toHaveBeenCalledTimes(1);
    await click(container.querySelector('[data-clear-logs-btn]'));
    expect(clearLoggerSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-log-storage-usage]')?.textContent).toContain('0 B');
  });

  it('expands nested asset folders with the correct depth, indentation and hash prefix', async () => {
    const { container } = await openGeneralSettings();
    const arenasFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/"]');
    expect(arenasFolder).not.toBeNull();
    expect(arenasFolder!.getAttribute('data-depth')).toBe('0');
    expect(container.querySelector('[data-asset-folder="arenas/rmuc2027_7v7/"]')).toBeNull();

    await click(arenasFolder);
    const rmucFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/rmuc2027_7v7/"]');
    const rmulFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/rmul2027_3v3/"]');
    expect(rmucFolder).not.toBeNull();
    expect(rmulFolder).not.toBeNull();
    expect(rmucFolder!.getAttribute('data-depth')).toBe('1');
    expect(rmucFolder!.style.paddingLeft).toBe('22px');

    await click(rmucFolder);
    const propsFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/rmuc2027_7v7/props/"]');
    const fieldFile = container.querySelector<HTMLElement>('[data-asset-file="arenas/rmuc2027_7v7/field.glb"]');
    expect(propsFolder).not.toBeNull();
    expect(propsFolder!.getAttribute('data-depth')).toBe('2');
    expect(propsFolder!.style.paddingLeft).toBe('36px');
    expect(fieldFile).not.toBeNull();
    expect(fieldFile!.getAttribute('data-depth')).toBe('2');

    await click(propsFolder);
    const baseFile = container.querySelector<HTMLElement>('[data-asset-file="arenas/rmuc2027_7v7/props/base.glb"]');
    const energyFile = container.querySelector<HTMLElement>('[data-asset-file="arenas/rmuc2027_7v7/props/energy.glb"]');
    expect(baseFile).not.toBeNull();
    expect(energyFile).not.toBeNull();
    expect(baseFile!.getAttribute('data-depth')).toBe('3');
    expect(baseFile!.style.paddingLeft).toBe('52px');
    expect(baseFile!.textContent).toContain('base.glb');
    expect(baseFile!.textContent).toContain('eeee5555');
  });

  it('rolls cached and total file counts up the asset tree', () => {
    const built = buildAssetDirTree([
      { path: 'arenas/rmuc2027_7v7/props/base.glb', sizeBytes: 100, sha256: '12345678', compression: 'br', cached: true, fullUrl: '/a' },
      { path: 'arenas/rmuc2027_7v7/props/energy.glb', sizeBytes: 200, sha256: '87654321', compression: 'none', cached: false, fullUrl: '/b' },
    ]);
    expect(built.subfolders[0].name).toBe('arenas/');
    expect(built.subfolders[0].cachedFiles).toBe(1);
    expect(built.subfolders[0].totalFiles).toBe(2);
    expect(built.subfolders[0].subfolders[0].subfolders[0].name).toBe('props/');
  });
});

describe('Preference workflows', () => {
  it('edits identity and MQTT servers and keeps system settings out of the arena exit dialog', async () => {
    const samplePem = [
      '# SimMaster Identity Backup',
      '# DisplayName: PemPilot',
      '# UID: 4829-1034-7261',
      '-----BEGIN PRIVATE KEY-----',
      'MC4CAQAwBQYDK2VwBCIEIK9n3mG0Q7w0j8cB4j8m2nV0x5f6p7r8s9t0u1v2w3x4',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = {
        version: 1 as const,
        algorithm: 'Ed25519' as const,
        publicPlayerId: '4829-1034-7261',
        displayName: name,
        publicKeyB64: 'pub-test',
        privateKeyB64: 'priv-test',
        identityCode: samplePem,
        createdAtIso: '2026-12-26T00:00:00.000Z',
      };
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    const renameIdentitySpy = vi.fn(async (name: string) => {
      const cur = useAppStore.getState().identity;
      if (cur) useAppStore.getState().setIdentity({ ...cur, displayName: name });
    });
    const saveRelaysSpy = vi.fn();

    useAppStore.getState().registerCommands({
      createIdentity: createIdentitySpy,
      renameIdentity: renameIdentitySpy,
      saveRelays: saveRelaysSpy,
    });
    useAppStore.getState().patchCapabilities({
      localEngineConnected: true,
      isSecureContext: true,
    });

    const container = await mount(<SettingsOverlay isOpen />);
    await click(container.querySelector('[data-system-tab="identity"]'));
    expect(container.querySelector('[data-system-tab="identity"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-system-identity-lazy-create]')).not.toBeNull();

    await setInputValue(container.querySelector<HTMLInputElement>('[data-system-identity-create-name-input]'), 'InfantryZero');
    await click(container.querySelector('[data-system-identity-create-btn]'));
    expect(createIdentitySpy).toHaveBeenCalledWith('InfantryZero');
    expect(container.textContent).not.toContain('4829-1034-7261');
    await click(container.querySelector('[data-system-identity-nickname-input]'));
    const sysUidEl = document.querySelector<HTMLElement>('[data-member-uid-value]');
    expect(sysUidEl?.textContent).toBe('4829-1034-7261');
    expect(sysUidEl?.className).toContain('text-[#7CE6FC]');
    expect(sysUidEl?.className).not.toContain('text-[#36D97C]');
    expect(container.querySelector('[data-system-identity-copy-pem-btn]')).not.toBeNull();
    expect(container.querySelector('[data-system-identity-download-pem-btn]')).not.toBeNull();
    expect(container.querySelector('[data-system-identity-import-text]')).not.toBeNull();

    await setInputValue(container.querySelector<HTMLInputElement>('[data-system-identity-nickname-input]'), 'CaptainHero');
    await click(container.querySelector('[data-system-identity-nickname-save-btn]'));
    expect(renameIdentitySpy).toHaveBeenCalledWith('CaptainHero');
    expect(useAppStore.getState().identity?.displayName).toBe('CaptainHero');

    // Signaling and ICE discovery use independent server lists.
    await click(container.querySelector('[data-system-tab="network"]'));
    expect(container.querySelector('[data-system-tab="network"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-system-relays-section]')).not.toBeNull();
    expect(container.querySelector('[data-engine-lan]')).toBeNull();
    expect(container.querySelector('[data-test-all-relays-btn]')).not.toBeNull();
    expect(container.querySelector('[data-system-turn-section]')).toBeNull();
    expect(container.querySelector('[data-system-lan-share-section]')).toBeNull();
    expect(container.querySelector('[data-system-network-status-section]')).toBeNull();
    const networkText = container.querySelector('[data-system-tab-panel="network"]')?.textContent ?? '';
    expect(networkText).toContain('信令服务器');
    expect(networkText).toContain('MQTT');
    expect(networkText).toContain('STUN 服务器');
    expect(container.querySelector('[data-test-all-stun-btn]')).not.toBeNull();
    expect(container.querySelectorAll('[data-stun-row]').length).toBeGreaterThan(2);
    expect(networkText).not.toContain('TURN');
    expect(networkText).not.toContain('局域网网页共享');
    expect(networkText).not.toContain('中继服务器列表');
    expect(networkText).not.toContain('本机联机网络状态');
    expect(networkText).not.toContain('已启用中继');
    expect(networkText).not.toContain('公网直连与穿透');
    expect(networkText).not.toContain('6 位房间号直连');

    // The private broker must remain usable when all public brokers are disabled.
    for (const toggle of container.querySelectorAll('[data-relay-row] input:checked')) await click(toggle);
    await setInputValue(container.querySelector<HTMLInputElement>('[data-relay-url-input]'), 'ws://192.168.1.10:8083/mqtt');
    await click(container.querySelector('[data-add-relay-btn]'));
    expect(useAppStore.getState().relays).toContainEqual(expect.objectContaining({
      kind: 'mqtt', url: 'ws://192.168.1.10:8083/mqtt', enabled: true,
    }));
    await click(container.querySelector('[data-save-relays-btn]'));
    expect(saveRelaysSpy).toHaveBeenLastCalledWith(useAppStore.getState().relays);
    expect(useAppStore.getState().relays.filter(r => r.enabled).map(r => r.url)).toEqual(['ws://192.168.1.10:8083/mqtt']);

    // Arena Escape opens the exit dialog after leaving system preferences.
    await unmount();

    useAppStore.getState().setScreen('arena');
    useAppStore.getState().closeOverlay('settings');
    const arenaApp = await mount(<App />);
    await pressEscape();
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(arenaApp.querySelector('[data-arena-esc-modal]')).not.toBeNull();
    expect(arenaApp.querySelector('[data-system-preferences-page]')).toBeNull();
    expect(arenaApp.querySelector('[data-system-prefs-tabs]')).toBeNull();
  });

  it('clears desktop and browser caches from settings and the menu while preserving identity', async () => {
    const clearCacheIpc = vi.fn().mockResolvedValue({
      ok: true,
      clearedBytes: 8 * 1024 * 1024,
      deletedFiles: 12,
      shaderCacheCleared: true,
      shaderCachePath: 'C:/Users/Test/AppData/Roaming/SimMaster/cache/shaders',
      physicsCacheCleared: true,
      browserCacheCleared: true,
      renderStopped: true,
      lockedFilesCount: 0,
      restartRequired: false,
    });
    const clearAssetCacheSpy = vi.fn().mockResolvedValue(undefined);
    const getCacheSummarySpy = vi.spyOn(assetManager, 'getCacheSummary').mockResolvedValue({
      totalCachedBytes: 0,
      totalCachedFiles: 0,
      bundles: [],
    });
    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockResolvedValue({
      origin: 'file://',
      manifestUrl: './assets/manifest.json',
      appVersion: '0.14.0',
      generatedAtIso: '2026-12-26T00:00:00.000Z',
      storageBackend: 'indexeddb',
      folders: [],
    });

    const identityPayload = JSON.stringify({
      version: 1,
      algorithm: 'Ed25519',
      publicPlayerId: '9988-7766-5544',
      displayName: 'DesktopPilot',
      publicKeyB64: 'pub',
      privateKeyB64: 'priv',
      identityCode: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
      createdAtIso: '2026-12-26T00:00:00.000Z',
    });
    window.localStorage.setItem('simmaster.identity', identityPayload);
    window.localStorage.setItem('simmaster.prefs.v1', '{"temp":1}');
    vi.stubGlobal('simmasterDesktop', {
      isElectron: true,
      platform: 'win32',
      clearCache: clearCacheIpc,
    });

    try {
      useAppStore.getState().patchCapabilities({
        isElectronShell: true,
        localEngineConnected: true,
        canUseNativeRender: true,
      });
      useAppStore.getState().setRenderStatus({
        available: true,
        running: true,
        shmName: 'sm-live-rt',
        width: 1280,
        height: 720,
        backendName: 'Render · D3D12',
        activeGpu: 'RTX 4090',
      });
      useAppStore.getState().registerCommands({
        clearAssetCache: clearAssetCacheSpy,
      });

      const settingsContainer = await mount(<SettingsOverlay isOpen />);

      await click(settingsContainer.querySelector('[data-clear-all-web-caches-btn]'));
      const confirmBar = settingsContainer.querySelector('[data-cache-clear-confirm]');
      expect(confirmBar).not.toBeNull();
      expect(confirmBar!.textContent).toContain('光追着色器缓存');
      expect(confirmBar!.textContent).toContain('不会清除选手身份与 UID');
      await click(settingsContainer.querySelector('[data-confirm-clear-cache-btn]'));

      expect(clearAssetCacheSpy).toHaveBeenCalledTimes(1);
      expect(clearCacheIpc).toHaveBeenCalledTimes(1);
      expect(getCacheSummarySpy).toHaveBeenCalled();
      expect(window.localStorage.getItem('simmaster.identity')).toBe(identityPayload);
      expect(window.localStorage.getItem('simmaster.prefs.v1')).toBeNull();
      expect(useAppStore.getState().renderStatus.running).toBe(false);
      expect(
        useAppStore
          .getState()
          .toastNotifications.some(
            (toast) =>
              toast.kind === 'success' &&
              toast.message.includes('光追着色器缓存') &&
              toast.message.includes('8.00 MB'),
          ),
      ).toBe(true);

      // Unmounting settings cancels its pending page reload.
      await unmount();

      window.localStorage.setItem('simmaster.prefs.v1', '{"temp":2}');
      useAppStore.getState().clearToasts();

      const menuContainer = await mount(<MainMenuPanel />);
      const clearMenuBtn = Array.from(menuContainer.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('清空缓存'),
      ) ?? null;
      expect(clearMenuBtn).not.toBeNull();
      expect(clearMenuBtn!.textContent).toContain('光追着色器缓存');
      await click(clearMenuBtn);

      const menuConfirm = menuContainer.querySelector('[data-main-menu-clear-cache-confirm]');
      expect(menuConfirm).not.toBeNull();
      expect(menuConfirm!.textContent).toContain('光追着色器缓存');
      await click(menuContainer.querySelector('[data-main-menu-confirm-clear-cache-btn]'));

      expect(clearAssetCacheSpy).toHaveBeenCalledTimes(2);
      expect(clearCacheIpc).toHaveBeenCalledTimes(2);
      expect(window.localStorage.getItem('simmaster.identity')).toBe(identityPayload);
      expect(window.localStorage.getItem('simmaster.prefs.v1')).toBeNull();
      expect(
        useAppStore
          .getState()
          .toastNotifications.some(
            (toast) =>
              toast.kind === 'success' &&
              toast.message.includes('光追着色器缓存') &&
              toast.message.includes('8.00 MB'),
          ),
      ).toBe(true);
    } finally {
      await unmount();
      window.localStorage.removeItem('simmaster.identity');
      window.localStorage.removeItem('simmaster.prefs.v1');
    }
  });
});
