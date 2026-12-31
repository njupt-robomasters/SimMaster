import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { GripHorizontal } from 'lucide-react';
import { useI18n } from '@/i18n';
import type { FirmwareRemoteControl } from '@/sim/types';
import { useActiveFirmwareControls } from '@/ui/common/ControlHintStrip';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import type { Vt13ControlState } from '@/store/types';

const SVG_WIDTH = 432;
const SVG_HEIGHT = 288;
const STICK_LEFT_CENTER = { x: 120, y: 100, r: 39 };
const STICK_RIGHT_CENTER = { x: 312, y: 100, r: 39 };
const WHEEL_CENTER_X = 92;
const WHEEL_HALF_SPAN = 40;
const MODE_X: Record<'C' | 'N' | 'S', number> = { C: 184, N: 216, S: 248 };

// 1:1 native Vt13View.axaml.cs active & right-click latch colors
const VT13_ACTIVE = '#71F5DD';
const VT13_ACTIVE_FILL = '#136762';
const VT13_LOCKED = '#FFBD58';
const VT13_LOCKED_FILL = '#AA5F1B';

type DragTarget = 'none' | 'left' | 'right' | 'wheel' | 'mode';
type LatchableButtonKey = 'trigger' | 'fn1' | 'fn2' | 'pause';

