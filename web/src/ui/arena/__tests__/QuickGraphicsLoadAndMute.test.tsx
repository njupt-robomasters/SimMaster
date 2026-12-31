// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress, RenderStats } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '../GlobalTopChromeView';
import {
  QuickGraphicsPopover,
  resolveGraphicsLoadTelemetry,
} from '../QuickGraphicsPopover';

vi.mock('@/ui/ArenaViewport', () => ({
  ArenaViewport: () => React.createElement('div', { 'data-mock-arena-viewport': 'true' }),
}));

let mockSplashProgress: AssetLoadProgress | null = null;
vi.mock('@/app/SimMasterRuntime', () => ({
  simMasterRuntime: {
    getLastLoadProgress: () => mockSplashProgress,
    subscribeLoadProgress: (cb: (p: AssetLoadProgress | null) => void) => {
      cb(mockSplashProgress);
      return () => {};
    },
    bootstrap: () => Promise.resolve(),
    cancelActiveAssetLoad: () => {},
  },
}));

import { App } from '@/App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  return hostEl;
}

function makeStats(patch: Partial<RenderStats> = {}): RenderStats {
  return {
    backendId: 'three-webgpu',
    backendBadge: 'Three.js · WebGPU',
    gpuName: 'Mock GPU',
    fps: 60,
    frameTimeMs: 16.67,
    gpuUtilizationPct: null,
    renderWorkMs: null,
    drawCalls: 120,
    triangles: 45000,
    activeArenaId: 'rmuc2027_7v7',
    ...patch,
  };
}

beforeEach(() => {
  mockSplashProgress = null;
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  mockSplashProgress = null;
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
});

describe('Part 1: QuickGraphicsPopover strict 3-tier GPU utilization / estimated render load / FPS-only fallback', () => {
  it('Tier 1: displays GPU XX% when native GPU utilization is provided (takes priority over renderWorkMs)', () => {
    const stats = makeStats({ fps: 60, frameTimeMs: 16.67, gpuUtilizationPct: 48.4, renderWorkMs: 6.2 });
    expect(resolveGraphicsLoadTelemetry(stats)).toEqual({
      kind: 'gpu',
      label: 'GPU 48%',
      percent: 48,
    });

    useAppStore.getState().setRenderStats(stats);
    const container = mount(<QuickGraphicsPopover onClose={() => {}} />);
    expect(container.querySelector('[data-quick-graphics-fps]')?.textContent).toBe('60 FPS');
    expect(container.querySelector('[data-quick-graphics-load]')?.textContent).toBe('GPU 48%');
    expect(container.textContent).not.toContain('16.7 ms');
    expect(container.textContent).not.toContain('负载');
  });

  it('Tier 2: displays 负载 XX% from real renderWorkMs / frameIntervalMs (and falls back to 1000/fps when frameTimeMs is 0)', () => {
    const statsWithInterval = makeStats({
      fps: 60,
      frameTimeMs: 16.67,
      gpuUtilizationPct: null,
      renderWorkMs: 5.0,
    });
    expect(resolveGraphicsLoadTelemetry(statsWithInterval)).toEqual({
      kind: 'estimated',
      label: '负载 30%',
      percent: 30,
    });

    const statsWithFpsFallback = makeStats({
      fps: 60,
      frameTimeMs: 0,
      gpuUtilizationPct: undefined,
      renderWorkMs: 4.0,
    });
    expect(resolveGraphicsLoadTelemetry(statsWithFpsFallback)).toEqual({
      kind: 'estimated',
      label: '负载 24%',
      percent: 24,
    });

    // Clamps to 0..100 when renderWorkMs exceeds frameIntervalMs
    expect(
      resolveGraphicsLoadTelemetry(
        makeStats({ fps: 60, frameTimeMs: 16.67, renderWorkMs: 24.0 }),
      ),
    ).toEqual({
      kind: 'estimated',
      label: '负载 100%',
      percent: 100,
    });

    const html = renderToStaticMarkup(
      React.createElement(I18nProvider, {
        language: 'zh-CN',
        children: React.createElement(QuickGraphicsPopover, {
          onClose: () => {},
          renderStatsOverride: statsWithInterval,
        }),
      }),
    );
    expect(html).toContain('60 FPS');
    expect(html).toContain('负载 30%');
    expect(html).not.toContain('16.7 ms');
    expect(html).not.toContain('GPU 30%');
  });

  it('Tier 3: hides load & ms completely when neither native GPU % nor real renderWorkMs is available (shows ONLY XX FPS)', () => {
    const unmeasuredStats = makeStats({
      fps: 60,
      frameTimeMs: 16.67,
      gpuUtilizationPct: null,
      renderWorkMs: null,
    });
    expect(resolveGraphicsLoadTelemetry(unmeasuredStats)).toBeNull();
    expect(
      resolveGraphicsLoadTelemetry(
        makeStats({ fps: 60, frameTimeMs: 16.67, gpuUtilizationPct: -1, renderWorkMs: 0 }),
      ),
    ).toBeNull();

    useAppStore.getState().setRenderStats(unmeasuredStats);
    const container = mount(<QuickGraphicsPopover onClose={() => {}} />);
    const fpsEl = container.querySelector('[data-quick-graphics-fps]');
    expect(fpsEl?.textContent).toBe('60 FPS');
    expect(container.querySelector('[data-quick-graphics-load]')).toBeNull();
    const headerRow = fpsEl!.parentElement!;
    expect(headerRow.textContent?.trim()).toBe('60 FPS');
    expect(headerRow.textContent).not.toContain('ms');
    expect(headerRow.textContent).not.toContain('%');
  });
});

