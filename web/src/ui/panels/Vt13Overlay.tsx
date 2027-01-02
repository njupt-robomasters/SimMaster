import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { GripHorizontal } from 'lucide-react';
import { isVt13RemoteEligible } from '@/app/runtime/EngineInput';
import { useI18n } from '@/i18n';
import { useActiveFirmwareControls } from '@/ui/common/useActiveFirmwareControls';
import { computeHudScale } from '@/ui/hud/hudUtils';
import { useAppStore } from '@/store';
import { DIAGNOSTIC_BASE_Z_INDEX, useDiagnosticWindowZIndex } from './diagnosticFocusOrder';
import { clamp } from './vt13/remoteGeometry';
import { UNLATCHED_VT13_LATCHES, useVt13Input, type Vt13Latches } from './vt13/useVt13Input';
import { Vt13Remote } from './vt13/Vt13Remote';

const VT13_BASE_DOCK_WIDTH = 368;
const VT13_MIN_DOCK_WIDTH = 248;

/**
 * Viewport-scaled default VT13 dock width so the bottom-centered dock stays proportional
 * to the HUD (e.g. `276px` at `1440×900`) and clears `wheel_leg` 0x0301 bottom `RPM`/`PIECES` labels.
 */
export function computeVt13DockWidth(viewportWidth: number, viewportHeight: number): number {
  const hudScale = computeHudScale(viewportWidth, viewportHeight);
  return Math.round(clamp(VT13_BASE_DOCK_WIDTH * hudScale, VT13_MIN_DOCK_WIDTH, VT13_BASE_DOCK_WIDTH));
}

function readViewportVt13Width(): number {
  if (typeof window === 'undefined' || window.innerWidth <= 0 || window.innerHeight <= 0) {
    return VT13_BASE_DOCK_WIDTH;
  }
  return computeVt13DockWidth(window.innerWidth, window.innerHeight);
}

export interface Vt13OverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
}

interface Vt13DockExpandedProps {
  isMcuDockEligible: boolean;
  latchesRef: React.MutableRefObject<Vt13Latches>;
  customPos: { x: number; y: number } | null;
  setCustomPos: React.Dispatch<React.SetStateAction<{ x: number; y: number } | null>>;
  controlledClose?: () => void;
}

/**
 * Expanded VT13 peripheral dock — mounted ONLY while open so collapsed state incurs
 * 0 `vt13State` subscriptions and 0 global `pointermove` listeners.
 */
function Vt13DockExpanded({
  isMcuDockEligible,
  latchesRef,
  customPos,
  setCustomPos,
  controlledClose,
}: Vt13DockExpandedProps) {
  const { t, language } = useI18n();
  const labels = useActiveFirmwareControls(isMcuDockEligible)?.vt13;
  const {
    remote, releaseAllMomentaryInputs, releaseMomentaryButtons,
  } = useVt13Input(latchesRef);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const { zIndex, bringToFront } = useDiagnosticWindowZIndex('vt13', true);
  const [dockWidth, setDockWidth] = useState<number>(readViewportVt13Width);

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
  const dragMoveCleanupRef = useRef<(() => void) | null>(null);

  const stopDragMoveListener = useCallback(() => {
    dragMoveCleanupRef.current?.();
    dragMoveCleanupRef.current = null;
  }, []);

  const closeOverlay = useCallback(() => {
    releaseAllMomentaryInputs();
    if (controlledClose) controlledClose();
    else closeOverlayStore('vt13');
  }, [releaseAllMomentaryInputs, controlledClose, closeOverlayStore]);

  // Ensure Settings Pause Rail never obscures VT13 when opened
  useEffect(() => {
    if (useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, []);

  // Release active momentary holds cleanly on collapse/unmount (right-click locks persist in latchesRef)
  useEffect(() => () => {
    stopDragMoveListener();
    releaseAllMomentaryInputs();
  }, [releaseAllMomentaryInputs, stopDragMoveListener]);

  // Single native pointerleave listener on the expanded dock (works with both browser and jsdom events).
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    el.addEventListener('pointerleave', releaseMomentaryButtons);
    return () => {
      el.removeEventListener('pointerleave', releaseMomentaryButtons);
    };
  }, [releaseMomentaryButtons]);

  // Global momentary release safeguard + viewport resize clamping (pointermove attached ONLY during drag)
  useEffect(() => {
    const onUp = () => {
      panelDragRef.current = null;
      stopDragMoveListener();
      releaseAllMomentaryInputs();
    };
    const onResize = () => {
      const nextWidth = readViewportVt13Width();
      setDockWidth(nextWidth);
      setCustomPos((prev) => {
        if (!prev) return prev;
        const rect = dockRef.current?.getBoundingClientRect();
        const width = rect?.width || nextWidth;
        const height = rect?.height || Math.round(nextWidth * 0.74);
        const maxX = Math.max(8, window.innerWidth - width - 8);
        const maxY = Math.max(8, window.innerHeight - height - 44);
        const nextX = clamp(prev.x, 8, maxX);
        const nextY = clamp(prev.y, 8, maxY);
        if (nextX === prev.x && nextY === prev.y) return prev;
        return { x: nextX, y: nextY };
      });
    };
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      window.removeEventListener('resize', onResize);
    };
  }, [releaseAllMomentaryInputs, setCustomPos, stopDragMoveListener]);

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    bringToFront();
    const rect = dockRef.current?.getBoundingClientRect();
    panelDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: customPos?.x ?? rect?.left ?? 200,
      originY: customPos?.y ?? rect?.top ?? 200,
      width: rect?.width ?? dockWidth,
      height: rect?.height ?? Math.round(dockWidth * 0.74),
    };
    if (!dragMoveCleanupRef.current && typeof window !== 'undefined') {
      const onMove = (ev: PointerEvent) => {
        const d = panelDragRef.current;
        if (!d) return;
        const maxX = Math.max(8, window.innerWidth - d.width - 8);
        const maxY = Math.max(8, window.innerHeight - d.height - 44);
        setCustomPos({
          x: clamp(d.originX + ev.clientX - d.startX, 8, maxX),
          y: clamp(d.originY + ev.clientY - d.startY, 8, maxY),
        });
      };
      window.addEventListener('pointermove', onMove);
      dragMoveCleanupRef.current = () => window.removeEventListener('pointermove', onMove);
    }
  };

  const dockStyle: React.CSSProperties = customPos
    ? { left: customPos.x, top: customPos.y, zIndex }
    : { left: '50%', bottom: 44, transform: 'translateX(-50%)', zIndex };

  return (
    <div
      ref={dockRef}
      className="fixed select-none"
      style={dockStyle}
      data-vt13-dock
      data-vt13-dock-width={dockWidth}
      data-diagnostic-window="vt13"
      onPointerDownCapture={bringToFront}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        style={{ width: dockWidth }}
        className="max-w-[92vw] rounded-[14px] bg-[#0A111D]/86 backdrop-blur-md border border-[#344C68]/80 shadow-[0_18px_42px_rgba(0,0,0,0.68)] px-2 pt-1 pb-1.5"
      >
        {/* Minimal Floating Peripheral Drag Bar */}
        <div className="flex items-center justify-between gap-2 pb-1 px-1">
          <div
            className="flex items-center gap-1.5 cursor-grab active:cursor-grabbing text-[#9DB4CC] hover:text-[#E6F1FC] transition-colors"
            data-vt13-drag-handle
            onPointerDown={startDrag}
          >
            <GripHorizontal className="w-3.5 h-3.5 text-[#6E89A6]" />
            <span className="text-[11px] font-semibold tracking-[0.12em] uppercase">
              {t('web.vt13.title')}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={closeOverlay}
              data-vt13-collapse-btn
              className="px-2 py-0.5 rounded text-[11px] font-medium text-[#A5B8CD] hover:text-white hover:bg-[#19283D]/80 transition-colors cursor-pointer"
              title={t('web.vt13.collapse')}
              aria-label={t('web.vt13.collapseAria')}
            >
              {t('web.vt13.collapseBtn')}
            </button>
          </div>
        </div>

        <Vt13Remote uid={uid} labels={labels} language={language} controls={remote} />
      </div>
    </div>
  );
}

