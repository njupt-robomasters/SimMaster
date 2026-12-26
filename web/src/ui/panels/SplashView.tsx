import React, { useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, RefreshCw, X } from 'lucide-react';
import type { AssetLoadProgress } from '@/contracts';
import { isElectronShell } from '@/app/PlatformShellAdapter';
import type { BootRestoreDecision } from '@/app/SessionPersistence';
import { formatBytes, formatSpeed } from '@/assets/format';
import { useI18n } from '@/i18n';
import { ChamferPanel, ControlHintStrip, TacticalButton } from '@/ui/common';

export interface SplashViewProps {
  progress?: AssetLoadProgress | null;
  /** Optional boot restore decision; SplashView never renders when `skipSplash` is true */
  bootDecision?: BootRestoreDecision | null;
  /** Explicit visibility override */
  visible?: boolean;
  /** Optional reason banner shown when reloading due to app/manifest update */
  updateReason?: string;
  /** Optional base URL for relative asset paths (default `'./assets'`) */
  assetBaseUrl?: string;
  /** Optional ready-to-enter state matching native `按 [R] 接入赛场` prompt */
  readyToEnter?: boolean;
  onEnter?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
  emblemUrl?: string;
  className?: string;
}

export interface SplashAssetLinkInfo {
  /** Concrete asset filename, e.g. `field.glb` */
  fileName: string;
  /** Clean display path shown on the link, e.g. `assets/arenas/rmuc2027_7v7/field.glb` */
  displayPath: string;
  /** Resolved URL opened when the user clicks the asset link */
  href: string;
}

const ASSET_FILE_EXT_RE = /\.[a-z0-9]{1,8}(?:[?#].*)?$/i;

function resolveAgainstPageLocation(relOrAbsUrl: string): string {
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL(relOrAbsUrl, window.location.href).href;
    } catch {
      return relOrAbsUrl;
    }
  }
  return relOrAbsUrl;
}

/**
 * Resolves a concrete loading asset path (e.g. `arenas/rmuc2027_7v7/field.glb`,
 * `assets/arenas/rmuc2027_7v7.glb`, `/assets/...`, or `https://...`) into a
 * clickable link target. Returns `null` for non-asset status labels (e.g. GPU names
 * or scene graph shader prewarm nodes).
 */
