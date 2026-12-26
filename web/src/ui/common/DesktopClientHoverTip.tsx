import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Download, Zap } from 'lucide-react';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { useAppStore } from '@/store';

export interface DesktopClientHoverTipProps {
  children?: React.ReactNode;
  disabled?: boolean;
  featureLabel?: string;
  description?: string;
  placement?: 'top' | 'bottom' | 'left' | 'right';
  onWakeup?: () => Promise<void> | void;
  onDownload?: () => void;
  graceDelayMs?: number;
  defaultOpen?: boolean;
  className?: string;
}

export const DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE = '请前往 SimMaster Releases 页面下载桌面客户端';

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
  featureLabel,
  description,
  placement = 'bottom',
  onWakeup,
  onDownload,
  graceDelayMs = 260,
  defaultOpen = false,
  className = '',
}: DesktopClientHoverTipProps) {
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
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
    setCoords(computeAnchoredPos(rect, effectivePlacement, measuredW, measuredH));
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
  }, [open, syncCoords]);

  useEffect(() => {
    if (!open) return;
    const onScrollOrResize = () => syncCoords();
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, syncCoords]);

  useEffect(() => clearTimer, []);

  if (!disabled) return <>{children}</>;

  const handleWakeup = () => {
    if (onWakeup) {
      void onWakeup();
      return;
    }
    const ext = commands as typeof commands & { launchLocalEngine?: () => Promise<void> | void };
    const fn = ext.launchLocalEngine ?? commands.wakeupLocalEngine;
    if (fn) void fn();
    else pushToast('info', '正在切换至桌面端…');
  };

  const handleDownload = () => {
    if (onDownload) {
      onDownload();
      return;
    }
    if (commands.openDesktopDownload) {
      commands.openDesktopDownload();
      return;
    }
    if (commands.openDesktopManualDownload) {
      commands.openDesktopManualDownload(DEFAULT_DESKTOP_RELEASES_URL);
      return;
    }
    pushToast('info', DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE);
  };

  const resolvedDesc =
    description ??
    (featureLabel ? `「${featureLabel}」需使用桌面端启用。` : '此功能需使用桌面端启用。');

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
          ? { position: 'fixed', left: `${coords.left}px`, top: `${coords.top}px`, width: `${TIP_WIDTH}px` }
          : undefined
      }
      className={`${coords ? 'fixed' : 'absolute top-full left-1/2 -translate-x-1/2 mt-1.5'} z-[90] w-[236px] rounded-[4px] bg-[#1E1607]/96 backdrop-blur-md border border-[#F5B041]/95 shadow-[0_10px_28px_rgba(0,0,0,0.88),0_0_18px_rgba(245,176,65,0.26)] p-2 text-left`}
    >
      <span aria-hidden className="pointer-events-none absolute top-0 inset-x-0 h-[2px] rounded-t-[4px] bg-[#FACC15]" />
      <div className="flex items-start gap-1.5 text-[11px] leading-snug text-[#FEF3C7]">
        <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[#FACC15]" />
        <span>{resolvedDesc}</span>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleWakeup}
          data-desktop-action="wakeup"
          className="flex-1 h-[24px] px-1.5 rounded-[3px] bg-[#54380A] hover:bg-[#6E4A0E] border border-[#F5B041] text-[10.5px] font-semibold text-[#FFFBEB] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
        >
          <Zap className="w-2.5 h-2.5 shrink-0 text-[#FACC15]" />
          <span>打开桌面端</span>
        </button>
        <button
          type="button"
          onClick={handleDownload}
          data-desktop-action="download"
          className="flex-1 h-[24px] px-1.5 rounded-[3px] bg-[#2B200D] hover:bg-[#3E2E12] border border-[#D4942A] text-[10.5px] font-semibold text-[#FDE68A] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
        >
          <Download className="w-2.5 h-2.5 shrink-0 text-[#F5B041]" />
          <span>下载桌面端</span>
        </button>
      </div>
    </div>
  ) : null;

  const usePortal = typeof document !== 'undefined' && Boolean(document.body) && coords !== null;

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
          <span>需桌面端</span>
        </span>
      )}

      {tooltipNode && (usePortal ? createPortal(tooltipNode, document.body) : tooltipNode)}
    </div>
  );
}
