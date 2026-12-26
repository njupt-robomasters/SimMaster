// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetCacheSummary, AssetLoadProgress } from '@/contracts';
import { assetManager, type BundleLoadResult, type DownloadAllBundlesOptions } from '@/assets';
import { I18nProvider, type SupportedLanguage } from '@/i18n';
import { useAppStore } from '@/store';
import { AssetCacheInspector } from '../AssetCacheInspector';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(
  node: React.ReactElement,
  language: SupportedLanguage = 'zh-CN',
): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  return hostEl;
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function makeSnapshot(files: Array<{ path: string; sizeBytes: number; cached: boolean }>) {
  const cachedFiles = files.filter((f) => f.cached).length;
  const cachedBytes = files.filter((f) => f.cached).reduce((s, f) => s + f.sizeBytes, 0);
  const totalBytes = files.reduce((s, f) => s + f.sizeBytes, 0);
  return {
    origin: 'https://sim.example.com',
    manifestUrl: 'https://sim.example.com/assets/manifest.json',
    appVersion: '0.14.0',
    generatedAtIso: '2026-12-26T00:00:00.000Z',
    storageBackend: 'indexeddb' as const,
    folders: [
      {
        dirPath: 'arenas/rmuc2027_7v7/',
        cachedFiles,
        totalFiles: files.length,
        cachedBytes,
        totalBytes,
        files: files.map((f, idx) => ({
          path: f.path,
          sizeBytes: f.sizeBytes,
          sha256: `sha256_${idx}_00000000`,
          compression: 'br',
          cached: f.cached,
          fullUrl: `https://sim.example.com/assets/${f.path}`,
        })),
      },
    ],
  };
}

function makeSummary(
  cachedFiles: number,
  totalFiles: number,
  cachedBytes: number,
  totalBytes: number,
): AssetCacheSummary {
  return {
    totalCachedBytes: cachedBytes,
    totalCachedFiles: cachedFiles,
    bundles: [
      {
        bundleId: 'core',
        cachedFiles,
        totalFiles,
        cachedBytes,
        totalBytes,
        isComplete: totalFiles > 0 && cachedFiles >= totalFiles,
      },
    ],
  };
}

const PARTIAL_FILES = [
  { path: 'arenas/rmuc2027_7v7/field.glb', sizeBytes: 10 * 1024 * 1024, cached: true },
  { path: 'arenas/rmul2027_3v3/field.glb', sizeBytes: 20 * 1024 * 1024, cached: false },
  { path: 'audio/bgm/robot_heart.mp3', sizeBytes: 18 * 1024 * 1024, cached: false },
];

const ALL_CACHED_FILES = PARTIAL_FILES.map((f) => ({ ...f, cached: true }));

