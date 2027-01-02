import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssetProgressChannel } from '@/assets/assetProgress';
import { makeVisualKey } from '../bundleCatalogResolver';
import { LoadProgress } from '../loading/LoadProgress';
import { ViewportReadiness } from '../loading/ViewportReadiness';

const arena = 'rmul2027_3v3';
const venue = 'shenzhen_bay_sports_center_gymnasium';
const key = makeVisualKey(arena, venue);

afterEach(() => {
  vi.useRealTimers();
});

describe('viewport readiness', () => {
  it('keeps the simulation barriers independent when one waiter times out', async () => {
    vi.useFakeTimers();
    const { restoreSession, switchSession } = new ViewportReadiness();
    restoreSession.begin();
    switchSession.begin();
    const first = restoreSession.wait(30);
    const second = restoreSession.wait(90);
    const switched = switchSession.wait(100);

    await vi.advanceTimersByTimeAsync(30);
    await first;
    expect(restoreSession.pending).toBe(true);
    expect(vi.getTimerCount()).toBe(2);
    switchSession.resolve();
    await switched;
    expect(switchSession.pending).toBe(false);
    expect(restoreSession.pending).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    restoreSession.resolve();
    await second;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('routes a failed presentation only to waiters for that arena and venue', async () => {
    vi.useFakeTimers();
    const viewport = new ViewportReadiness();
    const indoor = viewport.waitForArenaVisualReady(arena, venue);
    const outdoor = viewport.waitForArenaVisualReady(arena, 'none');
    const other = viewport.waitForArenaVisualReady('lab_flat', venue);
    viewport.notifyArenaVisualFailure(arena, 'none', 'decode');
    expect(await outdoor).toBe(false);
    expect(await viewport.waitForArenaVisualReady(arena, 'none')).toBe(false);
    expect(vi.getTimerCount()).toBe(2);

    viewport.notifyArenaVisualReady(arena, venue);
    expect(await indoor).toBe(true);
    expect(viewport.activeKey).toBe(key);
    expect(viewport.failure).toBeNull();
    viewport.invalidateArenaVisualReady();
    const retry = viewport.waitForArenaVisualReady(arena, venue);
    viewport.dispose();
    expect(await Promise.all([other, retry])).toEqual([false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a viewport mounted just before bootstrap share the startup download', async () => {
    const viewport = new ViewportReadiness();
    const ready = vi.fn();
    let initialized = false;
    const waiting = viewport.waitForBootAssetsReady(() => initialized).then(ready);
    initialized = true;
    await Promise.resolve();
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    viewport.resolveBootAssetsReady();
    await waiting;
    await viewport.waitForBootAssetsReady(() => true);
    expect(ready).toHaveBeenCalledOnce();
  });

  it('detaches a replaced viewport without unregistering its successor', async () => {
    const viewport = new ViewportReadiness();
    const old = viewport.attachViewportBootDriver();
    const next = viewport.attachViewportBootDriver();
    const staleModel = vi.fn(async () => {});
    const currentModel = vi.fn(async () => {});
    const unsubscribe = viewport.subscribeArenaAssetsReady(vi.fn(), staleModel);
    const dispose = viewport.subscribeArenaAssetsReady(vi.fn(), currentModel);
    old();
    old();
    unsubscribe();
    expect(viewport.hasViewportBootDriver()).toBe(true);
    await Promise.all(viewport.prepareEntryModels('wheel_leg'));
    expect(staleModel).not.toHaveBeenCalled();
    expect(currentModel).toHaveBeenCalledWith('wheel_leg');
    dispose();
    next();
    expect(viewport.hasArenaListeners).toBe(false);
    expect(viewport.hasViewportBootDriver()).toBe(false);
  });
});

describe('loading overlay', () => {
  it('protects the initial splash and the final GPU milestones from idle transfer updates', () => {
    const viewport = new ViewportReadiness();
    const transfers = new AssetProgressChannel();
    const initial = {
      phaseLabel: 'startup', bundleId: 'core', currentFile: '', percent: 0,
      downloadedBytes: 0, totalBytes: 0, speedBytesPerSec: 0,
      cachedFileCount: 0, totalFileCount: 0, updatedFileCount: 0,
      isBlocking: true, canCancel: false, error: null,
    };
    const progress = new LoadProgress(viewport, new AbortController().signal, initial);
    progress.beginStartup();
    progress.bindAssets({ onProgress: listener => transfers.subscribe(listener) });
    expect(progress.current).toBe(initial);
    transfers.publish({ ...initial, percent: 70 });
    expect(progress.current?.percent).toBe(70);
    viewport.resolveBootAssetsReady();
    progress.reportRestoreProgress({ percent: 96, phaseLabel: 'present' });
    transfers.publish(null);
    transfers.publish({ ...initial, percent: 80 });
    expect(progress.current).toMatchObject({ percent: 96, phaseLabel: 'present' });
    progress.reportRestoreProgress({ percent: 100 });
    expect(progress.current?.percent).toBe(99);
    progress.finishStartup(vi.fn());
    progress.dispose();
    transfers.publish(initial);
    expect(progress.current).toBeNull();
  });

  it('preserves the preview progress when it is promoted to match entry', () => {
    const viewport = new ViewportReadiness();
    const progress = new LoadProgress(viewport, new AbortController().signal, null);
    progress.beginSwitchProgress(1, key, 'arena', 'preview');
    progress.reportArenaSwitchProgress(key, { percent: 55 });
    progress.beginEntry(key);
    progress.reportArenaSwitchProgress(key, { percent: 100 });
    expect(progress.current?.percent).toBe(65);
    viewport.notifyArenaVisualReady(arena, venue);
    progress.finishPreview(1);
    progress.beginSwitchProgress(2, key, 'arena', 'entry');
    progress.advanceSwitchProgress(1, { percent: 100, phaseLabel: 'stale' });
    progress.reportArenaSwitchProgress(makeVisualKey(arena, 'none'), { percent: 99 });
    progress.clearSwitchProgress(1);
    expect(progress.current).toMatchObject({ phaseLabel: 'entry', percent: 65 });
    progress.advanceSwitchProgress(2, { percent: 100 });
    expect(progress.current?.percent).toBe(100);
    progress.finishEntry();
    expect(progress.current).toBeNull();
  });

  it('ignores stale vehicle updates and cancellation while a later vehicle is loading', () => {
    const progress = new LoadProgress(new ViewportReadiness(), new AbortController().signal, null);
    const old = progress.beginTransientTaskProgress('first');
    const current = progress.beginTransientTaskProgress('second', 'model.glb', 40);
    progress.updateTransientTaskProgress(100, 'stale', undefined, old);
    progress.endTransientTaskProgress(old);
    progress.updateTransientTaskProgress(25, 'decoding', undefined, current);
    expect(progress.current).toMatchObject({ phaseLabel: 'decoding', currentFile: 'model.glb', percent: 40 });
    progress.endTransientTaskProgress(current);
    expect(progress.current).toBeNull();
  });
});
