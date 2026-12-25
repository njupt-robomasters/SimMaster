// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { assetManager } from '@/assets';
import { audioManager } from '@/audio';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { buildAssetDirTree } from '@/ui/panels/AssetCacheInspector';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SettingsOverlay } from '@/ui/panels/SettingsOverlay';
import { APP_BUILD_DATE, APP_BUILD_VERSION, formatCompactBrowserVersion } from '@/version';

vi.mock('@/ui/ArenaViewport', () => ({
  ArenaViewport: () => React.createElement('div', { 'data-mock-arena-viewport': 'true' }),
}));

vi.mock('@/app/SimMasterRuntime', () => ({
  simMasterRuntime: {
    subscribeLoadProgress: () => () => {},
    bootstrap: () => Promise.resolve(),
    cancelActiveAssetLoad: () => {},
  },
}));

import { App } from '@/App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
  });
  return hostEl;
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function pressEscape(): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
    );
  });
}

function setRangeValue(input: HTMLInputElement, value: number): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    nativeSetter?.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const SAMPLE_ROOM: RoomDirectoryEntry = {
  roomId: 'room-esc-1',
  roomCode: '123456',
  roomName: '测试对抗房间',
  hostName: 'HostCaptain',
  arenaId: 'rmuc2027_7v7',
  venueId: 'default_studio',
  format: '7V7',
  memberCount: 2,
  maxMembers: 14,
  hasPassword: false,
  allowDirectControl: true,
  source: 'webrtc-public',
  lastSeenMs: 1_700_000_000_000,
};

const SAMPLE_MEMBERS: RoomMemberView[] = [
  {
    peerId: 'peer-host',
    publicPlayerId: '1111-2222-3333',
    displayName: 'HostCaptain',
    role: 0,
    robotId: 3,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: true,
    isActingHost: true,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'local-host',
    rttMs: 0,
    hasLocalEngine: true,
  },
  {
    peerId: 'peer-guest',
    publicPlayerId: '4444-5555-6666',
    displayName: 'GuestPilot',
    role: 0,
    robotId: 103,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: false,
    isActingHost: false,
    isAdmin: false,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'ipv6-direct',
    rttMs: 18,
    hasLocalEngine: false,
  },
];

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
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
  useAppStore.getState().resetStore();
});

describe('Top-right QuickAudioPopover & GlobalTopChromeView', () => {
  it('opens audio dropdown with global mute toggle, SFX/BGM TacticalNumberSliders, test buttons, and closes cleanly', () => {
    const playSfxSpy = vi.spyOn(audioManager, 'playSfx').mockImplementation(() => {});
    const container = mount(
      React.createElement(GlobalTopChromeView, { showRobotPill: false, inline: true }),
    );

    const audioBtn = container.querySelector('[data-top-chrome-audio-btn]');
    expect(audioBtn?.textContent).toContain('音频');
    expect(container.querySelector('[data-quick-audio-popover]')).toBeNull();

    // Open audio popover
    click(audioBtn);
    const popover = container.querySelector('[data-quick-audio-popover]');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain('全局静音');
    expect(popover!.textContent).toContain('音效音量 (SFX)');
    expect(popover!.textContent).toContain('背景音乐 (BGM)');
    expect(popover!.querySelectorAll('[data-tactical-number-slider]').length).toBe(2);

    // Adjust SFX & BGM sliders (0..100%)
    const sfxSlider = popover!.querySelector<HTMLInputElement>('input[type="range"][aria-label="音效音量 (SFX)"]');
    const bgmSlider = popover!.querySelector<HTMLInputElement>('input[type="range"][aria-label="背景音乐 (BGM)"]');
    expect(sfxSlider).not.toBeNull();
    expect(bgmSlider).not.toBeNull();

    setRangeValue(sfxSlider!, 42);
    setRangeValue(bgmSlider!, 65);
    expect(useAppStore.getState().audioConfig.sfxVolume).toBeCloseTo(0.42, 2);
    expect(useAppStore.getState().audioConfig.bgmVolume).toBeCloseTo(0.65, 2);

    // Click test sound buttons
    click(popover!.querySelector('[data-audio-test="sfx"]'));
    click(popover!.querySelector('[data-audio-test="bgm"]'));
    expect(playSfxSpy).toHaveBeenCalledWith('ui-confirm');
    expect(playSfxSpy).toHaveBeenCalledWith('countdown-tick');

    // Toggle Global Mute ON -> audioConfig.enabled becomes false
    const muteSwitch = popover!.querySelector('button[role="switch"]');
    expect(muteSwitch?.getAttribute('aria-checked')).toBe('false');
    click(muteSwitch);
    expect(useAppStore.getState().audioConfig.enabled).toBe(false);
    expect(muteSwitch?.getAttribute('aria-checked')).toBe('true');
    expect(audioBtn?.textContent).toContain('静音');

    // Pressing ESC closes QuickAudioPopover
    pressEscape();
    expect(container.querySelector('[data-quick-audio-popover]')).toBeNull();

    // Reopen then click another top-right popover (画质) -> Audio popover closes cleanly
    click(audioBtn);
    expect(container.querySelector('[data-quick-audio-popover]')).not.toBeNull();
    const graphicsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('画质'),
    ) ?? null;
    click(graphicsBtn);
    expect(container.querySelector('[data-quick-audio-popover]')).toBeNull();
    expect(container.querySelector('[data-quick-graphics-popover]')).not.toBeNull();

    // Reopen Audio popover then click outside -> closes cleanly
    click(audioBtn);
    expect(container.querySelector('[data-quick-audio-popover]')).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(container.querySelector('[data-quick-audio-popover]')).toBeNull();
  });
});

