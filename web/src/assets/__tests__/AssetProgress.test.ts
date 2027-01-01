import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress } from '@/contracts';
import { createBundleResult } from '../assetLoad';
import { AssetProgressChannel, BundleProgress, type BundleRequest } from '../assetProgress';

const request: BundleRequest = {
  primaryBundleId: 'scene', phaseLabel: 'Loading', blocking: false, canCancel: true, maxPercent: 95,
};

afterEach(() => { vi.restoreAllMocks(); });

describe('asset progress', () => {
  it('throttles streaming updates, revises pending bytes for late cache hits, and reserves the assembly range', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const frames: AssetLoadProgress[] = [];
    const result = createBundleResult(['scene'], 2, 500);
    const meter = new BundleProgress(request, result, 250, progress => frames.push(progress));
    meter.update('first', true);
    meter.record(100);
    now.mockReturnValue(1044);
    meter.update('first', false);
    expect(frames).toHaveLength(1);
    now.mockReturnValue(1045);
    meter.update('first', false);
    expect(frames.at(-1)).toMatchObject({
      percent: 19, downloadedBytes: 100, totalBytes: 500, speedBytesPerSec: 1000, canCancel: true,
    });

    result.cachedFileCount = 1;
    result.cachedBytes = 300;
    now.mockReturnValue(1251);
    meter.record(50);
    meter.update('first', false);
    expect(frames.at(-1)).toMatchObject({
      percent: 71.3, downloadedBytes: 150, totalBytes: 200, speedBytesPerSec: 500, cachedFileCount: 1,
    });
    meter.record(50);
    result.downloadedFileCount = 1;
    meter.update('', true);
    expect(frames.at(-1)).toMatchObject({
      percent: 95, downloadedBytes: 200, totalBytes: 200, canCancel: false, downloadedFileCount: 1,
    });
  });

  it('reports file progress for zero-byte bundles and replays the active snapshot to late subscribers', () => {
    const channel = new AssetProgressChannel();
    const result = createBundleResult(['scene'], 2, 0);
    const meter = new BundleProgress(request, result, 500, progress => channel.publish(progress));
    result.downloadedFileCount = 1;
    meter.update('second', true);
    const observer = vi.fn();
    const off = channel.subscribe(observer);
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ percent: 47.5, currentFile: 'second' }));
    meter.update('second', true, 'unavailable');
    expect(channel.value?.error).toBe('unavailable');
    channel.publish(null);
    expect(observer).toHaveBeenLastCalledWith(null);
    off();
    meter.update('', true);
    expect(observer).toHaveBeenCalledTimes(3);
    channel.dispose();
  });
});
