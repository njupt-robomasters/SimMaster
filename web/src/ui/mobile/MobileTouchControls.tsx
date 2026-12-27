import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { LegStance, TouchControlId } from '@/contracts';
import type { InputAdapter, RobotInputCapabilities } from '@/input/InputAdapter';
import { useAppStore } from '@/store';
import {
  ALL_MOBILE_CONTROL_IDS,
  computeStickOutput,
  mobileTouchLayoutStore,
  resolveWidgetViewportRect,
  useMobileTouchLayout,
  type MobileTouchControlId,
  type MobileTouchLayoutStore,
  type MobileTouchWidgetLayout,
  type ResolvedWidgetRect,
} from './MobileTouchLayoutConfig';
import type { TouchLayoutStore } from './TouchLayoutStore';

const NOOP_SUBSCRIBE = () => () => {};
const NOOP_SNAPSHOT = () => null;

export interface MobileTouchControlsProps {
  inputAdapter: InputAdapter;
  visible?: boolean;
  /** 'floating' anchors thumbstick gently where touched inside its zone; 'fixed' centers strictly at widget center */
  stickMode?: 'floating' | 'fixed';
  /** Legacy layout store prop preserved for backward compatibility */
  store?: TouchLayoutStore;
  /** Primary mobile layout, preset, and sensitivity store */
  layoutStore?: MobileTouchLayoutStore;
  /** Optional capability override (defaults to active robot capability flags from catalog) */
  robotCapabilities?: RobotInputCapabilities;
  /** Optional viewport override for deterministic layout resolution and testing */
  viewportSize?: { width: number; height: number };
  onOpenEditor?: () => void;
  className?: string;
}

interface StickUiState {
  dx: number;
  dy: number;
  vx: number;
  vy: number;
  magnitude: number;
  angleRad: number;
  active: boolean;
  inDeadzone: boolean;
  originOffsetX: number;
  originOffsetY: number;
}

const IDLE_STICK_STATE: StickUiState = {
  dx: 0,
  dy: 0,
  vx: 0,
  vy: 0,
  magnitude: 0,
  angleRad: 0,
  active: false,
  inDeadzone: true,
  originOffsetX: 0,
  originOffsetY: 0,
};

const SAFE_AREA_STYLE: React.CSSProperties = {
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingRight: 'env(safe-area-inset-right, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
  paddingLeft: 'env(safe-area-inset-left, 0px)',
};

const OCTAGON_CLIP =
  'polygon(22% 0%, 78% 0%, 100% 22%, 100% 78%, 78% 100%, 22% 100%, 0% 78%, 0% 22%)';

const CHAMFER_PLATE_CLIP =
  'polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px))';

const RUNE_HOLD_MS = 1000;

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

function useViewportDimensions(override?: { width: number; height: number }): {
  width: number;
  height: number;
} {
  const [size, setSize] = useState<{ width: number; height: number }>(() => {
    if (override) return override;
    if (typeof window !== 'undefined') {
      return {
        width: Math.max(320, window.innerWidth || 844),
        height: Math.max(240, window.innerHeight || 390),
      };
    }
    return { width: 844, height: 390 };
  });

  useEffect(() => {
    if (override) {
      setSize(override);
      return;
    }
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setSize({
        width: Math.max(320, window.innerWidth || 844),
        height: Math.max(240, window.innerHeight || 390),
      });
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [override?.width, override?.height]);

  return override ?? size;
}

function useResolvedCapabilities(
  override?: RobotInputCapabilities,
): Required<RobotInputCapabilities> {
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);

  return useMemo(() => {
    if (override) {
      return {
        canJump: override.canJump !== false,
        hasFold: Boolean(override.hasFold),
        hasLegs: override.hasLegs !== false,
      };
    }
    const entry = robotCatalog.find((r) => r.profileId === selectedProfileId);
    if (!entry) {
      return { canJump: true, hasFold: false, hasLegs: true };
    }
    return {
      canJump: Boolean(entry.canJump),
      hasFold: Boolean(entry.hasFold),
      hasLegs: Boolean(entry.hasLegs),
    };
  }, [override, robotCatalog, selectedProfileId]);
}

