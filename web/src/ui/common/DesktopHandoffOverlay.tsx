import React, { useEffect } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Download,
  Loader2,
  MonitorCheck,
  MonitorUp,
  X,
} from 'lucide-react';
import {
  DEFAULT_DESKTOP_RELEASES_URL,
  formatHandoffArenaLabelZh,
  formatHandoffFeatureLabelZh,
  formatHandoffTeamLabelZh,
  type DesktopHandoffPayload,
  type DesktopHandoffStatus,
} from '@/app/desktopHandoff';
import { useAppStore } from '@/store';
import { DESKTOP_CLIENT_DOWNLOAD_TOAST } from '@/ui/settings/graphicsPresetUtils';

export interface DesktopHandoffOverlayProps {
  status: DesktopHandoffStatus;
  payload?: DesktopHandoffPayload | null;
  downloadUrl?: string;
  arenaLabel?: string;
  seatLabel?: string;
  onCancel?: () => void;
  onReturnToMenu?: () => void;
  /** @deprecated Alias for onReturnToMenu */
  onResumeWeb?: () => void;
  onDownloadDesktop?: () => void;
  onContinueWeb?: () => void;
  className?: string;
}

/**
 * Full-screen minimalist dark overlay for Web <-> Desktop session handoff.
 * Uses clean rounded borders and translucent glass surfaces.
 */