describe('Part 2 (App integration): SplashView update notice during silent full-reload-updated', () => {
  it('passes updateReason and renders amber update notice + clickable asset link even when bootDecision.silent is true', () => {
    mockSplashProgress = {
      phaseLabel: '预加载核心与 RMUC 2027 7V7 赛场',
      bundleId: 'arena_rmuc2027_7v7',
      currentFile: 'arenas/rmuc2027_7v7/field.glb',
      downloadedBytes: 1_048_576,
      totalBytes: 4_194_304,
      percent: 42,
      speedBytesPerSec: 2_097_152,
      cachedFileCount: 5,
      totalFileCount: 12,
      updatedFileCount: 2,
      isBlocking: true,
      canCancel: false,
      error: null,
    };
    useAppStore.getState().setBootDecision({
      mode: 'full-reload-updated',
      skipSplash: false,
      reason: 'app-or-assets-updated',
      fallbackScreen: 'menu',
      previousVersion: '0.13.0',
      nextVersion: '0.14.0',
      manifestHash: 'mf-new',
      silent: true,
    });

    const container = mount(<App />);
    const updateNotice = container.querySelector('[data-splash-update-notice]');
    expect(updateNotice).not.toBeNull();
    expect(updateNotice!.textContent).toContain('检测到资源更新');

    const assetPath = container.querySelector<HTMLElement>('[data-splash-asset-path]');
    expect(assetPath).not.toBeNull();
    expect(assetPath!.tagName).toBe('SPAN');
    expect(assetPath!.textContent).toBe('assets/arenas/rmuc2027_7v7/field.glb');
    expect(container.querySelector('[data-splash-asset-link]')).toBeNull();
    expect(container.querySelector('[data-splash-asset-name]')).toBeNull();
    expect(container.querySelector('[data-version-updated-modal="true"]')).toBeNull();
  });
});