describe('Screen-specific ESC flow matrix & ArenaEscConfirmModal', () => {
  it('enforces exact ESC behavior across menu, solo-setup, lobby, system page, and arena (solo + host)', () => {
    const leaveSpy = vi.fn();
    useAppStore.getState().registerCommands({ leaveToMenu: leaveSpy });

    const container = mount(React.createElement(App));

    // 1. Main Menu: ESC does NOTHING, and ControlHintStrip omits redundant ESC chip
    expect(useAppStore.getState().screen).toBe('menu');
    expect(container.querySelector('footer')?.textContent).not.toContain('ESC');
    pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();

    // 2. Standalone System Preferences Page -> ESC closes back to Main Menu
    act(() => {
      useAppStore.getState().openOverlay('settings');
    });
    expect(container.querySelector('[data-system-preferences-page]')).not.toBeNull();
    pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(useAppStore.getState().screen).toBe('menu');

    // 3. Create Room (solo-setup) -> ESC cleanly returns to Main Menu
    act(() => {
      useAppStore.getState().setScreen('solo-setup');
    });
    pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // 4. Join Match (lobby) -> ESC cleanly returns to Main Menu
    act(() => {
      useAppStore.getState().setScreen('lobby');
    });
    pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // 5. Inside Arena (Solo): if F9 oscilloscope is open, ESC closes F9 first (NOT exit modal)
    act(() => {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().openOverlay('oscilloscope');
    });
    pressEscape();
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // 6. Inside Arena (Solo): 1st ESC opens lean ArenaEscConfirmModal ONLY
    pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(true);
    const soloModal = container.querySelector('[data-arena-esc-modal]');
    expect(soloModal).not.toBeNull();
    expect(soloModal!.textContent).toContain('返回主菜单');
    expect(soloModal!.textContent).toContain('确认离开当前赛场并返回主菜单？');
    expect(soloModal!.textContent).toContain('确认返回');
    expect(soloModal!.textContent).toContain('取消');
    expect(soloModal!.textContent).not.toContain('系统设置');
    expect(soloModal!.textContent).not.toContain('示波器');
    expect(soloModal!.textContent).not.toContain('VT13');

    // 7. Pressing ESC a second time immediately dismisses modal back to arena
    pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();
    expect(useAppStore.getState().screen).toBe('arena');

    // 8. Multiplayer Host (isHost=true) shows host handover warning & confirms leave
    act(() => {
      useAppStore.getState().setIdentity({
        version: 1,
        displayName: 'HostCaptain',
        publicPlayerId: '1111-2222-3333',
        publicKeyB64: 'pub-test',
        privateKeyB64: 'priv-test',
        identityCode: 'SMID-TEST',
        algorithm: 'Ed25519',
        createdAtIso: '2026-01-01T00:00:00.000Z',
      });
      useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
      useAppStore.getState().setRoomMembers(SAMPLE_MEMBERS);
    });
    pressEscape();
    const hostModal = container.querySelector('[data-arena-esc-modal]');
    expect(hostModal).not.toBeNull();
    expect(hostModal!.textContent).toContain('确认返回主菜单？退出后将自动移交房主权限。');

    click(hostModal!.querySelector('[data-arena-esc-confirm]'));
    expect(leaveSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
  });

  it('omits ESC chip in ControlHintStrip for menu context while keeping it for arena & sub-pages', () => {
    const menuStrip = mount(React.createElement(ControlHintStrip, { context: 'menu' }));
    expect(menuStrip.textContent).toContain('F11');
    expect(menuStrip.textContent).not.toContain('ESC');
    expect(menuStrip.textContent).not.toContain('菜单');

    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    const arenaStrip = mount(React.createElement(ControlHintStrip, { context: 'arena' }));
    expect(arenaStrip.textContent).toContain('ESC');
    expect(arenaStrip.textContent).toContain('菜单');
  });
});

describe('Standalone SystemPreferencesPage & Recursive Indented Asset Tree', () => {
  it('renders clean sections without graphics/audio/keybind bloat or redundant asset info boxes, and expands recursive indented folders', async () => {
    const exportLogsSpy = vi.fn().mockResolvedValue(undefined);
    const clearLoggerSpy = vi.spyOn(offlineLogger, 'clear').mockResolvedValue(undefined);
    vi.spyOn(offlineLogger, 'getStats').mockResolvedValue({
      totalRecords: 0,
      estimatedBytes: 0,
      maxBytes: 50 * 1024 * 1024,
      retentionDays: 7,
      currentLevel: 'Info',
      oldestTimestampMs: null,
      newestTimestampMs: null,
    });

    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockResolvedValue({
      origin: 'https://sim.example.com',
      manifestUrl: 'https://sim.example.com/assets/manifest.json',
      appVersion: '0.13.0',
      generatedAtIso: '2026-01-01T00:00:00.000Z',
      storageBackend: 'indexeddb',
      folders: [
        {
          dirPath: 'arenas/rmuc2027_7v7/',
          cachedFiles: 3,
          totalFiles: 4,
          cachedBytes: 3_000_000,
          totalBytes: 4_000_000,
          files: [
            {
              path: 'arenas/rmuc2027_7v7/field.glb',
              sizeBytes: 1_500_000,
              sha256: 'aaaa1111bbbb2222',
              compression: 'br',
              cached: true,
              fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/field.glb',
            },
            {
              path: 'arenas/rmuc2027_7v7/floor-print.png',
              sizeBytes: 500_000,
              sha256: 'cccc3333dddd4444',
              compression: 'none',
              cached: true,
              fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/floor-print.png',
            },
            {
              path: 'arenas/rmuc2027_7v7/props/base.glb',
              sizeBytes: 1_000_000,
              sha256: 'eeee5555ffff6666',
              compression: 'br',
              cached: true,
              fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/props/base.glb',
            },
            {
              path: 'arenas/rmuc2027_7v7/props/energy.glb',
              sizeBytes: 1_000_000,
              sha256: '1111999922228888',
              compression: 'br',
              cached: false,
              fullUrl: 'https://sim.example.com/assets/arenas/rmuc2027_7v7/props/energy.glb',
            },
          ],
        },
        {
          dirPath: 'arenas/rmul2027_3v3/',
          cachedFiles: 1,
          totalFiles: 1,
          cachedBytes: 800_000,
          totalBytes: 800_000,
          files: [
            {
              path: 'arenas/rmul2027_3v3/field.glb',
              sizeBytes: 800_000,
              sha256: '7777666655554444',
              compression: 'br',
              cached: true,
              fullUrl: 'https://sim.example.com/assets/arenas/rmul2027_7v7/3v3.glb',
            },
          ],
        },
      ],
    });

    useAppStore.getState().registerCommands({ exportDiagnosticLogsZip: exportLogsSpy });
    useAppStore.getState().setLogStats({
      totalRecords: 128,
      estimatedBytes: 42_000,
      maxBytes: 50 * 1024 * 1024,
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

    const container = mount(React.createElement(SettingsOverlay, { isOpen: true }));
    await act(async () => {
      await Promise.resolve();
    });

    const page = container.querySelector('[data-system-preferences-page]');
    expect(page).not.toBeNull();
    const text = page!.textContent ?? '';

    // Required clean sections present
    expect(text).toContain('界面语言');
    expect(text).toContain('跟随系统');
    expect(text).toContain('简体中文');
    expect(text).toContain('English');
    expect(text).toContain('选手身份密钥');
    expect(text).toContain('管理 / 导入 / 导出密钥');
    expect(text).toContain('离线资产');
    expect(text).toContain('离线日志');
    expect(text).toContain('Error');
    expect(text).toContain('Warn');
    expect(text).toContain('Info');
    expect(text).toContain('Debug');
    expect(text).toContain('本地日志条数');
    expect(text).toContain('128');
    expect(text).toContain('导出诊断包 (ZIP)');
    expect(text).toContain('清空日志');

    // Removed bloat strictly absent
    expect(text).not.toContain('资产源地址');
    expect(text).not.toContain('资产清单');
    expect(text).not.toContain('本地存储引擎');
    expect(text).not.toContain('键位绑定');
    expect(text).not.toContain('触控布局编辑器');
    expect(text).not.toContain('音效与裁判提示音');
    expect(text).not.toContain('战车板材');

    // Recursive multi-level indented tree: arenas/ -> rmuc2027_7v7/ -> props/ -> base.glb
    const arenasFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/"]');
    expect(arenasFolder).not.toBeNull();
    expect(arenasFolder!.getAttribute('data-depth')).toBe('0');
    expect(container.querySelector('[data-asset-folder="arenas/rmuc2027_7v7/"]')).toBeNull();

    click(arenasFolder);
    const rmucFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/rmuc2027_7v7/"]');
    const rmulFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/rmul2027_3v3/"]');
    expect(rmucFolder).not.toBeNull();
    expect(rmulFolder).not.toBeNull();
    expect(rmucFolder!.getAttribute('data-depth')).toBe('1');
    expect(rmucFolder!.style.paddingLeft).toBe('22px');

    click(rmucFolder);
    const propsFolder = container.querySelector<HTMLElement>('[data-asset-folder="arenas/rmuc2027_7v7/props/"]');
    const fieldFile = container.querySelector<HTMLElement>('[data-asset-file="arenas/rmuc2027_7v7/field.glb"]');
    expect(propsFolder).not.toBeNull();
    expect(propsFolder!.getAttribute('data-depth')).toBe('2');
    expect(propsFolder!.style.paddingLeft).toBe('36px');
    expect(fieldFile).not.toBeNull();
    expect(fieldFile!.getAttribute('data-depth')).toBe('2');

    click(propsFolder);
    const baseFile = container.querySelector<HTMLElement>('[data-asset-file="arenas/rmuc2027_7v7/props/base.glb"]');
    const energyFile = container.querySelector<HTMLElement>('[data-asset-file="arenas/rmuc2027_7v7/props/energy.glb"]');
    expect(baseFile).not.toBeNull();
    expect(energyFile).not.toBeNull();
    expect(baseFile!.getAttribute('data-depth')).toBe('3');
    expect(baseFile!.style.paddingLeft).toBe('52px');
    expect(baseFile!.textContent).toContain('base.glb');
    expect(baseFile!.textContent).toContain('eeee5555');

    // Verify pure tree builder rollup math
    const built = buildAssetDirTree([
      { path: 'arenas/rmuc2027_7v7/props/base.glb', sizeBytes: 100, sha256: '12345678', compression: 'br', cached: true, fullUrl: '/a' },
      { path: 'arenas/rmuc2027_7v7/props/energy.glb', sizeBytes: 200, sha256: '87654321', compression: 'none', cached: false, fullUrl: '/b' },
    ]);
    expect(built.subfolders[0].name).toBe('arenas/');
    expect(built.subfolders[0].cachedFiles).toBe(1);
    expect(built.subfolders[0].totalFiles).toBe(2);
    expect(built.subfolders[0].subfolders[0].subfolders[0].name).toBe('props/');

    // Log export & clear actions
    click(container.querySelector('[data-export-logs-btn]'));
    expect(exportLogsSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      container.querySelector('[data-clear-logs-btn]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(clearLoggerSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-log-record-count]')?.textContent).toBe('0');
  });
});

describe('MainMenuPanel bottom-left diagnostics & concise system subtitle', () => {
  it('displays version, build date, compact browser version inside data-app-version and concise settings subtitle', () => {
    const origUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.6998.89 Safari/537.36',
      configurable: true,
    });
    try {
      const container = mount(React.createElement(MainMenuPanel));
      const stamp = container.querySelector('[data-app-version]');
      expect(stamp).not.toBeNull();
      expect(stamp!.textContent).toContain(APP_BUILD_VERSION);
      expect(stamp!.textContent).toContain('Chrome 134');
      if (APP_BUILD_DATE) {
        expect(stamp!.textContent).toContain(APP_BUILD_DATE);
      }
      expect(formatCompactBrowserVersion('Mozilla/5.0 Edg/134.0.0.0')).toMatch(/^Edge 134/);
      expect(formatCompactBrowserVersion('Mozilla/5.0 Electron/35.1.0 Chrome/134.0')).toMatch(/^Electron 35/);

      // Settings nav item uses concise updated subtitle
      expect(container.textContent).toContain('语言 · 身份 · 资产 · 日志');
      expect(container.textContent).not.toContain('画质 · 操控 · 音频');
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        value: origUa,
        configurable: true,
      });
    }
  });
});
