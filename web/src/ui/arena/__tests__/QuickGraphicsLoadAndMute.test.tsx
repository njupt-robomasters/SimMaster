// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress, RenderStats } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '../GlobalTopChromeView';
import { QuickAudioPopover } from '../QuickAudioPopover';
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

    const assetLink = container.querySelector<HTMLAnchorElement>('[data-splash-asset-link]');
    expect(assetLink).not.toBeNull();
    expect(assetLink!.getAttribute('target')).toBe('_blank');
    expect(assetLink!.getAttribute('rel')).toBe('noopener noreferrer');
    expect(assetLink!.getAttribute('href')).toBe(
      new URL('./assets/arenas/rmuc2027_7v7/field.glb', window.location.href).href,
    );
    expect(assetLink!.className).toContain('pointer-events-auto');
    expect(container.querySelector('[data-version-updated-modal="true"]')).toBeNull();
  });
});

describe('Part 3: Top-right muted speaker icon uses clean neutral cool-slate style everywhere', () => {
  const FORBIDDEN_MUDDY_COLOR_RE =
    /E8848E|E63946|F4A261|F4C461|D4942A|bg-red|bg-rose|bg-amber|bg-yellow|text-red|text-rose|text-amber|text-yellow/i;

  it('applies crisp neutral cool-slate muted styling with zero red/yellow fill in both Arena and Menu/Settings top-chrome & QuickAudioPopover', () => {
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

    // Main Menu / Settings top-chrome (`showRobotPill: false`) + QuickAudioPopover
    const menuEl = mount(
      <>
        <GlobalTopChromeView showRobotPill={false} inline />
        <QuickAudioPopover onClose={() => {}} />
      </>,
    );
    const menuAudioBtn = menuEl.querySelector<HTMLButtonElement>('[data-top-chrome-audio-btn]');
    expect(menuAudioBtn).not.toBeNull();
    expect(menuAudioBtn!.className).not.toMatch(FORBIDDEN_MUDDY_COLOR_RE);
    const allMutedIcons = Array.from(menuEl.querySelectorAll('[data-muted-speaker-icon]'));
    expect(allMutedIcons).toHaveLength(2);
    for (const icon of allMutedIcons) {
      const cls = icon.getAttribute('class') ?? '';
      expect(cls).toContain('text-[#94A3B8]');
      expect(cls).not.toMatch(FORBIDDEN_MUDDY_COLOR_RE);
    }
  });
});

describe('Part 4 (WT-58): 光追渲染器 label, instant 启动中… feedback, GPU selector visibility & legacy format', () => {
  it('completely hides 当前显卡 and restart banner on WebGPU/WebGL2, and shows legacy-formatted SimRender adapters on 光追渲染器', () => {
    useAppStore.getState().patchCapabilities({
      isElectronShell: true,
      localEngineConnected: true,
      canUseNativeSimRender: true,
      availableRenderBackends: ['three-webgpu', 'three-webgl2', 'simrender-shm'],
    });
    useAppStore.getState().setSimRenderStatus({
      available: true,
      running: true,
      shmName: 'simmaster_fb_1',
      width: 1920,
      height: 1080,
      backendName: 'SimRender · D3D12',
      activeGpu: 'NVIDIA GeForce RTX 4090',
      activeAdapterIndex: 1,
      adapterDetails: [
        { index: 0, name: 'Intel(R) UHD Graphics 770', type: 'integrated', vramMb: 128, hwRtCapable: false },
        { index: 1, name: 'NVIDIA GeForce RTX 4090', type: 'discrete', vramMb: 24576, hwRtCapable: true },
      ],
    });
    useAppStore.getState().setPendingGpuRestart({
      adapterId: 'win-gpu-0001',
      adapterLabel: 'Intel(R) UHD Graphics 770',
      gpuPreference: 'low-power',
      restarting: false,
    });

    // 1. On WebGPU: 当前显卡 section & restart notice are completely hidden; backend tab is 光追渲染器
    useAppStore.getState().setActiveRenderBackendId('three-webgpu');
    const container = mount(<QuickGraphicsPopover onClose={() => {}} />);
    expect(container.textContent).toContain('光追渲染器');
    expect(container.textContent).not.toContain('本地渲染器');
    expect(container.querySelector('select[aria-label="当前显卡"]')).toBeNull();
    expect(container.querySelector('[data-simrender-gpu-section]')).toBeNull();
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();

    // 2. While 光追渲染器 is starting: displays 光追渲染器 (启动中…) with WebGPU/WebGL2 still clickable
    act(() => {
      useAppStore.getState().setSimRenderStarting(true);
    });
    const startingTab = container.querySelector<HTMLButtonElement>('[data-backend-starting="true"]');
    expect(startingTab).not.toBeNull();
    expect(startingTab!.textContent).toContain('光追渲染器 (启动中…)');
    const webgpuTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === 'WebGPU',
    )!;
    expect(webgpuTab.disabled).toBe(false);

    // 3. When 光追渲染器 is active: 当前显卡 appears with exact legacy format, defaults to discrete GPU, zero 自动选择显卡, zero restart banner
    act(() => {
      useAppStore.getState().setSimRenderStarting(false);
      useAppStore.getState().setActiveRenderBackendId('simrender-shm');
    });
    const gpuSelect = container.querySelector<HTMLSelectElement>('select[aria-label="当前显卡"]');
    expect(gpuSelect).not.toBeNull();
    expect(gpuSelect!.disabled).toBe(false);
    expect(gpuSelect!.value).toBe('adapter-1');
    const optionTexts = Array.from(gpuSelect!.options).map((o) => o.textContent);
    expect(optionTexts).toEqual([
      'Intel(R) UHD Graphics 770 (仅光栅)',
      'NVIDIA GeForce RTX 4090 (支持硬件光追)',
    ]);
    expect(optionTexts.join(' ')).not.toContain('独显');
    expect(optionTexts.join(' ')).not.toContain('核显');
    expect(optionTexts.join(' ')).not.toContain('自动选择显卡');
    expect(container.querySelector('[data-gpu-restart-notice]')).toBeNull();
  });
});
