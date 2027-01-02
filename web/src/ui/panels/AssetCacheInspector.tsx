import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Loader2, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import type { AssetCacheSummary } from '@/contracts';
import { formatSpeed } from '@/assets';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from '@/ui/arena';
import { isRunningInsideDesktopApp } from '@/ui/common/DesktopClientActions';
import { AssetCacheTree } from './assetsCache/AssetCacheTree';
import { formatBytes, formatCompactBytes, formatInlineAssetPath } from './assetsCache/cacheFormat';
import { useAssetCache } from './assetsCache/useAssetCache';

export { buildAssetDirTree } from './assetsCache/cacheDirectory';
export type { AssetDirTreeRoot, AssetTreeFile, AssetTreeFolder } from './assetsCache/cacheDirectory';

export interface AssetCacheInspectorProps {
  assetCacheSummary: AssetCacheSummary | null;
  clearingAllCaches: boolean;
  onRefreshManifest: () => void;
  onClearAllWebCaches: () => void;
  onCopyUrl?: (url: string) => void;
}

export function AssetCacheInspector({
  assetCacheSummary,
  clearingAllCaches,
  onRefreshManifest,
  onClearAllWebCaches,
  onCopyUrl,
}: AssetCacheInspectorProps) {
  const { t } = useI18n();
  const isElectronCapability = useAppStore((s) => s.capabilities.isElectronShell);
  const isDesktopApp = isRunningInsideDesktopApp(isElectronCapability);
  const { tree, totals, downloadingAll, downloadProgress, downloadAll, cancelDownloadAll } =
    useAssetCache(assetCacheSummary, isDesktopApp);
  const { cachedBytes, cachedFiles, allCached, missingBytes } = totals;
  const [confirmClear, setConfirmClear] = useState(false);
  const prevClearingRef = useRef(clearingAllCaches);

  useEffect(() => {
    if (prevClearingRef.current && !clearingAllCaches) {
      setConfirmClear(false);
    }
    prevClearingRef.current = clearingAllCaches;
  }, [clearingAllCaches]);

  const handleDownloadAll = () => {
    if (isDesktopApp || downloadingAll || clearingAllCaches || allCached) return;
    setConfirmClear(false);
    void downloadAll();
  };

  const downloadPercent = Math.max(0, Math.min(100, downloadProgress?.percent ?? 0));
  const downloadLoadedBytes = downloadProgress?.downloadedBytes ?? 0;
  const downloadTotalBytes = downloadProgress?.totalBytes ?? missingBytes;
  const downloadSpeedBps = downloadProgress?.speedBytesPerSec ?? 0;
  const downloadAssetPath = formatInlineAssetPath(downloadProgress?.currentFile);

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
              onClick={handleDownloadAll}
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
                  {downloadSpeedBps > 0 && (
                    <span className="text-[#7CE6FC]"> ({formatSpeed(downloadSpeedBps)})</span>
                  )}
                </span>
              )}
              {downloadTotalBytes <= 0 && downloadSpeedBps > 0 && (
                <span className="font-mono text-[10.5px] text-[#7CE6FC] shrink-0 tabular-nums">
                  ({formatSpeed(downloadSpeedBps)})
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
                onClick={cancelDownloadAll}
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

      <AssetCacheTree tree={tree} onCopyUrl={onCopyUrl} />
    </ArenaChamferFrame>
  );
}
