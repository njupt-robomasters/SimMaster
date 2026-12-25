import React, { useEffect, useRef, useState } from 'react';
import type { TouchControlId, TouchWidgetLayout } from '@/contracts';
import type { InputAdapter } from '@/input/InputAdapter';
import {
  TOUCH_WIDGET_BASE_SIZES,
  touchLayoutStore,
  useTouchLayout,
  type TouchLayoutStore,
} from './TouchLayoutStore';

export interface MobileTouchControlsProps {
  inputAdapter: InputAdapter;
  visible?: boolean;
  /** 'floating' anchors thumbstick where touched inside its ring zone; 'fixed' centers strictly at widget center */
  stickMode?: 'floating' | 'fixed';
  store?: TouchLayoutStore;
  onOpenEditor?: () => void;
  className?: string;
}

interface StickVector {
  dx: number;
  dy: number;
  active: boolean;
  originOffsetX: number;
  originOffsetY: number;
}

function safeCapture(el: Element, pointerId: number): void {
  try {
    (el as HTMLElement).setPointerCapture?.(pointerId);
  } catch {
    // Capture unavailable for synthetic events
  }
}

function safeRelease(el: Element, pointerId: number): void {
  try {
    if ((el as HTMLElement).hasPointerCapture?.(pointerId)) {
      (el as HTMLElement).releasePointerCapture?.(pointerId);
    }
  } catch {
    // Ignore
  }
}

const SAFE_AREA_STYLE: React.CSSProperties = {
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingRight: 'env(safe-area-inset-right, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
  paddingLeft: 'env(safe-area-inset-left, 0px)',
};

function widgetBoxStyle(widget: TouchWidgetLayout): React.CSSProperties {
  const base = TOUCH_WIDGET_BASE_SIZES[widget.id];
  const width = Math.round(base.width * widget.scale);
  const height = Math.round(base.height * widget.scale);
  return {
    left: `${(widget.xPct * 100).toFixed(2)}%`,
    top: `${(widget.yPct * 100).toFixed(2)}%`,
    width: `${width}px`,
    height: `${height}px`,
    opacity: widget.opacity,
    transform: 'translate(-50%, -50%)',
  };
}

