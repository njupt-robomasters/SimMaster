import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import {
  DEFAULT_DESKTOP_RELEASES_URL,
  formatDesktopOutdatedNotice,
} from '@/app/desktopHandoff';

export interface DesktopUpdateInfo {
  status: 'update-available' | 'up-to-date' | 'offline' | 'no-stable-release' | 'missing-platform' | 'rate-limited';
  currentVersion: string;
  latestVersion?: string;
  tagName?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  assetName?: string | null;
  assetUrl?: string | null;
  assetSizeBytes?: number | null;
  sha256Url?: string | null;
}

export type DesktopUpdateStage =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'restarting'
  | 'readonly-fallback'
  | 'error';

export interface DesktopUpdateProgress {
  stage: DesktopUpdateStage;
  downloadedBytes?: number;
  totalBytes?: number | null;
  percent?: number | null;
  bytesPerSec?: number | null;
  errorMessage?: string | null;
}

export interface DesktopOutdatedNoticeInfo {
  desktopVersion: string;
  latestVersion: string;
  releaseUrl?: string;
  releaseNotes?: string;
}

export interface DesktopUpdateBannerProps {
  updateInfo?: DesktopUpdateInfo | null;
  desktopOutdated?: DesktopOutdatedNoticeInfo | null;
  progress?: DesktopUpdateProgress | null;
  canAutoUpdate?: boolean;
  onAutoUpdate?: () => void | Promise<void>;
  onManualDownload?: (releaseUrl: string) => void;
  onDismiss?: () => void;
  className?: string;
}

export function formatVersionTag(ver: string | undefined | null): string {
  const cleaned = String(ver || '').trim().replace(/^v/i, '');
  return cleaned ? `v${cleaned}` : 'v0.0.0';
}

