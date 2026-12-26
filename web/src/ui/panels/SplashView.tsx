import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, RefreshCw, X } from 'lucide-react';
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
  /** Optional ready-to-enter state matching native `按 [R] 接入赛场` prompt */
  readyToEnter?: boolean;
  onEnter?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
  emblemUrl?: string;
  className?: string;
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
  if (bootDecision?.mode === 'full-reload-updated' && bootDecision.silent) {
    return undefined;
  }

  const normalizedVersionReason = isElectron
    ? isEn
      ? 'Upgraded to new version, initializing local environment'
      : '已升级至新版本，正在初始化本地环境'
    : isEn
      ? 'Version updated, refreshing cache'
      : '版本已更新，正在刷新缓存';

  if (!updateReason) {
    return bootDecision?.mode === 'full-reload-updated' ? normalizedVersionReason : undefined;
  }

  // Never surface misleading "云端资源" wording in packaged Electron Desktop or LAN preview.
  if (/云端资源|cloud\s*asset/i.test(updateReason)) {
    return normalizedVersionReason;
  }

  return updateReason;
}

/**
 * 1:1 Web port of native `SimMaster.Shell.Views.SplashView`:
 * Centered dark translucent chamfered progress card over live Layer 0 3D backdrop,
 * hexagonal animated emblem, slanted segmented progress bar, real-time MB / MB/s /
 * current file / cache-hit telemetry, and persistent bottom `ControlHintStrip`.
 */
