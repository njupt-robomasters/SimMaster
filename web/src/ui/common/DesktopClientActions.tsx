import { Download, Zap } from 'lucide-react';
import { transitionDesktopHandoffState } from '@/app/desktopHandoff';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';

export function isRunningInsideDesktopApp(isElectronShell?: boolean): boolean {
  if (isElectronShell) return true;
  return (
    typeof window !== 'undefined' &&
    Boolean((window as Window & { simmasterDesktop?: unknown }).simmasterDesktop)
  );
}

export interface DesktopClientActionsProps {
  /** Compact sizing preset */
  size?: 'xs' | 'sm';
  /** 'row' = intrinsic width buttons, 'equal' = equal flex-1 pair */
  layout?: 'row' | 'equal';
  /** Optional custom labels (defaults to i18n keys) */
  launchLabel?: string;
  downloadLabel?: string;
  onWakeup?: () => Promise<void> | void;
  onDownload?: () => void;
  /** Allow forcing visibility in specialized previews/tests */
  forceShowInDesktop?: boolean;
  className?: string;
}

/**
 * Unified web-only Desktop Client action pair:
 * primary subtle cyan-accented `连接本地引擎` + refined dark-glass secondary `下载桌面端`.
 * Automatically hides when running inside the Electron Desktop app.
 */
export function DesktopClientActions({
  size = 'sm',
  layout = 'row',
  launchLabel,
  downloadLabel,
  onWakeup,
  onDownload,
  forceShowInDesktop = false,
  className = '',
}: DesktopClientActionsProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const isElectronShell = useAppStore((s) => s.capabilities.isElectronShell);
  const connected = useAppStore(s => s.capabilities.localEngineConnected);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  if (!forceShowInDesktop && isRunningInsideDesktopApp(isElectronShell)) {
    return null;
  }

  const handleWakeup = () => {
    if (connected) {
      const state = useAppStore.getState();
      state.setDesktopHandoffState(transitionDesktopHandoffState(state.desktopHandoffState, { type: 'engine-status' }));
      return;
    }
    if (onWakeup) {
      void onWakeup();
      return;
    }
    invokeLocalClientWakeup(commands, pushToast, isEn);
  };

  const handleDownload = () => {
    if (onDownload) {
      onDownload();
      return;
    }
    notifyDesktopClientDownload(pushToast, isEn, commands);
  };

  const isXs = size === 'xs';
  const btnHeight = isXs ? 'h-[25px] px-2 text-[10.5px]' : 'h-[29px] px-3 text-[11.5px]';
  const iconCls = isXs ? 'w-3 h-3 shrink-0' : 'w-3.5 h-3.5 shrink-0';
  const widthCls = layout === 'equal' ? 'flex-1' : '';

  return (
    <div
      className={`inline-flex items-center gap-1.5 ${layout === 'equal' ? 'w-full' : ''} ${className}`}
      data-web-desktop-actions
    >
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={handleWakeup}
        data-desktop-action="wakeup"
        className={`${widthCls} ${btnHeight} rounded-[4px] bg-[#00B4D8]/16 hover:bg-[#00B4D8]/28 active:bg-[#00B4D8]/34 border border-[#00B4D8]/60 hover:border-[#38C8E8] text-[#8CE7FB] hover:text-white font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shadow-[inset_0_1px_0_rgba(124,230,252,0.14)]`}
      >
        <Zap className={`${iconCls} text-[#38C8E8]`} />
        <span>{connected ? t('web.engine.connected') : launchLabel ?? t('web.capability.wakeupEngine')}</span>
      </button>
      <button
        type="button"
        onClick={handleDownload}
        data-desktop-action="download"
        className={`${widthCls} ${btnHeight} rounded-[4px] bg-[#0E1828]/88 hover:bg-[#172840] active:bg-[#1D3250] border border-[#2C4462] hover:border-[#496A90] text-[#B8CEE4] hover:text-white font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap`}
      >
        <Download className={`${iconCls} text-[#8AA5C2]`} />
        <span>{downloadLabel ?? t('web.capability.downloadDesktop')}</span>
      </button>
    </div>
  );
}
