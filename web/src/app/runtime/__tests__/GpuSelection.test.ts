// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuPreference } from '@/contracts';
import { PlatformShellAdapter } from '@/app/PlatformShellAdapter';
import { createInitialDataState, useAppStore } from '@/store';
import { EngineContext } from '../EngineContext';
import { GpuSelection } from '../GpuSelection';

beforeEach(() => {
  window.localStorage.clear();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  window.localStorage.clear();
  useAppStore.getState().resetStore();
});

function setup(currentPreference: GpuPreference = 'auto', appliedPreference: GpuPreference = 'auto') {
  const save = vi.fn(async (_pref: GpuPreference) => ({ ok: true }));
  const restart = vi.fn(async (_pref: GpuPreference) => ({ ok: true, relaunching: true, cancelled: false }));
  const get = vi.fn(async () => ({ currentPreference, appliedPreference }));
  const shell = new PlatformShellAdapter(() => ({
    isElectron: true,
    getGpuPreference: get,
    saveGpuPreference: save,
    setGpuPreferenceAndRestart: restart,
  }));
  const gpu = new GpuSelection(new EngineContext({ shell, localEngine: {} as never }));
  useAppStore.getState().registerCommands({
    applyRenderQuality: (quality) => gpu.applyGpuPreference(quality),
  });
  gpu.bind();
  return { gpu, save, restart, get };
}

const state = useAppStore.getState;

describe('desktop GPU preference and native device identity', () => {
  it('hydrates saved and applied preferences separately on reload and only restarts on request', async () => {
    state().patchRenderQuality({ selectedAdapterId: 'metal:18446744073709551615' });
    const { gpu, save, restart } = setup('low-power', 'auto');
    await vi.waitFor(() => expect(state().pendingGpuRestart?.gpuPreference).toBe('low-power'));
    expect(state().renderQuality.selectedAdapterId).toBe('metal:18446744073709551615');
    expect(state().renderQuality.gpuPreference).toBe('low-power');
    expect(save).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    restart.mockResolvedValueOnce({ ok: false, relaunching: false, cancelled: true });
    await gpu.restartDesktopForGpuChange();
    expect(state().pendingGpuRestart?.restarting).toBe(false);
    expect(state().toastNotifications).toHaveLength(0);
    await Promise.all([gpu.restartDesktopForGpuChange(), gpu.restartDesktopForGpuChange()]);
    expect(restart.mock.calls).toEqual([['low-power'], ['low-power']]);
    expect(state().pendingGpuRestart?.restarting).toBe(true);
    gpu.dispose();
  });

  it('serializes rapid changes and clears pending when reverting to the running preference', async () => {
    const { gpu, save, restart } = setup();
    await vi.waitFor(() => expect(state().renderQuality.gpuPreference).toBe('auto'));
    let release!: (result: { ok: boolean }) => void;
    save.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    state().patchRenderQuality({ gpuPreference: 'high-performance' });
    state().patchRenderQuality({ gpuPreference: 'auto' });
    expect(save.mock.calls).toEqual([['high-performance']]);
    release({ ok: true });
    await vi.waitFor(() => expect(save.mock.calls).toEqual([['high-performance'], ['auto']]));
    expect(state().pendingGpuRestart).toBeNull();
    await gpu.restartDesktopForGpuChange();
    expect(restart).not.toHaveBeenCalled();
    gpu.dispose();
  });


  it('waits for the last write before re-enabling restart and recovers from a rejected relaunch', async () => {
    const { gpu, save, restart } = setup('low-power', 'auto');
    await vi.waitFor(() => expect(state().pendingGpuRestart?.gpuPreference).toBe('low-power'));
    let release!: (result: { ok: boolean }) => void;
    save.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    state().patchRenderQuality({ gpuPreference: 'high-performance' });
    state().patchRenderQuality({ gpuPreference: 'low-power' });
    expect(state().pendingGpuRestart).toBeNull();
    await gpu.restartDesktopForGpuChange();
    expect(restart).not.toHaveBeenCalled();
    release({ ok: true });
    await vi.waitFor(() => expect(state().pendingGpuRestart?.gpuPreference).toBe('low-power'));
    expect(save.mock.calls).toEqual([['high-performance'], ['low-power']]);
    restart.mockRejectedValueOnce(new Error('Unsuccessful relaunch'));
    await gpu.restartDesktopForGpuChange();
    expect(state().pendingGpuRestart?.restarting).toBe(false);
    expect(state().toastNotifications.at(-1)?.message).toBe('无法重启桌面端');
    gpu.dispose();
  });

  it('reverts a rejected save without losing the native selection or producing a restart prompt', async () => {
    const { gpu, save } = setup();
    await vi.waitFor(() => expect(state().renderQuality.gpuPreference).toBe('auto'));
    save.mockResolvedValueOnce({ ok: false });
    state().patchRenderQuality({ gpuPreference: 'low-power', selectedAdapterId: 'dxgi:928372' });
    await vi.waitFor(() => expect(state().renderQuality.gpuPreference).toBe('auto'));
    expect(state().pendingGpuRestart).toBeNull();
    expect(state().toastNotifications.at(-1)?.message).toBe('显卡偏好保存失败');
    expect(save).toHaveBeenCalledTimes(1);
    expect(createInitialDataState(true).renderQuality.selectedAdapterId).toBe('dxgi:928372');
    gpu.dispose();
  });

  it('ignores delayed desktop replies after disposing the runtime', async () => {
    const { gpu, save } = setup();
    gpu.dispose();
    await Promise.resolve();
    await Promise.resolve();
    expect(state().renderQuality.gpuPreference).toBe('high-performance');
    expect(save).not.toHaveBeenCalled();
  });

  it.each(['dxgi:18446744073709551615', 'metal:4294967281', 'vulkan:0123456789abcdef0123456789abcdef'])(
    'persists %s without coercing a 64-bit identifier into a JS number',
    (selectedAdapterId) => {
      state().patchRenderQuality({ selectedAdapterId, gpuPreference: 'low-power' });
      const restored = createInitialDataState(true);
      expect(restored.renderQuality.selectedAdapterId).toBe(selectedAdapterId);
      expect(restored.renderQuality.gpuPreference).toBe('low-power');
      expect(restored.renderContextRevision).toBe(0);
    },
  );

  it.each(['adapter-1', 'win-gpu-0000', '10de:2b85:1', 'dxgi:18446744073709551616', 'vulkan:1234'])(
    'never restores transient or invalid ID %s',
    (selectedAdapterId) => {
      window.localStorage.setItem('simmaster.prefs.v1', JSON.stringify({ version: 1, renderQuality: { selectedAdapterId } }));
      expect(createInitialDataState(true).renderQuality.selectedAdapterId).toBeNull();
    },
  );
});