describe('Part 3: Top-right muted speaker icon uses clean neutral cool-slate style everywhere', () => {
  const FORBIDDEN_MUDDY_COLOR_RE =
    /E8848E|E63946|F4A261|F4C461|D4942A|bg-red|bg-rose|bg-amber|bg-yellow|text-red|text-rose|text-amber|text-yellow/i;

  it('applies crisp neutral cool-slate muted styling with zero red/yellow fill in both Arena and Menu/Settings top-chrome', () => {
    useAppStore.getState().patchAudioConfig({ enabled: false });

    // Arena top-chrome (`showRobotPill: true`)
    const arenaEl = mount(<GlobalTopChromeView showRobotPill inline />);
    const arenaAudioBtn = arenaEl.querySelector<HTMLButtonElement>('[data-top-chrome-audio-btn]');
    const arenaMutedIcon = arenaAudioBtn?.querySelector('[data-muted-speaker-icon]');
    expect(arenaAudioBtn).not.toBeNull();
    expect(arenaAudioBtn!.getAttribute('data-audio-muted')).toBe('true');
    expect(arenaAudioBtn!.className).not.toMatch(FORBIDDEN_MUDDY_COLOR_RE);
    expect(arenaMutedIcon).not.toBeNull();
    expect(arenaMutedIcon!.getAttribute('class') ?? '').toContain('text-[#94A3B8]');
    expect(arenaMutedIcon!.getAttribute('class') ?? '').not.toMatch(FORBIDDEN_MUDDY_COLOR_RE);

    act(() => root!.unmount());
    hostEl!.remove();
    root = null;
    hostEl = null;

    // Main Menu / Settings top-chrome (`showRobotPill: false`)
    const menuEl = mount(
      <>
        <GlobalTopChromeView showRobotPill={false} inline />
      </>,
    );
    const menuAudioBtn = menuEl.querySelector<HTMLButtonElement>('[data-top-chrome-audio-btn]');
    expect(menuAudioBtn).not.toBeNull();
    expect(menuAudioBtn!.className).not.toMatch(FORBIDDEN_MUDDY_COLOR_RE);
    const allMutedIcons = Array.from(menuEl.querySelectorAll('[data-muted-speaker-icon]'));
    expect(allMutedIcons).toHaveLength(1);
    for (const icon of allMutedIcons) {
      const cls = icon.getAttribute('class') ?? '';
      expect(cls).toContain('text-[#94A3B8]');
      expect(cls).not.toMatch(FORBIDDEN_MUDDY_COLOR_RE);
    }
  });
});

