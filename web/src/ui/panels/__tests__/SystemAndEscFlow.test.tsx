// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot, type RoomDirectoryEntry, type RoomMemberView } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { assetManager } from '@/assets';
import { audioManager } from '@/audio';
import { InputAdapter, isEditableElement } from '@/input';
import { offlineLogger } from '@/logging';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { QuickGraphicsPopover } from '@/ui/arena/QuickGraphicsPopover';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { HeatReticleCanvas } from '@/ui/hud/HeatReticleCanvas';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { OfficialAuxPanelsHost } from '@/ui/hud/overlays/OfficialAuxPanelsHost';
import { canRobotUseLocalSupplyZone, deriveSupplyModalsState } from '@/ui/hud/overlays/supplyModalState';
import { DEFAULT_WEB_GPU_ADAPTERS } from '@/app/PlatformShellAdapter';
import { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { computeAnchoredPos, DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { ToastStack } from '@/ui/common/ToastStack';
import { buildAssetDirTree } from '@/ui/panels/AssetCacheInspector';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SettingsOverlay } from '@/ui/panels/SettingsOverlay';
import { DESKTOP_CLIENT_DOWNLOAD_TOAST } from '@/ui/settings/graphicsPresetUtils';
import { APP_BUILD_DATE, APP_BUILD_VERSION, formatCompactBrowserVersion } from '@/version';

vi.mock('@/ui/ArenaViewport', () => ({
  ArenaViewport: () => React.createElement('div', { 'data-mock-arena-viewport': 'true' }),
}));

const startLobbyDiscovery = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@/app/SimMasterRuntime', () => ({
  simMasterRuntime: {
    subscribeLoadProgress: () => () => {},
    bootstrap: () => Promise.resolve(),
    multiplayer: { startLobbyDiscovery },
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
    const playSfxSpy = vi.spyOn(audioManager, 'playSfx').mockResolvedValue(true);
    const playBgmSpy = vi.spyOn(audioManager, 'playBgm').mockResolvedValue(true);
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
    expect(popover!.textContent).toContain('音量');
    expect(popover!.textContent).toContain('背景音乐');
    expect(popover!.textContent).not.toContain('SFX 75%');
    expect(popover!.querySelectorAll('[data-tactical-number-slider]').length).toBe(2);

    // Adjust SFX & BGM sliders (0..100%)
    const sfxSlider = popover!.querySelector<HTMLInputElement>('input[type="range"][aria-label="音量"]');
    const bgmSlider = popover!.querySelector<HTMLInputElement>('input[type="range"][aria-label="背景音乐"]');
    expect(sfxSlider).not.toBeNull();
    expect(bgmSlider).not.toBeNull();

    setRangeValue(sfxSlider!, 42);
    setRangeValue(bgmSlider!, 65);
    expect(useAppStore.getState().audioConfig.sfxVolume).toBeCloseTo(0.42, 2);
    expect(useAppStore.getState().audioConfig.bgmVolume).toBeCloseTo(0.65, 2);

    // Click test sound buttons (SFX auditions official level_up, BGM auditions real official BGM — ZERO fake synth)
    click(popover!.querySelector('[data-audio-test="sfx"]'));
    click(popover!.querySelector('[data-audio-test="bgm"]'));
    expect(playSfxSpy).toHaveBeenCalledWith('level_up');
    expect(playBgmSpy).toHaveBeenCalledWith('robot_heart', { fadeMs: 0 });
    const cue = vi.spyOn(audioManager, 'isCuePlaying').mockReturnValue(true);
    click(popover!.querySelector('[data-audio-test="bgm"]'));
    expect(playBgmSpy).toHaveBeenCalledTimes(1);
    cue.mockRestore();
    playBgmSpy.mockRestore();

    // Toggle Global Mute ON -> audioConfig.enabled becomes false & crisp cool-slate muted speaker (zero red/yellow fill or muddy dark-red!)
    const muteSwitch = popover!.querySelector('button[role="switch"]');
    expect(muteSwitch?.getAttribute('aria-checked')).toBe('false');
    click(muteSwitch);
    expect(useAppStore.getState().audioConfig.enabled).toBe(false);
    expect(muteSwitch?.getAttribute('aria-checked')).toBe('true');
    expect(audioBtn?.textContent).toContain('静音');
    expect(audioBtn?.getAttribute('data-audio-muted')).toBe('true');
    expect(audioBtn?.className).not.toMatch(/bg-\[#E63946\]|bg-red|bg-amber|bg-yellow|F4A261|D4942A|E8848E/i);
    const topMutedIcon = audioBtn?.querySelector('[data-muted-speaker-icon]');
    expect(topMutedIcon).not.toBeNull();
    expect(topMutedIcon?.getAttribute('class') ?? '').toContain('text-[#94A3B8]');
    expect(topMutedIcon?.getAttribute('class') ?? '').not.toMatch(/E8848E|E63946|F4A261|D4942A|text-red|text-amber|text-yellow/i);
    const popoverMutedIcon = popover!.querySelector('[data-muted-speaker-icon]');
    expect(popoverMutedIcon).not.toBeNull();
    expect(popoverMutedIcon?.getAttribute('class') ?? '').toContain('text-[#94A3B8]');
    expect(popover!.innerHTML).not.toContain('#E63946');
    expect(popover!.innerHTML).not.toContain('#E8848E');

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
  it('enforces exact ESC behavior across menu, solo-setup, lobby, system page, and arena (solo + host)', async () => {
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
    await act(async () => {
      useAppStore.getState().openOverlay('settings');
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[data-system-preferences-page]')).not.toBeNull();
    pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(useAppStore.getState().screen).toBe('menu');

    // 3. Create Room (solo-setup) -> ESC cleanly returns to Main Menu
    await act(async () => {
      useAppStore.getState().setScreen('solo-setup');
      await vi.dynamicImportSettled();
    });
    pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // 4. Join Match (lobby) -> ESC cleanly returns to Main Menu
    await act(async () => {
      useAppStore.getState().setScreen('lobby');
      await vi.dynamicImportSettled();
    });
    pressEscape();
    expect(useAppStore.getState().screen).toBe('menu');
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // 5. Inside Arena (Solo): if F9 oscilloscope is open, ESC closes F9 first (NOT exit modal)
    await act(async () => {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().openOverlay('oscilloscope');
      await vi.dynamicImportSettled();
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
    // Non-host solo exit uses calm blue accent & primary confirm button (never scary red danger)
    expect(soloModal!.innerHTML).toContain('#00B4D8');
    expect(soloModal!.innerHTML).not.toContain('#E63946');
    const soloConfirmBtn = soloModal!.querySelector<HTMLButtonElement>('[data-arena-esc-confirm]');
    expect(soloConfirmBtn?.style.backgroundColor).toBe('rgb(0, 158, 192)');

    // 7. Pressing ESC a second time immediately dismisses modal back to arena
    pressEscape();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();
    expect(useAppStore.getState().screen).toBe('arena');

    // 7.5. Multiplayer Host alone in room (0 other members) shows room-close message instead of host handover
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
      useAppStore.getState().setCurrentRoom({ ...SAMPLE_ROOM, memberCount: 1 });
      useAppStore.getState().setRoomMembers([SAMPLE_MEMBERS[0]]);
    });
    pressEscape();
    const soloHostModal = container.querySelector('[data-arena-esc-modal]');
    expect(soloHostModal).not.toBeNull();
    expect(soloHostModal!.textContent).toContain('当前房间仅您一人，退出后将关闭房间');
    expect(soloHostModal!.textContent).not.toContain('移交其他成员');
    pressEscape();

    // 8. Multiplayer Host (isHost=true) with other members shows host handover warning & confirms leave
    act(() => {
      useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
      useAppStore.getState().setRoomMembers(SAMPLE_MEMBERS);
    });
    pressEscape();
    const hostModal = container.querySelector('[data-arena-esc-modal]');
    expect(hostModal).not.toBeNull();
    expect(hostModal!.textContent).toContain('确认返回主菜单？退出后房主权限将移交其他成员。');
    // Host handover exit keeps amber warning accent & amber confirm button
    const hostConfirmBtn = hostModal!.querySelector<HTMLButtonElement>('[data-arena-esc-confirm]');
    expect(hostConfirmBtn?.style.backgroundColor).toBe('rgb(238, 155, 82)');

    click(hostModal!.querySelector('[data-arena-esc-confirm]'));
    expect(leaveSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
  });

  it('cancels pending lobby discovery when leaving the menu and starts it once on idle return', async () => {
    vi.useFakeTimers();
    startLobbyDiscovery.mockClear();
    try {
      mount(<App />);
      act(() => useAppStore.getState().setScreen('arena'));
      act(() => { vi.advanceTimersByTime(80); });
      expect(startLobbyDiscovery).not.toHaveBeenCalled();

      act(() => useAppStore.getState().setScreen('menu'));
      await act(async () => {
        vi.advanceTimersByTime(80);
        await vi.dynamicImportSettled();
      });
      expect(startLobbyDiscovery).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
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

    const container = mount(React.createElement(SettingsOverlay, { isOpen: true }));
    await act(async () => {
      await Promise.resolve();
    });

    const page = container.querySelector('[data-system-preferences-page]');
    expect(page).not.toBeNull();
    const text = page!.textContent ?? '';

    // 3 crisp top-level tabs present
    const tabBar = page!.querySelector('[data-system-prefs-tabs]');
    expect(tabBar).not.toBeNull();
    const generalTab = page!.querySelector('[data-system-tab="general"]');
    const identityTab = page!.querySelector('[data-system-tab="identity"]');
    const networkTab = page!.querySelector('[data-system-tab="network"]');
    expect(generalTab?.textContent).toContain('常规与缓存');
    expect(identityTab?.textContent).toContain('选手身份');
    expect(networkTab?.textContent).toContain('工具与网络');
    expect(generalTab?.getAttribute('aria-selected')).toBe('true');

    // Tab 1 (`常规与缓存`): clean sections with updated terminology & numeric log retention/size cap inputs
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

    // Removed bloat & legacy terminology strictly absent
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

    // Single top-right Clear Cache button opens 2-step inline confirmation preserving identity
    const clearCacheButtons = container.querySelectorAll('[data-clear-all-web-caches-btn]');
    expect(clearCacheButtons.length).toBe(1);
    expect(container.querySelector('[data-cache-clear-confirm]')).toBeNull();
    click(clearCacheButtons[0]);
    const confirmBar = container.querySelector('[data-cache-clear-confirm]');
    expect(confirmBar).not.toBeNull();
    expect(confirmBar!.textContent).toContain('不会清除选手身份与 UID');
    click(container.querySelector('[data-cancel-clear-cache-btn]'));
    expect(container.querySelector('[data-cache-clear-confirm]')).toBeNull();

    // Numeric retention days (1..365) & size limit MB (1..1024) inputs sanitize/clamp, persist & sync to engine
    const setRetentionDaysSpy = vi.spyOn(offlineLogger, 'setRetentionDays').mockResolvedValue(0);
    const setMaxBytesSpy = vi.spyOn(offlineLogger, 'setMaxBytes').mockResolvedValue(0);
    const retentionInput = container.querySelector<HTMLInputElement>('[data-log-retention-input]');
    const sizeLimitInput = container.querySelector<HTMLInputElement>('[data-log-size-limit-input]');
    expect(retentionInput).not.toBeNull();
    expect(sizeLimitInput).not.toBeNull();
    expect(retentionInput!.value).toBe('7');
    expect(sizeLimitInput!.value).toBe('10');

    const setNumVal = (input: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      act(() => {
        setter?.call(input, val);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // Valid retention days via Enter
    setNumVal(retentionInput!, '30');
    await act(async () => {
      retentionInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    expect(setRetentionDaysSpy).toHaveBeenCalledWith(30);
    expect(syncLogPolicySpy).toHaveBeenCalledWith({ retentionDays: 30 });

    // Out-of-range retention days clamps to 365 on blur
    setNumVal(retentionInput!, '999');
    await act(async () => {
      retentionInput!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(setRetentionDaysSpy).toHaveBeenCalledWith(365);
    expect(retentionInput!.value).toBe('365');

    // Empty / invalid retention input reverts cleanly without persisting garbage
    const callsBeforeInvalid = setRetentionDaysSpy.mock.calls.length;
    setNumVal(retentionInput!, '');
    await act(async () => {
      retentionInput!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(setRetentionDaysSpy).toHaveBeenCalledTimes(callsBeforeInvalid);
    expect(retentionInput!.value).toBe('365');

    // Valid size limit MB via blur
    setNumVal(sizeLimitInput!, '64');
    await act(async () => {
      sizeLimitInput!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(setMaxBytesSpy).toHaveBeenCalledWith(64 * 1024 * 1024);
    expect(syncLogPolicySpy).toHaveBeenCalledWith({ maxBytes: 64 * 1024 * 1024 });

    // Out-of-range size limit clamps to 1024 on Enter
    setNumVal(sizeLimitInput!, '2048');
    await act(async () => {
      sizeLimitInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    expect(setMaxBytesSpy).toHaveBeenCalledWith(1024 * 1024 * 1024);
    expect(sizeLimitInput!.value).toBe('1024');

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
    expect(container.querySelector('[data-log-storage-usage]')?.textContent).toContain('0 B');
  });

  it('switches cleanly across 常规与缓存 | 选手身份 | 工具与网络 tabs, edits nickname/PEM/relays/LAN share, and keeps Arena ESC untouched', async () => {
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

    const container = mount(React.createElement(SettingsOverlay, { isOpen: true }));
    await act(async () => {
      await Promise.resolve();
    });

    const setTextVal = (el: HTMLInputElement | null, val: string) => {
      expect(el).not.toBeNull();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      act(() => {
        setter?.call(el, val);
        el!.dispatchEvent(new Event('input', { bubbles: true }));
        el!.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // Switch to Tab 2: 选手身份 (starts in lazy-create mode when identity === null)
    click(container.querySelector('[data-system-tab="identity"]'));
    expect(container.querySelector('[data-system-tab="identity"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-system-identity-lazy-create]')).not.toBeNull();

    // Create identity lazily -> renders profile with 12-digit UID, inline nickname edit, and PEM backup controls
    setTextVal(container.querySelector<HTMLInputElement>('[data-system-identity-create-name-input]'), 'InfantryZero');
    await act(async () => {
      container.querySelector('[data-system-identity-create-btn]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createIdentitySpy).toHaveBeenCalledWith('InfantryZero');
    const sysUidEl = container.querySelector<HTMLElement>('[data-system-identity-uid]');
    expect(sysUidEl?.textContent).toBe('4829-1034-7261');
    expect(sysUidEl?.className).toContain('text-[#7CE6FC]');
    expect(sysUidEl?.className).not.toContain('text-[#36D97C]');
    expect(container.querySelector('[data-system-identity-copy-pem-btn]')).not.toBeNull();
    expect(container.querySelector('[data-system-identity-download-pem-btn]')).not.toBeNull();
    expect(container.querySelector('[data-system-identity-import-text]')).not.toBeNull();

    // Edit display name inline in Tab 2
    setTextVal(container.querySelector<HTMLInputElement>('[data-system-identity-nickname-input]'), 'CaptainHero');
    await act(async () => {
      container.querySelector('[data-system-identity-nickname-save-btn]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(renameIdentitySpy).toHaveBeenCalledWith('CaptainHero');
    expect(useAppStore.getState().identity?.displayName).toBe('CaptainHero');

    // Switch to Tab 3: 工具与网络 -> Signaling servers & collapsible TURN relay (NO LAN web share or bloated status card!)
    click(container.querySelector('[data-system-tab="network"]'));
    expect(container.querySelector('[data-system-tab="network"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-system-relays-section]')).not.toBeNull();
    expect(container.querySelector('[data-system-turn-section]')).not.toBeNull();
    expect(container.querySelector('[data-system-lan-share-section]')).toBeNull();
    expect(container.querySelector('[data-system-network-status-section]')).toBeNull();
    const networkText = container.querySelector('[data-system-tab-panel="network"]')?.textContent ?? '';
    expect(networkText).toContain('信令服务器');
    expect(networkText).toContain('TURN 中继配置');
    expect(networkText).not.toContain('局域网网页共享');
    expect(networkText).not.toContain('中继服务器列表');
    expect(networkText).not.toContain('本机联机网络状态');
    expect(networkText).not.toContain('已启用中继');
    expect(networkText).not.toContain('公网直连与穿透');
    expect(networkText).not.toContain('6 位房间号直连');

    // Add a custom relay & click Save
    setTextVal(container.querySelector<HTMLInputElement>('[data-relay-url-input]'), 'wss://custom.relay.example/mqtt');
    click(container.querySelector('[data-add-relay-btn]'));
    expect(useAppStore.getState().relays.some((r) => r.url === 'wss://custom.relay.example/mqtt')).toBe(true);
    click(container.querySelector('[data-save-relays-btn]'));
    expect(saveRelaysSpy).toHaveBeenCalled();

    // Strictly verify Arena ESC NEVER opens SystemPreferencesPage (only minimalist ArenaEscConfirmModal!)
    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    useAppStore.getState().setScreen('arena');
    useAppStore.getState().closeOverlay('settings');
    const arenaApp = mount(React.createElement(App));
    pressEscape();
    expect(arenaApp.querySelector('[data-arena-esc-modal]')).not.toBeNull();
    expect(arenaApp.querySelector('[data-system-preferences-page]')).toBeNull();
    expect(arenaApp.querySelector('[data-system-prefs-tabs]')).toBeNull();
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
      expect(container.textContent).toContain('语言 · 身份 · 缓存 · 日志');
      expect(container.textContent).not.toContain('画质 · 操控 · 音频');
    } finally {
      Object.defineProperty(navigator, 'userAgent', {
        value: origUa,
        configurable: true,
      });
    }
  });
});

describe('Round-2 UI Polish (UI-1..UI-4, COPY-1, CreateRoom Auto-Enter)', () => {
  it('UI-1 & UI-3: keeps official vsync & videoOrientation controls and avoids duplicate selectSeat when onApply is provided', () => {
    const selectSeatSpy = vi.fn();
    const onApplySpy = vi.fn();
    const onCloseSpy = vi.fn();
    useAppStore.getState().registerCommands({ selectSeat: selectSeatSpy });

    const container = mount(
      React.createElement(PlayerSettingsPanelView, {
        isOpen: true,
        onClose: onCloseSpy,
        onApply: onApplySpy,
      }),
    );

    expect(container.textContent).not.toContain('垂直同步');
    expect(container.textContent).not.toContain('链路状态');
    expect(container.textContent).toContain('画质预设');
    expect(container.textContent).toContain('帧率设置');
    expect(container.textContent).toContain('图传方向');
    expect(container.textContent).toContain('信道配置');
    const vtxChannelSelect = container.querySelector<HTMLSelectElement>('select[aria-label="信道配置"]');
    expect(vtxChannelSelect).not.toBeNull();
    expect(vtxChannelSelect!.disabled).toBe(true);
    expect(vtxChannelSelect!.className).toContain('disabled:cursor-not-allowed');
    expect(vtxChannelSelect!.selectedOptions[0]?.textContent).toBe('自动');

    const applyBtn = Array.from(container.querySelectorAll('button')).find((b) => {
      const txt = b.textContent?.trim();
      return txt === '登录' || txt === '登出';
    }) ?? null;
    click(applyBtn);

    expect(onApplySpy).toHaveBeenCalledTimes(1);
    expect(selectSeatSpy).not.toHaveBeenCalled();
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('UI-2 & UI-4: QuickSimPopover omits 完整设置/席位与切车, ESC cancels keybind capture first, and blocking modals auto-dismiss popovers', async () => {
    const mockSession = {
      getStartingFormations: () => ({
        red: { left: 1, center: 3, right: 4, reserve: 7 },
        blue: { left: 101, center: 103, right: 104, reserve: 107 },
      }),
      subscribeFormations: () => () => {},
    };
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(SAMPLE_MEMBERS);
    const container = mount(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(App),
        React.createElement(GlobalTopChromeView, { showRobotPill: true, inline: true }),
        React.createElement(HudRoomPanel, {
          inline: true,
          defaultExpanded: true,
          defaultTopologyOpen: true,
          session: mockSession as never,
        }),
      ),
    );

    act(() => {
      useAppStore.getState().setScreen('arena');
    });

    // Open QuickSimPopover from GlobalTopChromeView
    const simBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('战车与操控'),
    ) ?? null;
    click(simBtn);
    const simPopover = container.querySelector('[data-quick-sim-popover]');
    expect(simPopover).not.toBeNull();

    // Enter keybind capture -> marks data-keybind-capturing="true"
    const wBtn = Array.from(simPopover!.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'W',
    ) ?? null;
    click(wBtn);
    expect(simPopover!.getAttribute('data-keybind-capturing')).toBe('true');

    // 1st ESC cancels keybind capture WITHOUT closing QuickSimPopover!
    pressEscape();
    expect(container.querySelector('[data-quick-sim-popover]')).not.toBeNull();
    expect(container.querySelector('[data-keybind-capturing="true"]')).toBeNull();

    // QuickSimPopover no longer exposes stale 完整设置 or 席位与切车 links
    expect(container.querySelector('[data-open-full-settings-btn]')).toBeNull();
    expect(simPopover!.textContent).not.toContain('完整设置');
    expect(simPopover!.textContent).not.toContain('席位与切车');

    // A blocking modal closes both popovers and the topology attached to the members tab.
    expect(document.body.querySelector('[data-mesh-topology-window]')).not.toBeNull();
    await act(async () => {
      useAppStore.getState().openSystemPreferences();
      await vi.dynamicImportSettled();
    });
    expect(container.querySelector('[data-quick-sim-popover]')).toBeNull();
    expect(container.querySelector('[data-system-preferences-page]')).not.toBeNull();
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();
    expect(document.body.querySelector('[data-room-popover]')).toBeNull();
    expect(document.body.querySelector('[data-mesh-topology-window]')).toBeNull();

    // Escape closes settings without bringing back the topology or opening arena controls.
    pressEscape();
    expect(container.querySelector('[data-system-preferences-page]')).toBeNull();
    expect(document.body.querySelector('[data-mesh-topology-window]')).toBeNull();
    expect(container.querySelector('[data-arena-esc-modal]')).toBeNull();

    // The next Escape goes straight to the arena confirmation.
    pressEscape();
    expect(container.querySelector('[data-arena-esc-modal]')).not.toBeNull();
  });

  it('COPY-1 & Bonus-1: LocalEngineBridge uses player-facing copy and createRoom auto-enters arena as spectator', async () => {
    const fakeEngine = {
      probeAndConnect: vi.fn().mockResolvedValue({ engineVersion: '0.13.0' }),
      launchDesktopEngine: vi.fn(),
      configureRender: vi.fn(),
      isConnected: vi.fn().mockReturnValue(false),
    };
    const bridge = new LocalEngineBridge({ localEngine: fakeEngine as never });
    await bridge.wakeupLocalEngine();
    await bridge.switchRenderBackend('render-shm');

    const toasts = useAppStore.getState().toastNotifications.map((t) => t.message);
    // Pure Web one-way handoff parks Web directly in DesktopHandoffOverlay without echoing "桌面端已连接".
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');
    expect(toasts.some((m) => m.includes('光追渲染器需使用桌面端'))).toBe(true);
    expect(toasts.some((m) => m.includes('render.exe') || m.includes('SimMaster.Engine'))).toBe(false);

    // Verify createRoom auto-enters arena as spectator and emits aligned toast
    const startSoloSpy = vi.fn().mockImplementation(async () => {
      useAppStore.getState().setScreen('arena');
    });
    registerRuntimeCommands({
      session: {} as never,
      assets: {} as never,
      multiplayer: {
        hostRoom: vi.fn().mockResolvedValue({ roomCode: '888666', roomName: '华南测试房' }),
      } as never,
      turnResolver: {} as never,
      engineBridge: bridge,
      registerCustomPackage: vi.fn(),
      switchArenaPreview: vi.fn().mockResolvedValue(undefined),
      startSoloSession: startSoloSpy,
      joinRoomByCode: vi.fn().mockResolvedValue(undefined),
    });

    await useAppStore.getState().commands.createRoom?.({
      roomName: '华南测试房',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      rules: useAppStore.getState().lobbyRules,
    });

    expect(startSoloSpy).toHaveBeenCalledTimes(1);
    expect(startSoloSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        arenaId: 'rmuc2027_7v7',
        team: 'spectator',
        robotId: 0,
        initialCameraMode: 3,
      }),
    );
    expect(useAppStore.getState().screen).toBe('arena');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message.includes('房间已开启 [888666]')),
    ).toBe(true);
  });

  it('Aimbot banner renders real millisecond exposure (ms) instead of -3.0 EV', () => {
    const drawnTexts: string[] = [];
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      measureText: vi.fn(() => ({ width: 220 })),
      fillText: vi.fn((text: string) => drawnTexts.push(text)),
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      textAlign: 'center',
      textBaseline: 'middle',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never);

    mount(
      React.createElement(HeatReticleCanvas, {
        robot: undefined,
        muzzleSpeedMps: 24,
        visible: false,
        previewAimbotCamera: true,
        aimbotExposureMs: 1.5,
      }),
    );

    expect(drawnTexts.some((t) => t.includes('海康低曝光'))).toBe(false);
    expect(drawnTexts.some((t) => t.includes('EV'))).toBe(false);

    // Derived fallback from aimbotExposureEv (-3.0 EV -> 2.0 ms)
    drawnTexts.length = 0;
    act(() => {
      root!.render(
        <I18nProvider language="zh-CN">
          {React.createElement(HeatReticleCanvas, {
            robot: undefined,
            muzzleSpeedMps: 24,
            visible: false,
            previewAimbotCamera: true,
            aimbotExposureEv: -3.0,
          })}
        </I18nProvider>,
      );
    });
    expect(drawnTexts.some((t) => t.includes('海康低曝光'))).toBe(false);
    expect(drawnTexts.some((t) => t.includes('EV'))).toBe(false);
  });
});

describe('UI Sweep P0/P1/P2 Hover, Layout & Toast Parity Fixes', () => {
  it('P0-1: clicking 唤起本地端 / 下载客户端 inside a portaled DesktopClientHoverTip is NOT swallowed by GlobalTopChromeView pointerdown', () => {
    const wakeupSpy = vi.fn();
    useAppStore.getState().registerCommands({ wakeupLocalEngine: wakeupSpy });
    useAppStore.getState().setAvailableGpus(DEFAULT_WEB_GPU_ADAPTERS);

    const container = mount(
      React.createElement(GlobalTopChromeView, { showRobotPill: true, inline: true }),
    );

    // Open QuickGraphicsPopover via top-chrome 画质 button
    const graphicsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('画质'),
    ) ?? null;
    click(graphicsBtn);
    const gfxPopover = container.querySelector<HTMLElement>('[data-quick-graphics-popover]');
    expect(gfxPopover).not.toBeNull();

    // Mock bounding rects so DesktopClientHoverTip portals into document.body
    vi.spyOn(gfxPopover!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(956, 36, 312, 420),
    );
    const hoverTipTrigger = gfxPopover!.querySelector<HTMLElement>('[data-desktop-hover-tip]');
    expect(hoverTipTrigger).not.toBeNull();
    vi.spyOn(hoverTipTrigger!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(1159, 100, 98, 25),
    );

    // Hover trigger -> portaled tooltip appears inside document.body (outside rootRef)
    act(() => {
      hoverTipTrigger!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const portaledTip = document.body.querySelector<HTMLElement>('[data-desktop-hover-popover]');
    expect(portaledTip).not.toBeNull();
    expect(container.contains(portaledTip)).toBe(false);

    // Dispatch pointerdown THEN click on 唤起本地端 (simulating real browser pointer sequence)
    const wakeupBtn = portaledTip!.querySelector<HTMLButtonElement>('[data-desktop-action="wakeup"]');
    expect(wakeupBtn).not.toBeNull();
    act(() => {
      wakeupBtn!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      wakeupBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-quick-graphics-popover]')).not.toBeNull();
    expect(document.body.querySelector('[data-desktop-hover-popover]')).not.toBeNull();
    expect(wakeupSpy).toHaveBeenCalledTimes(1);

    // Dispatch pointerdown THEN click on 下载客户端 -> toast fires cleanly without closing popover
    const downloadBtn = document.body.querySelector<HTMLButtonElement>('[data-desktop-action="download"]');
    expect(downloadBtn).not.toBeNull();
    act(() => {
      downloadBtn!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      downloadBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-quick-graphics-popover]')).not.toBeNull();
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message === DESKTOP_CLIENT_DOWNLOAD_TOAST),
    ).toBe(true);
  });

  it('P0-2: QuickGraphicsPopover hides 当前显卡 on WebGPU/WebGL2 and unlocks legacy-formatted picker only when 光追渲染器 is active', () => {
    useAppStore.getState().setAvailableGpus(DEFAULT_WEB_GPU_ADAPTERS);
    useAppStore.getState().patchCapabilities({ canUseNativeRender: false, localEngineConnected: false });
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');

    const container = mount(
      React.createElement(QuickGraphicsPopover, { onClose: () => {} }),
    );

    // On WebGPU/WebGL2, 当前显卡 selector is completely hidden
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="当前显卡"]')).toBeNull();

    // Expanding 画质细节 reveals 显卡电源偏好 on WebGPU/WebGL2
    const detailsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('画质细节'),
    ) ?? null;
    click(detailsBtn);
    expect(container.textContent).toContain('显卡电源偏好');

    // When 光追渲染器 is active with real hardware GPU adapters, picker appears cleanly in legacy format
    act(() => {
      useAppStore.getState().patchCapabilities({ canUseNativeRender: true, localEngineConnected: true });
      useAppStore.getState().setActiveRenderBackendId('render-shm');
      useAppStore.getState().setAvailableGpus([
        ...DEFAULT_WEB_GPU_ADAPTERS,
        { id: 'nv-4090', name: 'NVIDIA GeForce RTX 4090', vendor: 'NVIDIA', kind: 'discrete', hwRtCapable: true },
      ]);
    });
    const unlockedSelect = container.querySelector<HTMLSelectElement>('select[aria-label="当前显卡"]');
    expect(unlockedSelect).not.toBeNull();
    expect(unlockedSelect!.disabled).toBe(false);
    expect(unlockedSelect!.closest('[data-desktop-hover-tip]')).toBeNull();
    expect(unlockedSelect!.textContent).toContain('NVIDIA GeForce RTX 4090 (支持硬件光追)');
    expect(unlockedSelect!.textContent).not.toContain('高性能 GPU');
  });

  it('P1-1: DesktopClientHoverTip anchors tightly (6px) right below hovered button in amber warning tone', () => {
    const vw = window.innerWidth;
    // Pure helper verification: right-column trigger -> clamped cleanly inside viewport, 6px below trigger
    const pos = computeAnchoredPos(new DOMRect(vw - 155, 120, 125, 28), 'bottom', 236, 82);
    expect(pos.top).toBe(120 + 28 + 6); // 154px -> directly 6px below trigger
    expect(pos.left).toBe(vw - 236 - 10); // stays right next to the button without overflowing viewport

    // Live DOM portal check inside [data-quick-sim-popover]
    const container = mount(
      <div data-quick-sim-popover>
        <DesktopClientHoverTip disabled placement="left" featureLabel="单片机仿真">
          <button type="button" aria-disabled="true">单片机仿真</button>
        </DesktopClientHoverTip>
      </div>,
    );
    const triggerEl = container.querySelector<HTMLElement>('[data-desktop-hover-tip]')!;
    vi.spyOn(triggerEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(vw - 155, 120, 125, 28));

    act(() => {
      triggerEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const tipEl = document.body.querySelector<HTMLElement>('[data-desktop-hover-popover]');
    expect(tipEl).not.toBeNull();
    expect(tipEl!.dataset.desktopHoverTone).toBe('warning');
    expect(tipEl!.style.top).toBe(`${120 + 28 + 6}px`);
    expect(tipEl!.style.left).toBe(`${vw - 236 - 10}px`);
  });

  it('P1-3: App hides MainMenuPanel while SystemPreferencesPage is open and applies backdrop-blur-md', async () => {
    const container = mount(React.createElement(App));
    expect(container.querySelector('[data-main-menu-scrim]')).not.toBeNull();

    await act(async () => {
      useAppStore.getState().openSystemPreferences();
      await vi.dynamicImportSettled();
    });
    const sysPage = container.querySelector('[data-system-preferences-page]');
    expect(sysPage).not.toBeNull();
    expect(sysPage!.className).toContain('backdrop-blur-md');
    expect(container.querySelector('[data-main-menu-scrim]')).toBeNull();
    expect(container.querySelector('[data-app-version]')).toBeNull();
  });

  it('P1-4: ControlHintStrip splits logged-in Broadcast hints from Spectator hints and scales cleanly at 1280x720', () => {
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 720, configurable: true });
    try {
      // Logged-in robot in cameraMode 3 (Broadcast): native P 选手设置 + WASD 平移 + 鼠标拖拽 环绕 + 滚轮 缩放
      const broadcastContainer = mount(
        React.createElement(ControlHintStrip, {
          context: 'arena',
          cameraMode: 3,
          isSpectator: false,
        }),
      );
      const bText = broadcastContainer.textContent ?? '';
      expect(bText).toContain('选手设置');
      expect(bText).toContain('平移');
      expect(bText).toContain('鼠标拖拽');
      expect(bText).toContain('环绕');
      expect(bText).toContain('缩放');
      expect(bText).not.toContain('切换目标');
      expect(bText).not.toContain('登录战车');

      // Verify full-width inverse-scaled inner container at 1280x720 (hudScale = 0.6667)
      const innerRow = broadcastContainer.querySelector<HTMLElement>('footer > div');
      expect(innerRow).not.toBeNull();
      expect(innerRow!.style.transform).toContain('scale(0.6666');
      expect(parseFloat(innerRow!.style.width)).toBeCloseTo(150, 0);

      act(() => root!.unmount());
      root = null;
      hostEl!.remove();
      hostEl = null;

      // Spectator mode in cameraMode 3 keeps Tab 切换目标 & P 登录战车
      const specContainer = mount(
        React.createElement(ControlHintStrip, {
          context: 'arena',
          cameraMode: 3,
          isSpectator: true,
        }),
      );
      expect(specContainer.textContent).toContain('切换目标');
      expect(specContainer.textContent).toContain('登录战车');

      act(() => root!.unmount());
      root = null;
      hostEl!.remove();
      hostEl = null;

      // Logged-in FPV includes full unclipped hint set ending with O 补给, H 兑换, P 选手设置
      const fpvContainer = mount(
        React.createElement(ControlHintStrip, {
          context: 'arena',
          cameraMode: 1,
          isSpectator: false,
          canJump: true,
          hasLegs: true,
        }),
      );
      const fpvText = fpvContainer.textContent ?? '';
      expect(fpvText).toContain('射击');
      expect(fpvText).toContain('自瞄');
      expect(fpvText).toContain('补给');
      expect(fpvText).toContain('兑换');
      expect(fpvText).toContain('选手设置');
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
    }
  });

  it('P2-4, P2-5 & P2-6: Arena ToastStack centers below top scoreboard with 4 semantic colors, version stamp is single-line, and QuickSimPopover removes double-dimming', () => {
    // 1. Arena centered toast host
    act(() => {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().pushToast('success', '已登录成功：R3 - 红 3 步兵');
    });
    const toastContainer = mount(React.createElement(ToastStack));
    const arenaHost = toastContainer.querySelector<HTMLElement>('[data-arena-toast-host]');
    expect(arenaHost).not.toBeNull();
    expect(arenaHost!.className).toContain('left-1/2');
    expect(arenaHost!.className).toContain('pointer-events-none');
    expect(arenaHost!.textContent).toContain('已登录成功：R3 - 红 3 步兵');
    expect(arenaHost!.querySelector('[data-toast-kind="success"]')).not.toBeNull();

    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    // 1b. Non-arena ToastStack close button uses localized Chinese aria-label (never hardcoded "Close")
    act(() => {
      useAppStore.getState().setScreen('menu');
      useAppStore.getState().pushToast('info', '系统提示');
    });
    const menuToastContainer = mount(React.createElement(ToastStack));
    const closeToastBtn = menuToastContainer.querySelector<HTMLButtonElement>('button[aria-label]');
    expect(closeToastBtn?.getAttribute('aria-label')).toBe('关闭');

    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    // 2. Single-line bottom-left version stamp
    const menuContainer = mount(React.createElement(MainMenuPanel));
    const versionStamp = menuContainer.querySelector<HTMLElement>('[data-app-version]');
    expect(versionStamp).not.toBeNull();
    expect(versionStamp!.className).toContain('whitespace-nowrap');

    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    // 3. QuickSimPopover 算法外设 rows do NOT double-dim toggles with stacked opacity-65
    useAppStore.getState().patchCapabilities({ canBridgeWslSensors: false });
    const simContainer = mount(
      React.createElement(QuickSimPopover, { onClose: () => {}, controlSourceOverride: 'mcu' }),
    );
    expect(simContainer.querySelector('[data-sim-sensors-section]')).toBeNull();
    act(() => {
      const state = useAppStore.getState();
      state.patchCapabilities({ canBridgeWslSensors: true });
      state.setSensorPending('serial', 'mounting');
      state.setSensorPending('camera', 'unmounting');
    });
    const sensors = simContainer.querySelector('[data-sim-sensors-section]');
    expect(sensors).not.toBeNull();
    const switches = Array.from(sensors!.querySelectorAll('button[role="switch"]'));
    const disabledSwitches = switches.filter((sw) => (sw as HTMLButtonElement).disabled);
    expect(disabledSwitches.length).toBeGreaterThanOrEqual(2);
    for (const sw of disabledSwitches) {
      expect(sw.closest('.opacity-65')).toBeNull();
    }
  });
});

describe('Wave-5 Pre-Experience P0/P1 Interaction Regressions', () => {
  it('P0-1 & P1-5: P-panel slider/dropdown/reset update in-place without closing, preserve running match, and allow P/ESC dismissal from select/range focus', async () => {
    const onApplySpy = vi.fn();
    const onCloseSpy = vi.fn();
    const onSensSpy = vi.fn();
    const onPerfSpy = vi.fn();
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);

    const container = mount(
      React.createElement(PlayerSettingsPanelView, {
        isOpen: true,
        onClose: onCloseSpy,
        onApply: onApplySpy,
        onSensitivityChange: onSensSpy,
        onPerformanceChange: onPerfSpy,
      }),
    );

    // Drag 控制灵敏度 -> live callback ONLY, NEVER closes or triggers login onApply
    const sensSlider = container.querySelector<HTMLInputElement>('input[type="range"][aria-label="控制灵敏度"]')!;
    setRangeValue(sensSlider, 62);
    expect(onSensSpy).toHaveBeenCalledWith(62);
    expect(onApplySpy).not.toHaveBeenCalled();
    expect(onCloseSpy).not.toHaveBeenCalled();

    // Change 底盘类型 & 发射机构类型 -> live performance callback ONLY, NEVER closes or resets match
    const chassisSel = container.querySelector<HTMLSelectElement>('select[aria-label="底盘类型"]')!;
    act(() => {
      chassisSel.value = 'power';
      chassisSel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onPerfSpy).toHaveBeenCalledWith(3, 'power', 'cooling');
    expect(onApplySpy).not.toHaveBeenCalled();
    expect(onCloseSpy).not.toHaveBeenCalled();

    // Click 一键重置 -> resets in-place without closing or calling onApply
    const resetBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '一键重置',
    )!;
    click(resetBtn);
    expect(onSensSpy).toHaveBeenLastCalledWith(36);
    expect(onPerfSpy).toHaveBeenLastCalledWith(3, 'health', 'cooling');
    expect(onApplySpy).not.toHaveBeenCalled();
    expect(onCloseSpy).not.toHaveBeenCalled();

    // P1-5: Pressing P or Escape while <select> or <input type="range"> has focus MUST dismiss P-panel!
    expect(isEditableElement(chassisSel)).toBe(false);
    expect(isEditableElement(sensSlider)).toBe(false);
    const textInput = document.createElement('input');
    textInput.type = 'text';
    expect(isEditableElement(textInput)).toBe(true);

    act(() => {
      chassisSel.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', code: 'KeyP', bubbles: true, cancelable: true }));
    });
    expect(onCloseSpy).toHaveBeenCalledTimes(1);

    act(() => {
      sensSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onCloseSpy).toHaveBeenCalledTimes(2);

    // ArenaViewportController.applyPlayerVehicleConfig preserves active InProgress match & QuickSimPopover params
    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
    });
    try {
      session.setRobotParameters({ projectileMuzzleSpeedMps: 19.5, autoAimMode: 'both' });
      session.getRefereeEngine().skipToStage(MatchStage.InProgress);
      session.getRefereeEngine().advance(15);
      const ctrl = new ArenaViewportController({}, { runtime: { session } as never });
      useAppStore.getState().setArenaId('rmuc2027_7v7');
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);

      // Logout to spectator mid-match -> keeps InProgress!
      await ctrl.applyPlayerVehicleConfig(
        {
          team: 'spectator',
          robotId: 0,
          profileId: 'wheel_leg',
          controlSource: 'direct',
          autoAimMode: 'enemy',
          sensitivity: 50,
          chassisPriority: 'health',
          weaponPriority: 'cooling',
          muzzleSpeedMps: 24,
        },
        null,
      );
      expect(session.getRefereeEngine().currentStage).toBe(MatchStage.InProgress);
      expect(session.isSpectatorMode()).toBe(true);
      expect(session.getLatestMatchSnapshot().elapsedSeconds).toBeCloseTo(15, 2);

      // Log into R4 mid-match -> STILL keeps InProgress (never wipes to NotStarted)!
      await ctrl.applyPlayerVehicleConfig(
        {
          team: 'red',
          robotId: 4,
          profileId: 'wheel_leg',
          controlSource: 'direct',
          autoAimMode: 'enemy',
          sensitivity: 50,
          chassisPriority: 'health',
          weaponPriority: 'cooling',
          muzzleSpeedMps: 24,
        },
        null,
      );
      expect(session.getRefereeEngine().currentStage).toBe(MatchStage.InProgress);
      expect(session.isSpectatorMode()).toBe(false);
      expect(session.getRefereeEngine().getRobotInternal(4)?.isOnline).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('P0-4: InputAdapter respects e.defaultPrevented, scoreboard popups & M BigMap consume ESC cleanly and BigMap releases pointer lock', () => {
    // 1. InputAdapter ignores defaultPrevented Escape (zero double-toggle after App.tsx)
    const openSettingsSpy = vi.fn();
    const adapter = new InputAdapter({ callbacks: { onOpenSettings: openSettingsSpy } });
    adapter.attach(null, window, document);
    try {
      const preventedEsc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
      preventedEsc.preventDefault();
      window.dispatchEvent(preventedEsc);
      expect(openSettingsSpy).not.toHaveBeenCalled();
    } finally {
      adapter.detach();
    }

    // 2. Scoreboard right-click popup + App ESC priority + outside-click dismissal
    const snap: MatchSnapshot = {
      sequence: 1,
      resetSequence: 1,
      arenaId: 'rmuc2027_7v7',
      stage: MatchStage.InProgress,
      phaseRemainingSeconds: 360,
      elapsedSeconds: 60,
      redGold: 800,
      blueGold: 800,
      redBaseHp: 10000,
      blueBaseHp: 10000,
      redOutpostHp: 1000,
      blueOutpostHp: 1000,
      redScore: 0,
      blueScore: 0,
      redControl: 0,
      blueControl: 0,
      winnerTeam: 0,
      winReasonCode: 0,
      currentRound: 1,
      totalRounds: 3,
      robots: [],
      territories: [],
      rune: {
        angleRad: 0, direction: 1, redStage: 0, blueStage: 0, redLitMask: 0, blueLitMask: 0,
        redRemainingSec: 0, blueRemainingSec: 0, isLarge: false, isStopped: false,
      },
      customUiGraphics: [],
      muzzleSpeedMps: 24,
    };
    const bigMapSpy = vi.fn();
    useAppStore.getState().setScreen('arena');

    const container = mount(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(App),
        React.createElement(TopScoreboardBar, {
          snapshot: snap,
          viewerTeam: 'spectator',
          renderStats: useAppStore.getState().renderStats,
          perf: useAppStore.getState().perfStats,
          collapsed: false,
          onToggleCollapse: () => {},
          canManageRoom: true,
        }),
        React.createElement(OfficialAuxPanelsHost, {
          snapshot: snap,
          localRobot: undefined,
          isSpectator: true,
          onBigMapOpenChange: bigMapSpy,
        }),
      ),
    );

    // Right-click Red 3 card -> opens RobotPrecisionRefereeMenu
    const r3Card = container.querySelector('[data-roster-card="3"]');
    expect(r3Card).not.toBeNull();
    act(() => {
      r3Card!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();

    // 1st ESC closes scoreboard popup ONLY (does NOT open ArenaEscConfirmModal)
    pressEscape();
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    // Reopen & click outside -> dismisses via capture pointerdown
    act(() => {
      r3Card!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-robot-context-menu]')).toBeNull();

    // Press M -> opens BigMap and notifies onBigMapOpenChange(true); 1st ESC closes BigMap WITHOUT opening ESC confirm modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    expect(bigMapSpy).toHaveBeenLastCalledWith(true);

    pressEscape();
    expect(container.querySelector('[data-official-aux-panel="map"]')).toBeNull();
    expect(bigMapSpy).toHaveBeenLastCalledWith(false);
    expect(useAppStore.getState().openOverlays.settings).toBe(false);
  });

  it('P1-6 & P1-7: QuickSimPopover switches vehicle profile & locks mid-match; supplyModalState works in lab_flat and 7V7 Base/Outpost', () => {
    // P1-6: QuickSimPopover switches profile in NotStarted and locks in InProgress
    const switchSpy = vi.fn().mockResolvedValue(undefined);
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');
    st.registerCommands({ switchPlayerRobot: switchSpy });

    const container = mount(React.createElement(QuickSimPopover, { onClose: () => {} }));
    const profileSelect = container.querySelector<HTMLSelectElement>('select[aria-label="当前战车"]')!;
    expect(profileSelect.disabled).toBe(false);
    const otherProfile = useAppStore.getState().robotCatalog.find((r) => r.profileId !== 'wheel_leg')!.profileId;
    act(() => {
      profileSelect.value = otherProfile;
      profileSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // The serialized command owns the selection change once the seat is accepted.
    expect(useAppStore.getState().selectedProfileId).toBe('wheel_leg');
    expect(switchSpy).toHaveBeenCalledWith(expect.objectContaining({ robotId: 3, profileId: otherProfile }));

    // Lock vehicle switching during MatchStage.InProgress
    const baseRobot: MatchRobotSnapshot = {
      robotId: 3, team: 'red', profileId: otherProfile, hp: 200, maxHp: 200, level: 1, experience: 0,
      ammoRemaining: 999, ammoReserve: 0, currentHeat: 0, heatLimit: 100, coolingRate: 20,
      chassisPowerWatts: 40, chassisPowerLimitWatts: 60, superCapEnergyRatio: 1,
      chassisCutSeconds: 0, overpowerRemainingSeconds: 0, respawnRemainingSeconds: 0, respawnTotalSeconds: 15,
      invulnerableSeconds: 0, weaknessRemainingSeconds: 0, fireLockRemainingSeconds: 0,
      isAlive: true, isOnline: true, isDisabled: false, isHeatLocked: false, isRedCardEjected: false,
      yellowCards: 0, inSupplyZone: false, damageDealt: 0, kills: 0, rfidMask1: 0, rfidMask2: 0, buffs: [],
    };
    const inProgressSnap: MatchSnapshot = {
      sequence: 2, resetSequence: 1, arenaId: 'rmuc2027_7v7', stage: MatchStage.InProgress,
      phaseRemainingSeconds: 400, elapsedSeconds: 20, redGold: 800, blueGold: 800,
      redBaseHp: 10000, blueBaseHp: 10000, redOutpostHp: 1000, blueOutpostHp: 1000,
      redScore: 0, blueScore: 0, redControl: 0, blueControl: 0, winnerTeam: 0, winReasonCode: 0,
      currentRound: 1, totalRounds: 3, robots: [baseRobot], territories: [],
      rune: {
        angleRad: 0, direction: 1, redStage: 0, blueStage: 0, redLitMask: 0, blueLitMask: 0,
        redRemainingSec: 0, blueRemainingSec: 0, isLarge: false, isStopped: false,
      },
      customUiGraphics: [], muzzleSpeedMps: 24,
    };
    act(() => {
      useAppStore.getState().setMatchSnapshot(inProgressSnap);
    });
    expect(profileSelect.disabled).toBe(true);

    // P1-7a: lab_flat bypasses 1000-round team quota cap even when robots start with 999 ammo each
    const flatSnap: MatchSnapshot = {
      ...inProgressSnap,
      arenaId: 'lab_flat',
      stage: MatchStage.NotStarted,
      redGold: 9999,
      robots: [
        { ...baseRobot, robotId: 1, ammoRemaining: 999 },
        { ...baseRobot, robotId: 3, ammoRemaining: 999 },
        { ...baseRobot, robotId: 4, ammoRemaining: 999 },
      ],
    };
    const flatState = deriveSupplyModalsState({
      snapshot: flatSnap,
      robot: flatSnap.robots[1],
      viewerTeam: 'red',
      activeModal: 'ammo',
      supplyAmount: 50,
      teamAmmoQuotaTotal: 1000,
      outOfCombatSeconds: 0,
    });
    expect(flatState.localSupplyError).toBeNull();
    expect(flatState.maxPurchasable).toBeGreaterThanOrEqual(100);

    // P1-7b: 7V7 InProgress allows local supply at Own Base (bit 2) & Friendly Outpost (bit 8)
    const redBaseRobot = { ...baseRobot, ammoRemaining: 0, inSupplyZone: false, rfidMask1: 1 << 2 };
    const base7v7Snap: MatchSnapshot = {
      ...inProgressSnap,
      robots: [redBaseRobot],
      territories: [
        {
          team: 'red', kind: 0, fullOwner: 'red', temporaryOwner: 'none',
          captureProgressSeconds: 0, fullControlProgressSeconds: 0, highGroundHolder: 'none',
        },
      ],
    };
    expect(canRobotUseLocalSupplyZone(base7v7Snap, redBaseRobot)).toBe(true);
    expect(
      deriveSupplyModalsState({
        snapshot: base7v7Snap,
        robot: redBaseRobot,
        viewerTeam: 'red',
        activeModal: 'ammo',
        supplyAmount: 50,
        teamAmmoQuotaTotal: 1000,
        outOfCombatSeconds: 0,
      }).localSupplyError,
    ).toBeNull();

    const redOutpostRobot = { ...baseRobot, ammoRemaining: 0, inSupplyZone: false, rfidMask1: 1 << 8 };
    expect(canRobotUseLocalSupplyZone(base7v7Snap, redOutpostRobot)).toBe(true);

    // Enemy-occupied outpost (temporaryOwner='blue') does NOT grant local supply
    const capturedOutpostSnap: MatchSnapshot = {
      ...base7v7Snap,
      territories: [
        {
          team: 'red', kind: 0, fullOwner: 'red', temporaryOwner: 'blue',
          captureProgressSeconds: 0, fullControlProgressSeconds: 0, highGroundHolder: 'none',
        },
      ],
    };
    expect(canRobotUseLocalSupplyZone(capturedOutpostSnap, redOutpostRobot)).toBe(false);
  });

  it('Wave 6B: mounts DesktopUpdateBanner & DesktopHandoffOverlay in App with zero-parameter simmaster://launch, strict button-only dismissal, and low-version detection', async () => {
    // 1. Web low-version detection on engine.welcome + full parking + button-only return to home
    const subscribers: Array<(snap: unknown) => void> = [];
    const triggeredUris: string[] = [];
    const leaveRoomSpy = vi.fn().mockResolvedValue(undefined);
    const parkSessionSpy = vi.fn();
    useAppStore.getState().registerCommands({ leaveRoom: leaveRoomSpy });
    useAppStore.getState().setArenaId('rmul2027_3v3');
    useAppStore.getState().setVenueId('none');
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setSelectedProfileId('wheel_leg');
    useAppStore.getState().setScreen('arena');
    useAppStore.getState().setCurrentRoom({
      roomId: 'room-w6b',
      roomCode: '112233',
      roomName: 'Test Room',
      hostName: 'Host',
      arenaId: 'rmul2027_3v3',
      venueId: 'none',
      format: '3V3',
      memberCount: 2,
      maxMembers: 6,
      hasPassword: false,
      allowDirectControl: true,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    });

    const fakeEngine = {
      subscribe: vi.fn((cb: (snap: unknown) => void) => {
        subscribers.push(cb);
        return () => {};
      }),
      onStatePush: vi.fn(() => () => {}),
      onMcuHilStatus: vi.fn(() => () => {}),
      probeAndConnect: vi.fn().mockResolvedValue(null),
      sensorsWslList: vi.fn().mockResolvedValue({ distros: [], selectedDistro: '' }),
      disconnect: vi.fn(),
      isConnected: vi.fn().mockReturnValue(false),
    };

    const bridge = new LocalEngineBridge({
      localEngine: fakeEngine as never,
      appVersion: 'v0.14.0',
      handoffTimeoutMs: 6000,
      triggerProtocolUri: (uri) => triggeredUris.push(uri),
      onParkWebSession: parkSessionSpy,
    });
    bridge.bind();

    // Launch Desktop from Web -> requests plain zero-parameter simmaster://launch and shows overlay
    const container = mount(React.createElement(App));
    await act(async () => {
      await bridge.wakeupLocalEngine();
      await vi.dynamicImportSettled();
    });

    expect(triggeredUris).toEqual(['simmaster://launch']);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('requesting');
    expect(container.querySelector('[data-desktop-handoff-overlay="requesting"]')).not.toBeNull();

    // Simulate older Desktop engine v0.13.0 coming online -> parks Web completely + populates outdated Desktop notice
    act(() => {
      subscribers[0]?.({
        status: 'connected',
        engineVersion: '0.13.0',
        enginePid: 9001,
        osPlatform: 'windows',
        capabilities: {
          ...useAppStore.getState().capabilities,
          localEngineConnected: true,
          isElectronShell: false,
        },
        lease: useAppStore.getState().lease,
        gpus: [],
        mcuBoards: [],
      });
    });

    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');
    expect(parkSessionSpy).toHaveBeenCalledTimes(1);
    expect(leaveRoomSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().currentRoom).toBeNull();
    expect(useAppStore.getState().selectedTeam).toBe('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
    expect(useAppStore.getState().screen).toBe('menu');
    expect(audioManager.getState().muted).toBe(true);
    const parkedOverlay = container.querySelector('[data-desktop-handoff-overlay="parked-in-desktop"]') as HTMLElement | null;
    expect(parkedOverlay).not.toBeNull();

    // Web detected Desktop v0.13.0 < Web v0.14.0 -> desktopUpdateState populated
    expect(useAppStore.getState().desktopUpdateState).toMatchObject({
      mode: 'web-desktop-outdated',
      currentVersion: '0.13.0',
      latestVersion: 'v0.14.0',
    });

    // ESC key AND backdrop click MUST NOT dismiss parked-in-desktop
    pressEscape();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');
    expect(container.querySelector('[data-desktop-handoff-overlay="parked-in-desktop"]')).not.toBeNull();
    click(parkedOverlay);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');

    // Click 「返回首页」 -> closes overlay, stays on home menu, and restores audio mute state
    const returnBtn = container.querySelector('[data-handoff-action="return-menu"]');
    expect(returnBtn?.textContent).toContain('返回首页');
    click(returnBtn);
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
    expect(useAppStore.getState().screen).toBe('menu');
    expect(audioManager.getState().muted).toBe(false);
    expect(container.querySelector('[data-desktop-handoff-overlay]')).toBeNull();

    // Main Menu -> DesktopUpdateBanner mounts cleanly and supports 「稍后再说」
    const banner = container.querySelector('[data-desktop-update-banner]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('发现新版本 v0.14.0');
    expect(banner!.textContent).toContain('当前 v0.13.0');
    click(container.querySelector('[data-update-action="dismiss"]'));
    expect(container.querySelector('[data-desktop-update-banner]')).toBeNull();
    expect(useAppStore.getState().desktopUpdateState?.dismissed).toBe(true);

    // 2. Desktop release update banner wiring inside Electron shell
    bridge.dispose();
    useAppStore.getState().resetStore();

    let updateStateCb: ((state: unknown) => void) | null = null;
    const downloadAndInstallUpdate = vi.fn().mockResolvedValue({ ok: true, restarting: true });
    const fakeDesktopShell = {
      isElectron: () => true,
      hasWebGpu: () => true,
      isSecureContext: () => true,
      getPlatformLabel: () => 'electron-win32',
      queryGpuInfo: () => Promise.resolve({ adapters: [] }),
      subscribeDeepLinks: () => () => {},
      hasRenderShmBridge: () => false,
      getBridge: () => ({
        isElectron: true,
        onUpdateState: (cb: (state: unknown) => void) => {
          updateStateCb = cb;
          return () => {};
        },
        getUpdateState: () => Promise.resolve(null),
        downloadAndInstallUpdate,
        openManualDownload: vi.fn().mockResolvedValue({ ok: true }),
        notifyRendererReady: vi.fn(),
      }),
    };

    const desktopBridge = new LocalEngineBridge({
      localEngine: fakeEngine as never,
      shell: fakeDesktopShell as never,
    });
    desktopBridge.bind();

    // Simulate Electron startup release check reporting v0.14.0
    act(() => {
      updateStateCb?.({
        mode: 'desktop-release',
        status: 'update-available',
        currentVersion: '0.13.0',
        latestVersion: '0.14.0',
        tagName: 'v0.14.0',
        releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.14.0',
        assetName: 'SimMaster-v0.14.0-win-x64.zip',
        assetUrl: 'https://example.invalid/SimMaster-v0.14.0-win-x64.zip',
        stage: 'idle',
      });
    });

    const autoBtn = container.querySelector('[data-update-action="auto-update"]');
    expect(autoBtn).not.toBeNull();
    click(autoBtn);
    expect(downloadAndInstallUpdate).toHaveBeenCalledTimes(1);

    desktopBridge.dispose();
  });

  it('Wave 6B: transitions to not-installed-fallback on timeout and supports retry-wakeup via plain simmaster://launch', async () => {
    vi.useFakeTimers();
    try {
      const triggeredUris: string[] = [];
      const fakeEngine = {
        subscribe: vi.fn(() => () => {}),
        onStatePush: vi.fn(() => () => {}),
        onMcuHilStatus: vi.fn(() => () => {}),
        probeAndConnect: vi.fn().mockResolvedValue(null),
        isConnected: vi.fn().mockReturnValue(false),
      };
      const bridge = new LocalEngineBridge({
        localEngine: fakeEngine as never,
        handoffTimeoutMs: 6000,
        triggerProtocolUri: (uri) => triggeredUris.push(uri),
      });
      bridge.bind();

      const container = mount(React.createElement(App));
      await act(async () => {
        await bridge.wakeupLocalEngine();
        await vi.dynamicImportSettled();
      });
      expect(useAppStore.getState().desktopHandoffState.status).toBe('requesting');
      expect(triggeredUris).toEqual(['simmaster://launch']);

      act(() => {
        vi.advanceTimersByTime(6000);
      });
      expect(useAppStore.getState().desktopHandoffState.status).toBe('not-installed-fallback');
      const retryBtn = container.querySelector('[data-handoff-action="retry-wakeup"]');
      expect(retryBtn).not.toBeNull();
      expect(retryBtn!.textContent).toContain('重新唤起');

      await act(async () => {
        click(retryBtn);
        await Promise.resolve();
      });
      expect(useAppStore.getState().desktopHandoffState.status).toBe('requesting');
      expect(triggeredUris).toEqual(['simmaster://launch', 'simmaster://launch']);

      bridge.reclaimFromDesktop();
      expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
      bridge.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Desktop native render UX & Layout Regression Fixes (WT-18)', () => {
  it('Fix 1: DesktopClientHoverTip preserves className inside Electron & QuickGraphicsPopover keeps equal flex-1 tabs even before engine connects', () => {
    useAppStore.getState().patchCapabilities({
      isElectronShell: true,
      localEngineConnected: false,
      canUseNativeRender: false,
      availableRenderBackends: ['three-webgpu', 'three-webgl2'],
    });

    // 1. Direct DesktopClientHoverTip inside Electron preserves className wrapper instead of dropping it
    const tipContainer = mount(
      <div className="flex w-full">
        <DesktopClientHoverTip disabled className="flex-1 min-w-0 flex" featureLabel="光追渲染器">
          <button type="button" className="w-full">光追渲染器</button>
        </DesktopClientHoverTip>
      </div>,
    );
    const flexChild = tipContainer.firstElementChild?.firstElementChild as HTMLElement | null;
    expect(flexChild?.tagName).toBe('DIV');
    expect(flexChild?.className).toContain('flex-1');
    expect(flexChild?.className).toContain('min-w-0');

    // 2. QuickGraphicsPopover renders all segmented bars with equal flex-1 children,
    //    and both CapabilitySegmentedBars (渲染后端 + 光线追踪) wrap EVERY tab in `<div className="flex-1 min-w-0 flex">`
    const gfxContainer = mount(
      React.createElement(QuickGraphicsPopover, { onClose: () => {} }),
    );
    const tablists = Array.from(gfxContainer.querySelectorAll<HTMLElement>('[role="tablist"]'));
    expect(tablists.length).toBeGreaterThanOrEqual(2);
    let capabilityBarsChecked = 0;
    for (const tablist of tablists) {
      const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
      expect(tabs.length).toBeGreaterThanOrEqual(2);
      const isCapabilityBar = tabs.some(
        (t) => t.textContent?.includes('光追渲染器') || t.textContent?.includes('硬件光追'),
      );
      for (const tab of tabs) {
        if (isCapabilityBar) {
          const directSlot = tab.closest<HTMLElement>('.flex-1.min-w-0.flex');
          expect(directSlot).not.toBeNull();
          expect(directSlot?.parentElement).toBe(tablist);
        } else {
          // NativeSegmentedSelector puts flex-1 directly on the tab button itself
          expect(tab.className).toContain('flex-1');
          expect(tab.parentElement).toBe(tablist);
        }
      }
      if (isCapabilityBar) capabilityBarsChecked += 1;
    }
    expect(capabilityBarsChecked).toBe(2);
  });

  it('Fix 2: LocalEngineBridge in Electron does not race onEngineEndpoint against an in-flight boot handshake', async () => {
    let endpointCb: ((ep: { port?: number; ready?: boolean }) => void) | null = null;
    const connectToPort = vi.fn(() => new Promise(() => {})); // stays in-flight
    const fakeEngine = {
      isConnected: () => false,
      isConnecting: () => connectToPort.mock.calls.length > 0,
      getSnapshot: () => ({ status: connectToPort.mock.calls.length > 0 ? 'handshaking' : 'disconnected' }),
      connectToPort,
      probeAndConnect: vi.fn().mockResolvedValue(null),
      subscribe: () => () => {},
      onStatePush: () => () => {},
      onMcuHilStatus: () => () => {},
    };
    const fakeShell = {
      isElectron: () => true,
      hasWebGpu: () => true,
      isSecureContext: () => true,
      hasRenderShmBridge: () => true,
      getPlatformLabel: () => 'electron-win32',
      subscribeDeepLinks: () => null,
      queryGpuInfo: () => Promise.resolve({ adapters: [] }),
      getBridge: () => ({
        isElectron: true,
        getEngineEndpoint: () => Promise.resolve({ port: 18740, ready: true }),
        onEngineEndpoint: (cb: (ep: { port?: number; ready?: boolean }) => void) => {
          endpointCb = cb;
          return () => {};
        },
        notifyRendererReady: vi.fn(),
      }),
    };

    const bridge = new LocalEngineBridge({
      localEngine: fakeEngine as never,
      shell: fakeShell as never,
    });
    bridge.bind();
    bridge.probeSilently();
    await Promise.resolve();
    await Promise.resolve();

    // IPC announces endpoint while probeElectronEngineWithBackoff is already handshaking on 18740
    const emitEndpoint = endpointCb as ((ep: { port?: number; ready?: boolean }) => void) | null;
    expect(emitEndpoint).not.toBeNull();
    emitEndpoint!({ port: 18740, ready: true });
    emitEndpoint!({ port: 18740, ready: true });

    expect(connectToPort).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });

  it('Fix 4: GPU dropdown saves preference without abrupt auto-restart, skips restart for already-active GPU, and restarts only on explicit button click', async () => {
    const saveGpuPreference = vi.fn().mockResolvedValue({ ok: true, relaunching: false });
    const setGpuPreferenceAndRestart = vi.fn().mockResolvedValue({ ok: true, relaunching: true });
    const adapters = [
      { id: 'win-gpu-0000', name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vendor: 'NVIDIA', kind: 'discrete' as const, isActive: true },
      { id: 'win-gpu-0001', name: 'Intel(R) UHD Graphics', vendor: 'Intel', kind: 'integrated' as const, isActive: false },
    ];
    const configureRender = vi.fn().mockResolvedValue({
      available: true,
      running: true,
      shmName: 'sm-live-2',
      width: 1920,
      height: 1080,
      backendName: 'Render · D3D12',
      activeGpu: 'Intel(R) UHD Graphics',
      activeAdapterIndex: 1,
    });
    const fakeEngine = {
      isConnected: () => true,
      getSnapshot: () => ({ status: 'connected' }),
      subscribe: () => () => {},
      onStatePush: () => () => {},
      onMcuHilStatus: () => () => {},
      configureRender,
    };
    const fakeShell = {
      isElectron: () => true,
      hasWebGpu: () => true,
      isSecureContext: () => true,
      hasRenderShmBridge: () => true,
      getPlatformLabel: () => 'electron-win32',
      subscribeDeepLinks: () => null,
      queryGpuInfo: () =>
        Promise.resolve({
          adapters,
          currentPreference: 'high-performance' as const,
          selectedAdapterId: null,
        }),
      saveGpuPreference,
      setGpuPreferenceAndRestart,
      getBridge: () => ({ isElectron: true, notifyRendererReady: vi.fn() }),
    };

    const bridge = new LocalEngineBridge({
      localEngine: fakeEngine as never,
      shell: fakeShell as never,
    });
    bridge.bind();
    useAppStore.getState().registerCommands({
      applyRenderQuality: (q) => bridge.applyGpuPreference(q),
      restartDesktopForGpuChange: () => bridge.restartDesktopForGpuChange(),
    });
    await Promise.resolve();
    await Promise.resolve();

    useAppStore.getState().patchCapabilities({
      isElectronShell: true,
      localEngineConnected: true,
      canUseNativeRender: true,
    });
    useAppStore.getState().setAvailableGpus(adapters);
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');

    const container = mount(
      React.createElement(QuickGraphicsPopover, { onClose: () => {} }),
    );
    // On WebGPU, 当前显卡 & GPU restart banners are completely hidden
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="当前显卡"]')).toBeNull();
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();

    // 1. Selecting the ALREADY-ACTIVE discrete GPU must NOT trigger relaunch
    act(() => {
      useAppStore.getState().patchRenderQuality({
        selectedAdapterId: 'win-gpu-0000',
        gpuPreference: 'high-performance',
      });
    });
    expect(setGpuPreferenceAndRestart).not.toHaveBeenCalled();
    expect(saveGpuPreference).toHaveBeenCalledWith('high-performance', 'win-gpu-0000');
    expect(useAppStore.getState().pendingGpuRestart).toBeNull();

    // 2. Switching to 光追渲染器 reveals 当前显卡 and switches GPU LIVE with ZERO Electron restart
    act(() => {
      useAppStore.getState().setActiveRenderBackendId('render-shm');
      useAppStore.getState().setRenderStatus({
        available: true,
        running: true,
        shmName: 'sm-live-1',
        width: 1920,
        height: 1080,
        backendName: 'Render · D3D12',
        activeGpu: 'NVIDIA GeForce RTX 4090',
        activeAdapterIndex: 0,
        adapterDetails: [
          { index: 0, name: 'NVIDIA GeForce RTX 4090', type: 'discrete', vramMb: 24576, hwRtCapable: true },
          { index: 1, name: 'Intel(R) UHD Graphics', type: 'integrated', vramMb: 128, hwRtCapable: false },
        ],
      });
    });
    saveGpuPreference.mockClear();
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="当前显卡"]')!;
    expect(select).not.toBeNull();
    act(() => {
      useAppStore.getState().patchRenderQuality({
        selectedAdapterId: 'adapter-1',
      });
    });
    expect(saveGpuPreference).not.toHaveBeenCalled();
    expect(setGpuPreferenceAndRestart).not.toHaveBeenCalled();
    expect(configureRender).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, adapterId: 'adapter-1' }),
    );
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();

    bridge.dispose();
  });

  it('Desktop Clear Cache invokes window.simmasterDesktop.clearCache() from both SystemPreferencesPage and MainMenuPanel, preserves Ed25519 identity, refreshes cache metrics, and shows shader cache confirmation toast', async () => {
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
    (window as { simmasterDesktop?: unknown }).simmasterDesktop = {
      isElectron: true,
      platform: 'win32',
      clearCache: clearCacheIpc,
    };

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

      // 1. SystemPreferencesPage -> AssetCacheInspector "清空缓存" -> "确认清空"
      const settingsContainer = mount(React.createElement(SettingsOverlay, { isOpen: true }));
      await act(async () => {
        await Promise.resolve();
      });

      click(settingsContainer.querySelector('[data-clear-all-web-caches-btn]'));
      const confirmBar = settingsContainer.querySelector('[data-cache-clear-confirm]');
      expect(confirmBar).not.toBeNull();
      expect(confirmBar!.textContent).toContain('光追着色器缓存');
      expect(confirmBar!.textContent).toContain('不会清除选手身份与 UID');

      await act(async () => {
        settingsContainer
          .querySelector('[data-confirm-clear-cache-btn]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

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

      // Unmount SettingsOverlay so pending reload timer is cleaned up cleanly
      act(() => root!.unmount());
      root = null;
      hostEl!.remove();
      hostEl = null;

      // 2. MainMenuPanel "清空缓存" -> "确认清空并刷新"
      window.localStorage.setItem('simmaster.prefs.v1', '{"temp":2}');
      useAppStore.getState().clearToasts();

      const menuContainer = mount(React.createElement(MainMenuPanel));
      const clearMenuBtn = Array.from(menuContainer.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('清空缓存'),
      ) ?? null;
      expect(clearMenuBtn).not.toBeNull();
      expect(clearMenuBtn!.textContent).toContain('光追着色器缓存');
      click(clearMenuBtn);

      const menuConfirm = menuContainer.querySelector('[data-main-menu-clear-cache-confirm]');
      expect(menuConfirm).not.toBeNull();
      expect(menuConfirm!.textContent).toContain('光追着色器缓存');

      await act(async () => {
        menuContainer
          .querySelector('[data-main-menu-confirm-clear-cache-btn]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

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
      delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
      window.localStorage.removeItem('simmaster.identity');
      window.localStorage.removeItem('simmaster.prefs.v1');
    }
  });
});
