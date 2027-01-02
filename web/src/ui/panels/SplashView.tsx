import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import type { AssetLoadProgress } from '@/contracts';
import { isElectronShell } from '@/app/PlatformShellAdapter';
import type { BootRestoreDecision } from '@/app/SessionPersistence';
import { AssetTransferDetails } from '@/assets/AssetLoadingOverlay';
import { BrandLogos } from './mainMenu/MenuBrand';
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
  className?: string;
}

export { resolveSplashAssetPath } from '@/assets/AssetLoadingOverlay';

const SPLASH_FADE_MS = 220;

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
      ? 'Upgraded to new version'
      : '已升级至新版本'
    : isEn
      ? 'Asset update detected'
      : '检测到资源更新';

  if (!updateReason) {
    return bootDecision?.mode === 'full-reload-updated' ? normalizedVersionReason : undefined;
  }

  // Keep packaged Electron Desktop wording local-accurate and avoid misleading "云端资源" wording.
  if (isElectron || /云端资源|cloud\s*asset/i.test(updateReason)) {
    return normalizedVersionReason;
  }

  return updateReason;
}

export function SplashView({
  progress: activeProgress,
  bootDecision,
  visible,
  updateReason,
  assetBaseUrl = './assets',
  readyToEnter = false,
  onEnter,
  onCancel,
  onRetry,
  className = '',
}: SplashViewProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const isElectron = isElectronShell();
  const [readyProgress, setReadyProgress] = useState<AssetLoadProgress | null>(null);
  // Only a completed visual handshake reaches 100%. Keep that final frame on top
  // of the already opaque canvas while the runtime releases the blocking loader.
  const fading = !activeProgress && Boolean(readyProgress) && !readyToEnter;
  const progress = activeProgress ?? (fading ? readyProgress : null);
  useEffect(() => {
    if (activeProgress) {
      setReadyProgress(activeProgress.isBlocking && activeProgress.percent === 100 && !activeProgress.error
        ? activeProgress : null);
      return;
    }
    if (!readyProgress) return;
    const timer = setTimeout(() => setReadyProgress(null), SPLASH_FADE_MS);
    return () => clearTimeout(timer);
  }, [activeProgress, readyProgress]);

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
  const phaseLabel =
    progress?.phaseLabel ??
    (readyToEnter
      ? isEn
        ? 'Systems Ready'
        : '所有核心资源已就绪'
      : isEn
        ? 'Initializing Simulation Environment'
        : '正在初始化仿真环境');

  const resolvedReason = resolveSplashUpdateReason(
    updateReason,
    bootDecision,
    isElectron,
    isEn,
  );
  const allowPreTransferFallback =
    !hasError &&
    !readyToEnter &&
    (!progress || (progress.percent < 50 && progress.downloadedBytes === 0 && !progress.currentFile));
  const fallbackAssetLabel = allowPreTransferFallback
    ? isElectron
      ? isEn
        ? 'Loading local asset manifest…'
        : '正在读取本地资源清单…'
      : isEn
        ? 'Verifying manifest SHA-256 hashes…'
        : '校验资源清单 SHA-256 哈希…'
    : '';

  return (
    <div
      role="status"
      aria-live="polite"
      data-splash-percent={percent}
      data-splash-fading={fading}
      style={{ opacity: fading ? 0 : 1, transition: `opacity ${SPLASH_FADE_MS}ms ease-out` }}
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

      {/* Layered tactical ambient radial glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            'radial-gradient(circle at 50% 38%, rgba(0, 196, 240, 0.18) 0%, rgba(5, 9, 17, 0) 56%), radial-gradient(circle at 30% 34%, rgba(230, 57, 70, 0.08) 0%, rgba(5, 9, 17, 0) 44%), radial-gradient(circle at 72% 36%, rgba(244, 162, 97, 0.07) 0%, rgba(5, 9, 17, 0) 42%)',
        }}
      />

      {/* Centered Minimalist Stack */}
      <div className="relative z-10 flex-1 flex flex-col items-center justify-center px-6 py-8">
        <div className="w-full max-w-[520px] flex flex-col items-center gap-7">
          <div className="flex w-full max-w-[500px] flex-col items-center text-center">
            <BrandLogos splash />
            <h1
              data-brand-tagline
              data-splash-tagline
              className={isEn
                ? 'mt-5 text-[21px] sm:text-[23px] font-extrabold tracking-[0.06em] bg-gradient-to-r from-[#F4FAFF] via-[#7EE8FF] to-[#38BDF8] bg-clip-text text-transparent'
                : 'mt-5 text-[28px] sm:text-[31px] font-extrabold tracking-[0.22em] pl-[0.22em] bg-gradient-to-r from-[#F4FAFF] via-[#7EE8FF] to-[#38BDF8] bg-clip-text text-transparent'}
              style={{
                filter: 'drop-shadow(0 0 18px rgba(0, 198, 255, 0.42)) drop-shadow(0 2px 6px rgba(3, 10, 22, 0.85))',
              }}
            >
              {t('web.brand.tagline')}
            </h1>
            <div className="mt-2.5 flex items-center justify-center gap-3 w-full">
              <span
                aria-hidden="true"
                className="h-[1px] w-10 sm:w-14 shrink-0"
                style={{
                  background: 'linear-gradient(90deg, rgba(0, 180, 216, 0) 0%, rgba(126, 232, 255, 0.65) 100%)',
                }}
              />
              <p
                data-brand-subtitle
                data-splash-subtitle
                className={isEn
                  ? 'text-[14px] sm:text-[15px] font-medium tracking-[0.08em] text-[#CFE6FA]'
                  : 'text-[14.5px] sm:text-[15.5px] font-medium tracking-[0.14em] pl-[0.14em] text-[#CFE6FA]'}
                style={{ textShadow: '0 0 14px rgba(56, 189, 248, 0.28)' }}
              >
                {t('web.brand.subtitle')}
              </p>
              <span
                aria-hidden="true"
                className="h-[1px] w-10 sm:w-14 shrink-0"
                style={{
                  background: 'linear-gradient(90deg, rgba(126, 232, 255, 0.65) 0%, rgba(244, 162, 97, 0) 100%)',
                }}
              />
            </div>
          </div>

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
                {resolvedReason && !phaseLabel.includes(resolvedReason) && !hasError && percent < 100 && (
                  <span data-splash-update-notice className="text-[#FAD48E]">
                    {resolvedReason} ·{' '}
                  </span>
                )}
                {phaseLabel}
              </span>
              <span className="sm-mono text-[13px] font-bold text-[#38C8E8] shrink-0 tabular-nums">
                {percent.toFixed(0)}%
              </span>
            </div>

            {/* Clean Slim Progress Bar */}
            <div className="h-[6px] w-full rounded-full bg-[#131C2B] border border-[#273B54] overflow-hidden">
              <div
                className={`h-full rounded-full ${percent < 100 ? 'transition-[width] duration-150' : ''}`}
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

            <AssetTransferDetails progress={progress} assetBaseUrl={assetBaseUrl} fallback={fallbackAssetLabel} />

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
