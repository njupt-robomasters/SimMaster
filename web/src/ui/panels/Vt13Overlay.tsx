import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { GripHorizontal } from 'lucide-react';
import { isVt13RemoteEligible } from '@/app/runtime/EngineInput';
import { useI18n } from '@/i18n';
import { useActiveFirmwareControls } from '@/ui/common/ControlHintStrip';
import { useAppStore } from '@/store';
import { clamp } from './vt13/remoteGeometry';
import { useVt13Input } from './vt13/useVt13Input';
import { Vt13Remote } from './vt13/Vt13Remote';

export interface Vt13OverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
}

/**
 * 1:1 Web port of native SimMaster `RemoteDock` + `Vt13View` (DJI RoboMaster VT13):
 * - Docked bottom-center above `ControlHintStrip` (`bottom: 44px`), draggable by header handle.
 * - Collapses cleanly to native `VT13 ▴` tab (`data-vt13-collapsed-tab`) when eligible in MCU mode.
 * - Supports spring-return gimbals, knurled scroll wheel, C/N/S 3-position switch,
 *   momentary left-press + right-click amber latch on Trigger/Fn1/Fn2/Pause & analog axes,
 *   Power toggle, and 4 hardware status LEDs feeding `useAppStore.patchVt13State` -> `commands.onVt13Input`.
 */
