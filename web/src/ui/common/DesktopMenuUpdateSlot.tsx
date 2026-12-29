import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { isRunningInsideDesktopApp } from './DesktopClientActions';
import { formatVersionTag, type DesktopUpdateStage } from './DesktopUpdateBanner';

type DesktopShellUpdateBridge = {
  checkForUpdates?: () => Promise<unknown>;
  downloadAndInstallUpdate?: () => Promise<unknown>;
  openManualDownload?: (url?: string) => Promise<unknown>;
};

export interface DesktopMenuUpdateSlotProps {
  /** Allow forcing visibility in specialized previews/tests */
  forceShowInWeb?: boolean;
  className?: string;
}

const BTN_BASE =
  'h-[29px] rounded-[4px] text-[11.5px] inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap';

const BTN_PRIMARY_CYAN =
  `${BTN_BASE} px-3 bg-[#00B4D8]/16 hover:bg-[#00B4D8]/28 active:bg-[#00B4D8]/34 border border-[#00B4D8]/60 hover:border-[#38C8E8] text-[#8CE7FB] hover:text-white font-semibold cursor-pointer shadow-[inset_0_1px_0_rgba(124,230,252,0.14)]`;

const BTN_BUSY_CYAN =
  `${BTN_BASE} px-3 bg-[#00B4D8]/14 border border-[#00B4D8]/50 text-[#8CE7FB] font-semibold cursor-default shadow-[inset_0_1px_0_rgba(124,230,252,0.10)]`;

const BTN_SECONDARY =
  `${BTN_BASE} px-2.5 bg-[#0E1828]/88 hover:bg-[#172840] active:bg-[#1D3250] border border-[#2C4462] hover:border-[#496A90] text-[#B8CEE4] hover:text-white font-medium cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed disabled:hover:bg-[#0E1828]/88 disabled:hover:border-[#2C4462] disabled:hover:text-[#B8CEE4]`;

const BTN_ICON_SECONDARY =
  `${BTN_BASE} w-[29px] px-0 bg-[#0E1828]/88 hover:bg-[#172840] active:bg-[#1D3250] border border-[#2C4462] hover:border-[#496A90] text-[#9BB4CE] hover:text-white cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed`;

const BTN_AMBER =
  `${BTN_BASE} px-3 bg-[#F4A261]/15 hover:bg-[#F4A261]/26 active:bg-[#F4A261]/32 border border-[#F4A261]/55 hover:border-[#F8BA82] text-[#F8CFA3] hover:text-white font-semibold cursor-pointer`;

const BTN_ERROR =
  `${BTN_BASE} px-3 bg-[#E63946]/16 hover:bg-[#E63946]/26 active:bg-[#E63946]/32 border border-[#E63946]/60 hover:border-[#FF6B77] text-[#FFB3BA] hover:text-white font-semibold cursor-pointer`;

const BADGE_SUBTLE =
  'h-[29px] px-2.5 rounded-[4px] bg-[#0B1422]/82 border border-[#243A54] text-[11.5px] text-[#94AEC9] font-medium inline-flex items-center gap-1.5 whitespace-nowrap';

/**
 * Persistent Desktop-only main-menu update control rendered in the exact left-rail slot
 * occupied by `DesktopClientActions` in Web mode. Remains visible regardless of whether
 * the top startup `DesktopUpdateBanner` has been dismissed for the current session.
 */
