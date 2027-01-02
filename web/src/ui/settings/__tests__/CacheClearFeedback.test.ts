// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClearWebCachesResult } from '@/identity';
import {
  cancelPendingPostClearCacheReloadForTest,
  resolveClearCacheOutcome,
  schedulePostClearCacheReload,
} from '../cacheClearFeedback';

const mockT = (key: string, ...args: Array<string | number>) => `${key}:${args.join(',')}`;

function makeResult(desktopResult: ClearWebCachesResult['desktopResult']): ClearWebCachesResult {
  return {
    clearedCacheNames: [],
    deletedIndexedDbNames: ['simmaster-assets'],
    preservedIndexedDbNames: ['simmaster-identity'],
    removedLocalStorageKeys: [],
    preservedLocalStorageKeys: [],
    removedSessionStorageKeys: [],
    unregisteredServiceWorkers: 0,
    desktopResult,
    identityPreserved: true,
    reloaded: false,
  };
}

describe('cacheClearFeedback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    cancelPendingPostClearCacheReloadForTest();
  });

  afterEach(() => {
    cancelPendingPostClearCacheReloadForTest();
    vi.useRealTimers();
  });

  it('reloads on clean Web or Desktop cache clears', () => {
    const web = resolveClearCacheOutcome(makeResult(null), mockT, true);
    expect(web.kind).toBe('success');
    expect(web.shouldReload).toBe(true);

    const desktopOk = resolveClearCacheOutcome(
      makeResult({
        ok: true,
        clearedBytes: 4096,
        deletedFiles: 2,
        shaderCacheCleared: true,
        shaderCachePath: 'C:/cache/shaders',
        lockedFilesCount: 0,
        restartRequired: false,
      }),
      mockT,
      true,
    );
    expect(desktopOk.kind).toBe('success');
    expect(desktopOk.shouldReload).toBe(true);
  });

  it('does NOT force reload when desktop cache clear fails, has locked files, or requires restart', () => {
    const locked = resolveClearCacheOutcome(
      makeResult({
        ok: false,
        clearedBytes: 0,
        deletedFiles: 0,
        shaderCacheCleared: false,
        shaderCachePath: null,
        lockedFilesCount: 3,
        restartRequired: true,
      }),
      mockT,
      false,
    );
    expect(locked.kind).toBe('warning');
    expect(locked.shouldReload).toBe(false);

    const failed = resolveClearCacheOutcome(
      makeResult({
        ok: false,
        clearedBytes: 0,
        deletedFiles: 0,
        shaderCacheCleared: false,
        shaderCachePath: null,
        lockedFilesCount: 0,
        error: 'EACCES: permission denied',
      }),
      mockT,
      true,
    );
    expect(failed.kind).toBe('error');
    expect(failed.shouldReload).toBe(false);
    expect(failed.message).toContain('EACCES');

    const restartOnly = resolveClearCacheOutcome(
      makeResult({
        ok: true,
        clearedBytes: 1024,
        deletedFiles: 1,
        shaderCacheCleared: true,
        shaderCachePath: null,
        lockedFilesCount: 0,
        restartRequired: true,
      }),
      mockT,
      true,
    );
    expect(restartOnly.kind).toBe('warning');
    expect(restartOnly.shouldReload).toBe(false);
  });

  it('fires module-level reload timer even if caller unmounts before 650ms', () => {
    const reload = vi.fn();
    schedulePostClearCacheReload(650, reload);
    vi.advanceTimersByTime(649);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
