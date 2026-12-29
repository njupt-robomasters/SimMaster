// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderStatus } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import {
  RT_STARTUP_COMPLETE_HOLD_MS,
  RT_STARTUP_DURATION_MS,
  RT_STARTUP_FADE_OUT_MS,
  RT_STARTUP_FINISH_DURATION_MS,
  RT_STARTUP_MAX_PENDING_PERCENT,
  beginRtStartupCompletion,
  computeRealProgressPercent,
  computeTargetPendingPercent,
  computeTimeCurvePercent,
  createRtStartupProgressState,
  didRayTracingStartupSucceed,
  stepRtStartupProgress,
} from '../rtStartupProgress';
import { RayTracingStartupOverlay } from '../RayTracingStartupOverlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRenderStatus(overrides: Partial<RenderStatus> = {}): RenderStatus {
  return {
    available: true,
    running: true,
    shmName: 'simmaster_fb_1',
    width: 1280,
    height: 720,
    backendName: 'Render · D3D12',
    activeGpu: 'NVIDIA GeForce RTX 4070',
    ...overrides,
  };
}

describe('rtStartupProgress pure math', () => {
  it('requires presentation by the requested native backend, even during rollback', () => {
    const renderStatus = makeRenderStatus({ startupStage: 'ready' });
    expect(didRayTracingStartupSucceed({ activeRenderBackendId: 'three-webgl2', renderStatus })).toBe(false);
    expect(didRayTracingStartupSucceed({
      activeRenderBackendId: 'render-shm', renderStatus: { running: true, startupStage: 'first_frame' },
    })).toBe(false);
    expect(didRayTracingStartupSucceed({ activeRenderBackendId: 'render-shm', renderStatus })).toBe(true);
  });

  it('advances smoothly along the 30-second ease-out curve and holds strictly at 99% past 30s', () => {
    expect(computeTimeCurvePercent(0)).toBe(0);
    expect(computeTimeCurvePercent(-100)).toBe(0);

    const samples = [2_000, 5_000, 10_000, 15_000, 20_000, 25_000, 29_500].map((t) =>
      computeTimeCurvePercent(t),
    );
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i]).toBeGreaterThan(samples[i - 1]);
      expect(samples[i]).toBeLessThan(RT_STARTUP_MAX_PENDING_PERCENT);
    }

    // Ease-out property: first 15s covers more than half of 99%
    expect(computeTimeCurvePercent(15_000)).toBeGreaterThan(55);
    expect(computeTimeCurvePercent(15_000)).toBeLessThan(85);

    // At 30s and beyond, strictly capped at 99% (never overflows to 100%)
    expect(computeTimeCurvePercent(RT_STARTUP_DURATION_MS)).toBe(99);
    expect(computeTimeCurvePercent(45_000)).toBe(99);
    expect(computeTimeCurvePercent(120_000)).toBe(99);
  });

  it('blends real progress with the time curve monotonically and never exceeds 99% before ready', () => {
    // Real progress leads ahead of time curve
    expect(computeRealProgressPercent({ startupStage: 'shaders', startupProgress: 0.65 })).toBe(65);
    expect(
      computeTargetPendingPercent(
        2_000,
        { startupStage: 'shaders', startupProgress: 0.65 },
        10,
      ),
    ).toBe(65);

    // Even if native sends startupProgress=1 while still pending, cap strictly at 99%
    expect(computeRealProgressPercent({ startupStage: 'ready', startupProgress: 1 })).toBe(99);
    expect(
      computeTargetPendingPercent(2_000, { startupStage: 'ready', startupProgress: 1 }, 50),
    ).toBe(99);

    // Never resets backwards when a lower realProgress arrives
    expect(
      computeTargetPendingPercent(
        2_000,
        { startupStage: 'arenas', startupProgress: 0.2 },
        72,
      ),
    ).toBe(72);

    // Falls back to current/total ratio when startupProgress is omitted
    expect(
      computeRealProgressPercent({
        startupStage: 'shaders',
        startupCurrent: 4,
        startupTotal: 9,
      }),
    ).toBeCloseTo(40, 5);
  });

  it('holds cleanly at 99% when compiling past 30 seconds without regressing or hitting 100%', () => {
    let state = createRtStartupProgressState('running');
    for (let t = 0; t < 45_000; t += 100) {
      const next = stepRtStartupProgress(state, 100, {
        status: { startupStage: 'shaders', startupProgress: 0.85, startupCurrent: 8, startupTotal: 9 },
      });
      expect(next.displayPercent).toBeGreaterThanOrEqual(state.displayPercent);
      expect(next.displayPercent).toBeLessThanOrEqual(99);
      state = next;
    }
    expect(state.phase).toBe('running');
    expect(state.displayPercent).toBe(99);
  });

  it('accelerates smoothly to 100% over ~300ms on early completion (4s warm / 22s cold) and fades out cleanly', () => {
    // Simulate warm cache completing early at 4 seconds
    let state = createRtStartupProgressState('running');
    for (let t = 0; t < 4_000; t += 16) {
      state = stepRtStartupProgress(state, 16);
    }
    expect(state.displayPercent).toBeGreaterThan(15);
    expect(state.displayPercent).toBeLessThan(40);

    state = beginRtStartupCompletion(state);
    expect(state.phase).toBe('completing');
    const startPct = state.finishStartPercent;

    // Halfway through 300ms ease-out acceleration: significantly closer to 100%
    const mid = stepRtStartupProgress(state, RT_STARTUP_FINISH_DURATION_MS / 2);
    expect(mid.phase).toBe('completing');
    expect(mid.displayPercent).toBeGreaterThan((startPct + 100) / 2);
    expect(mid.displayPercent).toBeLessThan(100);

    // End of 300ms acceleration: reaches 100% and enters fading hold
    const atEnd = stepRtStartupProgress(mid, RT_STARTUP_FINISH_DURATION_MS / 2);
    expect(atEnd.phase).toBe('fading');
    expect(atEnd.displayPercent).toBe(100);
    expect(atEnd.opacity).toBe(1);

    // During brief 100% hold, stays opaque
    const duringHold = stepRtStartupProgress(atEnd, RT_STARTUP_COMPLETE_HOLD_MS * 0.5);
    expect(duringHold.phase).toBe('fading');
    expect(duringHold.opacity).toBe(1);

    // Mid-fade opacity drops smoothly
    const midFade = stepRtStartupProgress(
      duringHold,
      RT_STARTUP_COMPLETE_HOLD_MS * 0.5 + RT_STARTUP_FADE_OUT_MS * 0.5,
    );
    expect(midFade.phase).toBe('fading');
    expect(midFade.opacity).toBeGreaterThan(0.1);
    expect(midFade.opacity).toBeLessThan(0.9);

    // End of fade transitions cleanly to done with opacity 0
    const finished = stepRtStartupProgress(midFade, RT_STARTUP_FADE_OUT_MS);
    expect(finished.phase).toBe('done');
    expect(finished.opacity).toBe(0);
    expect(finished.displayPercent).toBe(100);
  });
});