export function DesktopHandoffOverlay({
  status,
  payload = null,
  downloadUrl = DEFAULT_DESKTOP_RELEASES_URL,
  arenaLabel,
  seatLabel,
  onCancel,
  onReturnToMenu,
  onResumeWeb,
  onDownloadDesktop,
  onContinueWeb,
  className = '',
}: DesktopHandoffOverlayProps) {
  useEffect(() => {
    if (status === 'idle') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (status === 'requesting') {
        onCancel?.();
      } else if (status === 'not-installed-fallback') {
        (onContinueWeb ?? onResumeWeb ?? onCancel)?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [status, onCancel, onContinueWeb, onResumeWeb]);

  if (status === 'idle') return null;

  const resolvedArena =
    arenaLabel ?? (payload ? formatHandoffArenaLabelZh(payload.arenaId) : null);
  const resolvedSeat =
    seatLabel ??
    (payload ? formatHandoffTeamLabelZh(payload.selectedTeam, payload.selectedRobotId) : null);
  const resolvedFeature = payload ? formatHandoffFeatureLabelZh(payload.targetFeature) : null;

  const handleDownload = () => {
    if (onDownloadDesktop) {
      onDownloadDesktop();
      return;
    }
    const st = useAppStore.getState();
    if (st.commands.openDesktopDownload) {
      st.commands.openDesktopDownload();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function' && downloadUrl) {
      window.open(downloadUrl, '_blank', 'noopener,noreferrer');
    }
    st.pushToast('info', DESKTOP_CLIENT_DOWNLOAD_TOAST);
  };

  const handleContinueWeb = () => {
    (onContinueWeb ?? onResumeWeb ?? onCancel)?.();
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
              正在唤起桌面端…
            </h2>

            <p className="mt-2 text-[12.5px] leading-relaxed text-[#9BB0C9]">
              {resolvedFeature
                ? `正在唤起本地桌面端以接管「${resolvedFeature}」，请在系统提示中允许打开 SimMaster。`
                : '正在唤起本地桌面端并同步当前会话状态，请在系统提示中允许打开 SimMaster。'}
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={handleDownload}
                data-handoff-action="download-desktop"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-semibold bg-[#00B4D8]/16 hover:bg-[#00B4D8]/26 border border-[#00B4D8]/60 hover:border-[#38C8E8] text-[#8CE7FB] hover:text-white transition-colors cursor-pointer"
              >
                <Download className="h-3.5 w-3.5 text-[#38C8E8]" />
                <span>尚未安装？前往下载</span>
              </button>
              <button
                type="button"
                onClick={onCancel}
                data-handoff-action="cancel"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-medium bg-[#142033] hover:bg-[#1C2D45] border border-[#2F4663] text-[#D7E6F6] transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                <span>取消</span>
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
                  当前会话已切至桌面端运行
                </h2>
                <p className="mt-1 text-[12.5px] leading-relaxed text-[#9BB0C9]">
                  网页端已终止当前对局与连接，请直接在桌面端继续操作。
                </p>
              </div>
            </div>

            {(resolvedArena || resolvedSeat || payload?.roomCode || resolvedFeature) && (
              <div className="mt-4 rounded-lg bg-[#09101C]/90 border border-[#22354D] px-3.5 py-2.5 text-[12px]">
                <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                  {resolvedArena && (
                    <div className="min-w-0">
                      <span className="text-[#6E86A3]">赛场</span>
                      <div className="truncate font-medium text-[#E5F0FB]">{resolvedArena}</div>
                    </div>
                  )}
                  {resolvedSeat && (
                    <div className="min-w-0">
                      <span className="text-[#6E86A3]">席位</span>
                      <div className="truncate font-medium text-[#E5F0FB]">{resolvedSeat}</div>
                    </div>
                  )}
                  {resolvedFeature && (
                    <div className="min-w-0">
                      <span className="text-[#6E86A3]">运行模块</span>
                      <div className="truncate font-medium text-[#7CE6FC]">{resolvedFeature}</div>
                    </div>
                  )}
                  {payload?.roomCode && (
                    <div className="min-w-0">
                      <span className="text-[#6E86A3]">房间号</span>
                      <div className="truncate font-semibold text-[#7CE6FC] sm-mono">
                        {payload.roomCode}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="mt-5 flex items-center justify-end">
              <button
                type="button"
                onClick={onReturnToMenu ?? onResumeWeb}
                data-handoff-action="return-menu"
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[13px] font-semibold bg-[#009EC0] hover:bg-[#14C1E6] active:bg-[#0086A3] text-[#051018] shadow-[0_6px_20px_rgba(0,180,216,0.28)] transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" />
                <span>返回主菜单</span>
              </button>
            </div>
          </div>
        )}

        {status === 'not-installed-fallback' && (
          <div className="p-6">
            <div className="flex items-start gap-3.5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#271C10] border border-[#6E4D2A] text-[#F4A261]">
                <AlertCircle className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h2
                  id="sm-desktop-handoff-title"
                  className="text-[16px] font-semibold tracking-wide text-[#F3F8FD]"
                >
                  未检测到运行中的桌面端
                </h2>
                <p className="mt-1 text-[12.5px] leading-relaxed text-[#9BB0C9]">
                  下载并启动 SimMaster 桌面端即可使用本地电控仿真、传感器接入与原生渲染功能，也可继续留在网页端运行。
                </p>
              </div>
            </div>

            {resolvedFeature && (
              <div className="mt-3.5 flex items-center gap-2 rounded-lg bg-[#09101C]/85 border border-[#22354D] px-3 py-2 text-[12px] text-[#B8CCE0]">
                <MonitorUp className="h-3.5 w-3.5 shrink-0 text-[#52D6F5]" />
                <span className="truncate">当前请求模块：{resolvedFeature}</span>
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={handleDownload}
                data-handoff-action="download-desktop"
                className="flex-1 min-w-[148px] inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2.5 text-[13px] font-semibold bg-[#009EC0] hover:bg-[#14C1E6] active:bg-[#0086A3] text-[#051018] shadow-[0_6px_18px_rgba(0,180,216,0.24)] transition-colors cursor-pointer"
              >
                <Download className="h-4 w-4" />
                <span>下载桌面端</span>
              </button>
              <button
                type="button"
                onClick={handleContinueWeb}
                data-handoff-action="continue-web"
                className="flex-1 min-w-[148px] inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2.5 text-[13px] font-medium bg-[#152236] hover:bg-[#1D2F4A] border border-[#314A68] text-[#E4EEF9] transition-colors cursor-pointer"
              >
                <span>继续在网页端使用</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