describe('GPU controls in the quick graphics panel', () => {
  it('reports the current adapter separately from the native preference without a restart prompt', async () => {
    useAppStore.getState().patchCapabilities({
      isElectronShell: true, localEngineConnected: true, canUseNativeRender: true,
      availableRenderBackends: ['three-webgpu', 'three-webgl2', 'render-shm'],
    });
    useAppStore.getState().setRenderStatus({
      available: true, running: true, shmName: 'simmaster_fb_1', width: 1920, height: 1080,
      backendName: 'Render · D3D12', activeGpu: 'NVIDIA GeForce RTX 4090',
      activeAdapterId: 'dxgi:493846',
      adapterDetails: [
        { id: 'dxgi:9701', vendorId: 0x8086, deviceId: 0x4680, index: 0, name: 'Intel(R) UHD Graphics 770', type: 'integrated', vramMb: 128, hwRtCapable: false },
        { id: 'dxgi:493846', vendorId: 0x10de, deviceId: 0x2684, index: 1, name: 'NVIDIA GeForce RTX 4090', type: 'discrete', vramMb: 24576, hwRtCapable: true },
      ],
    });
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');
    const container = mount(<QuickGraphicsPopover onClose={() => {}} />);
    await act(async () => Promise.resolve());
    expect(container.textContent).toContain('光追渲染器');
    expect(container.textContent).not.toContain('本地渲染器');
    expect(container.querySelector('[data-native-render-gpu-section]')).toBeNull();
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();

    act(() => { useAppStore.getState().setRenderStarting(true); });
    const startingTab = container.querySelector<HTMLButtonElement>('[data-backend-starting="true"]')!;
    expect(startingTab.textContent?.trim()).toBe('光追渲染器');
    expect(startingTab.getAttribute('aria-busy')).toBe('true');
    const webgpuTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
      .find((button) => button.textContent?.trim() === 'WebGPU')!;
    expect(webgpuTab.disabled).toBe(false);

    act(() => {
      useAppStore.getState().setRenderStarting(false);
      useAppStore.getState().setActiveRenderBackendId('render-shm');
    });
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="渲染显卡"]')!;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe('');
    expect(Array.from(select.options, (o) => [o.value, o.textContent])).toEqual([
      ['', '自动选择显卡'],
      ['dxgi:9701', 'Intel(R) UHD Graphics 770 (仅光栅)'],
      ['dxgi:493846', 'NVIDIA GeForce RTX 4090 (支持硬件光追)'],
    ]);
    expect(container.textContent).toContain('NVIDIA GeForce RTX 4090 · 10DE:2684');
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();
    act(() => {
      useAppStore.getState().patchRenderQuality({ selectedAdapterId: 'dxgi:97654' });
      useAppStore.getState().setRenderStatus({ ...useAppStore.getState().renderStatus, adapterFallback: true });
    });
    expect(select.value).toBe('dxgi:97654');
    expect(select.selectedOptions[0].disabled).toBe(true);
    expect(container.textContent).toContain('所选显卡不可用，已自动选卡');
    expect(container.textContent).toContain('NVIDIA GeForce RTX 4090 · 10DE:2684');
  });

  it.each(['three-webgl2', 'three-webgpu'] as const)('shows the read-only %s device between the backend and FPS rows', async (id) => {
    useAppStore.getState().setActiveRenderBackendId(id);
    const source = id === 'three-webgl2' ? 'WEBGL_debug_renderer_info' : 'GPUDevice.adapterInfo';
    const container = mount(<QuickGraphicsPopover
      onClose={() => {}} defaultQualityDetailsOpen
      renderStatsOverride={makeStats({ backendId: id, gpuName: 'Apple M4', gpuSource: source })}
    />, 'en-US');
    await act(async () => Promise.resolve());
    const web = container.querySelector('[data-web-gpu-section]')!;
    expect(web.querySelector('select')).toBeNull();
    expect(web.textContent).toContain('Current GPUApple M4');
    expect(web.textContent).not.toContain(source);
    expect(container.textContent).not.toContain('GPU power preference');
    expect(container.querySelector('[data-gpu-rebuild]')).toBeNull();
    expect(container.querySelector('[data-rt-details-panel]')).toBeNull();
    expect(container.textContent).toMatch(/渲染后端.*Current GPU.*帧率上限/);
  });

  it('starts in WebGL2 after a GPU crash and refuses a WebGPU retry until the shell acknowledges it', async () => {
    const attempt = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    const previous = Object.getOwnPropertyDescriptor(window, 'simmasterDesktop');
    Object.defineProperty(window, 'simmasterDesktop', {
      configurable: true, value: { isElectron: true, webGpuRecovery: 'gpu-crash', webGpuAttempt: attempt },
    });
    try {
      useAppStore.getState().resetStore();
      useAppStore.getState().setLanguage('zh-CN');
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgl2');
      expect(useAppStore.getState().renderStats.backendBadge).toBe('WebGL2');
      const container = mount(<QuickGraphicsPopover onClose={() => {}} />);
      await act(async () => Promise.resolve());
      expect(container.querySelector('[data-webgpu-recovery]')?.textContent).toBe('GPU 进程异常退出，已切换至 WebGL2');
      expect(attempt).not.toHaveBeenCalled();
      const tab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
        .find((button) => button.textContent?.trim() === 'WebGPU')!;
      act(() => tab.click());
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgl2');
      expect(useAppStore.getState().toastNotifications.at(-1)?.message).toBe('无法重试 WebGPU');
      act(() => tab.click());
      const retryNotices = () => useAppStore.getState().toastNotifications.filter(t => t.message === '无法重试 WebGPU');
      expect(retryNotices()).toHaveLength(1);
      act(() => tab.click());
      expect(attempt.mock.calls).toEqual([['retry', 0], ['retry', 0], ['retry', 0]]);
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgpu');
      expect(container.querySelector('[data-webgpu-recovery]')).toBeNull();
      expect(retryNotices()).toHaveLength(0);
    } finally {
      if (previous) Object.defineProperty(window, 'simmasterDesktop', previous);
      else Reflect.deleteProperty(window, 'simmasterDesktop');
    }
  });
});