export function Vt13Overlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
}: Vt13OverlayProps) {
  const storeOpen = useAppStore((s) => s.openOverlays.vt13);
  const arenaId = useAppStore((s) => s.arenaId);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const isMcuDockEligible = useAppStore((s) => isVt13RemoteEligible(s));
  const isOpen = controlledOpen ?? storeOpen;

  const { language } = useI18n();
  const labels = useActiveFirmwareControls(isMcuDockEligible)?.vt13;
  const {
    remote, clearAllLocalLocks, releaseAllMomentaryInputs, releaseMomentaryButtons,
  } = useVt13Input();
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);

  const uid = useId().replace(/:/g, '');
  const dockRef = useRef<HTMLDivElement | null>(null);
  const panelDragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
  } | null>(null);

  const [customPos, setCustomPos] = useState<{ x: number; y: number } | null>(null);

  const closeOverlay = useCallback(() => {
    releaseAllMomentaryInputs();
    if (controlledClose) controlledClose();
    else closeOverlayStore('vt13');
  }, [releaseAllMomentaryInputs, controlledClose, closeOverlayStore]);

  // Ensure Settings Pause Rail never obscures VT13 when opened
  useEffect(() => {
    if (isOpen && useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, [isOpen]);

  // Release momentary holds cleanly when collapsing (`isOpen` flips to false); right-click locks persist
  useEffect(() => {
    if (!isOpen) {
      releaseAllMomentaryInputs();
    }
  }, [isOpen, releaseAllMomentaryInputs]);

  // Release active momentary holds cleanly on unmount
  useEffect(() => {
    return () => {
      releaseAllMomentaryInputs();
    };
  }, [releaseAllMomentaryInputs]);

  // Also bind native pointerleave on the expanded dock so leaving the dock releases momentary holds reliably
  useEffect(() => {
    if (!isOpen) return;
    const el = dockRef.current;
    if (!el) return;
    el.addEventListener('pointerleave', releaseMomentaryButtons);
    return () => {
      el.removeEventListener('pointerleave', releaseMomentaryButtons);
    };
  }, [isOpen, releaseMomentaryButtons]);

  // Clear local right-click locks when switching MCU target or leaving MCU dock eligibility
  const prevTargetKeyRef = useRef(`${arenaId}|${selectedRobotId}|${selectedProfileId}`);
  useEffect(() => {
    const nextKey = `${arenaId}|${selectedRobotId}|${selectedProfileId}`;
    if (prevTargetKeyRef.current !== nextKey) {
      prevTargetKeyRef.current = nextKey;
      clearAllLocalLocks();
    }
  }, [arenaId, selectedRobotId, selectedProfileId, clearAllLocalLocks]);

  const prevEligibleRef = useRef(isMcuDockEligible);
  useEffect(() => {
    if (controlledOpen !== undefined) return;
    if (prevEligibleRef.current && !isMcuDockEligible) {
      clearAllLocalLocks();
    }
    prevEligibleRef.current = isMcuDockEligible;
  }, [controlledOpen, isMcuDockEligible, clearAllLocalLocks]);

  // Floating peripheral window dragging + global momentary release safeguard
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = panelDragRef.current;
      if (!d) return;
      const maxX = Math.max(8, window.innerWidth - d.width - 8);
      const maxY = Math.max(8, window.innerHeight - d.height - 44);
      setCustomPos({
        x: clamp(d.originX + e.clientX - d.startX, 8, maxX),
        y: clamp(d.originY + e.clientY - d.startY, 8, maxY),
      });
    };
    const onUp = () => {
      panelDragRef.current = null;
      releaseAllMomentaryInputs();
    };
    const onResize = () => {
      setCustomPos((prev) => {
        if (!prev) return prev;
        const rect = dockRef.current?.getBoundingClientRect();
        const width = rect?.width || 392;
        const height = rect?.height || 290;
        const maxX = Math.max(8, window.innerWidth - width - 8);
        const maxY = Math.max(8, window.innerHeight - height - 44);
        const nextX = clamp(prev.x, 8, maxX);
        const nextY = clamp(prev.y, 8, maxY);
        if (nextX === prev.x && nextY === prev.y) return prev;
        return { x: nextX, y: nextY };
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      window.removeEventListener('resize', onResize);
    };
  }, [releaseAllMomentaryInputs]);

  if (!isOpen) {
    if (controlledOpen === undefined && isMcuDockEligible) {
      return (
        <button
          type="button"
          data-vt13-collapsed-tab
          aria-label="展开 VT13 遥控器"
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => useAppStore.getState().openOverlay('vt13')}
          className="fixed z-40 left-1/2 -translate-x-1/2 bottom-[44px] select-none px-5 py-1.5 rounded-[4px] bg-[#181D25]/90 hover:bg-[#222B37] border border-[#4B5B70] text-[12px] font-semibold text-[#DAE2EC] shadow-lg cursor-pointer transition-colors"
        >
          VT13 ▴
        </button>
      );
    }
    return null;
  }

  const dockStyle: React.CSSProperties = customPos
    ? { left: customPos.x, top: customPos.y }
    : { left: '50%', bottom: 44, transform: 'translateX(-50%)' };

  return (
    <div
      ref={dockRef}
      className="fixed z-40 select-none"
      style={dockStyle}
      data-vt13-dock
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      onPointerLeave={releaseMomentaryButtons}
    >
      <div className="w-[392px] max-w-[92vw] rounded-[18px] bg-[#0A111D]/86 backdrop-blur-md border border-[#344C68]/80 shadow-[0_18px_42px_rgba(0,0,0,0.68)] px-2.5 pt-1.5 pb-2">
        {/* Minimal Floating Peripheral Drag Bar */}
        <div className="flex items-center justify-between gap-2 pb-1 px-1">
          <div
            className="flex items-center gap-1.5 cursor-grab active:cursor-grabbing text-[#9DB4CC] hover:text-[#E6F1FC] transition-colors"
            data-vt13-drag-handle
            onPointerDown={(e) => {
              e.stopPropagation();
              if (e.button !== 0) return;
              const rect = dockRef.current?.getBoundingClientRect();
              panelDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                originX: customPos?.x ?? rect?.left ?? 200,
                originY: customPos?.y ?? rect?.top ?? 200,
                width: rect?.width ?? 392,
                height: rect?.height ?? 290,
              };
            }}
          >
            <GripHorizontal className="w-3.5 h-3.5 text-[#6E89A6]" />
            <span className="text-[11px] font-semibold tracking-[0.12em] uppercase">
              VT13 遥控器
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={closeOverlay}
              data-vt13-collapse-btn
              className="px-2 py-0.5 rounded text-[11px] font-medium text-[#A5B8CD] hover:text-white hover:bg-[#19283D]/80 transition-colors cursor-pointer"
              title="收起"
              aria-label="收起 VT13 遥控器"
            >
              收起 ▾
            </button>
          </div>
        </div>

        <Vt13Remote uid={uid} labels={labels} language={language} controls={remote} />
      </div>
    </div>
  );
}
