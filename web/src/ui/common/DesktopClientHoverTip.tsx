import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  DESKTOP_CLIENT_DOWNLOAD_TOAST,
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';
import { DesktopClientActions, isRunningInsideDesktopApp } from './DesktopClientActions';

export interface DesktopClientHoverTipProps {
  children?: React.ReactNode;
  disabled?: boolean;
  placement?: 'top' | 'bottom' | 'left' | 'right';
  onWakeup?: () => Promise<void> | void;
  onDownload?: () => void;
  graceDelayMs?: number;
  defaultOpen?: boolean;
  className?: string;
}

export const DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE = DESKTOP_CLIENT_DOWNLOAD_TOAST;

const TIP_WIDTH = 236;
const TIP_EST_HEIGHT = 82;
const VIEWPORT_MARGIN = 10;
const ANCHOR_GAP = 6;

interface FloatingPos {
  left: number;
  top: number;
}

export function computeAnchoredPos(
  rect: DOMRect,
  placement: NonNullable<DesktopClientHoverTipProps['placement']>,
  tipWidth: number,
  tipHeight: number,
): FloatingPos {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;

  let chosen = placement;
  // Auto-flip if preferred edge would clip out of viewport
  if (chosen === 'top' && rect.top - tipHeight - ANCHOR_GAP < VIEWPORT_MARGIN) {
    chosen = 'bottom';
  } else if (chosen === 'bottom' && rect.bottom + tipHeight + ANCHOR_GAP > vh - VIEWPORT_MARGIN) {
    chosen = 'top';
  } else if (chosen === 'left' && rect.left - tipWidth - ANCHOR_GAP < VIEWPORT_MARGIN) {
    chosen = 'bottom';
  } else if (chosen === 'right' && rect.right + tipWidth + ANCHOR_GAP > vw - VIEWPORT_MARGIN) {
    chosen = 'left';
  }

  let left = rect.left + (rect.width - tipWidth) / 2;
  let top = rect.bottom + ANCHOR_GAP;

  if (chosen === 'top') {
    top = rect.top - tipHeight - ANCHOR_GAP;
  } else if (chosen === 'bottom') {
    top = rect.bottom + ANCHOR_GAP;
  } else if (chosen === 'left') {
    left = rect.left - tipWidth - ANCHOR_GAP;
    top = rect.top + (rect.height - tipHeight) / 2;
  } else if (chosen === 'right') {
    left = rect.right + ANCHOR_GAP;
    top = rect.top + (rect.height - tipHeight) / 2;
  }

  left = Math.max(VIEWPORT_MARGIN, Math.min(vw - tipWidth - VIEWPORT_MARGIN, left));
  top = Math.max(VIEWPORT_MARGIN, Math.min(vh - tipHeight - VIEWPORT_MARGIN, top));
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Viewport-aware amber warning tooltip for desktop-only features.
 * Portals to `document.body` anchored tightly (6px) right beside the hovered control
 * so users immediately notice the prompt and can click Open / Download effortlessly.
 */
export function DesktopClientHoverTip({
  children,
  disabled = true,
  placement = 'bottom',
  onWakeup,
  onDownload,
  graceDelayMs = 260,
  defaultOpen = false,
  className = '',
}: DesktopClientHoverTipProps) {
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const { t, language } = useI18n();
  const isElectronShell = useAppStore((s) => s.capabilities.isElectronShell);
  const isEn = language === 'en-US';
  const [open, setOpen] = useState(defaultOpen);
  const [coords, setCoords] = useState<FloatingPos | null>(null);
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const syncCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    // Anchor tightly below (or above near bottom edge) directly against the hovered button
    // so the warning card stays right next to the cursor instead of drifting outside wide popovers.
    const effectivePlacement: NonNullable<DesktopClientHoverTipProps['placement']> =
      placement === 'left' || placement === 'right' ? 'bottom' : placement;
    const measuredW = tipRef.current?.offsetWidth || TIP_WIDTH;
    const measuredH = tipRef.current?.offsetHeight || TIP_EST_HEIGHT;
    const next = computeAnchoredPos(rect, effectivePlacement, measuredW, measuredH);
    setCoords((prev) =>
      prev && prev.left === next.left && prev.top === next.top ? prev : next,
    );
  }, [placement]);

  const handleEnter = () => {
    clearTimer();
    setOpen(true);
    syncCoords();
  };

  const handleLeave = () => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setOpen(false);
    }, graceDelayMs);
  };

  useLayoutEffect(() => {
    if (!open) return;
    syncCoords();
  }, [open, syncCoords, language]);

  useEffect(() => {
    if (!open) return;
    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          syncCoords();
        });
      } else {
        syncCoords();
      }
    };
    window.addEventListener('resize', scheduleSync, { passive: true });
    window.addEventListener('scroll', scheduleSync, { passive: true, capture: true });
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('scroll', scheduleSync, true);
    };
  }, [open, syncCoords]);

  useEffect(() => clearTimer, []);

  if (!disabled || isRunningInsideDesktopApp(isElectronShell)) {
    return className ? <div className={className}>{children}</div> : <>{children}</>;
  }

  const handleWakeup = () => {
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

  const tooltipNode = open ? (
    <div
      ref={tipRef}
      role="tooltip"
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      data-desktop-hover-popover
      data-desktop-hover-tone="warning"
      style={
        coords
          ? { position: 'fixed', left: `${coords.left}px`, top: `${coords.top}px` }
          : undefined
      }
      className={`${coords ? 'fixed' : 'absolute top-full left-1/2 -translate-x-1/2 mt-1.5'} z-[90] w-max min-w-[236px] max-w-[calc(100vw-20px)] rounded-[5px] bg-[#0D1524]/96 backdrop-blur-md border border-[#F5B041]/75 shadow-[0_12px_30px_rgba(0,0,0,0.84),0_0_16px_rgba(245,176,65,0.16)] p-2.5 text-left`}
    >
      <span aria-hidden className="pointer-events-none absolute top-0 inset-x-0 h-[2px] rounded-t-[5px] bg-gradient-to-r from-[#F5B041] via-[#FACC15] to-[#00B4D8]/80" />
      <div className="flex items-start gap-1.5 text-[11px] leading-snug text-[#FDECC8]">
        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[#FACC15]" />
        <span>{t('mcu.DesktopRequired')}</span>
      </div>
      <div className="mt-2">
        <DesktopClientActions
          size="xs"
          layout="equal"
          className="flex-wrap"
          launchLabel={isEn ? 'Connect Engine' : '连接本地引擎'}
          downloadLabel={isEn ? 'Download Desktop' : '下载桌面端'}
          onWakeup={handleWakeup}
          onDownload={handleDownload}
        />
      </div>
    </div>
  ) : null;

  // A native modal makes body-level portals inert, including the tooltip actions.
  const portal = coords && typeof document !== 'undefined'
    ? triggerRef.current?.closest('dialog[open]') ?? document.body
    : null;

  return (
    <div
      ref={triggerRef}
      className={`relative inline-flex items-center ${className}`}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      onFocus={handleEnter}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) handleLeave();
      }}
      data-desktop-hover-tip
    >
      {children ?? (
        <span className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 text-[11px] font-medium bg-[#2B200D]/90 text-[#FDE68A] border border-[#D4942A] cursor-default select-none">
          <AlertTriangle className="w-3 h-3 shrink-0 text-[#FACC15]" />
          <span>{t('mcu.DesktopRequired')}</span>
        </span>
      )}

      {tooltipNode && (portal ? createPortal(tooltipNode, portal) : tooltipNode)}
    </div>
  );
}
