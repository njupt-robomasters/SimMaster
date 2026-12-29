import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ALL_MOBILE_CONTROL_IDS,
  AIM_SENSITIVITY_MAX,
  AIM_SENSITIVITY_MIN,
  MOBILE_WIDGET_SPECS,
  WIDGET_OPACITY_MAX,
  WIDGET_OPACITY_MIN,
  WIDGET_SCALE_MAX,
  WIDGET_SCALE_MIN,
  clampDragPctToViewport,
  mobileTouchLayoutStore,
  resolveWidgetViewportRect,
  useMobileTouchLayout,
  type MobileTouchControlId,
  type MobileTouchLayoutStore,
  type MobileTouchWidgetLayout,
  type ResolvedWidgetRect,
} from './MobileTouchLayoutConfig';
import type { TouchLayoutStore } from './TouchLayoutStore';

export interface TouchLayoutEditorProps {
  open: boolean;
  onClose: () => void;
  /** Legacy layout store prop preserved for backward compatibility */
  store?: TouchLayoutStore;
  /** Primary mobile layout, preset, and sensitivity store */
  layoutStore?: MobileTouchLayoutStore;
  /** Optional viewport dimensions override for deterministic layout & testing */
  viewportSize?: { width: number; height: number };
}

interface DragState {
  id: MobileTouchControlId;
  pointerId: number;
  offsetX: number;
  offsetY: number;
  scale: number;
}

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