export function MobileTouchControls({
  inputAdapter,
  visible = true,
  stickMode = 'floating',
  store = touchLayoutStore,
  onOpenEditor,
  className = '',
}: MobileTouchControlsProps) {
  const { activePreset } = useTouchLayout(store);
  const widgets = activePreset.widgets;

  // Multi-touch pointer isolation refs
  const movePointerIdRef = useRef<number | null>(null);
  const moveCenterRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const moveOriginRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const aimPointerIdRef = useRef<number | null>(null);
  const aimLastRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const runeTimerRef = useRef<number | null>(null);
  const runePointerIdRef = useRef<number | null>(null);

  const [stickVec, setStickVec] = useState<StickVector>({
    dx: 0,
    dy: 0,
    active: false,
    originOffsetX: 0,
    originOffsetY: 0,
  });
  const [aimActive, setAimActive] = useState(false);
  const [fireActive, setFireActive] = useState(false);
  const [autoAimActive, setAutoAimActive] = useState(false);
  const [spinToggled, setSpinToggled] = useState(false);
  const [jumpActive, setJumpActive] = useState(false);
  const [foldToggled, setFoldToggled] = useState(false);
  const [capActive, setCapActive] = useState(false);
  const [runeProgress, setRuneProgress] = useState(0);

  // Sync toggled states cleanly & clear touch state on hide/unmount
  useEffect(() => {
    if (!visible) {
      if (runeTimerRef.current !== null) {
        window.clearInterval(runeTimerRef.current);
        runeTimerRef.current = null;
      }
      inputAdapter.resetTouchState();
      setStickVec({ dx: 0, dy: 0, active: false, originOffsetX: 0, originOffsetY: 0 });
      setAimActive(false);
      setFireActive(false);
      setAutoAimActive(false);
      setSpinToggled(false);
      setJumpActive(false);
      setFoldToggled(false);
      setCapActive(false);
      setRuneProgress(0);
    }
    return () => {
      if (runeTimerRef.current !== null) {
        window.clearInterval(runeTimerRef.current);
        runeTimerRef.current = null;
      }
      inputAdapter.resetTouchState();
    };
  }, [visible, inputAdapter]);

  if (!visible) return null;

  const moveWidget = widgets['move-stick'];
  const aimWidget = widgets['aim-pad'];

  const handleStickDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (movePointerIdRef.current !== null) return;
    e.stopPropagation();
    e.preventDefault();
    movePointerIdRef.current = e.pointerId;
    safeCapture(e.currentTarget, e.pointerId);

    const rect = e.currentTarget.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    moveCenterRef.current = { x: cx, y: cy };

    if (stickMode === 'floating') {
      const maxShift = rect.width * 0.25;
      const offX = Math.max(-maxShift, Math.min(maxShift, e.clientX - cx));
      const offY = Math.max(-maxShift, Math.min(maxShift, e.clientY - cy));
      moveOriginRef.current = { x: cx + offX, y: cy + offY };
      setStickVec({ dx: 0, dy: 0, active: true, originOffsetX: offX, originOffsetY: offY });
      inputAdapter.setTouchState({ moveForward: 0, moveRight: 0 });
    } else {
      moveOriginRef.current = { x: cx, y: cy };
      updateStickFromPoint(e.clientX, e.clientY, rect.width * 0.36);
    }
  };

  const updateStickFromPoint = (clientX: number, clientY: number, maxRadius: number) => {
    const rawX = clientX - moveOriginRef.current.x;
    const rawY = clientY - moveOriginRef.current.y;
    const dist = Math.hypot(rawX, rawY);
    const clampedDist = Math.min(maxRadius, dist);
    const nx = dist > 1e-4 ? rawX / dist : 0;
    const ny = dist > 1e-4 ? rawY / dist : 0;
    const dx = nx * clampedDist;
    const dy = ny * clampedDist;
    const normRight = maxRadius > 0 ? dx / maxRadius : 0;
    const normForward = maxRadius > 0 ? -dy / maxRadius : 0;
    setStickVec((prev) => ({ ...prev, dx, dy, active: true }));
    inputAdapter.setTouchState({ moveForward: normForward, moveRight: normRight });
  };

  const handleStickMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (movePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    updateStickFromPoint(e.clientX, e.clientY, rect.width * 0.36);
  };

  const handleStickUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (movePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    safeRelease(e.currentTarget, e.pointerId);
    movePointerIdRef.current = null;
    setStickVec({ dx: 0, dy: 0, active: false, originOffsetX: 0, originOffsetY: 0 });
    inputAdapter.setTouchState({ moveForward: 0, moveRight: 0 });
  };

  const handleAimDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (aimPointerIdRef.current !== null) return;
    e.stopPropagation();
    e.preventDefault();
    aimPointerIdRef.current = e.pointerId;
    aimLastRef.current = { x: e.clientX, y: e.clientY };
    safeCapture(e.currentTarget, e.pointerId);
    setAimActive(true);
  };

  const handleAimMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (aimPointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    e.preventDefault();
    const dx = e.clientX - aimLastRef.current.x;
    const dy = e.clientY - aimLastRef.current.y;
    aimLastRef.current = { x: e.clientX, y: e.clientY };
    inputAdapter.addTouchAimDelta(dx, dy);
  };

  const handleAimUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (aimPointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    safeRelease(e.currentTarget, e.pointerId);
    aimPointerIdRef.current = null;
    setAimActive(false);
  };

  const startRuneHold = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.preventDefault();
    if (runePointerIdRef.current !== null) return;
    runePointerIdRef.current = e.pointerId;
    safeCapture(e.currentTarget, e.pointerId);
    const startedAt = performance.now();
    let triggered = false;
    setRuneProgress(0.02);
    runeTimerRef.current = window.setInterval(() => {
      const p = Math.min(1, (performance.now() - startedAt) / 1000);
      setRuneProgress(p);
      if (p >= 1 && !triggered) {
        triggered = true;
        inputAdapter.triggerTouchAction('trigger-power-rune');
      }
    }, 30);
  };

  const endRuneHold = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (runePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    safeRelease(e.currentTarget, e.pointerId);
    runePointerIdRef.current = null;
    if (runeTimerRef.current !== null) {
      window.clearInterval(runeTimerRef.current);
      runeTimerRef.current = null;
    }
    setRuneProgress(0);
  };

  const renderHoldButton = (
    id: TouchControlId,
    label: string,
    active: boolean,
    accentClass: string,
    onPress: () => void,
    onRelease: () => void,
  ) => {
    const w = widgets[id];
    if (!w.visible) return null;
    return (
      <button
        key={id}
        type="button"
        data-touch-id={id}
        aria-label={label}
        aria-pressed={active}
        style={widgetBoxStyle(w)}
        className={[
          'absolute pointer-events-auto select-none touch-none rounded-full',
          'flex items-center justify-center font-semibold tracking-wide text-xs',
          'border transition-transform duration-75 backdrop-blur-md shadow-lg',
          active
            ? `${accentClass} scale-95 text-white`
            : 'bg-slate-900/65 border-slate-400/35 text-slate-100',
        ].join(' ')}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          safeCapture(e.currentTarget, e.pointerId);
          onPress();
        }}
        onPointerUp={(e) => {
          e.stopPropagation();
          safeRelease(e.currentTarget, e.pointerId);
          onRelease();
        }}
        onPointerCancel={(e) => {
          e.stopPropagation();
          safeRelease(e.currentTarget, e.pointerId);
          onRelease();
        }}
      >
        <span style={{ fontSize: `${Math.max(10, Math.round(12 * w.scale))}px` }}>{label}</span>
      </button>
    );
  };

  const renderTapButton = (
    id: TouchControlId,
    label: string,
    active: boolean,
    accentClass: string,
    onTap: () => void,
  ) => {
    const w = widgets[id];
    if (!w.visible) return null;
    return (
      <button
        key={id}
        type="button"
        data-touch-id={id}
        aria-label={label}
        aria-pressed={active}
        style={widgetBoxStyle(w)}
        className={[
          'absolute pointer-events-auto select-none touch-none rounded-full',
          'flex items-center justify-center font-semibold tracking-wide text-xs',
          'border transition-transform duration-75 backdrop-blur-md shadow-lg active:scale-95',
          active
            ? `${accentClass} text-white`
            : 'bg-slate-900/65 border-slate-400/35 text-slate-100',
        ].join(' ')}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          onTap();
        }}
      >
        <span style={{ fontSize: `${Math.max(10, Math.round(11 * w.scale))}px` }}>{label}</span>
      </button>
    );
  };

  const runeWidget = widgets['btn-rune'];
  const knobSize = Math.round(52 * moveWidget.scale);

  return (
    <div
      className={`fixed inset-0 z-30 pointer-events-none select-none overflow-hidden ${className}`}
      style={SAFE_AREA_STYLE}
      data-testid="mobile-touch-controls"
    >
      <div className="relative w-full h-full">
        {/* Optional layout editor trigger */}
        {onOpenEditor && (
          <button
            type="button"
            onPointerDown={(e) => {
              e.stopPropagation();
              onOpenEditor();
            }}
            className="absolute top-3 right-3 pointer-events-auto sm-glass rounded-md px-2.5 py-1.5 text-[11px] font-medium text-sky-300 border border-sky-400/35 hover:bg-sky-500/20"
            aria-label="布局编辑"
          >
            触控布局
          </button>
        )}

        {/* Left Dual-Mode Movement Thumbstick */}
        {moveWidget.visible && (
          <div
            data-touch-id="move-stick"
            style={widgetBoxStyle(moveWidget)}
            className="absolute pointer-events-auto touch-none rounded-full"
            onPointerDown={handleStickDown}
            onPointerMove={handleStickMove}
            onPointerUp={handleStickUp}
            onPointerCancel={handleStickUp}
          >
            <div
              style={{
                transform: `translate(${stickVec.originOffsetX}px, ${stickVec.originOffsetY}px)`,
              }}
              className={[
                'w-full h-full rounded-full border-2 backdrop-blur-md flex items-center justify-center relative transition-colors',
                stickVec.active
                  ? 'bg-sky-950/50 border-sky-400/75 shadow-[0_0_20px_rgba(56,189,248,0.35)]'
                  : 'bg-slate-900/45 border-slate-300/30',
              ].join(' ')}
            >
              {/* Crosshair guide */}
              <div className="absolute inset-4 rounded-full border border-dashed border-slate-300/20 pointer-events-none" />
              <div className="absolute w-px h-3 top-2 bg-slate-300/40 pointer-events-none" />
              <div className="absolute w-px h-3 bottom-2 bg-slate-300/40 pointer-events-none" />
              <div className="absolute h-px w-3 left-2 bg-slate-300/40 pointer-events-none" />
              <div className="absolute h-px w-3 right-2 bg-slate-300/40 pointer-events-none" />
              {/* Thumb knob */}
              <div
                style={{
                  width: `${knobSize}px`,
                  height: `${knobSize}px`,
                  transform: `translate(${stickVec.dx}px, ${stickVec.dy}px)`,
                }}
                className={[
                  'rounded-full border shadow-md pointer-events-none transition-colors',
                  stickVec.active
                    ? 'bg-sky-400/80 border-sky-100'
                    : 'bg-slate-200/35 border-slate-100/50',
                ].join(' ')}
              />
            </div>
          </div>
        )}

        {/* Right Touch Aim Pad */}
        {aimWidget.visible && (
          <div
            data-touch-id="aim-pad"
            style={widgetBoxStyle(aimWidget)}
            className={[
              'absolute pointer-events-auto touch-none rounded-2xl border backdrop-blur-sm',
              'flex flex-col items-center justify-center transition-colors',
              aimActive
                ? 'bg-sky-900/35 border-sky-400/70 shadow-[0_0_18px_rgba(56,189,248,0.28)]'
                : 'bg-slate-900/30 border-slate-300/25',
            ].join(' ')}
            onPointerDown={handleAimDown}
            onPointerMove={handleAimMove}
            onPointerUp={handleAimUp}
            onPointerCancel={handleAimUp}
          >
            <div className="w-8 h-8 rounded-full border border-sky-300/40 flex items-center justify-center pointer-events-none">
              <div className="w-1.5 h-1.5 rounded-full bg-sky-300/80" />
            </div>
            <span className="mt-1.5 text-[10px] tracking-widest text-slate-300/75 pointer-events-none">
              滑屏瞄准
            </span>
          </div>
        )}

        {/* Primary Fire (hold) */}
        {renderHoldButton(
          'btn-fire',
          '开火',
          fireActive,
          'bg-red-500/85 border-red-200 shadow-[0_0_18px_rgba(239,68,68,0.5)]',
          () => {
            setFireActive(true);
            inputAdapter.setTouchState({ firePrimary: true });
          },
          () => {
            setFireActive(false);
            inputAdapter.setTouchState({ firePrimary: false });
          },
        )}

        {/* Auto-Aim (hold) */}
        {renderHoldButton(
          'btn-autoaim',
          '自瞄',
          autoAimActive,
          'bg-amber-500/85 border-amber-200 shadow-[0_0_16px_rgba(245,158,11,0.45)]',
          () => {
            setAutoAimActive(true);
            inputAdapter.setTouchState({ fireSecondary: true });
          },
          () => {
            setAutoAimActive(false);
            inputAdapter.setTouchState({ fireSecondary: false });
          },
        )}

        {/* Spin Top (toggle for mobile comfort) */}
        {renderTapButton(
          'btn-spin',
          '小陀螺',
          spinToggled,
          'bg-sky-500/85 border-sky-200 shadow-[0_0_16px_rgba(56,189,248,0.45)]',
          () => {
            setSpinToggled((prev) => {
              const next = !prev;
              inputAdapter.setTouchState({ spinTop: next });
              return next;
            });
          },
        )}

        {/* Jump (hold) */}
        {renderHoldButton(
          'btn-jump',
          '跳跃',
          jumpActive,
          'bg-emerald-500/85 border-emerald-200 shadow-[0_0_14px_rgba(16,185,129,0.45)]',
          () => {
            setJumpActive(true);
            inputAdapter.setTouchState({ jump: true });
          },
          () => {
            setJumpActive(false);
            inputAdapter.setTouchState({ jump: false });
          },
        )}

        {/* Fold / Crouch (toggle) */}
        {renderTapButton(
          'btn-fold',
          '折叠',
          foldToggled,
          'bg-indigo-500/85 border-indigo-200 shadow-[0_0_14px_rgba(99,102,241,0.45)]',
          () => {
            setFoldToggled((prev) => {
              const next = !prev;
              inputAdapter.setTouchState({ crouchOrFold: next });
              return next;
            });
          },
        )}

        {/* SuperCap Boost (hold) */}
        {renderHoldButton(
          'btn-cap',
          '超电',
          capActive,
          'bg-cyan-500/85 border-cyan-100 shadow-[0_0_16px_rgba(6,182,212,0.5)]',
          () => {
            setCapActive(true);
            inputAdapter.setTouchState({ boostCap: true });
          },
          () => {
            setCapActive(false);
            inputAdapter.setTouchState({ boostCap: false });
          },
        )}

        {/* Quick Supply (tap buys ammo) */}
        {renderTapButton(
          'btn-supply',
          '补给',
          false,
          'bg-amber-500/80 border-amber-200',
          () => inputAdapter.triggerTouchAction('buy-ammo'),
        )}

        {/* Power Rune (hold 1s progress ring) */}
        {runeWidget.visible && (
          <button
            key="btn-rune"
            type="button"
            data-touch-id="btn-rune"
            aria-label="神符"
            style={widgetBoxStyle(runeWidget)}
            className={[
              'absolute pointer-events-auto select-none touch-none rounded-full',
              'flex items-center justify-center font-semibold text-xs border backdrop-blur-md shadow-lg',
              runeProgress > 0
                ? 'bg-purple-500/80 border-purple-200 text-white'
                : 'bg-slate-900/65 border-slate-400/35 text-slate-100',
            ].join(' ')}
            onPointerDown={startRuneHold}
            onPointerUp={endRuneHold}
            onPointerCancel={endRuneHold}
          >
            {runeProgress > 0 && (
              <svg className="absolute inset-0 w-full h-full -rotate-90 pointer-events-none" viewBox="0 0 36 36">
                <circle
                  cx="18"
                  cy="18"
                  r="16"
                  fill="none"
                  stroke="rgba(216,180,254,0.95)"
                  strokeWidth="3"
                  strokeDasharray={`${(runeProgress * 100.53).toFixed(2)} 100.53`}
                />
              </svg>
            )}
            <span style={{ fontSize: `${Math.max(10, Math.round(11 * runeWidget.scale))}px` }}>
              神符
            </span>
          </button>
        )}

        {/* Camera Mode Cycle (tap) */}
        {renderTapButton(
          'btn-camera',
          '视角',
          false,
          'bg-sky-500/80 border-sky-200',
          () => inputAdapter.cycleCameraMode(),
        )}
      </div>
    </div>
  );
}
