import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  ArrowLeft,
  Loader2,
  MonitorCheck,
  X,
} from 'lucide-react';
import {
  DEFAULT_DESKTOP_RELEASES_URL,
  type DesktopHandoffStatus,
} from '@/app/desktopHandoff';
import { useEngineNetwork } from '@/app/runtime/useEngineNetwork';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { ConnectedEnginePanel } from './ConnectedEnginePanel';
import { EngineConnectionPanel } from './EngineConnectionPanel';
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

function useDialogKeys({ status, onCancel, onContinueWeb }: DesktopHandoffOverlayProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const open = status !== 'idle';

  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  useEffect(() => {
    if (status === 'idle') return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || !dialog.current) return;
      if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const controls = Array.from(dialog.current.querySelectorAll<HTMLElement>('a[href], button:enabled, input:enabled'));
        if (!controls.length) return;
        const current = controls.findIndex(el => el === document.activeElement);
        const next = e.shiftKey ? (current <= 0 ? controls.length - 1 : current - 1) : (current + 1) % controls.length;
        e.preventDefault();
        e.stopImmediatePropagation();
        controls[next]?.focus();
        return;
      }
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (status === 'not-installed-fallback') (onContinueWeb ?? onCancel)?.();
      else if (status !== 'parked-in-desktop') onCancel?.();
    }
    // The dialog can be nested in the room recovery modal, which stops bubbling keyboard events.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [status, onCancel, onContinueWeb]);

  return dialog;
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
  const { language, t } = useI18n();
  const isEn = language === 'en-US';
  const engine = useEngineNetwork(status === 'engine-status');
  const dialog = useDialogKeys({ status, onCancel, onContinueWeb });

  useEffect(() => {
    if (status === 'engine-status' && !engine.connected) onCancel?.();
  }, [status, engine.connected, onCancel]);

  if (status === 'idle' || (status === 'engine-status' && !engine.connected)) return null;

  const desktopUrl = !downloadUrl || downloadUrl.includes('#')
    ? downloadUrl
    : `${downloadUrl}#:~:text=SimMaster-Desktop-`;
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
      : status === 'parked-in-desktop' || status === 'engine-status'
        ? 'from-[#2ECC71]/80 via-[#38BDF8]/80 to-[#00B4D8]/30'
        : 'from-[#00B4D8]/85 via-[#38BDF8]/90 to-[#00B4D8]/25';

  return (
    <div
      ref={dialog}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="sm-desktop-handoff-title"
      data-desktop-handoff-overlay={status}
      data-engine-kind={engine.connected ? (engine.paired ? 'remote' : 'local') : undefined}
      className={`fixed inset-0 z-[120] flex items-center justify-center bg-[#060A12]/80 backdrop-blur-md p-4 outline-none ${className}`}
    >
      <div className="relative w-full max-w-[440px] max-h-full overflow-y-auto sm-scroll rounded-xl bg-[#0C1422]/96 border border-[#2B435E]/85 shadow-[0_24px_64px_rgba(2,6,14,0.82)] overflow-x-hidden text-[#F0F4F8]">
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
              {t('web.engine.connecting')}
            </h2>

            <div className="mt-5 flex items-center justify-center">
              <button
                type="button"
                onClick={onCancel}
                data-handoff-action="cancel"
                className="inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-medium bg-[#142033] hover:bg-[#1C2D45] border border-[#2F4663] text-[#D7E6F6] transition-colors cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
                <span>{t('web.common.cancel')}</span>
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

        {status === 'engine-status' && engine.connected && (
          <ConnectedEnginePanel
            key={`${engine.leaseEpoch}-${engine.controller}`}
            engine={engine}
            onClose={onCancel}
          />
        )}
        {status === 'not-installed-fallback' && (
          <EngineConnectionPanel
            downloadUrl={downloadUrl}
            onDownloadDesktop={handleDownload}
            onDetect={handleRetryWakeup}
            onContinueWeb={handleContinueWeb}
          />
        )}
      </div>
    </div>
  );
}
