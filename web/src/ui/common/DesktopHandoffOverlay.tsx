import React, { useEffect } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Download,
  Loader2,
  MonitorCheck,
  RotateCw,
  X,
} from 'lucide-react';
import {
  DEFAULT_DESKTOP_RELEASES_URL,
  type DesktopHandoffStatus,
} from '@/app/desktopHandoff';
import { useAppStore } from '@/store';
import { DESKTOP_CLIENT_DOWNLOAD_TOAST } from '@/ui/settings/graphicsPresetUtils';

export interface DesktopHandoffOverlayProps {
  status: DesktopHandoffStatus;
  downloadUrl?: string;
  onCancel?: () => void;
  onReturnToMenu?: () => void;
  onRetryWakeup?: () => void;
  onDownloadDesktop?: (url: string) => void;
  onContinueWeb?: () => void;
  className?: string;
}

/**
 * Full-screen minimalist dark overlay for launching / switching to SimMaster Desktop.
 * Uses clean rounded borders and translucent glass surfaces.
 * When `status === 'parked-in-desktop'`, only clicking `返回首页` dismisses the overlay.
 */
export function DesktopHandoffOverlay({
  status,
  downloadUrl = DEFAULT_DESKTOP_RELEASES_URL,
  onCancel,
  onReturnToMenu,
  onRetryWakeup,
  onDownloadDesktop,
  onContinueWeb,
  className = '',
}: DesktopHandoffOverlayProps) {
  const isEn = useAppStore((s) => s.language === 'en-US');

  useEffect(() => {
    if (status === 'idle' || status === 'parked-in-desktop') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      if (status === 'requesting') {
        onCancel?.();
      } else if (status === 'not-installed-fallback') {
        (onContinueWeb ?? onCancel)?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [status, onCancel, onContinueWeb]);

  if (status === 'idle') return null;

  const desktopUrl = downloadUrl + '#:~:text=SimMaster-Desktop-';
  const handleDownload = () => {
    if (onDownloadDesktop) {
      onDownloadDesktop(desktopUrl);
      return;
    }
    const st = useAppStore.getState();
    if (st.commands.openDesktopManualDownload) {
      st.commands.openDesktopManualDownload(desktopUrl);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function' && downloadUrl) {
      window.open(desktopUrl, '_blank', 'noopener,noreferrer');
    }
    st.pushToast('info', isEn ? 'Opened SimMaster Desktop download page' : DESKTOP_CLIENT_DOWNLOAD_TOAST);
  };

  const handleContinueWeb = () => {
    (onContinueWeb ?? onCancel)?.();
  };

  const handleRetryWakeup = () => {
    if (onRetryWakeup) {
      onRetryWakeup();
      return;
    }
    const st = useAppStore.getState();
    const fn = st.commands.launchLocalEngine ?? st.commands.wakeupLocalEngine;
    if (fn) {
      void fn();
    }
  };

  const accentBarClass =
    status === 'not-installed-fallback'
      ? 'from-[#F4A261]/85 via-[#FFD0A3]/70 to-[#F4A261]/25'
      : status === 'parked-in-desktop'
        ? 'from-[#2ECC71]/80 via-[#38BDF8]/80 to-[#00B4D8]/30'
        : 'from-[#00B4D8]/85 via-[#38BDF8]/90 to-[#00B4D8]/25';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sm-desktop-handoff-title"
      data-desktop-handoff-overlay={status}
      className={`fixed inset-0 z-[120] flex items-center justify-center bg-[#060A12]/80 backdrop-blur-md p-4 ${className}`}
    >
      <div className="relative w-full max-w-[440px] rounded-xl bg-[#0C1422]/96 border border-[#2B435E]/85 shadow-[0_24px_64px_rgba(2,6,14,0.82)] overflow-hidden text-[#F0F4F8]">
        <div
          aria-hidden="true"
          className={`h-[2px] w-full bg-gradient-to-r ${accentBarClass}`}
        />

        {status === 'requesting' && (
          <div className="p-6 text-center">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-[#0E2438] border border-[#275175] text-[#38BDF8]">
              <Loader2 className="h-6 w-6 animate-spin" />
            </div>

            <h2
              id="sm-desktop-handoff-title"
              className="text-[16px] font-semibold tracking-wide text-[#F3F8FD]"
            >
              {isEn ? 'Connecting to engine…' : '正在连接引擎…'}
            </h2>

            <div className="mt-5 flex items-center justify-center">
              <button
                type="button"
                onClick={onCancel}
                data-handoff-action="cancel"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-medium bg-[#142033] hover:bg-[#1C2D45] border border-[#2F4663] text-[#D7E6F6] transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                <span>{isEn ? 'Cancel' : '取消'}</span>
              </button>
            </div>
          </div>
        )}

        {status === 'parked-in-desktop' && (
          <div className="p-6">
            <div className="flex items-start gap-3.5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#0D2832] border border-[#24667B] text-[#52D6F5]">
                <MonitorCheck className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h2
                  id="sm-desktop-handoff-title"
                  className="text-[16px] font-semibold tracking-wide text-[#F3F8FD]"
                >
                  {isEn ? 'Switched to Desktop App' : '已切换至桌面端'}
                </h2>
                <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#9BB0C9]">
                  {isEn
                    ? 'The web session has stopped and disconnected from multiplayer. Please continue in SimMaster Desktop.'
                    : '网页端已停止运行并断开联机，请在桌面端中继续使用。'}
                </p>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end">
              <button
                type="button"
                onClick={onReturnToMenu}
                data-handoff-action="return-menu"
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[13px] font-semibold bg-[#009EC0] hover:bg-[#14C1E6] active:bg-[#0086A3] text-[#051018] shadow-[0_6px_20px_rgba(0,180,216,0.28)] transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" />
                <span>{isEn ? 'Return to Home' : '返回首页'}</span>
              </button>
            </div>
          </div>
        )}

        {status === 'not-installed-fallback' && (
          <div className="p-5 sm:p-6">
            <h2 id="sm-desktop-handoff-title" className="flex items-center gap-2 text-base font-semibold">
              <AlertCircle className="h-5 w-5 text-[#F4A261]" />
              {isEn ? 'Local engine not detected' : '未检测到本地引擎'}
            </h2>
            <div className="mt-5 grid gap-2.5 min-[400px]:grid-cols-2 text-[13px]">
              <a href={downloadUrl + '#:~:text=SimMaster-Engine-'} target="_blank" rel="noopener noreferrer"
                data-handoff-action="download-engine"
                className="p-3 text-left rounded-lg border border-[#00B4D8]/60 bg-[#00B4D8]/10 hover:bg-[#00B4D8]/20">
                <Download className="mb-2 h-4 w-4 text-[#8CE7FB]" />
                <strong>{isEn ? 'Download Engine' : '下载独立引擎'}</strong>
                <span className="mt-1 block text-xs text-[#BCD1E9]">{isEn ? 'Keep using your browser' : '在浏览器中继续使用'}</span>
              </a>
              <button type="button" onClick={handleDownload} data-handoff-action="download-desktop"
                className="p-3 text-left rounded-lg border border-[#365374] bg-[#172638] hover:bg-[#233951]">
                <Download className="mb-2 h-4 w-4 text-[#8CE7FB]" />
                <strong>{isEn ? 'Download Desktop' : '下载完整桌面端'}</strong>
                <span className="mt-1 block text-xs text-[#BCD1E9]">{isEn ? 'App and engine' : '含客户端与引擎'}</span>
              </button>
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs">
              <button onClick={handleRetryWakeup} data-handoff-action="retry-wakeup"
                className="flex items-center gap-1 py-2 text-[#8CE7FB] hover:text-white">
                <RotateCw className="h-3.5 w-3.5" />{isEn ? 'Retry' : '重新连接'}
              </button>
              <button onClick={handleContinueWeb} data-handoff-action="continue-web"
                className="rounded-md py-2 px-3 bg-[#142033] hover:bg-[#1C2D45]">
                {isEn ? 'Stay in browser' : '继续使用网页端'}
              </button>
            </div>
            <button type="button" onClick={() => useAppStore.getState().commands.switchToDesktop?.()}
              className="mt-2 text-[11px] text-[#9BB0C9] hover:text-white" data-handoff-action="switch-desktop">
              {isEn ? 'End web session and open installed app' : '结束网页会话并打开已安装的桌面端'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
