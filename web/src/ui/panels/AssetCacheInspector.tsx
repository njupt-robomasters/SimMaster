import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { AssetCacheSummary, AssetLoadProgress } from '@/contracts';
import { assetManager, formatSpeed } from '@/assets';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena';
import { isRunningInsideDesktopApp } from '@/ui/common/DesktopClientActions';

export interface AssetTreeFile {
  path: string;
  name: string;
  sizeBytes: number;
  sha256: string;
  compression: string;
  cached: boolean;
  fullUrl: string;
}

export interface AssetTreeFolder {
  path: string;
  name: string;
  depth: number;
  cachedFiles: number;
  totalFiles: number;
  cachedBytes: number;
  totalBytes: number;
  subfolders: AssetTreeFolder[];
  files: AssetTreeFile[];
}

export interface AssetDirTreeRoot {
  subfolders: AssetTreeFolder[];
  files: AssetTreeFile[];
  cachedFiles: number;
  totalFiles: number;
  cachedBytes: number;
  totalBytes: number;
}

type RawFile = Omit<AssetTreeFile, 'name'>;

export interface AssetCacheInspectorProps {
  assetCacheSummary: AssetCacheSummary | null;
  clearingAllCaches: boolean;
  onRefreshManifest: () => void;
  onClearAllWebCaches: () => void;
  onCopyUrl?: (url: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`;
}

function formatInlineAssetPath(currentFile: string | null | undefined): string {
  const raw = typeof currentFile === 'string' ? currentFile.trim().replaceAll('\\', '/') : '';
  if (!raw) return '';
  if (raw.startsWith('assets/')) return raw;
  if (raw.startsWith('./assets/')) return raw.slice(2);
  if (raw.startsWith('/assets/')) return raw.slice(1);
  return `assets/${raw.replace(/^\.?\/*/, '')}`;
}

/** Builds a recursive nested directory tree from manifest relative file paths. */
export function buildAssetDirTree(rawFiles: ReadonlyArray<RawFile>): AssetDirTreeRoot {
  interface Node {
    path: string;
    name: string;
    depth: number;
    cachedFiles: number;
    totalFiles: number;
    cachedBytes: number;
    totalBytes: number;
    subMap: Map<string, Node>;
    files: AssetTreeFile[];
  }
  const makeNode = (path: string, name: string, depth: number): Node => ({
    path,
    name,
    depth,
    cachedFiles: 0,
    totalFiles: 0,
    cachedBytes: 0,
    totalBytes: 0,
    subMap: new Map(),
    files: [],
  });
  const root = makeNode('', '', -1);

  for (const file of rawFiles) {
    const parts = file.path
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/')
      .split('/')
      .filter(Boolean);
    if (parts.length === 0) continue;
    const bytes = Math.max(0, file.sizeBytes || 0);
    const bump = (n: Node) => {
      n.totalFiles += 1;
      n.totalBytes += bytes;
      if (file.cached) {
        n.cachedFiles += 1;
        n.cachedBytes += bytes;
      }
    };
    bump(root);
    let cur = root;
    const dirs = parts.slice(0, -1);
    for (let i = 0; i < dirs.length; i += 1) {
      const seg = dirs[i];
      let next = cur.subMap.get(seg);
      if (!next) {
        next = makeNode(`${dirs.slice(0, i + 1).join('/')}/`, `${seg}/`, i);
        cur.subMap.set(seg, next);
      }
      bump(next);
      cur = next;
    }
    cur.files.push({ ...file, name: parts[parts.length - 1] });
  }

  const finalize = (n: Node): AssetTreeFolder => ({
    path: n.path,
    name: n.name,
    depth: n.depth,
    cachedFiles: n.cachedFiles,
    totalFiles: n.totalFiles,
    cachedBytes: n.cachedBytes,
    totalBytes: n.totalBytes,
    subfolders: Array.from(n.subMap.values())
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name)),
    files: [...n.files].sort((a, b) => a.name.localeCompare(b.name)),
  });

  return {
    subfolders: Array.from(root.subMap.values())
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name)),
    files: [...root.files].sort((a, b) => a.name.localeCompare(b.name)),
    cachedFiles: root.cachedFiles,
    totalFiles: root.totalFiles,
    cachedBytes: root.cachedBytes,
    totalBytes: root.totalBytes,
  };
}