it('shows an off fallback without overwriting the hardware preference', async () => {
  const state = useAppStore.getState();
  state.patchCapabilities({ localEngineConnected: true, canUseNativeRender: true });
  state.setActiveRenderBackendId('render-shm');
  state.patchRenderQuality({ rayTracing: true, planarReflections: true });
  state.setRenderStatus({ ...state.renderStatus, running: true, hwRtCapable: false, rayFallback: 'off' });
  const container = mount(<QuickGraphicsPopover onClose={() => {}} />);
  await act(async () => Promise.resolve());
  const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role=tab]'));
  const hardware = tabs.find(tab => tab.textContent?.trim() === '硬件光追')!;
  expect(hardware.disabled).toBe(true);
  expect(hardware.closest('[role=tablist]')?.querySelector('[aria-selected=true]')?.textContent?.trim()).toBe('关闭');
  expect(container.querySelector('[data-rt-details-panel]')).toBeNull();
  expect(useAppStore.getState().renderQuality.rayTracing).toBe(true);
});

it('uses renderer capabilities for reflection controls, and keeps native resolution tied to the display', async () => {
  const state = useAppStore.getState();
  state.patchCapabilities({ localEngineConnected: true, canUseNativeRender: true });
  state.setActiveRenderBackendId('render-shm');
  state.patchRenderQuality({ preset: 'high', rayTracing: false, planarReflections: true });
  state.setRenderStatus({
    ...state.renderStatus, running: true, hwRtCapable: true,
    supportsPlanarReflections: false,
  });
  const container = mount(<QuickGraphicsPopover onClose={() => {}} defaultQualityDetailsOpen />);
  const selected = () => hardware().closest('[role=tablist]')?.querySelector('[aria-selected=true]')?.textContent?.trim();
  const quality = () => container.querySelector('[data-quality-details-panel]')?.textContent;
  const hardware = () => Array.from(container.querySelectorAll<HTMLButtonElement>('button[role=tab]'))
    .find(tab => tab.textContent?.trim() === '硬件光追')!;
  expect(container.textContent).not.toContain('平面反射');
  expect(container.textContent).not.toContain('模拟光追');
  expect(quality()).not.toContain('渲染分辨率倍率');
  expect(selected()).toBe('关闭');
  expect(hardware().disabled).toBe(false);
  act(() => hardware().click());
  expect(selected()).toBe('硬件光追');
  act(() => state.patchRenderQuality({ preset: 'low' }));
  expect(hardware().disabled).toBe(true);
  expect(selected()).toBe('关闭');
  expect(quality()).not.toContain('实时阴影');
  expect(quality()).not.toContain('泛光');
  expect(quality()).toContain('多重采样');
  act(() => state.patchRenderQuality({ preset: 'high' }));
  expect(selected()).toBe('硬件光追');
  act(() => state.setActiveRenderBackendId('three-webgpu'));
  await act(async () => Promise.resolve());
  expect(quality()).toContain('渲染分辨率倍率');
  expect(quality()).not.toContain('平面反射');
  expect(selected()).toBe('关闭');
  expect(useAppStore.getState().renderQuality.rayTracing).toBe(true);
});

function preset(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button[role=tab]'))
    .find(tab => tab.textContent?.trim() === label)!;
}