/**
 * 1:1 Web port of native SimMaster `RemoteDock` + `Vt13View` (DJI RoboMaster VT13):
 * - Lightweight collapsed shell (`VT13 ▴`) with zero `vt13State` subscriptions and zero global listeners.
 * - Full interactive dock mounts strictly when expanded (`isOpen === true`).
 */
export function Vt13Overlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
}: Vt13OverlayProps) {
  const { t } = useI18n();
  const storeOpen = useAppStore((s) => s.openOverlays.vt13);
  const arenaId = useAppStore((s) => s.arenaId);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const isMcuDockEligible = useAppStore((s) => isVt13RemoteEligible(s));
  const isOpen = controlledOpen ?? storeOpen;

  const latchesRef = useRef<Vt13Latches>({ ...UNLATCHED_VT13_LATCHES });
  const [customPos, setCustomPos] = useState<{ x: number; y: number } | null>(null);

  // Clear local right-click locks when switching MCU target or leaving MCU dock eligibility
  const prevTargetKeyRef = useRef(`${arenaId}|${selectedRobotId}|${selectedProfileId}`);
  useEffect(() => {
    const nextKey = `${arenaId}|${selectedRobotId}|${selectedProfileId}`;
    if (prevTargetKeyRef.current !== nextKey) {
      prevTargetKeyRef.current = nextKey;
      latchesRef.current = { ...UNLATCHED_VT13_LATCHES };
    }
  }, [arenaId, selectedRobotId, selectedProfileId]);

  const prevEligibleRef = useRef(isMcuDockEligible);
  useEffect(() => {
    if (controlledOpen !== undefined) return;
    if (prevEligibleRef.current && !isMcuDockEligible) {
      latchesRef.current = { ...UNLATCHED_VT13_LATCHES };
    }
    prevEligibleRef.current = isMcuDockEligible;
  }, [controlledOpen, isMcuDockEligible]);

  if (!isOpen) {
    if (controlledOpen === undefined && isMcuDockEligible) {
      return (
        <button
          type="button"
          data-vt13-collapsed-tab
          aria-label={t('web.vt13.expandAria')}
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => useAppStore.getState().openOverlay('vt13')}
          style={{ zIndex: DIAGNOSTIC_BASE_Z_INDEX }}
          className="fixed left-1/2 -translate-x-1/2 bottom-[44px] select-none px-5 py-1.5 rounded-[4px] bg-[#181D25]/90 hover:bg-[#222B37] border border-[#4B5B70] text-[12px] font-semibold text-[#DAE2EC] shadow-lg cursor-pointer transition-colors"
        >
          VT13 ▴
        </button>
      );
    }
    return null;
  }

  return (
    <Vt13DockExpanded
      isMcuDockEligible={isMcuDockEligible}
      latchesRef={latchesRef}
      customPos={customPos}
      setCustomPos={setCustomPos}
      controlledClose={controlledClose}
    />
  );
}
