import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Lock, Zap } from 'lucide-react';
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

export const DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE = '客户端安装包即将上线，敬请期待';

const TIP_WIDTH = 228;
const TIP_EST_HEIGHT = 78;
const VIEWPORT_MARGIN = 10;
const ANCHOR_GAP = 8;
const DOCKED_POPOVER_SELECTOR =
  '[data-quick-sim-popover], [data-quick-graphics-popover], [data-room-popover]';

interface FloatingPos {
  left: number;
  top: number;
}

export function computeAnchoredPos(
  rect: DOMRect,
  placement: NonNullable<DesktopClientHoverTipProps['placement']>,
  tipWidth: number,
  tipHeight: number,
  containerRect?: DOMRect | null,
): FloatingPos {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;

  const leftAnchorEdge =
    placement === 'left' &&
    containerRect &&
    (containerRect.width > 0 || containerRect.height > 0)
      ? Math.min(rect.left, containerRect.left)
      : rect.left;

  let chosen = placement;
  // Auto-flip if preferred edge would clip out of viewport
  if (chosen === 'top' && rect.top - tipHeight - ANCHOR_GAP < VIEWPORT_MARGIN) {
    chosen = 'bottom';
  } else if (chosen === 'bottom' && rect.bottom + tipHeight + ANCHOR_GAP > vh - VIEWPORT_MARGIN) {
    chosen = 'top';
  } else if (chosen === 'left' && leftAnchorEdge - tipWidth - ANCHOR_GAP < VIEWPORT_MARGIN) {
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
    left = leftAnchorEdge - tipWidth - ANCHOR_GAP;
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
 * Viewport-aware hover tooltip for local desktop client features.
 * Portals to `document.body` anchored directly to the hovered control's bounding box
 * (never clipped by scrollable popovers, never drifting far above tall containers).
 */
export function DesktopClientHoverTip({
  children,
  disabled = true,
  featureLabel,
  description,
  placement = 'left',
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
    const containerEl = placement === 'left' ? el.closest(DOCKED_POPOVER_SELECTOR) : null;
    const containerRect = containerEl ? containerEl.getBoundingClientRect() : null;
    const measuredW = tipRef.current?.offsetWidth || TIP_WIDTH;
    const measuredH = tipRef.current?.offsetHeight || TIP_EST_HEIGHT;
    setCoords(computeAnchoredPos(rect, placement, measuredW, measuredH, containerRect));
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
    else pushToast('info', '正在尝试唤起本地桌面客户端…');
  };

  const handleDownload = () => {
    if (onDownload) onDownload();
    else pushToast('info', DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE);
  };

  const resolvedDesc =
    description ??
    (featureLabel ? `「${featureLabel}」需连接本地桌面客户端。` : '此功能需连接本地桌面客户端启用。');

  const tooltipNode = open ? (
    <div
      ref={tipRef}
      role="tooltip"
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      data-desktop-hover-popover
      style={
        coords
          ? { position: 'fixed', left: `${coords.left}px`, top: `${coords.top}px`, width: `${TIP_WIDTH}px` }
          : undefined
      }
      className={`${coords ? 'fixed' : 'absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5'} z-[90] w-[228px] rounded-[4px] bg-[#0A1320]/96 backdrop-blur-md border border-[#305A7E]/85 shadow-[0_10px_24px_rgba(2,6,14,0.85)] p-2 text-left`}
    >
      <span aria-hidden className="pointer-events-none absolute top-0 inset-x-0 h-[2px] rounded-t-[4px] bg-[#3BAFE0]/90" />
      <div className="flex items-start gap-1.5 text-[10.8px] leading-snug text-[#D6E8F8]">
        <Lock className="w-3 h-3 mt-0.5 shrink-0 text-[#52D6F5]" />
        <span>{resolvedDesc}</span>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleWakeup}
          data-desktop-action="wakeup"
          className="flex-1 h-[24px] px-1.5 rounded-[3px] bg-[#0E3548] hover:bg-[#144963] border border-[#3CA8BC]/80 text-[10.5px] font-semibold text-[#D6F6FF] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
        >
          <Zap className="w-2.5 h-2.5 shrink-0 text-[#52D6F5]" />
          <span>唤起本地端</span>
        </button>
        <button
          type="button"
          onClick={handleDownload}
          data-desktop-action="download"
          className="flex-1 h-[24px] px-1.5 rounded-[3px] bg-[#142234] hover:bg-[#1C3048] border border-[#355375] text-[10.5px] font-semibold text-[#D6E6F5] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
        >
          <Download className="w-2.5 h-2.5 shrink-0 text-[#7CE6FC]" />
          <span>下载客户端</span>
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
        <span className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 text-[11px] font-medium bg-[#0E1E30]/90 text-[#86D9F5] border border-[#2F5376] cursor-default select-none">
          <Lock className="w-3 h-3 shrink-0 text-[#52D6F5]" />
          <span>需本地桌面端</span>
        </span>
      )}

      {tooltipNode && (usePortal ? createPortal(tooltipNode, document.body) : tooltipNode)}
    </div>
  );
}