it('keeps quality, reflections and imaging controls in their own sections', async () => {
  const panel = mount(<QuickGraphicsPopover onClose={vi.fn()} defaultQualityDetailsOpen defaultImagingDetailsOpen />);
  await act(async () => Promise.resolve());
  const quality = panel.querySelector('[data-quality-details-panel]')!;
  expect(quality.classList.contains('grid-cols-2')).toBe(false);
  expect(quality.textContent).toMatch(/渲染分辨率倍率.*实时阴影.*多重采样/);
  expect(quality.textContent).not.toMatch(/平面反射|泛光/);
  expect(panel.querySelector('[data-imaging-details-panel]')?.textContent).toMatch(/灯条辉光.*灯条泛光.*泛光强度.*泛光阈值/);
  expect(panel.textContent).not.toMatch(/自定义|模拟光追|光追细节|显卡电源偏好|重建上下文|识别来源/);
});

it.each([
  ['直播', 'clean', 68], ['图传', 'fpv-link', 82], ['海康', 'hikvision-low-exp', 56],
] as const)('restores %s imaging and FOV on re-click and after switching away', async (label, profile, fov) => {
  const panel = mount(<QuickGraphicsPopover onClose={vi.fn()} defaultImagingDetailsOpen />);
  await act(async () => Promise.resolve());
  const state = useAppStore.getState;
  const choose = (value: string) => act(() => preset(panel, value).click());
  choose(label);
  const defaults = state().renderQuality;
  expect(defaults).toMatchObject({ mainImaging: { ispProfile: profile }, bloom: true, cameraFovDeg: fov });
  for (const switchAway of [false, true]) {
    act(() => state().patchRenderQuality({
      mainImaging: { ...defaults.mainImaging, saturation: 0.4, bloomStrength: 0.2, gainDb: 4 },
      cameraFovDeg: 90, bloom: false, previewAimbotCamera: false,
    }));
    expect(preset(panel, label).getAttribute('aria-selected')).toBe('true');
    if (switchAway) choose(label === '直播' ? '图传' : '直播');
    choose(label);
    expect(state().renderQuality).toEqual(defaults);
  }
});

it.each([
  ['低', 0.75, false, false], ['中', 1, true, false], ['高', 1, true, true], ['极致', 1.25, true, true],
] as const)('restores %s quality without resetting other groups', async (label, scale, shadows, msaa) => {
  const state = useAppStore.getState;
  state().patchRenderQuality({ cameraFovDeg: 91, bloom: false, planarReflections: false });
  const panel = mount(<QuickGraphicsPopover onClose={vi.fn()} />);
  await act(async () => Promise.resolve());
  const choose = (value: string) => act(() => preset(panel, value).click());
  choose(label);
  for (const switchAway of [false, true]) {
    act(() => state().patchRenderQuality({ renderScale: 1.5, shadows: !shadows, msaa: !msaa }));
    if (switchAway) choose(label === '低' ? '高' : '低');
    choose(label);
    expect(state().renderQuality).toMatchObject({
      renderScale: scale, shadows, msaa, cameraFovDeg: 91, bloom: false, planarReflections: false,
    });
  }
});

it('reapplies reflection choices even when the active tab masks a saved hardware preference', async () => {
  const state = useAppStore.getState;
  state().patchRenderQuality({ rayTracing: true, planarReflections: false, bloom: false, cameraFovDeg: 74 });
  const panel = mount(<QuickGraphicsPopover onClose={vi.fn()} />);
  await act(async () => Promise.resolve());
  expect(preset(panel, '关闭').getAttribute('aria-selected')).toBe('true');
  for (const label of ['关闭', '平面反射', '关闭']) {
    act(() => preset(panel, label).click());
    expect(state().renderQuality).toMatchObject({
      rayTracing: false, planarReflections: label === '平面反射', bloom: false, cameraFovDeg: 74,
    });
  }
});
