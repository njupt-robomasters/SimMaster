import React, { useEffect, useRef, useState } from 'react';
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

const PLACEMENT_CLASSES: Record<NonNullable<DesktopClientHoverTipProps['placement']>, string> = {
  top: 'bottom-full left-1/2 -translate-x-1/2 mb-1.5',
  bottom: 'top-full left-1/2 -translate-x-1/2 mt-1.5',
  left: 'right-full top-1/2 -translate-y-1/2 mr-1.5',
  right: 'left-full top-1/2 -translate-y-1/2 ml-1.5',
};

/**
 * Interactive obsidian-glass hover tooltip for local desktop client features.
 * Keeps open while moving cursor into the popover (grace delay) and exposes
 *「唤起本地端」and「下载客户端」actions with zero broken external links.
 */
export function DesktopClientHoverTip({
  children,
  disabled = true,
  featureLabel,
  description,
  placement = 'top',
  onWakeup,
  onDownload,
  graceDelayMs = 180,
  defaultOpen = false,
  className = '',
}: DesktopClientHoverTipProps) {
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const [open, setOpen] = useState(defaultOpen);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const handleEnter = () => { clearTimer(); setOpen(true); };
  const handleLeave = () => {
    clearTimer();
    timerRef.current = setTimeout(() => { timerRef.current = null; setOpen(false); }, graceDelayMs);
  };

  useEffect(() => clearTimer, []);

  if (!disabled) return <>{children}</>;

  const handleWakeup = () => {
    if (onWakeup) { void onWakeup(); return; }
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

  return (
    <div
      className={`relative inline-flex items-center ${className}`}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      onFocus={handleEnter}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) handleLeave(); }}
      data-desktop-hover-tip
    >
      {children ?? (
        <span className="inline-flex items-center gap-1 rounded-[3px] px-2 py-0.5 text-[11px] font-medium bg-[#0E1E30]/90 text-[#86D9F5] border border-[#2F5376] cursor-default select-none">
          <Lock className="w-3 h-3 shrink-0 text-[#00D4FF]" />
          <span>需本地桌面端</span>
        </span>
      )}

      {open && (
        <div
          role="tooltip"
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
          data-desktop-hover-popover
          className={`absolute z-[85] w-[248px] rounded-[4px] bg-[#08111E]/95 backdrop-blur-md border border-[#326B96]/80 shadow-[0_12px_32px_rgba(2,6,14,0.84)] p-2.5 text-left ${PLACEMENT_CLASSES[placement]}`}
        >
          <span aria-hidden className="pointer-events-none absolute top-0 inset-x-0 h-[2px] rounded-t-[4px] bg-[#00D4FF]/85" />
          <div className="flex items-start gap-1.5 text-[11.2px] leading-snug text-[#D6E8F8]">
            <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[#00D4FF]" />
            <span>{resolvedDesc}</span>
          </div>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleWakeup}
              data-desktop-action="wakeup"
              className="flex-1 h-[26px] px-2 rounded-[3px] bg-[#0E3A50] hover:bg-[#134D6A] border border-[#00D4FF]/70 text-[11px] font-semibold text-[#C8F5FF] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
            >
              <Zap className="w-3 h-3 shrink-0 text-[#00D4FF]" />
              <span>唤起本地端</span>
            </button>
            <button
              type="button"
              onClick={handleDownload}
              data-desktop-action="download"
              className="flex-1 h-[26px] px-2 rounded-[3px] bg-[#132236] hover:bg-[#1B304A] border border-[#355375] text-[11px] font-semibold text-[#D6E6F5] inline-flex items-center justify-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
            >
              <Download className="w-3 h-3 shrink-0 text-[#7CE6FC]" />
              <span>下载客户端</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