function useEditorViewport(override?: { width: number; height: number }): {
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

function getWidgetClipPath(id: MobileTouchControlId): string | undefined {
  const shape = MOBILE_WIDGET_SPECS[id].shape;
  if (shape === 'stick') return undefined;
  if (shape === 'pad' || shape === 'utility' || shape === 'stance') {
    return CHAMFER_PLATE_CLIP;
  }
  return OCTAGON_CLIP;
}

export function TouchLayoutEditor({
  open,
  onClose,
  store: _legacyStore,
  layoutStore = mobileTouchLayoutStore,
  viewportSize,
}: TouchLayoutEditorProps) {
  const {
    activePreset,
    presets,
    aimSensitivity,
    snapToGrid,
    selectPreset,
    updateWidget,
    setAimSensitivity,
    setSnapToGrid,
    resetActivePresetToDefault,
  } = useMobileTouchLayout(layoutStore);

  const viewport = useEditorViewport(viewportSize);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);

  const [selectedId, setSelectedId] = useState<MobileTouchControlId>('btn-fire');
  const [dockBottom, setDockBottom] = useState(false);

  useEffect(() => {
    if (!open) {
      dragRef.current = null;
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const resolvedRects = useMemo(() => {
    const map = {} as Record<MobileTouchControlId, ResolvedWidgetRect>;
    for (const id of ALL_MOBILE_CONTROL_IDS) {
      map[id] = resolveWidgetViewportRect(
        activePreset.widgets[id],
        viewport.width,
        viewport.height,
      );
    }
    return map;
  }, [activePreset.widgets, viewport.width, viewport.height]);

  if (!open) return null;

  const selectedWidget: MobileTouchWidgetLayout = activePreset.widgets[selectedId];

  const readStageBox = () => {
    const stage = stageRef.current;
    const rect = stage?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : viewport.width;
    const height = rect && rect.height > 0 ? rect.height : viewport.height;
    const left = rect && rect.width > 0 ? rect.left : 0;
    const top = rect && rect.height > 0 ? rect.top : 0;
    return { width, height, left, top };
  };

  const handleWidgetPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    widget: MobileTouchWidgetLayout,
  ) => {
    e.stopPropagation();
    e.preventDefault();
    if (dragRef.current !== null && dragRef.current.pointerId !== e.pointerId) {
      return;
    }
    setSelectedId(widget.id);

    const { left, top } = readStageBox();
    const resolved = resolvedRects[widget.id];
    const centerX = left + resolved.cx;
    const centerY = top + resolved.cy;

    dragRef.current = {
      id: widget.id,
      pointerId: e.pointerId,
      offsetX: e.clientX - centerX,
      offsetY: e.clientY - centerY,
      scale: widget.scale,
    };

    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Capture unavailable for synthetic events
    }
  };

  const handleWidgetPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    e.preventDefault();

    const { width, height, left, top } = readStageBox();
    if (width <= 0 || height <= 0) return;

    const rawX = (e.clientX - drag.offsetX - left) / width;
    const rawY = (e.clientY - drag.offsetY - top) / height;
    const clamped = clampDragPctToViewport(
      drag.id,
      rawX,
      rawY,
      drag.scale,
      width,
      height,
      snapToGrid,
    );
    updateWidget(drag.id, clamped);
  };

  const handleWidgetPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture?.(e.pointerId);
      }
    } catch {
      // Ignore
    }
    dragRef.current = null;
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-[#050A12]/80 backdrop-blur-sm select-none overflow-hidden text-slate-100"
      style={SAFE_AREA_STYLE}
      data-testid="touch-layout-editor"
      data-active-preset={activePreset.id}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Interactive Drag Canvas */}
      <div
        ref={stageRef}
        className={`relative w-full h-full ${snapToGrid ? 'sm-tactical-grid' : ''}`}
      >
        {/* Reference Safe-Zone Guides (Top Scoreboard / Bottom-Left Status / Center Aim) */}
        <div className="absolute inset-0 pointer-events-none">
          <div className="absolute left-1/2 top-0 bottom-0 w-px bg-cyan-400/15" />
          <div className="absolute top-1/2 left-0 right-0 h-px bg-cyan-400/15" />

          {/* Top Scoreboard Clear-Zone Outline */}
          <div
            className="absolute top-1 left-1/2 -translate-x-1/2 w-[44%] h-[14%] rounded-b border border-dashed border-cyan-300/20 bg-cyan-950/15 flex items-center justify-center"
            aria-hidden="true"
          >
            <span className="text-[10px] tracking-widest text-cyan-200/40">计分板区</span>
          </div>

          {/* Bottom-Left HP Bar Clear-Zone Outline */}
          <div
            className="absolute left-2 bottom-9 w-[27%] h-[22%] rounded border border-dashed border-cyan-300/20 bg-cyan-950/15 flex items-center justify-center"
            aria-hidden="true"
          >
            <span className="text-[10px] tracking-widest text-cyan-200/40">血条区</span>
          </div>
        </div>

        {/* Draggable Tactical Controls */}
        {ALL_MOBILE_CONTROL_IDS.map((id) => {
          const widget = activePreset.widgets[id];
          const spec = MOBILE_WIDGET_SPECS[id];
          const rect = resolvedRects[id];
          const isSelected = id === selectedId;
          const clipPath = getWidgetClipPath(id);
          const isStick = spec.shape === 'stick';
          const isFire = spec.shape === 'primary';

          return (
            <div
              key={id}
              role="button"
              tabIndex={0}
              data-editor-widget-id={id}
              data-selected={isSelected ? 'true' : 'false'}
              data-visible={widget.visible ? 'true' : 'false'}
              data-rect-left={Math.round(rect.left)}
              data-rect-top={Math.round(rect.top)}
              data-rect-right={Math.round(rect.right)}
              data-rect-bottom={Math.round(rect.bottom)}
              onClick={() => setSelectedId(id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setSelectedId(id);
                }
              }}
              onPointerDown={(e) => handleWidgetPointerDown(e, widget)}
              onPointerMove={handleWidgetPointerMove}
              onPointerUp={handleWidgetPointerUp}
              onPointerCancel={handleWidgetPointerUp}
              onLostPointerCapture={handleWidgetPointerUp}
              style={{
                left: `${rect.left.toFixed(1)}px`,
                top: `${rect.top.toFixed(1)}px`,
                width: `${rect.width}px`,
                height: `${rect.height}px`,
                opacity: widget.visible ? widget.opacity : 0.28,
                ...(clipPath ? { clipPath } : {}),
              }}
              className={[
                'absolute cursor-grab active:cursor-grabbing touch-none',
                'flex flex-col items-center justify-center text-center font-semibold transition-shadow',
                isStick ? 'rounded-full' : '',
                isSelected
                  ? 'bg-[#0C3550]/82 border-2 border-[#67E8F9] shadow-[0_0_22px_rgba(56,189,248,0.6)] text-white z-20'
                  : !widget.visible
                    ? 'bg-[#0B121E]/60 border border-dashed border-slate-400/55 text-slate-400 z-10'
                    : isFire
                      ? 'bg-[#291319]/80 border border-[#E63946]/70 text-[#FFE5E7] z-10'
                      : 'bg-[#0C1726]/76 border border-[#2F5577]/75 text-slate-100 z-10',
              ].join(' ')}
            >
              {spec.shape === 'stance' ? (
                <div className="flex items-center justify-around w-full px-2 text-[10px] pointer-events-none">
                  <span>高</span>
                  <span className="text-cyan-300">中</span>
                  <span>低</span>
                </div>
              ) : (
                <>
                  <span className="text-[11px] leading-tight pointer-events-none px-1">
                    {widget.label}
                  </span>
                  {spec.keyHint && (
                    <span className="font-mono text-[9px] text-cyan-200/80 pointer-events-none">
                      {spec.keyHint}
                    </span>
                  )}
                </>
              )}
              {!widget.visible && (
                <span className="text-[9px] text-amber-300 pointer-events-none mt-0.5">
                  已隐藏
                </span>
              )}
            </div>
          );
        })}

        {/* Compact Floating Inspector & Preset Bar */}
        <div
          className={[
            'absolute left-1/2 -translate-x-1/2 z-30 max-w-[calc(100%-16px)] w-[700px]',
            'bg-[#0A1320]/90 backdrop-blur-md border border-[#2F5577]/75 shadow-[0_12px_32px_rgba(0,0,0,0.65)]',
            'px-3 py-2 space-y-2 transition-all',
            dockBottom ? 'bottom-2' : 'top-2',
          ].join(' ')}
          style={{ clipPath: CHAMFER_PLATE_CLIP }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {/* Row 1: Presets & Global Actions */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-bold tracking-wider text-cyan-300 mr-1">
              按键布局
            </span>

            {/* One-Click Preset Pills */}
            <div className="flex items-center gap-1" role="group" aria-label="预设方案">
              {presets.map((preset) => {
                const active = preset.id === activePreset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-preset-id={preset.id}
                    aria-pressed={active}
                    onClick={() => selectPreset(preset.id)}
                    className={[
                      'px-2.5 py-1 text-[11px] font-medium border transition-colors',
                      active
                        ? 'bg-cyan-500/28 border-cyan-300 text-cyan-100 shadow-[0_0_10px_rgba(56,189,248,0.28)]'
                        : 'bg-[#101C2E]/85 border-[#2B4763]/70 text-slate-300 hover:border-cyan-400/50 hover:text-white',
                    ].join(' ')}
                  >
                    {preset.name}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5 ml-auto">
              {/* Snap to Grid Toggle */}
              <button
                type="button"
                data-action="toggle-snap"
                aria-pressed={snapToGrid}
                onClick={() => setSnapToGrid(!snapToGrid)}
                className={[
                  'px-2 py-1 text-[11px] font-medium border transition-colors',
                  snapToGrid
                    ? 'bg-cyan-500/20 border-cyan-400/70 text-cyan-200'
                    : 'bg-[#101C2E]/85 border-[#2B4763]/70 text-slate-400 hover:text-slate-200',
                ].join(' ')}
              >
                网格吸附
              </button>

              {/* Dock Top / Bottom Switch */}
              <button
                type="button"
                data-action="toggle-dock"
                onClick={() => setDockBottom((v) => !v)}
                className="px-2 py-1 text-[11px] font-medium bg-[#101C2E]/85 border border-[#2B4763]/70 text-slate-300 hover:text-white"
              >
                {dockBottom ? '移至顶部' : '移至底部'}
              </button>

              {/* Reset Default */}
              <button
                type="button"
                data-action="reset-default"
                onClick={resetActivePresetToDefault}
                className="px-2.5 py-1 text-[11px] font-medium bg-amber-500/18 hover:bg-amber-500/30 border border-amber-400/55 text-amber-200"
              >
                恢复默认
              </button>

              {/* Save & Close */}
              <button
                type="button"
                data-action="done"
                onClick={onClose}
                className="px-3 py-1 text-[11px] font-semibold bg-cyan-400 hover:bg-cyan-300 text-[#05101B]"
              >
                完成
              </button>
            </div>
          </div>

          {/* Row 2: Selected Control Tuning + Aim Sensitivity */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1.5 border-t border-[#26415C]/65 text-[11px]">
            <div className="flex items-center gap-1.5 min-w-[92px]">
              <span className="text-slate-400">当前</span>
              <span className="font-semibold text-cyan-200" data-selected-label>
                {selectedWidget.label}
              </span>
            </div>

            {/* Scale Slider (0.7x - 1.5x) */}
            <label className="flex items-center gap-1.5 flex-1 min-w-[132px]">
              <span className="text-slate-300 shrink-0">大小</span>
              <input
                type="range"
                min={WIDGET_SCALE_MIN}
                max={WIDGET_SCALE_MAX}
                step={0.05}
                value={selectedWidget.scale}
                onChange={(e) =>
                  updateWidget(selectedWidget.id, { scale: Number(e.target.value) })
                }
                aria-label="按键大小"
                className="min-w-0 flex-1 accent-cyan-400"
              />
              <span className="w-9 shrink-0 text-right font-mono text-cyan-100">
                {selectedWidget.scale.toFixed(2)}×
              </span>
            </label>

            {/* Opacity Slider (20% - 100%) */}
            <label className="flex items-center gap-1.5 flex-1 min-w-[132px]">
              <span className="text-slate-300 shrink-0">透明度</span>
              <input
                type="range"
                min={WIDGET_OPACITY_MIN}
                max={WIDGET_OPACITY_MAX}
                step={0.05}
                value={selectedWidget.opacity}
                onChange={(e) =>
                  updateWidget(selectedWidget.id, { opacity: Number(e.target.value) })
                }
                aria-label="按键透明度"
                className="min-w-0 flex-1 accent-cyan-400"
              />
              <span className="w-9 shrink-0 text-right font-mono text-cyan-100">
                {Math.round(selectedWidget.opacity * 100)}%
              </span>
            </label>

            {/* Aim Sensitivity Slider */}
            <label className="flex items-center gap-1.5 flex-1 min-w-[132px]">
              <span className="text-slate-300 shrink-0">灵敏度</span>
              <input
                type="range"
                min={AIM_SENSITIVITY_MIN}
                max={AIM_SENSITIVITY_MAX}
                step={0.05}
                value={aimSensitivity}
                onChange={(e) => setAimSensitivity(Number(e.target.value))}
                aria-label="瞄准灵敏度"
                className="min-w-0 flex-1 accent-cyan-400"
              />
              <span className="w-9 shrink-0 text-right font-mono text-cyan-100">
                {aimSensitivity.toFixed(2)}×
              </span>
            </label>

            {/* Show / Hide Single Button */}
            <button
              type="button"
              data-action="toggle-visible"
              aria-pressed={selectedWidget.visible}
              onClick={() =>
                updateWidget(selectedWidget.id, { visible: !selectedWidget.visible })
              }
              className={[
                'px-2.5 py-1 text-[11px] font-medium border transition-colors shrink-0',
                selectedWidget.visible
                  ? 'bg-emerald-500/20 border-emerald-400/55 text-emerald-200'
                  : 'bg-[#141E2E] border-slate-500/50 text-slate-300',
              ].join(' ')}
            >
              {selectedWidget.visible ? '显示' : '隐藏'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
