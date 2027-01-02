import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssetCacheSummary, AssetLoadProgress } from '@/contracts';
import { assetManager } from '@/assets';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { buildAssetDirTree, getCacheTotals, type RawFile } from './cacheDirectory';
import { formatBytes } from './cacheFormat';

/** Observe ongoing downloads across panel remounts. Unmounting does not cancel a shared transfer. */
export function useAssetCache(assetCacheSummary: AssetCacheSummary | null, isDesktopApp: boolean) {
  const { t, language } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const [rawFiles, setRawFiles] = useState<RawFile[]>([]);
  const [downloadingAll, setDownloadingAll] = useState(
    () => Boolean(assetManager.getDownloadAllProgress?.()),
  );
  const [downloadProgress, setDownloadProgress] = useState<AssetLoadProgress | null>(
    () => assetManager.getDownloadAllProgress?.() ?? null,
  );
  const aliveRef = useRef(true);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const skipSummaryScanRef = useRef(false);
  const lastProgressKeyRef = useRef<string>('');

  const applyProgress = useCallback((progress: AssetLoadProgress | null) => {
    if (!aliveRef.current) return;
    if (!progress) {
      lastProgressKeyRef.current = '';
      setDownloadProgress(null);
      return;
    }
    const key = `${progress.percent}|${progress.downloadedBytes}|${progress.totalBytes}|${progress.currentFile}|${progress.phaseLabel}|${progress.cachedFileCount}`;
    if (key === lastProgressKeyRef.current) return;
    lastProgressKeyRef.current = key;
    setDownloadProgress(progress);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isDesktopApp || typeof assetManager.onDownloadAllProgress !== 'function') return;
    return assetManager.onDownloadAllProgress((progress) => {
      if (!aliveRef.current) return;
      if (progress) {
        setDownloadingAll(true);
        applyProgress(progress);
      } else if (!downloadAbortRef.current) {
        setDownloadingAll(false);
        applyProgress(null);
      }
    });
  }, [isDesktopApp, applyProgress]);

  useEffect(() => {
    if (skipSummaryScanRef.current) {
      skipSummaryScanRef.current = false;
      return;
    }
    let alive = true;
    void assetManager
      .getAssetDirectorySnapshot()
      .then((snap) => {
        if (alive) setRawFiles(snap.folders.flatMap((f) => f.files));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [assetCacheSummary]);

  const refreshCacheView = useCallback(async () => {
    const [summaryRes, snapRes] = await Promise.allSettled([
      assetManager.getCacheSummary(),
      assetManager.getAssetDirectorySnapshot(),
    ]);
    if (snapRes.status === 'fulfilled' && aliveRef.current) {
      setRawFiles(snapRes.value.folders.flatMap((f) => f.files));
    }
    if (summaryRes.status === 'fulfilled') {
      // Directory snapshot was just refreshed above; skip the redundant effect scan triggered by summary update.
      if (snapRes.status === 'fulfilled') {
        skipSummaryScanRef.current = true;
      }
      useAppStore.getState().setAssetCacheSummary(summaryRes.value);
    }
  }, []);

  const tree = useMemo(() => buildAssetDirTree(rawFiles), [rawFiles]);

  const totals = useMemo(() => getCacheTotals(tree, assetCacheSummary), [tree, assetCacheSummary]);

  const downloadAll = async () => {
    const { missingBytes, cachedFiles, totalFiles } = totals;
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadingAll(true);
    setDownloadProgress({
      phaseLabel: t('web.cache.downloadingAll'),
      bundleId: 'all',
      currentFile: '',
      downloadedBytes: 0,
      totalBytes: missingBytes,
      percent: 0,
      speedBytesPerSec: 0,
      cachedFileCount: cachedFiles,
      totalFileCount: totalFiles,
      updatedFileCount: 0,
      isBlocking: false,
      canCancel: true,
      error: null,
    });

    try {
      // Deduplicate progress updates across shared `onDownloadAllProgress` and per-call `onProgress`.
      const result = await assetManager.downloadAllBundles({
        signal: controller.signal,
        onProgress: applyProgress,
      });
      await refreshCacheView();
      if (result.cancelled) {
        pushToast('info', t('web.cache.downloadAllCancelledToast'), 3200, 'asset:download-all');
      } else if (result.downloadedFileCount > 0) {
        pushToast(
          'success',
          t('web.cache.downloadAllDoneToast', result.downloadedFileCount, formatBytes(result.downloadedBytes)),
          3600,
          'asset:download-all',
        );
      } else {
        pushToast('info', t('web.cache.downloadAllAlreadyToast'), 2600, 'asset:download-all');
      }
    } catch (err) {
      await refreshCacheView();
      const isAbort =
        controller.signal.aborted ||
        (err instanceof Error && err.name === 'AbortError');
      if (isAbort) {
        pushToast('info', t('web.cache.downloadAllCancelledToast'), 3200, 'asset:download-all');
      } else {
        const detail =
          language === 'en-US'
            ? (err instanceof Error && err.message ? err.message : 'Network error')
            : localizeRuntimeError(err, '请检查网络连接后重试');
        pushToast('error', t('web.cache.downloadAllFailedToast', detail), 4200, 'asset:download-all');
      }
    } finally {
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
      }
      if (aliveRef.current) {
        setDownloadingAll(false);
        setDownloadProgress(null);
      }
    }
  };

  const cancelDownloadAll = () => {
    downloadAbortRef.current?.abort();
    assetManager.cancelDownloadAll?.();
  };

  return { tree, totals, downloadingAll, downloadProgress, downloadAll, cancelDownloadAll };
}
