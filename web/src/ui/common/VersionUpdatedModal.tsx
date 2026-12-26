import React, { useEffect, useRef } from 'react';
import { RefreshCw } from 'lucide-react';

export interface VersionUpdatedModalProps {
  open: boolean;
  onConfirm: () => void;
}

/**
 * Blocking dark-glass confirmation modal shown when a newer application version
 * has been activated and the user has been returned to the main menu.
 */
export function VersionUpdatedModal({ open, onConfirm }: VersionUpdatedModalProps) {
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    confirmButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      onConfirm();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onConfirm]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sm-version-updated-title"
      data-version-updated-modal="true"
      className="fixed inset-0 z-[130] flex items-center justify-center bg-[#060A12]/80 backdrop-blur-md p-4"
    >
      <div className="relative w-full max-w-[380px] rounded-xl bg-[#0C1422]/96 border border-[#2B435E]/85 shadow-[0_24px_64px_rgba(2,6,14,0.82)] overflow-hidden text-[#F0F4F8]">
        <div
          aria-hidden="true"
          className="h-[2px] w-full bg-gradient-to-r from-[#00B4D8]/85 via-[#38BDF8]/90 to-[#00B4D8]/25"
        />

        <div className="p-6">
          <div className="flex items-start gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#0D2832] border border-[#24667B] text-[#52D6F5]">
              <RefreshCw className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h2
                id="sm-version-updated-title"
                className="text-[16px] font-semibold tracking-wide text-[#F3F8FD]"
              >
                版本已更新
              </h2>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[#9BB0C9]">
                当前版本已更新，已返回主菜单。
              </p>
            </div>
          </div>

          <div className="mt-5">
            <button
              ref={confirmButtonRef}
              type="button"
              onClick={onConfirm}
              data-version-updated-confirm
              className="w-full inline-flex items-center justify-center rounded-lg px-4 py-2.5 text-[13px] font-semibold bg-[#009EC0] hover:bg-[#14C1E6] active:bg-[#0086A3] text-[#051018] shadow-[0_6px_20px_rgba(0,180,216,0.28)] transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-[#38BDF8]/60"
            >
              确定
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
