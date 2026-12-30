import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('WebGPU process recovery', () => {
  it('can rebuild the same backend without changing the preferred backend', () => {
    const previous = useAppStore.getState();
    previous.rebuildRenderContext();
    expect(useAppStore.getState().renderContextRevision).toBe(previous.renderContextRevision + 1);
    expect(useAppStore.getState().activeRenderBackendId).toBe(previous.activeRenderBackendId);
  });

  it('allows web-only sessions without IPC or shared cross-tab crash state', async () => {
    const { beginWebGpuAttempt, webGpuRecoveryReason } = await import('../WebGpuRecovery');
    expect(webGpuRecoveryReason()).toBeNull();
    const attempt = beginWebGpuAttempt()!;
    attempt.ready();
    attempt.dispose();
  });

  it('tracks a superseded probe separately and signals each lifecycle change once', async () => {
    const webGpuAttempt = vi.fn(() => true);
    vi.stubGlobal('window', { simmasterDesktop: { isElectron: true, webGpuAttempt } });
    const { beginWebGpuAttempt } = await import('../WebGpuRecovery');
    const stale = beginWebGpuAttempt()!;
    const active = beginWebGpuAttempt()!;
    stale.dispose();
    stale.ready();
    active.ready();
    active.ready();
    active.dispose();
    active.dispose();
    expect(webGpuAttempt.mock.calls).toEqual([
      ['begin', 1], ['begin', 2], ['dispose', 1], ['ready', 2], ['dispose', 2],
    ]);
  });

  it.each(['gpu-crash', 'renderer-crash', 'interrupted'])('blocks automatic probes after %s', async (reason) => {
    const webGpuAttempt = vi.fn(() => true);
    vi.stubGlobal('window', { simmasterDesktop: { isElectron: true, webGpuAttempt, webGpuRecovery: reason } });
    const { beginWebGpuAttempt, retryWebGpu, webGpuRecoveryReason } = await import('../WebGpuRecovery');
    const { initialWebBackend } = await import('@/app/WebGpuRecovery');
    expect(initialWebBackend()).toBe('three-webgl2');
    expect(initialWebBackend('three-webgpu')).toBe('three-webgl2');
    expect(initialWebBackend('render-shm')).toBe('three-webgl2');
    expect(webGpuRecoveryReason()).toBe(reason);
    expect(beginWebGpuAttempt()).toBeNull();
    expect(webGpuAttempt).not.toHaveBeenCalled();
    webGpuAttempt.mockReturnValueOnce(false);
    expect(retryWebGpu()).toBe(false);
    expect(beginWebGpuAttempt()).toBeNull();
    expect(retryWebGpu()).toBe(true);
    expect(webGpuAttempt).toHaveBeenLastCalledWith('retry', 0);
    expect(initialWebBackend()).toBe('three-webgpu');
    expect(initialWebBackend('three-webgl2')).toBe('three-webgl2');
    expect(webGpuRecoveryReason()).toBeNull();
    expect(beginWebGpuAttempt()).not.toBeNull();
    expect(webGpuAttempt).toHaveBeenLastCalledWith('begin', 1);
  });

  it('uses the running desktop hint before hydration and never applies an unconfirmed change to another context', async () => {
    const { contextPowerPreference } = await import('../WebGpuRecovery');
    expect(contextPowerPreference('low-power')).toBe('low-power');
    vi.stubGlobal('window', { simmasterDesktop: { isElectron: true, appliedGpuPreference: 'auto' } });
    expect(contextPowerPreference('high-performance')).toBe('auto');
    expect(contextPowerPreference('low-power')).toBe('auto');
    vi.stubGlobal('window', { simmasterDesktop: { isElectron: true, appliedGpuPreference: 'low-power' } });
    expect(contextPowerPreference('high-performance')).toBe('low-power');
  });

  it('never starts a probe after a negative acknowledgement', async () => {
    vi.stubGlobal('window', { simmasterDesktop: { isElectron: true, webGpuAttempt: () => false } });
    const { beginWebGpuAttempt } = await import('../WebGpuRecovery');
    expect(beginWebGpuAttempt()).toBeNull();
  });
});
