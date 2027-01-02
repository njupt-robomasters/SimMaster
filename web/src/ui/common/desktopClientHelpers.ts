import { DEFAULT_DESKTOP_RELEASES_URL, type ToastKind } from '@/contracts';
import { useAppStore } from '@/store';

export const DESKTOP_CLIENT_DOWNLOAD_TOAST = '已打开 SimMaster 桌面端下载页';

export function invokeLocalClientWakeup(
  commands: {
    launchLocalEngine?: () => Promise<void> | void;
    wakeupLocalEngine?: () => Promise<void> | void;
  },
  pushToast: (kind: ToastKind, message: string) => void,
  isEn = false,
): void {
  const fn = commands.launchLocalEngine ?? commands.wakeupLocalEngine;
  if (fn) {
    void fn();
    return;
  }
  pushToast('info', isEn ? 'Engine connection is unavailable.' : '暂时无法连接引擎。');
}

export function notifyDesktopClientDownload(
  pushToast: (kind: ToastKind, message: string) => void,
  isEn = false,
  commands?: {
    openDesktopDownload?: () => void;
    openDesktopManualDownload?: (url?: string) => void;
  },
): void {
  const storeCommands = useAppStore.getState().commands;
  const openDownload = commands?.openDesktopDownload ?? storeCommands.openDesktopDownload;
  if (openDownload) {
    openDownload();
    return;
  }
  const openManual = commands?.openDesktopManualDownload ?? storeCommands.openDesktopManualDownload;
  if (openManual) {
    openManual(DEFAULT_DESKTOP_RELEASES_URL);
  } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(DEFAULT_DESKTOP_RELEASES_URL, '_blank', 'noopener,noreferrer');
  }
  pushToast(
    'info',
    isEn ? 'Opened SimMaster Desktop download page' : DESKTOP_CLIENT_DOWNLOAD_TOAST,
  );
}