function rectToBoxStyle(
  rect: ResolvedWidgetRect,
  opacity: number,
  clipPath?: string,
): React.CSSProperties {
  return {
    left: `${rect.left.toFixed(1)}px`,
    top: `${rect.top.toFixed(1)}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    opacity,
    ...(clipPath ? { clipPath } : {}),
  };
}

function buildArcPath(
  cx: number,
  cy: number,
  r: number,
  startAngleRad: number,
  endAngleRad: number,
): string {
  const x1 = cx + Math.cos(startAngleRad) * r;
  const y1 = cy + Math.sin(startAngleRad) * r;
  const x2 = cx + Math.cos(endAngleRad) * r;
  const y2 = cy + Math.sin(endAngleRad) * r;
  const largeArc = Math.abs(endAngleRad - startAngleRad) > Math.PI ? 1 : 0;
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

const LEG_STANCE_OPTIONS: ReadonlyArray<{ value: LegStance; label: string }> = [
  { value: 'high', label: '高' },
  { value: 'middle', label: '中' },
  { value: 'low', label: '低' },
];

export function MobileTouchControls({
  inputAdapter,
  visible = true,
  stickMode = 'floating',
  store: legacyStore,
  layoutStore = mobileTouchLayoutStore,
  robotCapabilities,
  viewportSize,
  onOpenEditor,
  className = '',
}: MobileTouchControlsProps) {
  const { activePreset, aimSensitivity, stickDeadzone } = useMobileTouchLayout(layoutStore);
  const legacyState = useSyncExternalStore(
    legacyStore ? legacyStore.subscribe : NOOP_SUBSCRIBE,
    legacyStore ? () => legacyStore.getState() : NOOP_SNAPSHOT,
    legacyStore ? () => legacyStore.getState() : NOOP_SNAPSHOT,
  );
  const viewport = useViewportDimensions(viewportSize);
  const caps = useResolvedCapabilities(robotCapabilities);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);

  // Merge legacy store coordinates only when caller explicitly supplied a legacy `store` prop
  const widgets = useMemo(() => {
    if (!legacyStore || !legacyState) return activePreset.widgets;
    const legacyActive =
      legacyState.presets.find((p) => p.id === legacyState.activePresetId) ??
      legacyState.presets[0];
    if (!legacyActive) return activePreset.widgets;
    const merged = { ...activePreset.widgets };
    for (const id of ALL_MOBILE_CONTROL_IDS) {
      if (id !== 'btn-remote' && id !== 'btn-stance') {
        const legacyWidget = legacyActive.widgets[id as TouchControlId];
        if (legacyWidget) {
          merged[id] = {
            ...merged[id],
            xPct: legacyWidget.xPct,
            yPct: legacyWidget.yPct,
            scale: legacyWidget.scale,
            opacity: legacyWidget.opacity,
            visible: legacyWidget.visible,
          };
        }
      }
    }
    return merged;
  }, [activePreset.widgets, legacyState, legacyStore]);

  // Multi-touch pointer isolation refs (each control owns its exact pointerId)
  const movePointerIdRef = useRef<number | null>(null);
  const moveOriginRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const moveRadiusRef = useRef<number>(48);

  const aimPointerIdRef = useRef<number | null>(null);
  const aimLastRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const buttonPointersRef = useRef<Partial<Record<MobileTouchControlId, number>>>({});
  const runeTimerRef = useRef<number | null>(null);
  const runePointerIdRef = useRef<number | null>(null);
  const flashTimersRef = useRef<Partial<Record<MobileTouchControlId, number>>>({});

  const [stickUi, setStickUi] = useState<StickUiState>(IDLE_STICK_STATE);
  const [aimActive, setAimActive] = useState(false);
  const [fireActive, setFireActive] = useState(false);
  const [autoAimActive, setAutoAimActive] = useState(false);
  const [spinToggled, setSpinToggled] = useState(false);
  const [jumpActive, setJumpActive] = useState(false);
  const [foldToggled, setFoldToggled] = useState(false);
  const [capActive, setCapActive] = useState(false);
  const [legStance, setLegStance] = useState<LegStance>(() => inputAdapter.getLegStance());
  const [runeProgress, setRuneProgress] = useState(0);
  const [flashingId, setFlashingId] = useState<MobileTouchControlId | null>(null);

  // Reset latched fold/stance indicators when switching vehicle profile
  useEffect(() => {
    setFoldToggled(false);
    setLegStance('middle');
  }, [selectedProfileId]);

  // Reset all touch inputs cleanly when hidden or unmounted
  useEffect(() => {
    const clearAll = () => {
      if (runeTimerRef.current !== null) {
        window.clearInterval(runeTimerRef.current);
        runeTimerRef.current = null;
      }
      for (const timer of Object.values(flashTimersRef.current)) {
        if (typeof timer === 'number') window.clearTimeout(timer);
      }
      flashTimersRef.current = {};
      movePointerIdRef.current = null;
      aimPointerIdRef.current = null;
      runePointerIdRef.current = null;
      buttonPointersRef.current = {};
      inputAdapter.resetTouchState();
      setStickUi(IDLE_STICK_STATE);
      setAimActive(false);
      setFireActive(false);
      setAutoAimActive(false);
      setSpinToggled(false);
      setJumpActive(false);
      setFoldToggled(false);
      setCapActive(false);
      setRuneProgress(0);
      setFlashingId(null);
    };

    if (!visible) {
      clearAll();
    }
    return clearAll;
  }, [visible, inputAdapter]);

  const resolvedRects = useMemo(() => {
    const map = {} as Record<MobileTouchControlId, ResolvedWidgetRect>;
    for (const id of ALL_MOBILE_CONTROL_IDS) {
      map[id] = resolveWidgetViewportRect(widgets[id], viewport.width, viewport.height);
    }
    return map;
  }, [widgets, viewport.width, viewport.height]);

  if (!visible) return null;

  const triggerTapFlash = (id: MobileTouchControlId) => {
    const prev = flashTimersRef.current[id];
    if (typeof prev === 'number') window.clearTimeout(prev);
    setFlashingId(id);
    flashTimersRef.current[id] = window.setTimeout(() => {
      setFlashingId((cur) => (cur === id ? null : cur));
    }, 160);
  };

  // --- Left Self-Centering Virtual Thumbstick ---
  const applyStickPoint = (clientX: number, clientY: number) => {
    const rawDx = clientX - moveOriginRef.current.x;
    const rawDy = clientY - moveOriginRef.current.y;
    const out = computeStickOutput(rawDx, rawDy, moveRadiusRef.current, stickDeadzone);
    setStickUi((prev) => ({
      ...prev,
      dx: out.clampedDx,
      dy: out.clampedDy,
      vx: out.vx,
      vy: out.vy,
      magnitude: out.magnitude,
      angleRad: out.angleRad,
      active: true,
      inDeadzone: out.inDeadzone,
    }));
    inputAdapter.setTouchState({
      moveRight: out.vx,
      moveForward: out.vy,
    });
  };

  const handleStickDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (movePointerIdRef.current !== null) return;
    e.stopPropagation();
    e.preventDefault();
    movePointerIdRef.current = e.pointerId;
    safeCapture(e.currentTarget, e.pointerId);

    const rect = e.currentTarget.getBoundingClientRect();
    const fallbackRect = resolvedRects['move-stick'];
    const width = rect.width > 0 ? rect.width : fallbackRect.width;
    const height = rect.height > 0 ? rect.height : fallbackRect.height;
    const cx = rect.width > 0 ? rect.left + width / 2 : fallbackRect.cx;
    const cy = rect.height > 0 ? rect.top + height / 2 : fallbackRect.cy;

    moveRadiusRef.current = Math.max(24, width * 0.36);

    if (stickMode === 'floating') {
      const maxShift = width * 0.2;
      const offX = Math.max(-maxShift, Math.min(maxShift, e.clientX - cx));
      const offY = Math.max(-maxShift, Math.min(maxShift, e.clientY - cy));
      moveOriginRef.current = { x: cx + offX, y: cy + offY };
      setStickUi({
        ...IDLE_STICK_STATE,
        active: true,
        originOffsetX: offX,
        originOffsetY: offY,
      });
      inputAdapter.setTouchState({ moveForward: 0, moveRight: 0 });
    } else {
      moveOriginRef.current = { x: cx, y: cy };
      setStickUi((prev) => ({ ...prev, active: true, originOffsetX: 0, originOffsetY: 0 }));
      applyStickPoint(e.clientX, e.clientY);
    }
  };

  const handleStickMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (movePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    e.preventDefault();
    applyStickPoint(e.clientX, e.clientY);
  };

  const handleStickUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (movePointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    safeRelease(e.currentTarget, e.pointerId);
    movePointerIdRef.current = null;
    setStickUi(IDLE_STICK_STATE);
    inputAdapter.setTouchState({ moveForward: 0, moveRight: 0 });
  };

  // --- Right Free-Swipe Aim Zone ---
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
    if (dx === 0 && dy === 0) return;
    inputAdapter.addTouchAimDelta(dx * aimSensitivity, dy * aimSensitivity);
  };

  const handleAimUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (aimPointerIdRef.current !== e.pointerId) return;
    e.stopPropagation();
    safeRelease(e.currentTarget, e.pointerId);
    aimPointerIdRef.current = null;
    setAimActive(false);
  };

  // --- Power Rune 1s Hold (Key F) ---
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
      const p = Math.min(1, (performance.now() - startedAt) / RUNE_HOLD_MS);
      setRuneProgress(p);
      if (p >= 1 && !triggered) {
        triggered = true;
        if (runeTimerRef.current !== null) {
          window.clearInterval(runeTimerRef.current);
          runeTimerRef.current = null;
        }
        inputAdapter.triggerTouchAction('trigger-power-rune');
        triggerTapFlash('btn-rune');
      }
    }, 25);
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

  // --- Per-Button Strict Pointer-Isolated Hold Plate ---
  const renderHoldPlate = (opts: {
    id: MobileTouchControlId;
    label: string;
    active: boolean;
    tone: 'fire' | 'amber' | 'emerald' | 'cyan';
    clip?: string;
    keyHint?: string;
    icon?: React.ReactNode;
    onPress: () => void;
    onRelease: () => void;
  }) => {
    const widget: MobileTouchWidgetLayout = widgets[opts.id];
    if (!widget.visible) return null;
    const rect = resolvedRects[opts.id];
    const fontSize = Math.max(10, Math.round(Math.min(rect.width, rect.height) * 0.21));

    const toneIdle =
      opts.tone === 'fire'
        ? 'bg-[#1D1016]/82 border-[#E63946]/65 text-[#FFE5E7] shadow-[inset_0_1px_0_rgba(255,140,148,0.22),0_4px_16px_rgba(6,10,18,0.65)]'
        : 'bg-[#0B1422]/78 border-[#2B4E6E]/75 text-[#E5F2FC] shadow-[inset_0_1px_0_rgba(120,214,255,0.14),0_4px_14px_rgba(5,9,16,0.6)]';

    const toneActive =
      opts.tone === 'fire'
        ? 'bg-[#C82836]/92 border-[#FF8F98] text-white scale-[0.93] shadow-[0_0_24px_rgba(230,57,70,0.72)]'
        : opts.tone === 'amber'
          ? 'bg-[#B97224]/90 border-[#FFD18C] text-white scale-[0.93] shadow-[0_0_18px_rgba(244,162,97,0.6)]'
          : opts.tone === 'emerald'
            ? 'bg-[#168A56]/90 border-[#7CF0B8] text-white scale-[0.93] shadow-[0_0_18px_rgba(46,204,113,0.58)]'
            : 'bg-[#007FA3]/90 border-[#7CEBFF] text-white scale-[0.93] shadow-[0_0_20px_rgba(56,189,248,0.62)]';

    return (
      <button
        key={opts.id}
        type="button"
        data-touch-id={opts.id}
        data-rect-left={Math.round(rect.left)}
        data-rect-top={Math.round(rect.top)}
        data-rect-right={Math.round(rect.right)}
        data-rect-bottom={Math.round(rect.bottom)}
        aria-label={opts.label}
        aria-pressed={opts.active}
        style={rectToBoxStyle(rect, widget.opacity, opts.clip ?? OCTAGON_CLIP)}
        className={[
          'absolute z-20 pointer-events-auto select-none touch-none',
          'flex flex-col items-center justify-center gap-0.5 font-semibold tracking-wider',
          'border backdrop-blur-md transition-[transform,background-color,border-color,box-shadow] duration-75',
          opts.active ? toneActive : toneIdle,
        ].join(' ')}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          if (buttonPointersRef.current[opts.id] !== undefined) return;
          buttonPointersRef.current[opts.id] = e.pointerId;
          safeCapture(e.currentTarget, e.pointerId);
          opts.onPress();
        }}
        onPointerMove={(e) => {
          if (buttonPointersRef.current[opts.id] === e.pointerId) {
            e.stopPropagation();
          }
        }}
        onPointerUp={(e) => {
          if (buttonPointersRef.current[opts.id] !== e.pointerId) return;
          e.stopPropagation();
          safeRelease(e.currentTarget, e.pointerId);
          delete buttonPointersRef.current[opts.id];
          opts.onRelease();
        }}
        onPointerCancel={(e) => {
          if (buttonPointersRef.current[opts.id] !== e.pointerId) return;
          e.stopPropagation();
          safeRelease(e.currentTarget, e.pointerId);
          delete buttonPointersRef.current[opts.id];
          opts.onRelease();
        }}
        onLostPointerCapture={(e) => {
          if (buttonPointersRef.current[opts.id] !== e.pointerId) return;
          delete buttonPointersRef.current[opts.id];
          opts.onRelease();
        }}
      >
        {opts.icon}
        <span style={{ fontSize: `${fontSize}px`, lineHeight: 1.05 }}>{opts.label}</span>
        {opts.keyHint && (
          <span className="font-mono text-[9px] leading-none text-cyan-200/80 tracking-normal">
            {opts.keyHint}
          </span>
        )}
      </button>
    );
  };

  // --- Tap / Toggle Tactical Plate ---
  const renderTapPlate = (opts: {
    id: MobileTouchControlId;
    label: string;
    active: boolean;
    tone: 'cyan' | 'indigo' | 'amber' | 'emerald';
    clip?: string;
    keyHint?: string;
    icon?: React.ReactNode;
    onTap: () => void;
  }) => {
    const widget = widgets[opts.id];
    if (!widget.visible) return null;
    const rect = resolvedRects[opts.id];
    const isFlash = flashingId === opts.id;
    const lit = opts.active || isFlash;
    const fontSize = Math.max(10, Math.round(Math.min(rect.width, rect.height) * 0.25));

    const litStyle =
      opts.tone === 'amber'
        ? 'bg-[#B97224]/88 border-[#FFD18C] text-white shadow-[0_0_16px_rgba(244,162,97,0.55)]'
        : opts.tone === 'emerald'
          ? 'bg-[#168A56]/88 border-[#7CF0B8] text-white shadow-[0_0_16px_rgba(46,204,113,0.55)]'
          : opts.tone === 'indigo'
            ? 'bg-[#3C46B8]/88 border-[#A5B4FC] text-white shadow-[0_0_16px_rgba(129,140,248,0.55)]'
            : 'bg-[#007FA3]/88 border-[#7CEBFF] text-white shadow-[0_0_16px_rgba(56,189,248,0.58)]';

    return (
      <button
        key={opts.id}
        type="button"
        data-touch-id={opts.id}
        data-rect-left={Math.round(rect.left)}
        data-rect-top={Math.round(rect.top)}
        data-rect-right={Math.round(rect.right)}
        data-rect-bottom={Math.round(rect.bottom)}
        aria-label={opts.label}
        aria-pressed={opts.active}
        style={rectToBoxStyle(rect, widget.opacity, opts.clip ?? OCTAGON_CLIP)}
        className={[
          'absolute z-20 pointer-events-auto select-none touch-none',
          'flex flex-col items-center justify-center gap-0.5 font-semibold tracking-wider',
          'border backdrop-blur-md transition-[transform,background-color,border-color,box-shadow] duration-75 active:scale-[0.93]',
          lit
            ? litStyle
            : 'bg-[#0B1422]/76 border-[#2B4E6E]/75 text-[#E3F1FC] shadow-[inset_0_1px_0_rgba(120,214,255,0.14),0_4px_12px_rgba(5,9,16,0.58)]',
        ].join(' ')}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          opts.onTap();
        }}
        onPointerMove={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        onPointerCancel={(e) => e.stopPropagation()}
      >
        {opts.icon}
        <span style={{ fontSize: `${fontSize}px`, lineHeight: 1.05 }}>{opts.label}</span>
        {opts.keyHint && (
          <span className="font-mono text-[9px] leading-none text-cyan-200/80 tracking-normal">
            {opts.keyHint}
          </span>
        )}
      </button>
    );
  };

  const moveWidget = widgets['move-stick'];
  const moveRect = resolvedRects['move-stick'];
  const aimWidget = widgets['aim-pad'];
  const aimRect = resolvedRects['aim-pad'];
  const runeWidget = widgets['btn-rune'];
  const runeRect = resolvedRects['btn-rune'];
  const stanceWidget = widgets['btn-stance'];
  const stanceRect = resolvedRects['btn-stance'];

  // Capability-adaptive Jump / Fold logic (strictly data-driven from capability flags)
  const showJumpSlot = caps.canJump || caps.hasFold;
  const jumpActsAsFold = caps.hasFold && !caps.canJump;
  const showSeparateFold = caps.hasFold && caps.canJump;
  const showStanceControl = caps.hasLegs && stanceWidget.visible;

  const knobSize = Math.max(30, Math.round(moveRect.width * 0.38));
  const deadzonePct = Math.round(stickDeadzone * 72);
  const arcHalfSpread = 0.62; // ~35 deg directional glow arc half-width

  return (
    <div
      className={`fixed inset-0 z-30 pointer-events-none select-none overflow-hidden ${className}`}
      style={SAFE_AREA_STYLE}
      data-testid="mobile-touch-controls"
      data-viewport-width={viewport.width}
      data-viewport-height={viewport.height}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="relative w-full h-full">
        {/* Compact Layout Editor Trigger (positioned below top-right chrome pills) */}
        {onOpenEditor && (
          <button
            type="button"
            onPointerDown={(e) => {
              e.stopPropagation();
              onOpenEditor();
            }}
            style={{ clipPath: CHAMFER_PLATE_CLIP }}
            className="absolute top-12 right-2 z-30 pointer-events-auto bg-[#0A1524]/82 hover:bg-[#10253E]/90 px-2.5 py-1 text-[11px] font-medium text-cyan-200 border border-cyan-400/45 shadow-[0_4px_14px_rgba(0,0,0,0.45)] transition-colors"
            aria-label="调整布局"
          >
            调整布局
          </button>
        )}

        {/* Left Self-Centering Tactical Virtual Joystick */}
        {moveWidget.visible && (
          <div
            data-touch-id="move-stick"
            data-stick-active={stickUi.active ? 'true' : 'false'}
            data-stick-vx={stickUi.vx.toFixed(3)}
            data-stick-vy={stickUi.vy.toFixed(3)}
            data-rect-left={Math.round(moveRect.left)}
            data-rect-top={Math.round(moveRect.top)}
            data-rect-right={Math.round(moveRect.right)}
            data-rect-bottom={Math.round(moveRect.bottom)}
            style={rectToBoxStyle(moveRect, moveWidget.opacity)}
            className="absolute z-20 pointer-events-auto touch-none"
            onPointerDown={handleStickDown}
            onPointerMove={handleStickMove}
            onPointerUp={handleStickUp}
            onPointerCancel={handleStickUp}
            onLostPointerCapture={handleStickUp}
          >
            <div
              style={{
                transform: `translate(${stickUi.originOffsetX.toFixed(1)}px, ${stickUi.originOffsetY.toFixed(1)}px)`,
              }}
              className="relative w-full h-full flex items-center justify-center"
            >
              {/* Tactical Outer Bezel & Directional Glow Ring SVG */}
              <svg
                viewBox="0 0 120 120"
                className="absolute inset-0 w-full h-full pointer-events-none overflow-visible"
              >
                {/* Translucent Obsidian Base Disc */}
                <circle
                  cx="60"
                  cy="60"
                  r="55"
                  fill={stickUi.active ? 'rgba(6, 22, 38, 0.62)' : 'rgba(8, 15, 25, 0.50)'}
                  stroke={stickUi.active ? 'rgba(56, 189, 248, 0.62)' : 'rgba(84, 130, 170, 0.40)'}
                  strokeWidth="1.6"
                />
                {/* Inner Structural Ring */}
                <circle
                  cx="60"
                  cy="60"
                  r="43"
                  fill="none"
                  stroke="rgba(125, 211, 252, 0.16)"
                  strokeWidth="1"
                  strokeDasharray="4 4"
                />
                {/* Subtle Deadzone Reference Ring */}
                <circle
                  cx="60"
                  cy="60"
                  r={Math.max(6, Math.round(deadzonePct * 0.55))}
                  fill="none"
                  stroke="rgba(148, 197, 232, 0.22)"
                  strokeWidth="0.9"
                />
                {/* Cardinal Tactical Notches */}
                <line x1="60" y1="6" x2="60" y2="14" stroke="rgba(125, 211, 252, 0.55)" strokeWidth="1.8" />
                <line x1="60" y1="106" x2="60" y2="114" stroke="rgba(125, 211, 252, 0.45)" strokeWidth="1.8" />
                <line x1="6" y1="60" x2="14" y2="60" stroke="rgba(125, 211, 252, 0.45)" strokeWidth="1.8" />
                <line x1="106" y1="60" x2="114" y2="60" stroke="rgba(125, 211, 252, 0.45)" strokeWidth="1.8" />

                {/* Directional Highlight Glow Arc (activates outside deadzone) */}
                {stickUi.active && !stickUi.inDeadzone && stickUi.magnitude > 0.01 && (
                  <g data-stick-direction-ring="active">
                    <path
                      d={buildArcPath(
                        60,
                        60,
                        55,
                        stickUi.angleRad - arcHalfSpread,
                        stickUi.angleRad + arcHalfSpread,
                      )}
                      fill="none"
                      stroke="rgba(56, 189, 248, 0.35)"
                      strokeWidth="7"
                      strokeLinecap="round"
                    />
                    <path
                      d={buildArcPath(
                        60,
                        60,
                        55,
                        stickUi.angleRad - arcHalfSpread * 0.85,
                        stickUi.angleRad + arcHalfSpread * 0.85,
                      )}
                      fill="none"
                      stroke="#5CE1FF"
                      strokeWidth="3.2"
                      strokeLinecap="round"
                      strokeOpacity={Math.min(1, 0.45 + stickUi.magnitude * 0.55)}
                    />
                  </g>
                )}
              </svg>

              {/* Chamfered Industrial Thumb Puck */}
              <div
                style={{
                  width: `${knobSize}px`,
                  height: `${knobSize}px`,
                  clipPath: OCTAGON_CLIP,
                  transform: `translate(${stickUi.dx.toFixed(1)}px, ${stickUi.dy.toFixed(1)}px)`,
                }}
                className={[
                  'pointer-events-none flex items-center justify-center border transition-colors duration-75',
                  stickUi.active
                    ? 'bg-[#0C3650]/90 border-[#67E8F9] shadow-[0_0_18px_rgba(56,189,248,0.65)]'
                    : 'bg-[#132236]/82 border-[#5D8AB0]/70 shadow-[0_2px_10px_rgba(0,0,0,0.55)]',
                ].join(' ')}
              >
                <div
                  className={[
                    'w-2.5 h-2.5 rotate-45 border',
                    stickUi.active
                      ? 'bg-cyan-300 border-white'
                      : 'bg-cyan-400/45 border-cyan-200/50',
                  ].join(' ')}
                />
              </div>
            </div>
          </div>
        )}

        {/* Right Free-Swipe Aim Zone (z-10, strictly below action buttons so zero conflict) */}
        {aimWidget.visible && (
          <div
            data-touch-id="aim-pad"
            data-aim-active={aimActive ? 'true' : 'false'}
            data-rect-left={Math.round(aimRect.left)}
            data-rect-top={Math.round(aimRect.top)}
            data-rect-right={Math.round(aimRect.right)}
            data-rect-bottom={Math.round(aimRect.bottom)}
            style={rectToBoxStyle(aimRect, aimWidget.opacity, CHAMFER_PLATE_CLIP)}
            className={[
              'absolute z-10 pointer-events-auto touch-none border backdrop-blur-[2px]',
              'flex flex-col items-center justify-center transition-colors duration-100',
              aimActive
                ? 'bg-[#082438]/48 border-[#38BDF8]/80 shadow-[inset_0_0_18px_rgba(56,189,248,0.22)]'
                : 'bg-[#08111E]/28 border-[#2E4F6E]/45',
            ].join(' ')}
            onPointerDown={handleAimDown}
            onPointerMove={handleAimMove}
            onPointerUp={handleAimUp}
            onPointerCancel={handleAimUp}
            onLostPointerCapture={handleAimUp}
          >
            {/* Corner Tactical Brackets */}
            <span className="absolute top-1.5 left-1.5 w-2.5 h-2.5 border-t border-l border-cyan-300/60 pointer-events-none" />
            <span className="absolute bottom-1.5 right-1.5 w-2.5 h-2.5 border-b border-r border-cyan-300/60 pointer-events-none" />

            <svg
              width="26"
              height="26"
              viewBox="0 0 26 26"
              className="pointer-events-none opacity-75"
              aria-hidden="true"
            >
              <circle
                cx="13"
                cy="13"
                r="9"
                fill="none"
                stroke={aimActive ? '#67E8F9' : '#7BA4C7'}
                strokeWidth="1.2"
                strokeDasharray="3 3"
              />
              <line x1="13" y1="2" x2="13" y2="6" stroke="#67E8F9" strokeWidth="1.2" />
              <line x1="13" y1="20" x2="13" y2="24" stroke="#67E8F9" strokeWidth="1.2" />
              <line x1="2" y1="13" x2="6" y2="13" stroke="#67E8F9" strokeWidth="1.2" />
              <line x1="20" y1="13" x2="24" y2="13" stroke="#67E8F9" strokeWidth="1.2" />
              <circle cx="13" cy="13" r="1.8" fill={aimActive ? '#67E8F9' : '#94B8D8'} />
            </svg>
            <span
              className={`mt-1 text-[10px] tracking-widest pointer-events-none transition-opacity ${
                aimActive ? 'text-cyan-200/90 opacity-90' : 'text-slate-300/65 opacity-70'
              }`}
            >
              滑动瞄准
            </span>
          </div>
        )}

        {/* Primary Fire (Hold Continuous Burst) */}
        {renderHoldPlate({
          id: 'btn-fire',
          label: '开火',
          active: fireActive,
          tone: 'fire',
          icon: (
            <svg width="16" height="16" viewBox="0 0 16 16" className="pointer-events-none" aria-hidden="true">
              <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <circle cx="8" cy="8" r="2" fill="currentColor" />
              <line x1="8" y1="0.5" x2="8" y2="3" stroke="currentColor" strokeWidth="1.4" />
              <line x1="8" y1="13" x2="8" y2="15.5" stroke="currentColor" strokeWidth="1.4" />
              <line x1="0.5" y1="8" x2="3" y2="8" stroke="currentColor" strokeWidth="1.4" />
              <line x1="13" y1="8" x2="15.5" y2="8" stroke="currentColor" strokeWidth="1.4" />
            </svg>
          ),
          onPress: () => {
            setFireActive(true);
            inputAdapter.setTouchState({ firePrimary: true });
          },
          onRelease: () => {
            setFireActive(false);
            inputAdapter.setTouchState({ firePrimary: false });
          },
        })}

        {/* Auto-Aim (Hold) */}
        {renderHoldPlate({
          id: 'btn-autoaim',
          label: '自瞄',
          active: autoAimActive,
          tone: 'amber',
          onPress: () => {
            setAutoAimActive(true);
            inputAdapter.setTouchState({ fireSecondary: true });
          },
          onRelease: () => {
            setAutoAimActive(false);
            inputAdapter.setTouchState({ fireSecondary: false });
          },
        })}

        {/* Spin Top (Toggle) */}
        {renderTapPlate({
          id: 'btn-spin',
          label: '小陀螺',
          active: spinToggled,
          tone: 'cyan',
          onTap: () => {
            setSpinToggled((prev) => {
              const next = !prev;
              inputAdapter.setTouchState({ spinTop: next });
              return next;
            });
          },
        })}

        {/* Adaptive Jump / Fold Primary Mobility Action */}
        {showJumpSlot &&
          (jumpActsAsFold
            ? renderTapPlate({
                id: 'btn-jump',
                label: foldToggled ? '展开' : '折叠',
                active: foldToggled,
                tone: 'indigo',
                onTap: () => {
                  setFoldToggled((prev) => {
                    const next = !prev;
                    inputAdapter.setTouchState({ crouchOrFold: next });
                    return next;
                  });
                },
              })
            : renderHoldPlate({
                id: 'btn-jump',
                label: '跳跃',
                active: jumpActive,
                tone: 'emerald',
                onPress: () => {
                  setJumpActive(true);
                  inputAdapter.setTouchState({ jump: true });
                },
                onRelease: () => {
                  setJumpActive(false);
                  inputAdapter.setTouchState({ jump: false });
                },
              }))}

        {/* Separate Fold Button (shown only when vehicle supports BOTH jump & fold) */}
        {showSeparateFold &&
          renderTapPlate({
            id: 'btn-fold',
            label: foldToggled ? '展开' : '折叠',
            active: foldToggled,
            tone: 'indigo',
            onTap: () => {
              setFoldToggled((prev) => {
                const next = !prev;
                inputAdapter.setTouchState({ crouchOrFold: next });
                return next;
              });
            },
          })}

        {/* High / Mid / Low Leg Stance Tri-Segment Selector (data-driven via hasLegs) */}
        {showStanceControl && (
          <div
            data-touch-id="btn-stance"
            data-active-stance={legStance}
            data-rect-left={Math.round(stanceRect.left)}
            data-rect-top={Math.round(stanceRect.top)}
            data-rect-right={Math.round(stanceRect.right)}
            data-rect-bottom={Math.round(stanceRect.bottom)}
            style={rectToBoxStyle(stanceRect, stanceWidget.opacity, CHAMFER_PLATE_CLIP)}
            className="absolute z-20 pointer-events-auto select-none touch-none flex items-stretch bg-[#0A1321]/82 border border-[#2B4E6E]/80 backdrop-blur-md shadow-[0_4px_14px_rgba(5,9,16,0.58)] overflow-hidden"
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
          >
            {LEG_STANCE_OPTIONS.map((opt, idx) => {
              const selected = legStance === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  data-stance={opt.value}
                  aria-label={`腿姿${opt.label}`}
                  aria-pressed={selected}
                  className={[
                    'flex-1 flex items-center justify-center text-[11px] font-semibold tracking-wider transition-colors',
                    idx > 0 ? 'border-l border-[#26425C]/70' : '',
                    selected
                      ? 'bg-cyan-500/35 text-cyan-100 shadow-[inset_0_0_10px_rgba(56,189,248,0.45)]'
                      : 'text-slate-300/85 hover:bg-slate-800/60',
                  ].join(' ')}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    setLegStance(opt.value);
                    inputAdapter.setLegStance(opt.value);
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}

        {/* SuperCap Boost (Hold) */}
        {renderHoldPlate({
          id: 'btn-cap',
          label: '超电',
          active: capActive,
          tone: 'cyan',
          onPress: () => {
            setCapActive(true);
            inputAdapter.setTouchState({ boostCap: true });
          },
          onRelease: () => {
            setCapActive(false);
            inputAdapter.setTouchState({ boostCap: false });
          },
        })}

        {/* Power Rune Long-Press F (1s Radial Charge Ring) */}
        {runeWidget.visible && (
          <button
            key="btn-rune"
            type="button"
            data-touch-id="btn-rune"
            data-rune-progress={runeProgress.toFixed(2)}
            data-rect-left={Math.round(runeRect.left)}
            data-rect-top={Math.round(runeRect.top)}
            data-rect-right={Math.round(runeRect.right)}
            data-rect-bottom={Math.round(runeRect.bottom)}
            aria-label="能量机关"
            style={rectToBoxStyle(runeRect, runeWidget.opacity, OCTAGON_CLIP)}
            className={[
              'absolute z-20 pointer-events-auto select-none touch-none',
              'flex flex-col items-center justify-center font-semibold border backdrop-blur-md transition-colors',
              runeProgress > 0 || flashingId === 'btn-rune'
                ? 'bg-[#5B2A86]/88 border-[#D8B4FE] text-white shadow-[0_0_18px_rgba(192,132,252,0.62)]'
                : 'bg-[#0B1422]/78 border-[#384F70]/80 text-[#E5F2FC] shadow-[0_4px_12px_rgba(5,9,16,0.58)]',
            ].join(' ')}
            onPointerDown={startRuneHold}
            onPointerMove={(e) => {
              if (runePointerIdRef.current === e.pointerId) e.stopPropagation();
            }}
            onPointerUp={endRuneHold}
            onPointerCancel={endRuneHold}
            onLostPointerCapture={endRuneHold}
          >
            {runeProgress > 0 && (
              <svg
                className="absolute inset-0.5 w-[calc(100%-4px)] h-[calc(100%-4px)] -rotate-90 pointer-events-none"
                viewBox="0 0 36 36"
              >
                <circle
                  cx="18"
                  cy="18"
                  r="15.5"
                  fill="none"
                  stroke="rgba(216, 180, 254, 0.25)"
                  strokeWidth="2.4"
                />
                <circle
                  cx="18"
                  cy="18"
                  r="15.5"
                  fill="none"
                  stroke="#E9D5FF"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  strokeDasharray={`${(runeProgress * 97.39).toFixed(2)} 97.39`}
                />
              </svg>
            )}
            <span style={{ fontSize: `${Math.max(9, Math.round(runeRect.width * 0.19))}px`, lineHeight: 1.05 }}>
              机关
            </span>
            <span className="font-mono text-[9px] leading-none text-purple-200/85 mt-0.5">F</span>
          </button>
        )}

        {/* Quick Supply Ammo (O) */}
        {renderTapPlate({
          id: 'btn-supply',
          label: '补给',
          active: false,
          tone: 'amber',
          clip: CHAMFER_PLATE_CLIP,
          keyHint: 'O',
          onTap: () => {
            inputAdapter.triggerTouchAction('buy-ammo');
            triggerTapFlash('btn-supply');
          },
        })}

        {/* Remote HP Recovery (H) */}
        {renderTapPlate({
          id: 'btn-remote',
          label: '远程',
          active: false,
          tone: 'emerald',
          clip: CHAMFER_PLATE_CLIP,
          keyHint: 'H',
          onTap: () => {
            inputAdapter.triggerTouchAction('buy-hp');
            triggerTapFlash('btn-remote');
          },
        })}

        {/* Camera Mode Cycle */}
        {renderTapPlate({
          id: 'btn-camera',
          label: '视角',
          active: false,
          tone: 'cyan',
          clip: CHAMFER_PLATE_CLIP,
          onTap: () => {
            inputAdapter.cycleCameraMode();
            triggerTapFlash('btn-camera');
          },
        })}
      </div>
    </div>
  );
}