export function resolveSplashAssetLink(
  currentFile: string | null | undefined,
  assetBaseUrl = './assets',
): SplashAssetLinkInfo | null {
  const raw = typeof currentFile === 'string' ? currentFile.trim().replaceAll('\\', '/') : '';
  if (!raw || /\s|\[|\]/.test(raw)) {
    return null;
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const cleanPathname = parsed.pathname.replace(/^\/+/, '');
      if (!ASSET_FILE_EXT_RE.test(cleanPathname)) return null;
      const segments = cleanPathname.split('/').filter(Boolean);
      const fileName = segments[segments.length - 1] ?? cleanPathname;
      return {
        fileName,
        displayPath: cleanPathname || raw,
        href: parsed.href,
      };
    } catch {
      return null;
    }
  }

  if (!ASSET_FILE_EXT_RE.test(raw)) {
    return null;
  }

  const normalizedBase = assetBaseUrl.replace(/\/+$/, '') || './assets';
  let relativeUrl: string;
  let displayPath: string;

  if (raw.startsWith('/assets/')) {
    relativeUrl = raw;
    displayPath = raw.replace(/^\/+/, '');
  } else if (raw.startsWith('./assets/')) {
    relativeUrl = raw;
    displayPath = raw.slice(2);
  } else if (raw.startsWith('assets/')) {
    relativeUrl = `./${raw}`;
    displayPath = raw;
  } else {
    const cleanRel = raw.replace(/^\.\/+/, '').replace(/^\/+/, '');
    relativeUrl = `${normalizedBase}/${cleanRel}`;
    displayPath = `${normalizedBase.replace(/^\.?\/*/, '')}/${cleanRel}`;
  }

  const withoutQuery = displayPath.split(/[?#]/)[0];
  const segments = withoutQuery.split('/').filter(Boolean);
  const fileName = segments[segments.length - 1] ?? withoutQuery;

  return {
    fileName,
    displayPath: withoutQuery,
    href: resolveAgainstPageLocation(relativeUrl),
  };
}

/**
 * Helper deciding whether the blocking Splash screen should be displayed.
 * Strictly suppresses Splash on zero-splash cache-hit browser refreshes.
 */
export function shouldDisplaySplash(
  bootDecision: BootRestoreDecision | null | undefined,
  progress: AssetLoadProgress | null | undefined,
): boolean {
  if (bootDecision?.skipSplash) return false;
  if (!progress) return false;
  return Boolean(progress.isBlocking);
}

function resolveSplashUpdateReason(
  updateReason: string | undefined,
  bootDecision: BootRestoreDecision | null | undefined,
  isElectron: boolean,
  isEn: boolean,
): string | undefined {
  const normalizedVersionReason = isElectron
    ? isEn
      ? 'Upgraded to new version, initializing local environment'
      : '已升级至新版本，正在初始化本地环境'
    : isEn
      ? 'Asset update detected, syncing latest resources'
      : '检测到资源更新，正在同步最新素材';

  if (!updateReason) {
    return bootDecision?.mode === 'full-reload-updated' ? normalizedVersionReason : undefined;
  }

  // Keep packaged Electron Desktop wording local-accurate and avoid misleading "云端资源" wording.
  if (isElectron || /云端资源|cloud\s*asset/i.test(updateReason)) {
    return normalizedVersionReason;
  }

  return updateReason;
}

/**
 * Clean, minimalist blocking Splash screen over the Layer 0 3D backdrop:
 * compact emblem + title, optional concise amber update notice, slim progress bar
 * with percentage, uncluttered inline cache telemetry, and a clickable asset source link.
 */
export function SplashView({
  progress,
  bootDecision,
  visible,
  updateReason,
  assetBaseUrl = './assets',
  readyToEnter = false,
  onEnter,
  onCancel,
  onRetry,
  emblemUrl = './assets/images/brand/emblem.png',
  className = '',
}: SplashViewProps) {
  const { language } = useI18n();
  const isEn = language === 'en-US';
  const isElectron = isElectronShell();
  const [emblemFailed, setEmblemFailed] = useState(false);

  const isVisible =
    visible !== undefined
      ? visible
      : readyToEnter || shouldDisplaySplash(bootDecision, progress);

  useEffect(() => {
    if (!isVisible || !readyToEnter || !onEnter) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'KeyR' || e.code === 'Enter' || e.code === 'Space') {
        e.preventDefault();
        onEnter();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isVisible, readyToEnter, onEnter]);

  if (!isVisible) return null;

  const percent = progress ? Math.max(0, Math.min(100, progress.percent)) : readyToEnter ? 100 : 0;
  const hasError = Boolean(progress?.error);
  const totalBytes = progress?.totalBytes ?? 0;
  const downloadedBytes = progress?.downloadedBytes ?? 0;
  const hasTransferBytes = totalBytes > 0;
  const downloadedText = formatBytes(downloadedBytes);
  const totalText = formatBytes(totalBytes);
  const speedBytesPerSec = progress?.speedBytesPerSec ?? 0;
  const speedText = formatSpeed(speedBytesPerSec);
  const cachedFiles = progress?.cachedFileCount ?? 0;
  const totalFiles = progress?.totalFileCount ?? 0;
  const updatedFiles = progress?.updatedFileCount ?? 0;
  const currentFile = progress?.currentFile ?? '';
  const phaseLabel =
    progress?.phaseLabel ??
    (readyToEnter
      ? isEn
        ? 'Systems Ready'
        : '所有核心资源已就绪'
      : isEn
        ? 'Initializing Simulation Platform'
        : '正在初始化仿真实训环境');

  const isAssembling3d =
    !hasError &&
    percent >= 96 &&
    speedBytesPerSec <= 0 &&
    /装配|3D/i.test(phaseLabel);
  const statusRateText = isAssembling3d
    ? isEn
      ? 'Assembling 3D'
      : '3D 装配中'
    : speedBytesPerSec > 0
      ? speedText
      : '';

  const resolvedReason = resolveSplashUpdateReason(
    updateReason,
    bootDecision,
    isElectron,
    isEn,
  );
  const assetLink = resolveSplashAssetLink(currentFile, assetBaseUrl);
  const fallbackAssetLabel =
    currentFile ||
    (hasError
      ? isEn
        ? isElectron
          ? 'Local asset load interrupted'
          : 'Asset load interrupted'
        : '资源加载中断'
      : isElectron
        ? isEn
          ? 'Loading local asset manifest…'
          : '正在读取本地资源清单…'
        : isEn
          ? 'Verifying manifest SHA-256 hashes…'
          : '校验资源清单 SHA-256 哈希…');

  const cacheStatusText =
    totalFiles > 0
      ? isElectron
        ? isEn
          ? `Local ${cachedFiles}/${totalFiles}`
          : `本地就绪 ${cachedFiles}/${totalFiles}`
        : isEn
          ? `Cache ${cachedFiles}/${totalFiles}`
          : `缓存命中 ${cachedFiles}/${totalFiles}`
      : '';

  const showTelemetryRow = Boolean(
    hasTransferBytes || statusRateText || cacheStatusText || updatedFiles > 0,
  );

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed inset-0 z-50 flex flex-col justify-between bg-[#050911]/90 backdrop-blur-sm text-[#F0F4F8] select-none ${className}`}
    >
      {/* Top 3px Red -> Gold -> Cyan tactical accent bar */}
      <div
        aria-hidden="true"
        className="w-full h-[3px] shrink-0"
        style={{
          background: 'linear-gradient(90deg, #E63946 0%, #F4A261 50%, #00B4D8 100%)',
        }}
      />

      {/* Subtle ambient radial glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'radial-gradient(circle at 50% 42%, rgba(0, 180, 216, 0.13) 0%, rgba(5, 9, 17, 0) 58%)',
        }}
      />

      {/* Centered Minimalist Stack */}
      <div className="relative z-10 flex-1 flex flex-col items-center justify-center px-6 py-8">
        <div className="w-full max-w-[520px] flex flex-col items-center gap-5">
          {/* Compact Emblem + Wordmark */}
          <div className="flex flex-col items-center gap-3">
            <div className="relative w-[104px] h-[104px] flex items-center justify-center">
              <svg
                viewBox="0 0 112 112"
                className="absolute inset-0 w-full h-full overflow-visible"
                aria-hidden="true"
              >
                <g className="origin-center sm-spin-slow">
                  <circle
                    cx="56"
                    cy="56"
                    r="52"
                    fill="none"
                    stroke="#00B4D8"
                    strokeOpacity="0.32"
                    strokeWidth="1.2"
                    strokeDasharray="10 8"
                  />
                </g>
                {emblemFailed && (
                  <polygon
                    points="56,16 90,36 90,76 56,96 22,76 22,36"
                    fill="rgba(11, 20, 34, 0.92)"
                    stroke="#00D4FF"
                    strokeWidth="2"
                  />
                )}
              </svg>
              {!emblemFailed ? (
                <img
                  src={emblemUrl}
                  alt="SimMaster"
                  className="relative z-10 w-[76px] h-[76px] object-contain drop-shadow-[0_0_14px_rgba(0,180,216,0.36)]"
                  onError={() => setEmblemFailed(true)}
                />
              ) : (
                <span className="relative z-10 text-[26px] font-black tracking-[0.12em] text-[#F1F6FC]">
                  SM
                </span>
              )}
            </div>

            <h1 className="text-[40px] sm:text-[44px] font-black leading-none tracking-[0.07em] text-[#F1F6FC]">
              SimMaster
            </h1>

            {resolvedReason && (
              <div
                data-splash-update-notice
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-[4px] text-[11.5px] font-medium bg-[#F4A261]/14 text-[#FAD48E] border border-[#F4A261]/45"
              >
                <RefreshCw className="w-3 h-3 shrink-0 text-[#F4A261]" />
                <span>{resolvedReason}</span>
              </div>
            )}
          </div>

          {/* Clean Progress Card */}
          <ChamferPanel
            accent={hasError ? 'red' : 'cyan'}
            accentEdge="top"
            cutSize={10}
            surfaceColor="rgba(12, 19, 31, 0.86)"
            borderColor={hasError ? '#E6394688' : '#2C415C'}
            className="w-full"
            bodyClassName="px-5 py-4 space-y-3"
          >
            {/* Stage label + Percentage */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-[13px] font-semibold text-[#E5EFFA] truncate">
                {phaseLabel}
              </span>
              <span className="sm-mono text-[13px] font-bold text-[#38C8E8] shrink-0 tabular-nums">
                {percent.toFixed(0)}%
              </span>
            </div>

            {/* Clean Slim Progress Bar */}
            <div className="h-[6px] w-full rounded-full bg-[#131C2B] border border-[#273B54] overflow-hidden">
              <div
                className="h-full rounded-full transition-all duration-150"
                style={{
                  width: `${percent}%`,
                  background: hasError
                    ? 'linear-gradient(90deg, #E63946 0%, #FF6B77 100%)'
                    : 'linear-gradient(90deg, #008FB3 0%, #00B4D8 65%, #5CE1FF 100%)',
                  boxShadow: hasError
                    ? '0 0 10px rgba(230, 57, 70, 0.55)'
                    : '0 0 10px rgba(0, 180, 216, 0.5)',
                }}
              />
            </div>

            {/* Compact Single-Line Telemetry (omits redundant 0.00 MB noise) */}
            {showTelemetryRow && (
              <div className="flex items-center justify-between gap-3 text-[11px] sm-mono text-[#94A9C4]">
                <div className="flex items-center gap-1.5 min-w-0 truncate">
                  {hasTransferBytes && (
                    <span className="text-[#CBD9EA] tabular-nums">
                      {downloadedText} / {totalText}
                    </span>
                  )}
                  {hasTransferBytes && statusRateText && (
                    <span className="text-[#4B6380]">·</span>
                  )}
                  {statusRateText && (
                    <span className="text-[#7CE6FC] font-semibold tabular-nums">
                      {statusRateText}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                  {cacheStatusText && <span className="text-[#8FB4A0]">{cacheStatusText}</span>}
                  {cacheStatusText && updatedFiles > 0 && (
                    <span className="text-[#4B6380]">·</span>
                  )}
                  {updatedFiles > 0 && (
                    <span className="text-[#FAD48E]">
                      {isEn ? `Updated ${updatedFiles}` : `更新 ${updatedFiles}`}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Single-Line Asset Row with Clickable Asset Source Link */}
            <div className="flex items-center justify-between gap-2.5 pt-2.5 border-t border-[#1F3147] text-[11px] sm-mono">
              {assetLink ? (
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span
                    className="shrink-0 font-semibold text-[#DCE8F5]"
                    data-splash-asset-name
                  >
                    {assetLink.fileName}
                  </span>
                  <span className="text-[#48607D] shrink-0">·</span>
                  <a
                    href={assetLink.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={assetLink.href}
                    data-splash-asset-link
                    className="pointer-events-auto inline-flex items-center gap-1 min-w-0 text-[#7CE6FC] hover:text-[#BDF3FF] hover:underline transition-colors cursor-pointer"
                  >
                    <span className="truncate">{assetLink.displayPath}</span>
                    <ExternalLink className="w-3 h-3 shrink-0 opacity-80" />
                  </a>
                </div>
              ) : (
                <span className="truncate flex-1 text-[#89A0BC]" title={fallbackAssetLabel}>
                  {fallbackAssetLabel}
                </span>
              )}
            </div>

            {/* Error panel & retry/cancel */}
            {hasError && (
              <div className="flex items-start gap-2 px-3 py-2 rounded-[4px] bg-[#E63946]/14 border border-[#E63946]/45 text-xs text-[#FFB3B9]">
                <AlertTriangle className="w-4 h-4 text-[#E63946] shrink-0 mt-0.5" />
                <span className="break-all flex-1">{progress?.error}</span>
              </div>
            )}

            {((hasError && onRetry) || (progress?.canCancel && onCancel)) && (
              <div className="flex items-center justify-end gap-2 pt-1">
                {progress?.canCancel && onCancel && (
                  <TacticalButton
                    variant="ghost"
                    size="xs"
                    leftIcon={<X className="w-3.5 h-3.5" />}
                    onClick={onCancel}
                  >
                    {isEn ? 'Cancel' : '取消'}
                  </TacticalButton>
                )}
                {hasError && onRetry && (
                  <TacticalButton
                    variant="primary"
                    size="xs"
                    leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                    onClick={onRetry}
                  >
                    {isEn ? 'Retry' : '重试加载'}
                  </TacticalButton>
                )}
              </div>
            )}
          </ChamferPanel>

          {/* Optional Native `按 [R] 接入赛场` prompt when readyToEnter is true */}
          {readyToEnter && onEnter && (
            <button
              type="button"
              onClick={onEnter}
              className="cursor-pointer focus:outline-none"
            >
              <ChamferPanel
                accent="amber"
                showBrackets
                cutSize={11}
                surfaceColor="rgba(244, 162, 97, 0.18)"
                borderColor="#F4A261"
                bodyClassName="px-6 py-2.5 flex items-center gap-3.5"
              >
                <span
                  className="w-8 h-8 rounded-[4px] flex items-center justify-center font-black text-[16px] text-[#0A0F18] border border-[#FFD09B]"
                  style={{ background: 'linear-gradient(180deg, #F4A261 0%, #C96D29 100%)' }}
                >
                  R
                </span>
                <div className="text-left">
                  <div className="text-[16px] font-bold tracking-[0.12em] text-[#FFE0B5]">
                    {isEn ? 'Press [R] to Enter Arena' : '按 [R] 接入赛场'}
                  </div>
                  <div className="text-[11px] text-[#D4B89A]">
                    {isEn ? 'Click anywhere or press R to continue' : '点击按钮或按 R 键进入主界面'}
                  </div>
                </div>
              </ChamferPanel>
            </button>
          )}
        </div>
      </div>

      {/* Persistent bottom tactical hint bar */}
      <ControlHintStrip context="splash" />
    </div>
  );
}