function DepthGuides({ depth }: { depth: number }) {
  if (depth <= 0) return null;
  return (
    <>
      {Array.from({ length: depth }, (_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 w-px bg-[#21354D]/80"
          style={{ left: `${i * 14 + 14}px` }}
        />
      ))}
    </>
  );
}

function AssetFileRow({
  file,
  depth,
  copiedPath,
  copyTitle,
  copyAria,
  onCopy,
}: {
  file: AssetTreeFile;
  depth: number;
  copiedPath: string | null;
  copyTitle: string;
  copyAria: string;
  onCopy: (p: string, url: string) => void;
}) {
  return (
    <div
      data-asset-file={file.path}
      data-depth={depth}
      style={{ paddingLeft: `${depth * 14 + 10}px` }}
      className="relative pr-2.5 py-1 flex items-center justify-between gap-2 font-mono text-[10.5px] hover:bg-[#0E1A2A]/75 border-t border-[#142234]/75"
    >
      <DepthGuides depth={depth} />
      <div className="flex items-center gap-1.5 min-w-0">
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            file.cached ? 'bg-[#36D97C]' : 'bg-[#465E79]'
          }`}
        />
        <span className="text-[#C8DAEC] truncate" title={file.path}>
          {file.name}
        </span>
        {file.compression !== 'none' && (
          <span className="px-1 rounded bg-[#142336] text-[#7CE6FC] text-[9.5px] shrink-0">
            {file.compression}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0 text-[#7F98B5]">
        <span>{formatBytes(file.sizeBytes)}</span>
        <span className="text-[#5F7896]">{file.sha256.slice(0, 8)}</span>
        <button
          type="button"
          onClick={() => onCopy(file.path, file.fullUrl)}
          className="p-0.5 rounded hover:bg-[#192B40] text-[#8DA6C2] hover:text-[#7CE6FC] cursor-pointer"
          title={copyTitle}
          aria-label={copyAria}
        >
          {copiedPath === file.path ? (
            <Check className="w-3 h-3 text-[#36D97C]" />
          ) : (
            <Copy className="w-3 h-3" />
          )}
        </button>
      </div>
    </div>
  );
}

function AssetFolderNode({
  folder,
  expandedDirs,
  copiedPath,
  formatCopyTitle,
  formatCopyAria,
  onToggle,
  onCopy,
}: {
  folder: AssetTreeFolder;
  expandedDirs: Record<string, boolean>;
  copiedPath: string | null;
  formatCopyTitle: (url: string) => string;
  formatCopyAria: (name: string) => string;
  onToggle: (dirPath: string) => void;
  onCopy: (p: string, url: string) => void;
}) {
  const isOpen = Boolean(expandedDirs[folder.path]);
  const pct =
    folder.totalBytes > 0
      ? Math.min(100, Math.round((folder.cachedBytes / folder.totalBytes) * 100))
      : 100;
  const complete = folder.totalFiles > 0 && folder.cachedFiles === folder.totalFiles;

  return (
    <div>
      <button
        type="button"
        onClick={() => onToggle(folder.path)}
        aria-expanded={isOpen}
        data-asset-folder={folder.path}
        data-depth={folder.depth}
        style={{ paddingLeft: `${folder.depth * 14 + 8}px` }}
        className="relative w-full pr-2.5 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-[#112033]/85 cursor-pointer transition-colors border-t border-[#1A2B40]/80 first:border-t-0"
      >
        <DepthGuides depth={folder.depth} />
        <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11.2px] text-[#DCE8F5]">
          {isOpen ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#7CE6FC]" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[#6F88A6]" />
          )}
          {isOpen ? (
            <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />
          ) : (
            <Folder className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />
          )}
          <span className="truncate font-semibold">{folder.name}</span>
        </span>
        <span className="flex items-center gap-2 shrink-0 font-mono text-[10.5px]">
          <span className="text-[#8FA5BF]">
            {formatBytes(folder.cachedBytes)} / {formatBytes(folder.totalBytes)}
          </span>
          <span
            className={`px-1.5 py-0.5 rounded-[2px] text-[10px] ${
              complete
                ? 'bg-[#2ECC71]/16 text-[#7CF0A8]'
                : folder.cachedFiles > 0
                  ? 'bg-[#00B4D8]/16 text-[#7CE6FC]'
                  : 'bg-[#1B293D] text-[#7D95B2]'
            }`}
          >
            {folder.cachedFiles}/{folder.totalFiles} · {pct}%
          </span>
        </span>
      </button>
      {isOpen && (
        <div>
          {folder.subfolders.map((sub) => (
            <AssetFolderNode
              key={sub.path}
              folder={sub}
              expandedDirs={expandedDirs}
              copiedPath={copiedPath}
              formatCopyTitle={formatCopyTitle}
              formatCopyAria={formatCopyAria}
              onToggle={onToggle}
              onCopy={onCopy}
            />
          ))}
          {folder.files.map((file) => (
            <AssetFileRow
              key={file.path}
              file={file}
              depth={folder.depth + 1}
              copiedPath={copiedPath}
              copyTitle={formatCopyTitle(file.fullUrl)}
              copyAria={formatCopyAria(file.name)}
              onCopy={onCopy}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function AssetCacheInspector({
  assetCacheSummary,
  clearingAllCaches,
  onRefreshManifest,
  onClearAllWebCaches,
  onCopyUrl,
}: AssetCacheInspectorProps) {
  const { t, language } = useI18n();
  const isElectronCapability = useAppStore((s) => s.capabilities.isElectronShell);
  const pushToast = useAppStore((s) => s.pushToast);
  const isDesktopApp = isRunningInsideDesktopApp(isElectronCapability);

  const [rawFiles, setRawFiles] = useState<RawFile[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [downloadingAll, setDownloadingAll] = useState(
    () => Boolean(assetManager.getDownloadAllProgress?.()),
  );
  const [downloadProgress, setDownloadProgress] = useState<AssetLoadProgress | null>(
    () => assetManager.getDownloadAllProgress?.() ?? null,
  );
  const aliveRef = useRef(true);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const prevClearingRef = useRef(clearingAllCaches);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevClearingRef.current && !clearingAllCaches) {
      setConfirmClear(false);
    }
    prevClearingRef.current = clearingAllCaches;
  }, [clearingAllCaches]);

  useEffect(() => {
    if (isDesktopApp || typeof assetManager.onDownloadAllProgress !== 'function') return;
    return assetManager.onDownloadAllProgress((progress) => {
      if (!aliveRef.current) return;
      if (progress) {
        setDownloadingAll(true);
        setDownloadProgress(progress);
      } else if (!downloadAbortRef.current) {
        setDownloadingAll(false);
        setDownloadProgress(null);
      }
    });
  }, [isDesktopApp]);

  useEffect(() => {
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
    if (summaryRes.status === 'fulfilled') {
      useAppStore.getState().setAssetCacheSummary(summaryRes.value);
    }
    if (snapRes.status === 'fulfilled' && aliveRef.current) {
      setRawFiles(snapRes.value.folders.flatMap((f) => f.files));
    }
  }, []);

  const tree = useMemo(() => buildAssetDirTree(rawFiles), [rawFiles]);

  const summaryTotals = useMemo(() => {
    const bundles = assetCacheSummary?.bundles ?? [];
    if (bundles.length === 0) return null;
    let totalFiles = 0;
    let cachedFiles = 0;
    let totalBytes = 0;
    let cachedBytes = 0;
    for (const bundle of bundles) {
      totalFiles += Math.max(0, bundle.totalFiles);
      cachedFiles += Math.max(0, bundle.cachedFiles);
      totalBytes += Math.max(0, bundle.totalBytes);
      cachedBytes += Math.max(0, bundle.cachedBytes);
    }
    return { totalFiles, cachedFiles, totalBytes, cachedBytes };
  }, [assetCacheSummary]);

  const totalFiles = tree.totalFiles > 0 ? tree.totalFiles : (summaryTotals?.totalFiles ?? 0);
  const cachedFiles =
    tree.totalFiles > 0
      ? tree.cachedFiles
      : (assetCacheSummary?.totalCachedFiles ?? summaryTotals?.cachedFiles ?? 0);
  const totalBytes = tree.totalFiles > 0 ? tree.totalBytes : (summaryTotals?.totalBytes ?? 0);
  const cachedBytes =
    tree.totalFiles > 0
      ? tree.cachedBytes
      : (assetCacheSummary?.totalCachedBytes ?? summaryTotals?.cachedBytes ?? 0);
  const missingBytes = Math.max(0, totalBytes - cachedBytes);
  const allCached = totalFiles > 0 && cachedFiles >= totalFiles;

  const handleDownloadAll = async () => {
    if (isDesktopApp || downloadingAll || clearingAllCaches || allCached) return;
    setConfirmClear(false);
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
      const result = await assetManager.downloadAllBundles({
        signal: controller.signal,
        onProgress: (progress) => {
          if (aliveRef.current) {
            setDownloadProgress(progress);
          }
        },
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

  const handleCancelDownloadAll = () => {
    downloadAbortRef.current?.abort();
    assetManager.cancelDownloadAll?.();
  };

  const toggleDir = (dirPath: string) =>
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  const handleCopy = (filePath: string, fullUrl: string) => {
    if (onCopyUrl) onCopyUrl(fullUrl);
    else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText)
      void navigator.clipboard.writeText(fullUrl).catch(() => {});
    setCopiedPath(filePath);
    window.setTimeout(() => setCopiedPath((cur) => (cur === filePath ? null : cur)), 1400);
  };

  const downloadPercent = Math.max(0, Math.min(100, downloadProgress?.percent ?? 0));
  const downloadLoadedBytes = downloadProgress?.downloadedBytes ?? 0;
  const downloadTotalBytes = downloadProgress?.totalBytes ?? missingBytes;
  const downloadSpeedBps = downloadProgress?.speedBytesPerSec ?? 0;
  const downloadAssetPath = formatInlineAssetPath(downloadProgress?.currentFile);

  const formatCopyTitle = (url: string) => t('web.cache.copyUrlTitle', url);
  const formatCopyAria = (name: string) => t('web.cache.copyUrlAria', name);

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="left"
      accentColor={SM_THEME.blue}
      surfaceColor="rgba(12, 20, 33, 0.84)"
      borderColor="#2B405A"
      className="p-4 flex flex-col gap-3 flex-1 min-h-0"
      data-asset-cache-inspector
    >
      <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div>
          <h2 className="text-[13.5px] font-bold text-[#F1F6FC]">{t('web.cache.title')}</h2>
          <div className="font-mono text-[11px] text-[#95ABC6]">
            {t('web.cache.summary', formatBytes(cachedBytes), cachedFiles)}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {!isDesktopApp && (
            <TacticalActionBtn
              variant={allCached ? 'ghost' : 'primary'}
              className="py-1 px-2.5 text-[11px]"
              disabled={allCached || downloadingAll || clearingAllCaches}
              onClick={() => void handleDownloadAll()}
              data-download-all-assets-btn
            >
              {allCached ? (
                <CheckCircle2 className="w-3 h-3 text-[#36D97C]" />
              ) : downloadingAll ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Download className="w-3 h-3" />
              )}
              <span>
                {allCached
                  ? t('web.cache.allCached')
                  : downloadingAll
                    ? t('web.cache.downloadingAll')
                    : missingBytes > 0
                      ? t('web.cache.downloadAllSize', formatCompactBytes(missingBytes))
                      : t('web.cache.downloadAll')}
              </span>
            </TacticalActionBtn>
          )}
          <TacticalActionBtn
            variant="ghost"
            className="py-1 px-2.5 text-[11px]"
            disabled={downloadingAll || clearingAllCaches}
            onClick={onRefreshManifest}
          >
            <RefreshCw className="w-3 h-3" />
            <span>{t('web.cache.checkUpdates')}</span>
          </TacticalActionBtn>
          <TacticalActionBtn
            variant="danger"
            className="py-1 px-2.5 text-[11px]"
            disabled={clearingAllCaches || downloadingAll}
            onClick={() => setConfirmClear((v) => !v)}
            data-clear-all-web-caches-btn
          >
            <Trash2 className="w-3 h-3" />
            <span>{clearingAllCaches ? t('web.cache.clearing') : t('web.cache.clearBtn')}</span>
          </TacticalActionBtn>
        </div>
      </div>

      {/* Inline incremental download-all progress bar (Web only) */}
      {!isDesktopApp && downloadingAll && (
        <div
          className="shrink-0 px-3 py-2.5 rounded-[4px] bg-[#091321]/92 border border-[#00B4D8]/45 space-y-2"
          data-download-all-progress
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-3.5 h-3.5 shrink-0 text-[#38C8E8] animate-spin" />
              <span className="text-[11.5px] font-semibold text-[#E8F2FC] truncate">
                {t('web.cache.downloadingAll')}
              </span>
              {downloadTotalBytes > 0 && (
                <span className="font-mono text-[10.5px] text-[#95ABC6] shrink-0 tabular-nums">
                  {formatBytes(downloadLoadedBytes)} / {formatBytes(downloadTotalBytes)}
                </span>
              )}
              {downloadSpeedBps > 0 && (
                <span className="font-mono text-[10.5px] text-[#7CE6FC] shrink-0 tabular-nums">
                  · {formatSpeed(downloadSpeedBps)}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span
                className="font-mono text-[11.5px] font-bold text-[#38C8E8] tabular-nums"
                data-download-all-percent
              >
                {downloadPercent.toFixed(0)}%
              </span>
              <TacticalActionBtn
                variant="ghost"
                className="py-0.5 px-2 text-[10.5px]"
                onClick={handleCancelDownloadAll}
                data-cancel-download-all-btn
              >
                <X className="w-3 h-3" />
                <span>{t('web.common.cancel')}</span>
              </TacticalActionBtn>
            </div>
          </div>

          <div className="h-[5px] w-full rounded-full bg-[#131C2B] border border-[#243952] overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-150"
              style={{
                width: `${downloadPercent}%`,
                background: 'linear-gradient(90deg, #008FB3 0%, #00B4D8 65%, #5CE1FF 100%)',
                boxShadow: '0 0 8px rgba(0, 180, 216, 0.45)',
              }}
            />
          </div>

          <div
            className="font-mono text-[10.5px] text-[#8FA8C4] truncate"
            title={downloadAssetPath || undefined}
            data-download-all-current-file
          >
            {downloadAssetPath || t('web.cache.preparingDownload')}
          </div>
        </div>
      )}

      {/* Inline 2-step confirmation preserving Ed25519 identity & UID */}
      {confirmClear && (
        <div
          className="shrink-0 px-3 py-2 rounded-[3px] bg-[#1D0F16]/90 border border-[#E63946]/55 flex flex-wrap items-center justify-between gap-2"
          data-cache-clear-confirm
        >
          <div className="flex items-center gap-1.5 text-[11.2px] text-[#FFD4D8] min-w-0">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#36D97C]" />
            <span>
              {isDesktopApp ? t('web.cache.confirmPromptDesktop') : t('web.cache.confirmPrompt')}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <TacticalActionBtn
              variant="danger"
              className="py-1 px-2.5 text-[11px]"
              disabled={clearingAllCaches}
              onClick={onClearAllWebCaches}
              data-confirm-clear-cache-btn
            >
              <span>{clearingAllCaches ? t('web.cache.clearing') : t('web.cache.confirmAction')}</span>
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="ghost"
              className="py-1 px-2 text-[11px]"
              disabled={clearingAllCaches}
              onClick={() => setConfirmClear(false)}
              data-cancel-clear-cache-btn
            >
              <span>{t('web.common.cancel')}</span>
            </TacticalActionBtn>
          </div>
        </div>
      )}

      <div
        className="flex-1 min-h-[180px] overflow-y-auto sm-scroll rounded-[4px] border border-[#22354D] bg-[#070C15]/85"
        data-asset-tree
      >
        {tree.subfolders.length === 0 && tree.files.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11.5px] text-[#7D95B2]">
            {t('web.cache.empty')}
          </div>
        ) : (
          <>
            {tree.subfolders.map((folder) => (
              <AssetFolderNode
                key={folder.path}
                folder={folder}
                expandedDirs={expandedDirs}
                copiedPath={copiedPath}
                formatCopyTitle={formatCopyTitle}
                formatCopyAria={formatCopyAria}
                onToggle={toggleDir}
                onCopy={handleCopy}
              />
            ))}
            {tree.files.map((file) => (
              <AssetFileRow
                key={file.path}
                file={file}
                depth={0}
                copiedPath={copiedPath}
                copyTitle={formatCopyTitle(file.fullUrl)}
                copyAria={formatCopyAria(file.name)}
                onCopy={handleCopy}
              />
            ))}
          </>
        )}
      </div>
    </ArenaChamferFrame>
  );
}