const INITIAL_LATCHED_BUTTONS: Record<LatchableButtonKey, boolean> = {
  trigger: false,
  fn1: false,
  fn2: false,
  pause: false,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  const n = Number(v.toFixed(2));
  return Object.is(n, -0) ? 0 : n;
}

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
  const screen = useAppStore((s) => s.screen);
  const arenaId = useAppStore((s) => s.arenaId);
  const controlSource = useAppStore((s) => s.controlSource);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const isOpen = controlledOpen ?? storeOpen;
  const isMcuDockEligible =
    screen === 'arena' &&
    controlSource === 'mcu' &&
    selectedTeam !== 'spectator' &&
    selectedRobotId > 0;

  const { language } = useI18n();
  const labels = useActiveFirmwareControls(isMcuDockEligible)?.vt13;
  const vt13State = useAppStore((s) => s.vt13State);
  const patchVt13State = useAppStore((s) => s.patchVt13State);
  const setVt13State = useAppStore((s) => s.setVt13State);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);

  const uid = useId().replace(/:/g, '');
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const activeDragRef = useRef<DragTarget>('none');
  const panelDragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
  } | null>(null);

  const [latchedSticks, setLatchedSticks] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const latchedSticksRef = useRef(latchedSticks);

  const [latchedWheel, setLatchedWheel] = useState(false);
  const latchedWheelRef = useRef(false);

  const [latchedButtons, setLatchedButtons] = useState<Record<LatchableButtonKey, boolean>>(
    INITIAL_LATCHED_BUTTONS,
  );
  const latchedButtonsRef = useRef<Record<LatchableButtonKey, boolean>>({
    ...INITIAL_LATCHED_BUTTONS,
  });
  const momentaryButtonsRef = useRef<Set<LatchableButtonKey>>(new Set());

  const [customPos, setCustomPos] = useState<{ x: number; y: number } | null>(null);

  const updateLatchedSticks = useCallback(
    (
      updater: (prev: { left: boolean; right: boolean }) => { left: boolean; right: boolean },
    ) => {
      const next = updater(latchedSticksRef.current);
      latchedSticksRef.current = next;
      setLatchedSticks(next);
    },
    [],
  );

  const updateLatchedWheel = useCallback((next: boolean) => {
    latchedWheelRef.current = next;
    setLatchedWheel(next);
  }, []);

  const updateLatchedButtons = useCallback(
    (
      updater: (
        prev: Record<LatchableButtonKey, boolean>,
      ) => Record<LatchableButtonKey, boolean>,
    ) => {
      const next = updater(latchedButtonsRef.current);
      latchedButtonsRef.current = next;
      setLatchedButtons(next);
    },
    [],
  );

  const clearAllLocalLocks = useCallback(() => {
    activeDragRef.current = 'none';
    momentaryButtonsRef.current.clear();
    updateLatchedSticks(() => ({ left: false, right: false }));
    updateLatchedWheel(false);
    updateLatchedButtons(() => ({ ...INITIAL_LATCHED_BUTTONS }));
  }, [updateLatchedSticks, updateLatchedWheel, updateLatchedButtons]);

  const releaseMomentaryButtons = useCallback(() => {
    if (momentaryButtonsRef.current.size === 0) return;
    const patch: Partial<Vt13ControlState> = {};
    let hasPatch = false;
    for (const key of momentaryButtonsRef.current) {
      if (!latchedButtonsRef.current[key]) {
        patch[key] = false;
        hasPatch = true;
      }
    }
    momentaryButtonsRef.current.clear();
    if (hasPatch) {
      patchVt13State(patch);
    }
  }, [patchVt13State]);

  const releaseAllMomentaryInputs = useCallback(() => {
    const patch: Partial<Vt13ControlState> = {};
    let hasPatch = false;

    const target = activeDragRef.current;
    if (target !== 'none') {
      activeDragRef.current = 'none';
      if (target === 'left' && !latchedSticksRef.current.left) {
        patch.leftX = 0;
        patch.leftY = 0;
        hasPatch = true;
      } else if (target === 'right' && !latchedSticksRef.current.right) {
        patch.rightX = 0;
        patch.rightY = 0;
        hasPatch = true;
      } else if (target === 'wheel' && !latchedWheelRef.current) {
        patch.wheel = 0;
        hasPatch = true;
      }
    }

    if (momentaryButtonsRef.current.size > 0) {
      for (const key of momentaryButtonsRef.current) {
        if (!latchedButtonsRef.current[key]) {
          patch[key] = false;
          hasPatch = true;
        }
      }
      momentaryButtonsRef.current.clear();
    }

    if (hasPatch) {
      patchVt13State(patch);
    }
  }, [patchVt13State]);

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

  const toSvgPoint = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * SVG_WIDTH,
      y: ((clientY - rect.top) / rect.height) * SVG_HEIGHT,
    };
  }, []);

  const applyDragPoint = useCallback(
    (target: DragTarget, clientX: number, clientY: number) => {
      const pt = toSvgPoint(clientX, clientY);
      if (!pt) return;

      if (target === 'left' || target === 'right') {
        const center = target === 'left' ? STICK_LEFT_CENTER : STICK_RIGHT_CENTER;
        let dx = (pt.x - center.x) / center.r;
        let dy = (pt.y - center.y) / center.r;
        const mag = Math.hypot(dx, dy);
        if (mag > 1) {
          dx /= mag;
          dy /= mag;
        }
        if (target === 'left') {
          patchVt13State({ leftX: round2(dx), leftY: round2(-dy) });
        } else {
          patchVt13State({ rightX: round2(dx), rightY: round2(-dy) });
        }
        return;
      }

      if (target === 'wheel') {
        const norm = clamp((pt.x - WHEEL_CENTER_X) / WHEEL_HALF_SPAN, -1, 1);
        patchVt13State({ wheel: round2(norm) });
        return;
      }

      if (target === 'mode') {
        const nextMode: 'C' | 'N' | 'S' = pt.x < 200 ? 'C' : pt.x > 232 ? 'S' : 'N';
        if (useAppStore.getState().vt13State.modeSwitch !== nextMode) {
          patchVt13State({ modeSwitch: nextMode });
        }
      }
    },
    [toSvgPoint, patchVt13State],
  );

  const beginStickDrag = (side: 'left' | 'right', e: React.PointerEvent<SVGCircleElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (e.button === 2) {
      // Right-click latches or releases a stick position hands-free
      const nextLatched = !latchedSticksRef.current[side];
      updateLatchedSticks((prev) => ({ ...prev, [side]: nextLatched }));
      if (!nextLatched) {
        activeDragRef.current = 'none';
        if (side === 'left') patchVt13State({ leftX: 0, leftY: 0 });
        else patchVt13State({ rightX: 0, rightY: 0 });
      } else {
        activeDragRef.current = side;
        svgRef.current?.setPointerCapture?.(e.pointerId);
        applyDragPoint(side, e.clientX, e.clientY);
      }
      return;
    }

    if (e.button !== 0) return;

    if (latchedSticksRef.current[side]) {
      updateLatchedSticks((prev) => ({ ...prev, [side]: false }));
    }
    activeDragRef.current = side;
    svgRef.current?.setPointerCapture?.(e.pointerId);
    applyDragPoint(side, e.clientX, e.clientY);
  };

  const beginWheelDrag = (e: React.PointerEvent<SVGGElement>) => {
    e.preventDefault();
    e.stopPropagation();

    if (e.button === 2) {
      // Right-click latches or releases scroll wheel hands-free (1:1 native Vt13View)
      if (latchedWheelRef.current) {
        updateLatchedWheel(false);
        activeDragRef.current = 'none';
        patchVt13State({ wheel: 0 });
      } else {
        updateLatchedWheel(true);
        activeDragRef.current = 'wheel';
        svgRef.current?.setPointerCapture?.(e.pointerId);
        applyDragPoint('wheel', e.clientX, e.clientY);
      }
      return;
    }

    if (e.button !== 0) return;

    if (latchedWheelRef.current) {
      updateLatchedWheel(false);
    }
    activeDragRef.current = 'wheel';
    svgRef.current?.setPointerCapture?.(e.pointerId);
    applyDragPoint('wheel', e.clientX, e.clientY);
  };

  const handleWheelScroll = (e: React.WheelEvent<SVGGElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? -e.deltaY : e.deltaX;
    if (rawDelta === 0) return;
    const step = Math.sign(rawDelta) * 0.12;
    const next = clamp(useAppStore.getState().vt13State.wheel + step, -1, 1);
    patchVt13State({ wheel: round2(next) });
  };

  const beginModeDrag = (mode: 'C' | 'N' | 'S', e: React.PointerEvent<SVGRectElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0) return;
    patchVt13State({ modeSwitch: mode });
    activeDragRef.current = 'mode';
    svgRef.current?.setPointerCapture?.(e.pointerId);
  };

  const handleButtonPointerDown = (
    key: LatchableButtonKey,
    e: React.PointerEvent<SVGGElement>,
  ) => {
    e.preventDefault();
    e.stopPropagation();

    if (e.button === 2) {
      const nextLatched = !latchedButtonsRef.current[key];
      momentaryButtonsRef.current.delete(key);
      updateLatchedButtons((prev) => ({ ...prev, [key]: nextLatched }));
      patchVt13State({ [key]: nextLatched });
      return;
    }

    if (e.button !== 0) return;

    if (latchedButtonsRef.current[key]) {
      return;
    }

    momentaryButtonsRef.current.add(key);
    patchVt13State({ [key]: true });
  };

  const handleButtonPointerUpOrCancel = (
    key: LatchableButtonKey,
    e: React.PointerEvent<SVGGElement>,
  ) => {
    if (!momentaryButtonsRef.current.has(key)) return;
    e.stopPropagation();
    momentaryButtonsRef.current.delete(key);
    if (!latchedButtonsRef.current[key]) {
      patchVt13State({ [key]: false });
    }
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const target = activeDragRef.current;
    if (target === 'none') return;
    applyDragPoint(target, e.clientX, e.clientY);
  };

  const finishSvgDrag = (e: React.PointerEvent<SVGSVGElement>) => {
    const target = activeDragRef.current;
    if (target !== 'none') {
      activeDragRef.current = 'none';
      if (svgRef.current?.hasPointerCapture?.(e.pointerId)) {
        svgRef.current.releasePointerCapture(e.pointerId);
      }
      if (target === 'left' && !latchedSticksRef.current.left) {
        patchVt13State({ leftX: 0, leftY: 0 });
      } else if (target === 'right' && !latchedSticksRef.current.right) {
        patchVt13State({ rightX: 0, rightY: 0 });
      } else if (target === 'wheel' && !latchedWheelRef.current) {
        patchVt13State({ wheel: 0 });
      }
    }
    releaseMomentaryButtons();
  };

  const handlePowerToggle = () => {
    clearAllLocalLocks();
    setVt13State({
      ...DEFAULT_VT13_STATE,
      leds: [...DEFAULT_VT13_STATE.leds] as [boolean, boolean, boolean, boolean],
      modeSwitch: vt13State.modeSwitch,
      power: !vt13State.power,
      pressedKeys: {},
    });
  };

  if (!isOpen) {
    if (controlledOpen === undefined && isMcuDockEligible) {
      return (
        <button
          type="button"
          data-vt13-collapsed-tab
          aria-label="展开 VT13 遥控器"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => useAppStore.getState().openOverlay('vt13')}
          className="fixed z-40 left-1/2 -translate-x-1/2 bottom-[44px] select-none px-5 py-1.5 rounded-[4px] bg-[#181D25]/90 hover:bg-[#222B37] border border-[#4B5B70] text-[12px] font-semibold text-[#DAE2EC] shadow-lg cursor-pointer transition-colors"
        >
          VT13 ▴
        </button>
      );
    }
    return null;
  }

  const caption = (id: FirmwareRemoteControl, x: number, y: number, width: number) => {
    const text = labels?.[id]?.[language];
    if (!text) return null;
    // Restrict long custom labels to their own region without resizing the physical hit targets.
    const fit = text.length * (language === 'zh-CN' ? 12 : 7) > width;
    return (
      <text data-vt13-label={id} x={x} y={y} textAnchor="middle" pointerEvents="none"
        fill="#BFE5EE" fontSize="12" fontWeight="500"
        textLength={fit ? width : undefined} lengthAdjust="spacingAndGlyphs">
        {text}
      </text>
    );
  };

  const dockStyle: React.CSSProperties = customPos
    ? { left: customPos.x, top: customPos.y }
    : { left: '50%', bottom: 44, transform: 'translateX(-50%)' };

  const leftKnobX = STICK_LEFT_CENTER.x + vt13State.leftX * STICK_LEFT_CENTER.r;
  const leftKnobY = STICK_LEFT_CENTER.y - vt13State.leftY * STICK_LEFT_CENTER.r;
  const rightKnobX = STICK_RIGHT_CENTER.x + vt13State.rightX * STICK_RIGHT_CENTER.r;
  const rightKnobY = STICK_RIGHT_CENTER.y - vt13State.rightY * STICK_RIGHT_CENTER.r;
  const wheelThumbX = WHEEL_CENTER_X + vt13State.wheel * 36 - 8;
  const modeKnobX = MODE_X[vt13State.modeSwitch] - 13;

  const idShell = `${uid}-shell`;
  const idSide = `${uid}-side`;
  const idMetal = `${uid}-metal`;
  const idButton = `${uid}-button`;
  const idLip = `${uid}-lip`;
  const idWell = `${uid}-well`;
  const idThumb = `${uid}-thumb`;
  const idKnurl = `${uid}-knurl`;
  const idShade = `${uid}-shade`;
  const idContour = `${uid}-contour`;

  const contourPath =
    'M44 24 H388 Q414 24 414 50 V210 Q414 280 345 280 H87 Q18 280 18 210 V50 Q18 24 44 24 Z';

  const triggerFill = latchedButtons.trigger
    ? VT13_LOCKED_FILL
    : vt13State.trigger
      ? VT13_ACTIVE_FILL
      : `url(#${idButton})`;
  const triggerStroke = latchedButtons.trigger
    ? VT13_LOCKED
    : vt13State.trigger
      ? VT13_ACTIVE
      : '#101721';

  const fn1Fill = latchedButtons.fn1
    ? VT13_LOCKED_FILL
    : vt13State.fn1
      ? VT13_ACTIVE_FILL
      : `url(#${idButton})`;
  const fn1Stroke = latchedButtons.fn1
    ? VT13_LOCKED
    : vt13State.fn1
      ? VT13_ACTIVE
      : 'none';

  const fn2Fill = latchedButtons.fn2
    ? VT13_LOCKED_FILL
    : vt13State.fn2
      ? VT13_ACTIVE_FILL
      : `url(#${idButton})`;
  const fn2Stroke = latchedButtons.fn2
    ? VT13_LOCKED
    : vt13State.fn2
      ? VT13_ACTIVE
      : 'none';

  const pauseFill = latchedButtons.pause
    ? VT13_LOCKED_FILL
    : vt13State.pause
      ? VT13_ACTIVE_FILL
      : `url(#${idButton})`;
  const pauseStroke = latchedButtons.pause
    ? VT13_LOCKED
    : vt13State.pause
      ? VT13_ACTIVE
      : 'none';

  return (
    <div
      ref={dockRef}
      className="fixed z-40 select-none"
      style={dockStyle}
      data-vt13-dock
      onPointerDown={(e) => e.stopPropagation()}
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

        {/* Pure DJI VT13 Hardware Remote Body (432x288 — zero virtual WASD keys, zero extra scales/readouts) */}
        <svg
          ref={svgRef}
          viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
          className="block w-full h-auto touch-none"
          data-vt13-svg
          onPointerMove={handleSvgPointerMove}
          onPointerUp={finishSvgDrag}
          onPointerCancel={finishSvgDrag}
          onContextMenu={(e) => e.preventDefault()}
        >
          <defs>
            <radialGradient id={idShell} cx="50%" cy="8%" r="100%">
              <stop stopColor="#3c434f" />
              <stop offset="45%" stopColor="#2c323c" />
              <stop offset="100%" stopColor="#20252e" />
            </radialGradient>
            <linearGradient id={idSide}>
              <stop stopColor="#070c15" stopOpacity="0.38" />
              <stop offset="5%" stopColor="#171d28" stopOpacity="0.09" />
              <stop offset="35%" stopColor="#bbcbd8" stopOpacity="0.02" />
              <stop offset="65%" stopColor="#bbcbd8" stopOpacity="0.02" />
              <stop offset="95%" stopColor="#171d28" stopOpacity="0.09" />
              <stop offset="100%" stopColor="#070c15" stopOpacity="0.38" />
            </linearGradient>
            <linearGradient id={idMetal} x2="0" y2="1">
              <stop stopColor="#96a5b6" />
              <stop offset="14%" stopColor="#556173" />
              <stop offset="62%" stopColor="#252d38" />
              <stop offset="100%" stopColor="#111721" />
            </linearGradient>
            <linearGradient id={idButton} x2="0" y2="1">
              <stop stopColor="#3a414f" />
              <stop offset="65%" stopColor="#232832" />
              <stop offset="100%" stopColor="#191d25" />
            </linearGradient>
            <linearGradient id={idLip} x2="0" y2="1">
              <stop stopColor="#090e16" />
              <stop offset="62%" stopColor="#1c222c" />
              <stop offset="100%" stopColor="#6c7b8a" />
            </linearGradient>
            <radialGradient id={idWell} cx="50%" cy="62%" r="62%">
              <stop stopColor="#121925" />
              <stop offset="54%" stopColor="#1b2430" />
              <stop offset="86%" stopColor="#0f151f" />
              <stop offset="100%" stopColor="#060a10" />
            </radialGradient>
            <radialGradient id={idThumb} cx="42%" cy="35%" r="65%">
              <stop stopColor="#465262" />
              <stop offset="55%" stopColor="#1d2530" />
              <stop offset="100%" stopColor="#0c1118" />
            </radialGradient>
            <pattern id={idKnurl} width="6" height="26" patternUnits="userSpaceOnUse">
              <path d="M1 0v26" stroke="#070d14" strokeWidth="2" />
              <path d="M3 0v26" stroke="#9eaebe" strokeOpacity="0.6" />
            </pattern>
            <filter id={idShade} x="-35%" y="-35%" width="170%" height="180%">
              <feDropShadow dx="0" dy="3" stdDeviation="3" floodColor="#040910" floodOpacity="0.78" />
            </filter>
            <path id={idContour} d={contourPath} />
          </defs>

          {/* Folded Center Antenna & Shoulder Housing */}
          <rect
            x="177"
            y="8"
            width="78"
            height="29"
            rx="7"
            fill={`url(#${idMetal})`}
            stroke="#121924"
            strokeWidth="2"
          />
          <rect
            x="168"
            y="17"
            width="96"
            height="20"
            rx="5"
            fill={`url(#${idButton})`}
            stroke="#141922"
          />
          <path d="M46 47V20H140V34M292 34V20H386V47" fill="#171f29" />

          {/* Top-Left Knurled Scroll Wheel (left-drag spring-return, right-click amber latch, wheel scroll, double-click center) */}
          <g
            data-vt13-control="wheel_track"
            data-vt13-latched={latchedWheel ? 'true' : undefined}
            className="cursor-ew-resize"
            onPointerDown={beginWheelDrag}
            onWheel={handleWheelScroll}
            onDoubleClick={() => {
              updateLatchedWheel(false);
              patchVt13State({ wheel: 0 });
            }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <rect
              x="42"
              y="2"
              width="100"
              height="24"
              rx="9"
              fill={`url(#${idMetal})`}
              stroke={latchedWheel ? VT13_LOCKED : '#0b1119'}
              strokeWidth="2"
            />
            <rect x="45" y="3" width="94" height="21" rx="7" fill={`url(#${idKnurl})`} />
            <rect
              x={wheelThumbX}
              y="4"
              width="16"
              height="19"
              rx="6"
              fill={latchedWheel ? VT13_LOCKED : vt13State.wheel !== 0 ? '#00D4FF' : VT13_ACTIVE}
              fillOpacity={latchedWheel || vt13State.wheel !== 0 ? 0.92 : 0.65}
              stroke={latchedWheel ? '#FFF2D6' : '#E6FAFF'}
              strokeOpacity="0.7"
              strokeWidth="1"
              pointerEvents="none"
            />
          </g>

          {/* Top-Right Shoulder Trigger Button (momentary left-press / right-click amber latch) */}
          <g
            data-vt13-control="btn_Trigger"
            data-vt13-active={vt13State.trigger ? 'true' : undefined}
            data-vt13-latched={latchedButtons.trigger ? 'true' : undefined}
            className="cursor-pointer"
            onPointerDown={(e) => handleButtonPointerDown('trigger', e)}
            onPointerUp={(e) => handleButtonPointerUpOrCancel('trigger', e)}
            onPointerCancel={(e) => handleButtonPointerUpOrCancel('trigger', e)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <rect
              x="290"
              y="2"
              width="100"
              height="24"
              rx="10"
              fill={triggerFill}
              stroke={triggerStroke}
              strokeWidth="2"
            />
            <text
              x={labels?.trigger ? 316 : 340}
              y="18"
              fontSize={labels?.trigger ? 11.5 : 13.5}
              fontWeight="600"
              fill={vt13State.trigger || latchedButtons.trigger ? '#FFFFFF' : '#E3EBF2'}
              textAnchor="middle"
              pointerEvents="none"
            >
              Trigger
            </text>
            {caption('trigger', 363, 18, 44)}
          </g>

          {/* Sculpted Soft-Touch Chassis Frame */}
          <use href={`#${idContour}`} y="4" fill="#0d131b" stroke="#111823" strokeWidth="4" />
          <use href={`#${idContour}`} fill={`url(#${idShell})`} stroke="#4c5566" strokeWidth="2.5" />
          <use href={`#${idContour}`} fill={`url(#${idSide})`} stroke="#4c5566" strokeWidth="1" />

          {/* Top-Left Custom Button (Fn1 — momentary left-press / right-click amber latch) */}
          <g
            data-vt13-control="btn_Fn1"
            data-vt13-active={vt13State.fn1 ? 'true' : undefined}
            data-vt13-latched={latchedButtons.fn1 ? 'true' : undefined}
            className="cursor-pointer"
            onPointerDown={(e) => handleButtonPointerDown('fn1', e)}
            onPointerUp={(e) => handleButtonPointerUpOrCancel('fn1', e)}
            onPointerCancel={(e) => handleButtonPointerUpOrCancel('fn1', e)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <g filter={`url(#${idShade})`}>
              <circle cx="46" cy="55" r="15" fill={`url(#${idLip})`} />
              <circle cx="46" cy="55" r="13" fill={`url(#${idMetal})`} />
            </g>
            <circle
              cx="46"
              cy="55"
              r="12.2"
              fill={fn1Fill}
              stroke={fn1Stroke}
              strokeWidth={vt13State.fn1 || latchedButtons.fn1 ? '1.6' : '0'}
            />
            <text
              x="46"
              y="59"
              fontSize="10.5"
              fontWeight="600"
              fill={vt13State.fn1 || latchedButtons.fn1 ? '#FFFFFF' : '#E3EBF2'}
              textAnchor="middle"
              pointerEvents="none"
            >
              Fn
            </text>
          </g>

          {/* Top-Right Custom Button (Fn2 / Shutter — momentary left-press / right-click amber latch) */}
          <g
            data-vt13-control="btn_Fn2"
            data-vt13-active={vt13State.fn2 ? 'true' : undefined}
            data-vt13-latched={latchedButtons.fn2 ? 'true' : undefined}
            className="cursor-pointer"
            onPointerDown={(e) => handleButtonPointerDown('fn2', e)}
            onPointerUp={(e) => handleButtonPointerUpOrCancel('fn2', e)}
            onPointerCancel={(e) => handleButtonPointerUpOrCancel('fn2', e)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <g filter={`url(#${idShade})`}>
              <circle cx="386" cy="55" r="15" fill={`url(#${idLip})`} />
              <circle cx="386" cy="55" r="13" fill={`url(#${idMetal})`} />
            </g>
            <circle
              cx="386"
              cy="55"
              r="12.2"
              fill={fn2Fill}
              stroke={fn2Stroke}
              strokeWidth={vt13State.fn2 || latchedButtons.fn2 ? '1.6' : '0'}
            />
            <g
              transform="translate(378 46.5) scale(.8)"
              fill="none"
              stroke={vt13State.fn2 || latchedButtons.fn2 ? '#FFFFFF' : '#E3EBF2'}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.5"
              pointerEvents="none"
            >
              <path d="M3 7h2.5l1.2-2h6.6l1.2 2H17a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 17 16H3a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 3 7z" />
              <circle cx="10" cy="11.3" r="2.7" />
            </g>
          </g>

          {/* Left Analog Gimbal Socket & 3D Spring-Return Thumbstick */}
          <g>
            <circle cx={STICK_LEFT_CENTER.x} cy={STICK_LEFT_CENTER.y} r="59" fill={`url(#${idLip})`} />
            <circle
              cx={STICK_LEFT_CENTER.x}
              cy={STICK_LEFT_CENTER.y}
              r="56.5"
              fill={`url(#${idWell})`}
              stroke="#080e17"
              strokeWidth="1.5"
            />
            <circle
              cx={STICK_LEFT_CENTER.x}
              cy={STICK_LEFT_CENTER.y}
              r="51"
              fill="none"
              stroke="#3b4858"
              strokeWidth="1.2"
            />
            {/* Interactive hit dome */}
            <circle
              cx={STICK_LEFT_CENTER.x}
              cy={STICK_LEFT_CENTER.y}
              r="58"
              fill="transparent"
              data-vt13-control="stick_left"
              data-vt13-latched={latchedSticks.left ? 'true' : undefined}
              className="cursor-grab active:cursor-grabbing"
              onPointerDown={(e) => beginStickDrag('left', e)}
            />
            {/* Realistic 3D thumbstick cap */}
            <g filter={`url(#${idShade})`} pointerEvents="none">
              <circle
                cx={leftKnobX}
                cy={leftKnobY}
                r="17"
                fill={latchedSticks.left ? VT13_LOCKED : '#8FA1B4'}
                stroke={latchedSticks.left ? '#FFE0B5' : '#C5D3E0'}
                strokeWidth="1.2"
              />
              <circle cx={leftKnobX} cy={leftKnobY} r="12.5" fill={`url(#${idThumb})`} />
              <circle
                cx={leftKnobX}
                cy={leftKnobY}
                r="3.2"
                fill={latchedSticks.left ? VT13_LOCKED : VT13_ACTIVE}
              />
            </g>
          </g>

          {/* Right Analog Gimbal Socket & 3D Spring-Return Thumbstick */}
          <g>
            <circle cx={STICK_RIGHT_CENTER.x} cy={STICK_RIGHT_CENTER.y} r="59" fill={`url(#${idLip})`} />
            <circle
              cx={STICK_RIGHT_CENTER.x}
              cy={STICK_RIGHT_CENTER.y}
              r="56.5"
              fill={`url(#${idWell})`}
              stroke="#080e17"
              strokeWidth="1.5"
            />
            <circle
              cx={STICK_RIGHT_CENTER.x}
              cy={STICK_RIGHT_CENTER.y}
              r="51"
              fill="none"
              stroke="#3b4858"
              strokeWidth="1.2"
            />
            {/* Interactive hit dome */}
            <circle
              cx={STICK_RIGHT_CENTER.x}
              cy={STICK_RIGHT_CENTER.y}
              r="58"
              fill="transparent"
              data-vt13-control="stick_right"
              data-vt13-latched={latchedSticks.right ? 'true' : undefined}
              className="cursor-grab active:cursor-grabbing"
              onPointerDown={(e) => beginStickDrag('right', e)}
            />
            {/* Realistic 3D thumbstick cap */}
            <g filter={`url(#${idShade})`} pointerEvents="none">
              <circle
                cx={rightKnobX}
                cy={rightKnobY}
                r="17"
                fill={latchedSticks.right ? VT13_LOCKED : '#8FA1B4'}
                stroke={latchedSticks.right ? '#FFE0B5' : '#C5D3E0'}
                strokeWidth="1.2"
              />
              <circle cx={rightKnobX} cy={rightKnobY} r="12.5" fill={`url(#${idThumb})`} />
              <circle
                cx={rightKnobX}
                cy={rightKnobY}
                r="3.2"
                fill={latchedSticks.right ? VT13_LOCKED : VT13_ACTIVE}
              />
            </g>
          </g>

          {/* Engraved Center Faceplate Wordmark */}
          <text
            x="216"
            y="104"
            fontSize="13"
            fontWeight="700"
            letterSpacing="1.8"
            fill="#AEBDCB"
            textAnchor="middle"
            pointerEvents="none"
          >
            VT13
          </text>

          {/* Lower-Left Pause Button (momentary left-press / right-click amber latch) */}
          <g
            data-vt13-control="btn_Pause"
            data-vt13-active={vt13State.pause ? 'true' : undefined}
            data-vt13-latched={latchedButtons.pause ? 'true' : undefined}
            className="cursor-pointer"
            onPointerDown={(e) => handleButtonPointerDown('pause', e)}
            onPointerUp={(e) => handleButtonPointerUpOrCancel('pause', e)}
            onPointerCancel={(e) => handleButtonPointerUpOrCancel('pause', e)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <g filter={`url(#${idShade})`}>
              <circle cx="137" cy="204" r="20.5" fill={`url(#${idLip})`} />
              <circle cx="137" cy="204" r="18" fill={`url(#${idMetal})`} />
            </g>
            <circle
              cx="137"
              cy="204"
              r="17"
              fill={pauseFill}
              stroke={pauseStroke}
              strokeWidth={vt13State.pause || latchedButtons.pause ? '1.8' : '0'}
            />
            <path
              d="M133 197v14M141 197v14"
              stroke={vt13State.pause || latchedButtons.pause ? '#FFFFFF' : '#E7EDF4'}
              strokeLinecap="round"
              strokeWidth="3.8"
              pointerEvents="none"
            />
          </g>

          {/* Lower-Right Power Button */}
          <g
            data-vt13-control="btn_power"
            className="cursor-pointer"
            onClick={handlePowerToggle}
            onContextMenu={(e) => e.preventDefault()}
          >
            <g filter={`url(#${idShade})`}>
              <circle cx="294" cy="204" r="20.5" fill={`url(#${idLip})`} />
              <circle cx="294" cy="204" r="18" fill={`url(#${idMetal})`} />
            </g>
            <circle
              cx="294"
              cy="204"
              r="17"
              fill={vt13State.power ? VT13_ACTIVE_FILL : `url(#${idButton})`}
              stroke={vt13State.power ? VT13_ACTIVE : 'none'}
              strokeWidth={vt13State.power ? '1.6' : '0'}
            />
            <path
              d="M294 194v10M288.3 197.7a8.6 8.6 0 1 0 11.4 0"
              fill="none"
              stroke={vt13State.power ? '#C8F7EC' : '#8FA3B8'}
              strokeWidth="2.3"
              strokeLinecap="round"
              pointerEvents="none"
            />
          </g>

          {/* Center 3-Position Slide Switch (C / N / S) */}
          <g fontSize="13" fontWeight="600" textAnchor="middle" pointerEvents="none">
            <text x="184" y="184" fill={vt13State.modeSwitch === 'C' ? VT13_ACTIVE : '#C5D3E0'}>
              C
            </text>
            <text x="216" y="184" fill={vt13State.modeSwitch === 'N' ? VT13_ACTIVE : '#C5D3E0'}>
              N
            </text>
            <text x="248" y="184" fill={vt13State.modeSwitch === 'S' ? VT13_ACTIVE : '#C5D3E0'}>
              S
            </text>
          </g>
          <rect
            x="167"
            y="191.5"
            width="98"
            height="25"
            rx="12.5"
            fill="#0b1018"
            stroke="#566472"
            strokeWidth="1.5"
          />
          <rect
            x={modeKnobX}
            y="194"
            width="26"
            height="20"
            rx="10"
            fill="#00B4D8"
            stroke="#D9F6FF"
            strokeWidth="1.4"
            pointerEvents="none"
          />
          <rect
            x="167"
            y="174"
            width="32.67"
            height="44"
            fill="transparent"
            data-vt13-control="mode_C"
            className="cursor-pointer"
            onPointerDown={(e) => beginModeDrag('C', e)}
          />
          <rect
            x="199.67"
            y="174"
            width="32.66"
            height="44"
            fill="transparent"
            data-vt13-control="mode_N"
            className="cursor-pointer"
            onPointerDown={(e) => beginModeDrag('N', e)}
          />
          <rect
            x="232.33"
            y="174"
            width="32.67"
            height="44"
            fill="transparent"
            data-vt13-control="mode_S"
            className="cursor-pointer"
            onPointerDown={(e) => beginModeDrag('S', e)}
          />

          {/* 4 Hardware Status LEDs on Faceplate (all 4 lit when powered ON, dark when powered OFF) */}
          <g stroke="#111821" strokeWidth="2" pointerEvents="none" data-vt13-leds>
            {[189, 207, 225, 243].map((cx, idx) => {
              const lit = vt13State.power && Boolean(vt13State.leds[idx]);
              return (
                <circle
                  key={cx}
                  cx={cx}
                  cy="237"
                  r="3.6"
                  data-vt13-led={idx}
                  data-vt13-led-lit={lit ? 'true' : 'false'}
                  fill={lit ? '#5AF0C8' : '#0c141d'}
                />
              );
            })}
          </g>

          <g pointerEvents="none" data-vt13-labels>
            {caption('wheel', 92, 38, 86)}
            {caption('fn1', 42, 85, 34)}
            {caption('fn2', 390, 85, 34)}
            {caption('leftStick', 120, 175, 72)}
            {caption('rightStick', 312, 175, 72)}
            {caption('pause', 73, 209, 76)}
            {caption('C', MODE_X.C, 166, 29)}
            {caption('N', MODE_X.N, 166, 29)}
            {caption('S', MODE_X.S, 166, 29)}
          </g>

          {/* Sculpted Lower Grip & Lanyard Recesses */}
          <g stroke="#515f6e" strokeWidth="0.9" fill="#0d131c" pointerEvents="none">
            <rect x="146" y="267" width="34" height="3" rx="1.5" />
            <rect x="252" y="267" width="34" height="3" rx="1.5" />
            <rect x="208" y="266" width="16" height="5" rx="2.5" />
          </g>
        </svg>
      </div>
    </div>
  );
}
