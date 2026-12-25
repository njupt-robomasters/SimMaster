import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { AssetCacheSummary } from '@/contracts';
import { assetManager } from '@/assets';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena';

interface AssetDirectorySnapshot {
  origin: string;
  manifestUrl: string;
  appVersion: string;
  generatedAtIso: string;
  storageBackend: string;
  folders: Array<{
    dirPath: string;
    cachedFiles: number;
    totalFiles: number;
    cachedBytes: number;
    totalBytes: number;
    files: Array<{
      path: string;
      sizeBytes: number;
      sha256: string;
      compression: string;
      cached: boolean;
      fullUrl: string;
    }>;
  }>;
}

export interface AssetCacheInspectorProps {
  assetCacheSummary: AssetCacheSummary | null;
  clearingAllCaches: boolean;
  onRefreshManifest: () => void;
  onClearAssetCache: () => void;
  onClearAllWebCaches: () => void;
  onCopyUrl?: (url: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AssetCacheInspector({
  assetCacheSummary,
  clearingAllCaches,
  onRefreshManifest,
  onClearAssetCache,
  onClearAllWebCaches,
  onCopyUrl,
}: AssetCacheInspectorProps) {
  const [tree, setTree] = useState<AssetDirectorySnapshot | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void assetManager
      .getAssetDirectorySnapshot()
      .then((snap) => {
        if (alive) setTree(snap);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [assetCacheSummary]);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const handleCopy = (filePath: string, fullUrl: string) => {
    if (onCopyUrl) {
      onCopyUrl(fullUrl);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(fullUrl).catch(() => {});
    }
    setCopiedPath(filePath);
    window.setTimeout(() => setCopiedPath((cur) => (cur === filePath ? null : cur)), 1400);
  };

  const storageLabel =
    tree?.storageBackend === 'cache-storage'
      ? 'CacheStorage'
      : tree?.storageBackend === 'indexeddb'
        ? 'IndexedDB'
        : tree?.storageBackend ?? '浏览器缓存';

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="left"
      accentColor={SM_THEME.blue}
      surfaceColor={SM_THEME.surfaceCard}
      borderColor="#324B6B"
      className="p-3.5 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[13px] font-bold text-[#F1F6FC]">离线资产缓存</div>
          <div className="font-mono text-[10.8px] text-[#95ABC6]">
            {assetCacheSummary
              ? `已缓存 ${formatBytes(assetCacheSummary.totalCachedBytes)} · ${
                  assetCacheSummary.totalCachedFiles
                } 个文件`
              : '尚未加载缓存清单'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <TacticalActionBtn
            variant="ghost"
            className="py-1 px-2.5 text-[11px]"
            onClick={onRefreshManifest}
          >
            <RefreshCw className="w-3 h-3" />
            校验更新
          </TacticalActionBtn>
          <TacticalActionBtn
            variant="danger"
            className="py-1 px-2.5 text-[11px]"
            onClick={onClearAssetCache}
          >
            <Trash2 className="w-3 h-3" />
            清空资产
          </TacticalActionBtn>
        </div>
      </div>

      {/* Asset origin, manifest path, and storage engine readout */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 font-mono text-[10.5px]">
        <div className="px-2 py-1.5 rounded bg-[#070B12]/80 border border-[#24374F] min-w-0">
          <div className="text-[#6F88A6]">资产源地址</div>
          <div className="text-[#C8DAEC] truncate" title={tree?.origin || './assets'}>
            {tree?.origin || './assets'}
          </div>
        </div>
        <div className="px-2 py-1.5 rounded bg-[#070B12]/80 border border-[#24374F] min-w-0">
          <div className="text-[#6F88A6]">资产清单</div>
          <div className="text-[#7CE6FC] truncate" title={tree?.manifestUrl || 'asset-manifest.json'}>
            asset-manifest.json {tree?.appVersion ? `· v${tree.appVersion}` : ''}
          </div>
        </div>
        <div className="px-2 py-1.5 rounded bg-[#070B12]/80 border border-[#24374F] min-w-0">
          <div className="text-[#6F88A6]">本地存储引擎</div>
          <div className="text-[#DCE8F5] truncate">{storageLabel}</div>
        </div>
      </div>

      {/* Real Relative Directory Tree (collapsible per directory, expandable to per-file SHA/URL) */}
      {tree && tree.folders.length > 0 && (
        <div className="max-h-[210px] overflow-y-auto pr-1 space-y-1">
          {tree.folders.map((folder) => {
            const isOpen = Boolean(expandedDirs[folder.dirPath]);
            const pct =
              folder.totalBytes > 0
                ? Math.min(100, Math.round((folder.cachedBytes / folder.totalBytes) * 100))
                : 100;
            const complete = folder.totalFiles > 0 && folder.cachedFiles === folder.totalFiles;
            return (
              <div
                key={folder.dirPath}
                className="rounded-[3px] border border-[#22354D] bg-[#080E18]/80 overflow-hidden"
              >
                <button
                  type="button"
                  onClick={() => toggleDir(folder.dirPath)}
                  className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left hover:bg-[#101C2C]/80 cursor-pointer transition-colors"
                >
                  <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11px] text-[#DCE8F5]">
                    {isOpen ? (
                      <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#7CE6FC]" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[#6F88A6]" />
                    )}
                    <Folder className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />
                    <span className="truncate">{folder.dirPath}</span>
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
                  <div className="border-t border-[#1C2D42] bg-[#050911]/85 divide-y divide-[#152334]">
                    {folder.files.map((file) => {
                      const shortName = file.path.slice(folder.dirPath.length) || file.path;
                      return (
                        <div
                          key={file.path}
                          className="px-3 py-1 flex items-center justify-between gap-2 font-mono text-[10.2px]"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                file.cached ? 'bg-[#36D97C]' : 'bg-[#465E79]'
                              }`}
                            />
                            <span className="text-[#C8DAEC] truncate" title={file.path}>
                              {shortName}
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
                              onClick={() => handleCopy(file.path, file.fullUrl)}
                              className="p-0.5 rounded hover:bg-[#192B40] text-[#8DA6C2] hover:text-[#7CE6FC] cursor-pointer"
                              title={`复制下载地址：${file.fullUrl}`}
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
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Full Web Cache Wipe (Hard Identity Private Key Exemption) */}
      <div className="pt-2.5 border-t border-[#22354D] flex flex-wrap items-center justify-between gap-2.5">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#DCE8F5]">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#36D97C]" />
            <span>彻底清理网页缓存（自动保留您的本机身份私钥）</span>
          </div>
          <div className="text-[10.8px] text-[#95ABC6]">
            清空静态资源、离线资产、日志与临时状态并重新加载页面，不影响已保存的身份私钥。
          </div>
        </div>
        <TacticalActionBtn
          variant="danger"
          className="py-1.5 px-3 text-[11px] shrink-0"
          disabled={clearingAllCaches}
          onClick={onClearAllWebCaches}
          data-clear-all-web-caches-btn
        >
          <RefreshCw className={`w-3 h-3 ${clearingAllCaches ? 'animate-spin' : ''}`} />
          <span>{clearingAllCaches ? '正在清理并刷新…' : '清空全部网页缓存并刷新'}</span>
        </TacticalActionBtn>
      </div>
    </ArenaChamferFrame>
  );
}