export function formatBytesMb(bytes: number | undefined | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTransferSpeed(bytesPerSec: number | undefined | null): string {
  if (typeof bytesPerSec !== 'number' || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '--';
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

export function summarizeReleaseNotes(rawNotes: string | undefined | null, maxLen = 140): string {
  if (!rawNotes || typeof rawNotes !== 'string') return '';
  const cleaned = rawNotes
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*•]\s+/, '').trim())
    .filter((line) => line.length > 0)
    .join(' · ');
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Clean, minimalist rounded update banner shown on Desktop startup / main menu when a new
 * GitHub Release is available, or on Web when the connected local desktop client is outdated.
 * Dismissal applies only to the current session.
 */
export function DesktopUpdateBanner({
  updateInfo = null,
  desktopOutdated = null,
  progress = null,
  canAutoUpdate,
  onAutoUpdate,
  onManualDownload,
  onDismiss,
  className = '',
}: DesktopUpdateBannerProps) {
  const { t } = useI18n();
  const [dismissedForSession, setDismissedForSession] = useState(false);

  const hasDesktopUpdate = updateInfo?.status === 'update-available';
  const hasWebOutdatedNotice = !hasDesktopUpdate && Boolean(desktopOutdated);

  if (dismissedForSession || (!hasDesktopUpdate && !hasWebOutdatedNotice)) {
    return null;
  }

  const currentVersion = hasDesktopUpdate
    ? updateInfo.currentVersion
    : desktopOutdated!.desktopVersion;
  const latestVersion = hasDesktopUpdate
    ? updateInfo.latestVersion || updateInfo.tagName || ''
    : desktopOutdated!.latestVersion;
  const releaseUrl =
    (hasDesktopUpdate ? updateInfo.releaseUrl : desktopOutdated?.releaseUrl) ||
    DEFAULT_DESKTOP_RELEASES_URL;
  const notesPreview = summarizeReleaseNotes(
    hasDesktopUpdate ? updateInfo.releaseNotes : desktopOutdated?.releaseNotes,
  );
  const subtitle =
    notesPreview ||
    (hasWebOutdatedNotice ? formatDesktopOutdatedNotice(currentVersion, latestVersion, t) : '');

  const stage: DesktopUpdateStage = progress?.stage ?? 'idle';
  const isBusy =
    stage === 'downloading' ||
    stage === 'verifying' ||
    stage === 'extracting' ||
    stage === 'restarting';

  const autoUpdateEnabled =
    canAutoUpdate ??
    Boolean(hasDesktopUpdate && updateInfo?.assetUrl && typeof onAutoUpdate === 'function');

  const totalBytes = progress?.totalBytes ?? updateInfo?.assetSizeBytes ?? null;
  const downloadedBytes = progress?.downloadedBytes ?? 0;
  const rawPercent =
    typeof progress?.percent === 'number' && Number.isFinite(progress.percent)
      ? Math.max(0, Math.min(100, progress.percent))
      : totalBytes && totalBytes > 0
        ? Math.min(100, (downloadedBytes / totalBytes) * 100)
        : null;
  const displayPercent = rawPercent !== null ? Math.round(rawPercent) : null;

  const handleManualDownload = () => {
    if (onManualDownload) {
      onManualDownload(releaseUrl);
      return;
    }
    if (typeof window !== 'undefined' && releaseUrl) {
      window.open(releaseUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const handleDismiss = () => {
    setDismissedForSession(true);
    onDismiss?.();
  };

  const renderProgressDetail = () => {
    if (stage === 'downloading') {
      const sizeText = totalBytes
        ? `${formatBytesMb(downloadedBytes)} / ${formatBytesMb(totalBytes)}`
        : formatBytesMb(downloadedBytes);
      const pctText = displayPercent !== null ? `${displayPercent}%` : '--';
      const speedText = formatTransferSpeed(progress?.bytesPerSec);
      return {
        label: t('web.desktopUpdate.downloading'),
        meta: `${sizeText} · ${pctText} · ${speedText}`,
        barPercent: displayPercent ?? 12,
        indeterminate: displayPercent === null,
      };
    }
    if (stage === 'verifying') {
      return {
        label: t('web.desktopUpdate.verifying'),
        meta: t('web.desktopUpdate.checksum'),
        barPercent: 100,
        indeterminate: true,
      };
    }
    if (stage === 'extracting' || stage === 'restarting') {
      return {
        label: t('web.desktopUpdate.restart'),
        meta: stage === 'restarting' ? t('web.desktopUpdate.restarting') : t('web.desktopUpdate.extracting'),
        barPercent: 100,
        indeterminate: true,
      };
    }
    return null;
  };

  const progressMeta = renderProgressDetail();

  return (
    <section
      role="status"
      aria-live="polite"
      data-desktop-update-banner
      data-update-stage={stage}
      className={`w-full rounded-xl bg-[#0D1726]/94 backdrop-blur-md border border-[#2C4A6B]/85 shadow-[0_12px_32px_rgba(2,6,14,0.58)] px-4 py-3 text-[#F0F4F8] ${className}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-[1_1_15rem]">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#0D2B3D] border border-[#256280] text-[#52D6F5]">
            {stage === 'verifying' ? (
              <ShieldCheck className="h-4.5 w-4.5" />
            ) : stage === 'error' || stage === 'readonly-fallback' ? (
              <AlertTriangle className="h-4.5 w-4.5 text-[#F4A261]" />
            ) : isBusy ? (
              <Loader2 className="h-4.5 w-4.5 animate-spin" />
            ) : (
              <ArrowUpCircle className="h-4.5 w-4.5" />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold tracking-wide text-[#F3F8FD]">
                {t('web.desktopUpdate.available', formatVersionTag(latestVersion))}
              </span>
              <span className="rounded-md bg-[#16263A] border border-[#2B435E] px-2 py-0.5 text-[11px] text-[#9BB0C9] sm-mono">
                {t('web.desktopUpdate.current', formatVersionTag(currentVersion))}
              </span>
              {hasDesktopUpdate && updateInfo.assetSizeBytes ? (
                <span className="text-[11px] text-[#7D97B4] sm-mono">
                  {formatBytesMb(updateInfo.assetSizeBytes)}
                </span>
              ) : null}
            </div>

            {subtitle && !progressMeta && stage !== 'error' && stage !== 'readonly-fallback' && (
              <p className="mt-1 text-[12px] leading-relaxed text-[#9FB4CD] line-clamp-2 [overflow-wrap:anywhere]">
                {subtitle}
              </p>
            )}

            {stage === 'readonly-fallback' && (
              <p className="mt-1 text-[12px] leading-relaxed text-[#F8CFA3]">
                {t('web.desktopUpdate.readOnly')}
              </p>
            )}

            {stage === 'error' && (
              <p className="mt-1 text-[12px] leading-relaxed text-[#F5A3AA]">
                {t('web.desktopUpdate.failed')}
              </p>
            )}
          </div>
        </div>

        <div className="ml-auto flex max-w-full flex-wrap items-center gap-1 sm:gap-2">
          {autoUpdateEnabled && !isBusy && stage !== 'readonly-fallback' && (
            <button
              type="button"
              onClick={() => void onAutoUpdate?.()}
              data-update-action="auto-update"
              className="inline-flex items-center justify-center gap-1.5 rounded-lg px-2 sm:px-3.5 py-1.5 text-[12px] font-semibold bg-[#009EC0] hover:bg-[#14C1E6] active:bg-[#0086A3] text-[#051018] shadow-[0_4px_14px_rgba(0,180,216,0.25)] transition-colors cursor-pointer whitespace-nowrap"
            >
              {stage === 'error' ? (
                <RefreshCw className="h-3.5 w-3.5" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>{stage === 'error' ? t('web.desktopUpdate.retry') : t('web.desktopUpdate.install')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleManualDownload}
            data-update-action="manual-download"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg px-2 sm:px-3 py-1.5 text-[12px] font-medium bg-[#152336] hover:bg-[#1E314A] border border-[#324C6B] text-[#DCEAF8] transition-colors cursor-pointer whitespace-nowrap"
          >
            <ExternalLink className="h-3.5 w-3.5 text-[#7CE6FC]" />
            <span>{t('web.desktopUpdate.manual')}</span>
          </button>

          {!isBusy && (
            <button
              type="button"
              onClick={handleDismiss}
              data-update-action="dismiss"
              className="inline-flex items-center justify-center gap-1 rounded-lg px-1.5 sm:px-2.5 py-1.5 text-[12px] font-medium bg-transparent hover:bg-[#18273B] border border-transparent hover:border-[#2B435E] text-[#90A8C3] hover:text-[#DCEAF8] transition-colors cursor-pointer whitespace-nowrap"
            >
              <X className="h-3.5 w-3.5" />
              <span>{t('web.desktopUpdate.later')}</span>
            </button>
          )}
        </div>
      </div>

      {progressMeta && (
        <div className="mt-3 pt-2.5 border-t border-[#1D3148]">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium text-[#CFE8FA]">{progressMeta.label}</span>
            <span className="text-[#8EB0CE] sm-mono">{progressMeta.meta}</span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-[#142336]">
            <div
              className={`h-full rounded-full bg-gradient-to-r from-[#00A4C8] to-[#56DCFA] transition-all duration-200 ${
                progressMeta.indeterminate ? 'animate-pulse' : ''
              }`}
              style={{ width: `${progressMeta.barPercent}%` }}
            />
          </div>
        </div>
      )}
    </section>
  );
}