export function DesktopMenuUpdateSlot({
  forceShowInWeb = false,
  className = '',
}: DesktopMenuUpdateSlotProps) {
  const { language } = useI18n();
  const isEn = language === 'en-US';
  const isElectronShell = useAppStore((s) => s.capabilities.isElectronShell);
  const desktopUpdateState = useAppStore((s) => s.desktopUpdateState);
  const commands = useAppStore((s) => s.commands);
  const [localChecking, setLocalChecking] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!forceShowInWeb && !isRunningInsideDesktopApp(isElectronShell)) {
    return null;
  }

  const releaseState =
    desktopUpdateState?.mode === 'desktop-release' ? desktopUpdateState : null;
  const status = releaseState?.status ?? 'idle';
  const stage: DesktopUpdateStage = releaseState?.stage ?? 'idle';
  const isBusy =
    stage === 'downloading' ||
    stage === 'verifying' ||
    stage === 'extracting' ||
    stage === 'restarting';
  const isChecking = !isBusy && (status === 'checking' || localChecking);
  const hasUpdate = status === 'update-available';
  const latestVersionTag = formatVersionTag(releaseState?.latestVersion || releaseState?.tagName);
  const rawReleaseUrl =
    typeof releaseState?.releaseUrl === 'string' && releaseState.releaseUrl.trim().length > 0
      ? releaseState.releaseUrl.trim()
      : null;
  const effectiveReleaseUrl = rawReleaseUrl || DEFAULT_DESKTOP_RELEASES_URL;
  const canAutoUpdate = Boolean(hasUpdate && releaseState?.assetUrl);

  const totalBytes = releaseState?.totalBytes ?? releaseState?.assetSizeBytes ?? null;
  const downloadedBytes = releaseState?.downloadedBytes ?? 0;
  const rawPercent =
    typeof releaseState?.percent === 'number' && Number.isFinite(releaseState.percent)
      ? Math.max(0, Math.min(100, releaseState.percent))
      : totalBytes && totalBytes > 0
        ? Math.min(100, (downloadedBytes / totalBytes) * 100)
        : null;
  const displayPercent = rawPercent !== null ? Math.round(rawPercent) : null;

  const getDesktopBridge = (): DesktopShellUpdateBridge | undefined =>
    typeof window !== 'undefined'
      ? (window.simmasterDesktop as DesktopShellUpdateBridge | undefined)
      : undefined;

  const handleRefresh = () => {
    if (isChecking || isBusy) return;
    const res = commands.checkDesktopUpdates
      ? commands.checkDesktopUpdates()
      : getDesktopBridge()?.checkForUpdates?.();
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      setLocalChecking(true);
      void (res as Promise<unknown>).finally(() => {
        if (mountedRef.current) {
          setLocalChecking(false);
        }
      });
    }
  };

  const handleAutoUpdate = () => {
    if (isBusy) return;
    if (commands.downloadAndInstallDesktopUpdate) {
      void commands.downloadAndInstallDesktopUpdate();
      return;
    }
    void getDesktopBridge()?.downloadAndInstallUpdate?.();
  };

  const handleManualDownload = () => {
    if (commands.openDesktopManualDownload) {
      commands.openDesktopManualDownload(effectiveReleaseUrl);
      return;
    }
    const bridge = getDesktopBridge();
    if (bridge?.openManualDownload) {
      void bridge.openManualDownload(effectiveReleaseUrl);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(effectiveReleaseUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const busyLabel = (() => {
    if (stage === 'downloading') {
      if (displayPercent !== null) {
        return isEn ? `Downloading ${displayPercent}%…` : `下载更新 ${displayPercent}%…`;
      }
      return isEn ? 'Downloading update…' : '下载更新中…';
    }
    if (stage === 'verifying') {
      return isEn ? 'Verifying…' : '校验中…';
    }
    if (stage === 'extracting') {
      return isEn ? 'Extracting…' : '解压中…';
    }
    if (stage === 'restarting') {
      return isEn ? 'Restarting to update…' : '正在重启更新…';
    }
    return '';
  })();

  const renderCompactRefreshButton = (label: string, tooltip: string, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onClick={handleRefresh}
      title={tooltip}
      aria-label={tooltip}
      data-desktop-update-refresh
      className={BTN_SECONDARY}
    >
      <RefreshCw
        className={`w-3.5 h-3.5 shrink-0 ${disabled ? 'text-[#6F8AA6]' : 'text-[#8AA5C2]'}`}
      />
      <span>{label}</span>
    </button>
  );

  const renderManualDownloadIconButton = () => (
    <button
      type="button"
      onClick={handleManualDownload}
      title={isEn ? `Manual download ${latestVersionTag}` : `手动下载 ${latestVersionTag}`}
      aria-label={isEn ? `Manual download ${latestVersionTag}` : `手动下载 ${latestVersionTag}`}
      data-desktop-update-action="manual-download"
      className={BTN_ICON_SECONDARY}
    >
      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
    </button>
  );

  return (
    <div
      className={`inline-flex flex-wrap items-center gap-1.5 ${className}`}
      data-desktop-menu-update-slot
      data-desktop-update-status={isChecking ? 'checking' : status}
      data-desktop-update-stage={stage}
    >
      {isChecking ? (
        <button
          type="button"
          disabled
          data-desktop-update-refresh
          className={BTN_SECONDARY}
        >
          <RefreshCw className="w-3.5 h-3.5 shrink-0 text-[#38C8E8] animate-spin" />
          <span>{isEn ? 'Checking updates…' : '检查更新中…'}</span>
        </button>
      ) : hasUpdate && isBusy ? (
        <>
          <button
            type="button"
            disabled
            data-desktop-update-action="progress"
            className={BTN_BUSY_CYAN}
          >
            <Loader2 className="w-3.5 h-3.5 shrink-0 text-[#38C8E8] animate-spin" />
            <span>{busyLabel}</span>
          </button>
          {renderCompactRefreshButton(
            isEn ? 'Check' : '检查更新',
            isEn ? 'Update in progress' : '更新进行中',
            true,
          )}
        </>
      ) : hasUpdate && stage === 'readonly-fallback' ? (
        <>
          <button
            type="button"
            onClick={handleManualDownload}
            title={
              isEn
                ? 'Install directory is read-only. Click to download the update archive manually.'
                : '当前安装目录无写入权限，请手动下载更新包'
            }
            data-desktop-update-action="manual-download"
            className={BTN_AMBER}
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[#F4A261]" />
            <span>
              {isEn ? `Manual Download ${latestVersionTag}` : `手动下载 ${latestVersionTag}`}
            </span>
          </button>
          {renderCompactRefreshButton(
            isEn ? 'Check' : '检查更新',
            isEn ? 'Check for updates again' : '重新检查更新',
          )}
        </>
      ) : hasUpdate && stage === 'error' ? (
        <>
          <button
            type="button"
            onClick={canAutoUpdate ? handleAutoUpdate : handleManualDownload}
            title={
              releaseState?.errorMessage ||
              (isEn ? 'Auto-update failed. Click to retry.' : '自动更新失败，点击重试')
            }
            data-desktop-update-action={canAutoUpdate ? 'auto-update' : 'manual-download'}
            className={BTN_ERROR}
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-[#FF6B77]" />
            <span>
              {canAutoUpdate
                ? isEn
                  ? `Retry Update ${latestVersionTag}`
                  : `重试更新 ${latestVersionTag}`
                : isEn
                  ? `Manual Download ${latestVersionTag}`
                  : `手动下载 ${latestVersionTag}`}
            </span>
          </button>
          {renderCompactRefreshButton(
            isEn ? 'Check' : '检查更新',
            isEn ? 'Check for updates again' : '重新检查更新',
          )}
          {canAutoUpdate && rawReleaseUrl && renderManualDownloadIconButton()}
        </>
      ) : hasUpdate ? (
        <>
          <button
            type="button"
            onClick={canAutoUpdate ? handleAutoUpdate : handleManualDownload}
            data-desktop-update-action={canAutoUpdate ? 'auto-update' : 'manual-download'}
            className={BTN_PRIMARY_CYAN}
          >
            {canAutoUpdate ? (
              <ArrowUpCircle className="w-3.5 h-3.5 shrink-0 text-[#38C8E8]" />
            ) : (
              <Download className="w-3.5 h-3.5 shrink-0 text-[#38C8E8]" />
            )}
            <span>
              {canAutoUpdate
                ? isEn
                  ? `Update ${latestVersionTag} · Update Now`
                  : `发现新版本 ${latestVersionTag} · 立即更新`
                : isEn
                  ? `Update ${latestVersionTag} · Download`
                  : `发现新版本 ${latestVersionTag} · 下载更新`}
            </span>
          </button>
          {renderCompactRefreshButton(
            isEn ? 'Check' : '检查更新',
            isEn ? 'Check for updates again' : '重新检查更新',
          )}
          {canAutoUpdate && rawReleaseUrl && renderManualDownloadIconButton()}
        </>
      ) : status === 'up-to-date' ? (
        <>
          <span className={BADGE_SUBTLE} data-desktop-update-badge="up-to-date">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-[#36D97C]" />
            <span>{isEn ? 'Up to date' : '已是最新版本'}</span>
          </span>
          {renderCompactRefreshButton(
            isEn ? 'Check Updates' : '检查更新',
            isEn ? 'Check for updates' : '重新检查更新',
          )}
        </>
      ) : (
        renderCompactRefreshButton(
          ({
            'no-stable-release': isEn ? 'No stable release yet' : '暂无正式版本',
            'rate-limited': isEn ? 'Rate limited · Retry later' : '请求受限，请稍后重试',
            'missing-platform': isEn ? 'No build for this platform' : '暂无此平台安装包',
            offline: isEn ? 'Network error' : '网络连接异常',
          } as Record<string, string>)[status] ?? (isEn ? 'Check Updates' : '检查更新'),
          status === 'offline'
            ? isEn
              ? 'Unable to reach update server. Click to retry.'
              : '暂时无法连接更新服务器，点击重新检查'
            : isEn
              ? 'Check for updates'
              : '检查更新',
        )
      )}
    </div>
  );
}