const emptyDictLoader = async () => ({});

describe('RayTracingStartupOverlay component', () => {
  let hostEl: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    useAppStore.getState().resetStore();
    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(() => {
    vi.useRealTimers();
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

  it('renders objective ZH copy and live real i/N shader compilation progress', async () => {
    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={true}
            activeRenderBackendIdOverride="three-webgpu"
            renderStatusOverride={makeRenderStatus({
              startupStage: 'shaders',
              startupProgress: 0.44,
              startupCurrent: 4,
              startupTotal: 9,
              startupColdCompile: true,
            })}
          />
        </I18nProvider>,
      );
    });

    const overlay = hostEl!.querySelector('[data-rt-startup-overlay]');
    expect(overlay).not.toBeNull();
    expect(overlay?.textContent).toContain('正在启动光追渲染器');
    expect(overlay?.textContent).toContain(
      '首次编译着色器可能较慢',
    );
    expect(hostEl!.querySelector('[data-rt-startup-stage]')?.textContent).toContain(
      '正在编译着色器 (4 / 9)',
    );
    expect(hostEl!.querySelector('[data-rt-startup-percent]')?.textContent).toBe('44%');
  });

  it('renders EN copy and switches across arenas and accel stages accurately', async () => {
    const renderWith = async (status: RenderStatus) => {
      await act(async () => {
        root!.render(
          <I18nProvider language="en-US" loadDictionary={emptyDictLoader}>
            <RayTracingStartupOverlay
              renderStartingOverride={true}
              activeRenderBackendIdOverride="three-webgpu"
              renderStatusOverride={status}
            />
          </I18nProvider>,
        );
      });
    };

    await renderWith(
      makeRenderStatus({
        startupStage: 'shaders',
        startupProgress: 0.33,
        startupCurrent: 3,
        startupTotal: 9,
        startupColdCompile: true,
      }),
    );
    expect(hostEl!.textContent).toContain('Starting Ray Tracing Renderer');
    expect(hostEl!.textContent).toContain(
      'First-time shader compilation may take longer.',
    );
    expect(hostEl!.querySelector('[data-rt-startup-stage]')?.textContent).toContain(
      'Compiling shaders (3 / 9)',
    );

    await renderWith(makeRenderStatus({ startupStage: 'shaders', startupProgress: 0, startupCurrent: 0, startupTotal: 9 }));
    expect(hostEl!.querySelector('[data-rt-startup-stage]')?.textContent).toContain('Compiling shaders (0 / 9)');
    await renderWith(makeRenderStatus({ startupStage: 'first_frame', startupProgress: 0.94 }));
    expect(hostEl!.querySelector('[data-rt-startup-stage]')?.textContent).toContain('Waiting for first frame…');
    expect(hostEl!.querySelector('[data-rt-startup-hint]')).toBeNull();

    await renderWith(makeRenderStatus({ startupStage: 'arenas', startupProgress: 0.68 }));
    expect(hostEl!.querySelector('[data-rt-startup-stage]')?.textContent).toContain(
      'Loading arena assets…',
    );

    await renderWith(makeRenderStatus({ startupStage: 'accel', startupProgress: 0.82 }));
    expect(hostEl!.querySelector('[data-rt-startup-stage]')?.textContent).toContain(
      'Building ray tracing acceleration structures…',
    );
  });

  it('caps at 99% past 30s, accelerates to 100% on completion, and fades out cleanly', async () => {
    vi.useFakeTimers();

    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={true}
            activeRenderBackendIdOverride="three-webgpu"
            renderStatusOverride={makeRenderStatus({
              startupStage: 'shaders',
              startupProgress: 0.5,
              startupCurrent: 5,
              startupTotal: 9,
            })}
          />
        </I18nProvider>,
      );
    });

    // Advance 35 seconds while still compiling -> must cap strictly at 99%
    act(() => {
      vi.advanceTimersByTime(35_000);
    });
    expect(hostEl!.querySelector('[data-rt-startup-percent]')?.textContent).toBe('99%');

    // Finish startup (backend switches to render-shm, renderStarting becomes false)
    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={false}
            activeRenderBackendIdOverride="render-shm"
            renderStatusOverride={makeRenderStatus({
              startupStage: 'ready',
              startupProgress: 1,
            })}
          />
        </I18nProvider>,
      );
    });

    // After 320ms completion acceleration, reaches 100%
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(hostEl!.querySelector('[data-rt-startup-percent]')?.textContent).toBe('100%');

    // After hold + fade-out, unmounts cleanly
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(hostEl!.querySelector('[data-rt-startup-overlay]')).toBeNull();
  });

  it('accelerates smoothly to 100% and fades out when warm-cache startup finishes early at 4s', async () => {
    vi.useFakeTimers();

    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={true}
            activeRenderBackendIdOverride="three-webgpu"
            renderStatusOverride={makeRenderStatus({
              startupStage: 'arenas',
              startupProgress: 0.1,
              startupColdCompile: false,
            })}
          />
        </I18nProvider>,
      );
    });

    // Advance 4 seconds (warm cache fast launch)
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    const pctAt4s = Number(
      hostEl!.querySelector('[data-rt-startup-percent]')?.textContent?.replace('%', '') ?? '0',
    );
    expect(pctAt4s).toBeGreaterThanOrEqual(15);
    expect(pctAt4s).toBeLessThan(45);

    // Finish early at 4s
    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={false}
            activeRenderBackendIdOverride="render-shm"
            renderStatusOverride={makeRenderStatus({
              startupStage: 'ready',
              startupProgress: 1,
              startupColdCompile: false,
            })}
          />
        </I18nProvider>,
      );
    });

    // Mid-acceleration (~150ms): visibly accelerating past 4s value toward 100%
    act(() => {
      vi.advanceTimersByTime(150);
    });
    const pctMid = Number(
      hostEl!.querySelector('[data-rt-startup-percent]')?.textContent?.replace('%', '') ?? '0',
    );
    expect(pctMid).toBeGreaterThan(pctAt4s + 20);
    expect(pctMid).toBeLessThanOrEqual(100);

    // Complete 300ms acceleration -> hits 100%
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(hostEl!.querySelector('[data-rt-startup-percent]')?.textContent).toBe('100%');

    // Hold + fade out -> unmounts cleanly
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(hostEl!.querySelector('[data-rt-startup-overlay]')).toBeNull();
  });

  it('dismisses immediately without faking 100% when startup is canceled or fails', async () => {
    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={true}
            activeRenderBackendIdOverride="three-webgpu"
            renderStatusOverride={makeRenderStatus({
              running: false,
              startupStage: 'arenas',
              startupProgress: 0.15,
            })}
          />
        </I18nProvider>,
      );
    });
    expect(hostEl!.querySelector('[data-rt-startup-overlay]')).not.toBeNull();

    // Startup fails/cancels: renderStarting flips false while still on three-webgpu
    await act(async () => {
      root!.render(
        <I18nProvider language="zh-CN" loadDictionary={emptyDictLoader}>
          <RayTracingStartupOverlay
            renderStartingOverride={false}
            activeRenderBackendIdOverride="three-webgpu"
            renderStatusOverride={makeRenderStatus({ running: false, startupStage: null })}
          />
        </I18nProvider>,
      );
    });

    expect(hostEl!.querySelector('[data-rt-startup-overlay]')).toBeNull();
  });
});