export function SplashView({
  progress,
  bootDecision,
  visible,
  updateReason,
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
  const downloadedText = progress ? formatBytes(progress.downloadedBytes) : '0.00 MB';
  const totalText = progress ? formatBytes(progress.totalBytes) : '0.00 MB';
  const speedText = progress ? formatSpeed(progress.speedBytesPerSec) : '0.0 MB/s';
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
    (progress?.speedBytesPerSec ?? 0) <= 0 &&
    /装配|3D/i.test(phaseLabel);
  const statusRateText = isAssembling3d
    ? isEn
      ? 'Assembling 3D'
      : '3D 装配中'
    : speedText;

  const resolvedReason = resolveSplashUpdateReason(
    updateReason,
    bootDecision,
    isElectron,
    isEn,
  );

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed inset-0 z-50 flex flex-col justify-between bg-[#050911]/90 backdrop-blur-sm text-[#F0F4F8] select-none ${className}`}
    >
      {/* Top 3px Red -> Gold -> Cyan tactical stripe (exact native SplashView.axaml) */}
      <div
        aria-hidden="true"
        className="w-full h-[3px] shrink-0"
        style={{
          background: 'linear-gradient(90deg, #E63946 0%, #F4A261 50%, #00B4D8 100%)',
        }}
      />

      {/* Ambient radial cyan glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'radial-gradient(circle at 50% 42%, rgba(0, 180, 216, 0.17) 0%, rgba(0, 180, 216, 0.05) 34%, rgba(5, 9, 17, 0) 62%)',
        }}
      />

      {/* Center tactical stack */}
      <div className="relative z-10 flex-1 flex flex-col items-center justify-center px-6 py-8">
        <div className="w-full max-w-[600px] flex flex-col items-center gap-5">
          {/* Animated Orbital Scan Rings + Hexagonal SimMaster Emblem */}
          <div className="relative w-[148px] h-[148px] flex items-center justify-center">
            <svg
              viewBox="0 0 156 156"
              className="absolute inset-0 w-full h-full overflow-visible"
              aria-hidden="true"
            >
              <g className="origin-center sm-spin-slow">
                <circle
                  cx="78"
                  cy="78"
                  r="74"
                  fill="none"
                  stroke="#00B4D8"
                  strokeOpacity="0.38"
                  strokeWidth="1.2"
                  strokeDasharray="10 6"
                />
              </g>
              <g className="origin-center sm-spin-reverse">
                <circle
                  cx="78"
                  cy="78"
                  r="64"
                  fill="none"
                  stroke="#F4A261"
                  strokeOpacity="0.45"
                  strokeWidth="1.1"
                  strokeDasharray="4 8"
                />
              </g>
              {emblemFailed && (
                <polygon
                  points="78,24 125,51 125,105 78,132 31,105 31,51"
                  fill="rgba(11, 20, 34, 0.92)"
                  stroke="#00D4FF"
                  strokeWidth="2.4"
                />
              )}
            </svg>
            {!emblemFailed ? (
              <img
                src={emblemUrl}
                alt="SimMaster"
                className="relative z-10 w-[104px] h-[104px] object-contain drop-shadow-[0_0_18px_rgba(0,180,216,0.42)]"
                onError={() => setEmblemFailed(true)}
              />
            ) : (
              <span className="relative z-10 text-[34px] font-black tracking-[0.12em] text-[#F1F6FC]">
                SM
              </span>
            )}
          </div>

          {/* Wordmark + Subtitle */}
          <div className="text-center space-y-1">
            <div className="sm-eyebrow text-[11px]">
              {isEn
                ? 'ROBOMASTER · OPEN ROBOTICS SIMULATION PLATFORM'
                : 'ROBOMASTER · 开源机器人仿真实训平台'}
            </div>
            <h1 className="text-[50px] sm:text-[54px] font-black leading-none tracking-[0.07em] text-[#F1F6FC]">
              SimMaster
            </h1>
            {resolvedReason && (
              <div className="pt-1">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 text-[11px] sm-mono bg-[#F4A261]/15 text-[#FAD48E] border border-[#F4A261]/45">
                  {isElectron ? (
                    <RefreshCw className="w-3 h-3 shrink-0" />
                  ) : (
                    <Download className="w-3 h-3 shrink-0" />
                  )}
                  {resolvedReason}
                </span>
              </div>
            )}
          </div>

          {/* Chamfered Progress Telemetry Card */}
          <ChamferPanel
            accent={hasError ? 'red' : 'cyan'}
            accentEdge="left"
            showBrackets
            cutSize={12}
            surfaceColor="rgba(15, 22, 34, 0.86)"
            borderColor={hasError ? '#E6394688' : '#334964'}
            className="w-full"
            bodyClassName="px-6 py-4 space-y-3"
          >
            {/* Stage label + Percentage */}
            <div className="flex items-center justify-between gap-3">
              <span className="text-[13px] font-semibold text-[#DCE8F5] truncate">
                {phaseLabel}
              </span>
              <span className="sm-mono text-[13px] font-bold text-[#00B4D8] shrink-0">
                {percent.toFixed(0)}%
              </span>
            </div>

            {/* Slanted Segmented Progress Bar (exact native SlantedProgressBar feel) */}
            <div className="relative h-[10px] w-full -skew-x-[18deg] bg-[#151D29]/90 border border-[#334964] overflow-hidden">
              <div
                className="h-full transition-all duration-150"
                style={{
                  width: `${percent}%`,
                  background: hasError
                    ? 'linear-gradient(180deg, #FF6B77 0%, #E63946 55%, #A6222D 100%)'
                    : 'linear-gradient(180deg, #4DE0FF 0%, #00B4D8 50%, #00829E 100%)',
                  boxShadow: hasError
                    ? '0 0 12px rgba(230, 57, 70, 0.65)'
                    : '0 0 12px rgba(0, 180, 216, 0.65)',
                }}
              />
              {/* Subtle segment ticks */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 opacity-35"
                style={{
                  backgroundImage:
                    'repeating-linear-gradient(90deg, transparent, transparent 22px, #070B12 22px, #070B12 24px)',
                }}
              />
            </div>

            {/* MB / Total MB / Speed / Cache Hit Badges */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] sm-mono">
              <div className="flex items-center gap-2 text-[#DCE8F5]">
                <span>
                  {downloadedText} / {totalText}
                </span>
                <span className="text-[#4A6A8F]">·</span>
                <span className="text-[#38BDF8] font-semibold">{statusRateText}</span>
              </div>

              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] bg-[#2ECC71]/15 text-[#7CF0A8] border border-[#2ECC71]/40">
                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                  {isElectron
                    ? isEn
                      ? `Local ${cachedFiles}/${totalFiles}`
                      : `本地就绪 ${cachedFiles}/${totalFiles}`
                    : isEn
                      ? `Cache ${cachedFiles}/${totalFiles}`
                      : `缓存命中 ${cachedFiles}/${totalFiles}`}
                </span>
                {updatedFiles > 0 && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] bg-[#F4A261]/15 text-[#FAD48E] border border-[#F4A261]/40">
                    <Download className="w-3 h-3 shrink-0" />
                    {isEn ? `Updated ${updatedFiles}` : `更新 ${updatedFiles}`}
                  </span>
                )}
              </div>
            </div>

            {/* Active file path */}
            <div className="flex items-center justify-between gap-3 pt-2 border-t border-[#24354B] text-[11px] sm-mono text-[#9BB0C9]">
              <span className="truncate flex-1" title={currentFile}>
                {currentFile ||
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
                        : '校验资源清单 SHA-256 哈希…')}
              </span>
              {progress?.bundleId && (
                <span className="shrink-0 text-[#627893] uppercase">{progress.bundleId}</span>
              )}
            </div>

            {/* Error panel & retry/cancel */}
            {hasError && (
              <div className="flex items-start gap-2 px-3 py-2 bg-[#E63946]/14 border border-[#E63946]/50 text-xs text-[#FFB3B9]">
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