describe('AssetCacheInspector Web-only Download All Assets flow', () => {
  beforeEach(() => {
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
    useAppStore.getState().resetStore();
    useAppStore.getState().setLanguage('zh-CN');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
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

  it('shows Web-only Download All button with remaining size, streams inline progress with assets/... path, refreshes cache summary & tree, and disables into All Cached upon completion', async () => {
    let currentFiles = [...PARTIAL_FILES];
    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockImplementation(async () =>
      makeSnapshot(currentFiles),
    );
    const completedSummary = makeSummary(3, 3, 48 * 1024 * 1024, 48 * 1024 * 1024);
    vi.spyOn(assetManager, 'getCacheSummary').mockImplementation(async () => completedSummary);

    let emitProgress!: (p: AssetLoadProgress) => void;
    let resolveDownload!: (res: BundleLoadResult) => void;
    const downloadSpy = vi
      .spyOn(assetManager, 'downloadAllBundles')
      .mockImplementation((opts?: DownloadAllBundlesOptions) => {
        emitProgress = (p) => opts?.onProgress?.(p);
        return new Promise<BundleLoadResult>((resolve) => {
          resolveDownload = resolve;
        });
      });

    const initialSummary = makeSummary(1, 3, 10 * 1024 * 1024, 48 * 1024 * 1024);
    const container = mount(
      <AssetCacheInspector
        assetCacheSummary={initialSummary}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const downloadBtn = container.querySelector<HTMLButtonElement>('[data-download-all-assets-btn]');
    expect(downloadBtn).not.toBeNull();
    expect(downloadBtn!.disabled).toBe(false);
    expect(downloadBtn!.textContent).toContain('下载全部 (38.0 MB)');
    expect(container.querySelector('[data-download-all-progress]')).toBeNull();

    // Click Download All -> inline progress card renders with slim progress bar, % and assets/... path
    click(downloadBtn);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-download-all-progress]')).not.toBeNull();

    act(() => {
      emitProgress({
        phaseLabel: '下载全部资源',
        bundleId: 'all',
        currentFile: 'arenas/rmul2027_3v3/field.glb',
        downloadedBytes: 19 * 1024 * 1024,
        totalBytes: 38 * 1024 * 1024,
        percent: 50,
        speedBytesPerSec: 8 * 1024 * 1024,
        cachedFileCount: 1,
        totalFileCount: 3,
        updatedFileCount: 0,
        isBlocking: false,
        canCancel: true,
        error: null,
      });
    });

    expect(container.querySelector('[data-download-all-percent]')?.textContent).toBe('50%');
    expect(container.querySelector('[data-download-all-current-file]')?.textContent).toBe(
      'assets/arenas/rmul2027_3v3/field.glb',
    );
    expect(container.querySelector('[data-cancel-download-all-btn]')).not.toBeNull();

    // Complete download -> refreshes store assetCacheSummary, reloads directory tree, pushes success toast, disables button into 已全部缓存
    currentFiles = [...ALL_CACHED_FILES];
    await act(async () => {
      resolveDownload({
        bundleIds: ['core', 'arena_rmul2027_3v3', 'audio_bgm'],
        totalFileCount: 3,
        cachedFileCount: 1,
        updatedFileCount: 0,
        downloadedFileCount: 2,
        downloadedBytes: 38 * 1024 * 1024,
        cachedBytes: 10 * 1024 * 1024,
        totalBytes: 48 * 1024 * 1024,
        cancelled: false,
        failedFiles: [],
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-download-all-progress]')).toBeNull();
    expect(useAppStore.getState().assetCacheSummary).toEqual(completedSummary);
    const updatedBtn = container.querySelector<HTMLButtonElement>('[data-download-all-assets-btn]');
    expect(updatedBtn!.disabled).toBe(true);
    expect(updatedBtn!.textContent).toContain('已全部缓存');
    expect(
      useAppStore.getState().toastNotifications.some((toast) => toast.kind === 'success' && toast.message.includes('2 个文件')),
    ).toBe(true);
  });

  it('cancels incremental download cleanly via inline Cancel button, refreshes partial cache state, and shows cancellation toast', async () => {
    const partialAfterCancel = [
      { path: 'arenas/rmuc2027_7v7/field.glb', sizeBytes: 10 * 1024 * 1024, cached: true },
      { path: 'arenas/rmul2027_3v3/field.glb', sizeBytes: 20 * 1024 * 1024, cached: true },
      { path: 'audio/bgm/robot_heart.mp3', sizeBytes: 18 * 1024 * 1024, cached: false },
    ];
    let currentFiles = [...PARTIAL_FILES];
    const summaryAfterCancel = makeSummary(2, 3, 30 * 1024 * 1024, 48 * 1024 * 1024);

    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockImplementation(async () =>
      makeSnapshot(currentFiles),
    );
    vi.spyOn(assetManager, 'getCacheSummary').mockImplementation(async () => summaryAfterCancel);

    let capturedSignal: AbortSignal | undefined;
    let resolveDownload!: (res: BundleLoadResult) => void;
    vi.spyOn(assetManager, 'downloadAllBundles').mockImplementation((opts?: DownloadAllBundlesOptions) => {
      capturedSignal = opts?.signal;
      return new Promise<BundleLoadResult>((resolve) => {
        resolveDownload = resolve;
        opts?.signal?.addEventListener('abort', () => {
          currentFiles = partialAfterCancel;
          resolve({
            bundleIds: ['core', 'arena_rmul2027_3v3', 'audio_bgm'],
            totalFileCount: 3,
            cachedFileCount: 1,
            updatedFileCount: 0,
            downloadedFileCount: 1,
            downloadedBytes: 20 * 1024 * 1024,
            cachedBytes: 10 * 1024 * 1024,
            totalBytes: 48 * 1024 * 1024,
            cancelled: true,
            failedFiles: [],
          });
        });
      });
    });

    const container = mount(
      <AssetCacheInspector
        assetCacheSummary={makeSummary(1, 3, 10 * 1024 * 1024, 48 * 1024 * 1024)}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    click(container.querySelector('[data-download-all-assets-btn]'));
    expect(container.querySelector('[data-download-all-progress]')).not.toBeNull();
    expect(capturedSignal?.aborted).toBe(false);

    // Click inline Cancel
    await act(async () => {
      container
        .querySelector('[data-cancel-download-all-btn]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(container.querySelector('[data-download-all-progress]')).toBeNull();
    expect(useAppStore.getState().assetCacheSummary).toEqual(summaryAfterCancel);
    // Remaining size updated immediately from 38.0 MB -> 18.0 MB!
    const btnAfterCancel = container.querySelector<HTMLButtonElement>('[data-download-all-assets-btn]');
    expect(btnAfterCancel?.disabled).toBe(false);
    expect(btnAfterCancel?.textContent).toContain('下载全部 (18.0 MB)');
    expect(
      useAppStore.getState().toastNotifications.some((toast) => toast.kind === 'info' && toast.message.includes('已取消下载')),
    ).toBe(true);
    expect(resolveDownload).toBeDefined();
  });

  it('shows disabled 已全部缓存 (zh-CN) and All Cached (en-US) when every manifest file is already cached', async () => {
    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockResolvedValue(
      makeSnapshot(ALL_CACHED_FILES),
    );
    const fullSummary = makeSummary(3, 3, 48 * 1024 * 1024, 48 * 1024 * 1024);

    const zhContainer = mount(
      <AssetCacheInspector
        assetCacheSummary={fullSummary}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
      'zh-CN',
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const zhBtn = zhContainer.querySelector<HTMLButtonElement>('[data-download-all-assets-btn]');
    expect(zhBtn).not.toBeNull();
    expect(zhBtn!.disabled).toBe(true);
    expect(zhBtn!.textContent).toContain('已全部缓存');

    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    const enContainer = mount(
      <AssetCacheInspector
        assetCacheSummary={fullSummary}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
      'en-US',
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const enBtn = enContainer.querySelector<HTMLButtonElement>('[data-download-all-assets-btn]');
    expect(enBtn).not.toBeNull();
    expect(enBtn!.disabled).toBe(true);
    expect(enBtn!.textContent).toContain('All Cached');
  });

  it('hides the Download All button completely when running inside Electron Desktop', async () => {
    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockResolvedValue(
      makeSnapshot(PARTIAL_FILES),
    );

    // Case A: window.simmasterDesktop present
    (window as { simmasterDesktop?: unknown }).simmasterDesktop = {
      isElectron: true,
      platform: 'win32',
    };
    const desktopA = mount(
      <AssetCacheInspector
        assetCacheSummary={makeSummary(1, 3, 10 * 1024 * 1024, 48 * 1024 * 1024)}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(desktopA.querySelector('[data-download-all-assets-btn]')).toBeNull();
    expect(desktopA.querySelector('[data-download-all-progress]')).toBeNull();

    // Case B: store capabilities.isElectronShell = true
    delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    useAppStore.getState().patchCapabilities({ isElectronShell: true });
    const desktopB = mount(
      <AssetCacheInspector
        assetCacheSummary={makeSummary(1, 3, 10 * 1024 * 1024, 48 * 1024 * 1024)}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(desktopB.querySelector('[data-download-all-assets-btn]')).toBeNull();
  });

  it('surfaces concise error toast and refreshes cache view when downloadAllBundles fails', async () => {
    vi.spyOn(assetManager, 'getAssetDirectorySnapshot').mockResolvedValue(
      makeSnapshot(PARTIAL_FILES),
    );
    const refreshedSummary = makeSummary(1, 3, 10 * 1024 * 1024, 48 * 1024 * 1024);
    vi.spyOn(assetManager, 'getCacheSummary').mockResolvedValue(refreshedSummary);
    vi.spyOn(assetManager, 'downloadAllBundles').mockRejectedValue(
      new Error('Failed to fetch'),
    );

    const container = mount(
      <AssetCacheInspector
        assetCacheSummary={refreshedSummary}
        clearingAllCaches={false}
        onRefreshManifest={vi.fn()}
        onClearAllWebCaches={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      container
        .querySelector('[data-download-all-assets-btn]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-download-all-progress]')).toBeNull();
    expect(
      useAppStore
        .getState()
        .toastNotifications.some((toast) => toast.kind === 'error' && toast.message.includes('资源下载失败')),
    ).toBe(true);
  });
});
