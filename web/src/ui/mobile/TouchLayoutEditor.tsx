import React, { useEffect, useRef, useState } from 'react';
import type { TouchControlId, TouchWidgetLayout } from '@/contracts';
import {
  ALL_TOUCH_CONTROL_IDS,
  TOUCH_WIDGET_BASE_SIZES,
  touchLayoutStore,
  useTouchLayout,
  type TouchLayoutStore,
} from './TouchLayoutStore';

export interface TouchLayoutEditorProps {
  open: boolean;
  onClose: () => void;
  store?: TouchLayoutStore;
}

interface DragState {
  id: TouchControlId;
  pointerId: number;
  offsetX: number;
  offsetY: number;
}

const SAFE_AREA_STYLE: React.CSSProperties = {
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingRight: 'env(safe-area-inset-right, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
  paddingLeft: 'env(safe-area-inset-left, 0px)',
};

function snapPct(value: number, enabled: boolean): number {
  if (!enabled) return value;
  return Math.round(value / 0.02) * 0.02;
}

export function TouchLayoutEditor({
  open,
  onClose,
  store = touchLayoutStore,
}: TouchLayoutEditorProps) {
  const {
    activePreset,
    presets,
    selectPreset,
    updateWidget,
    createPreset,
    deletePreset,
    resetActivePresetToDefault,
    isBuiltinPreset,
  } = useTouchLayout(store);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);

  const [selectedId, setSelectedId] = useState<TouchControlId>('move-stick');
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [creatingPreset, setCreatingPreset] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const selectedWidget: TouchWidgetLayout = activePreset.widgets[selectedId];

  const handleWidgetPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    widget: TouchWidgetLayout,
  ) => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedId(widget.id);

    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const centerX = rect.left + widget.xPct * rect.width;
    const centerY = rect.top + widget.yPct * rect.height;

    dragRef.current = {
      id: widget.id,
      pointerId: e.pointerId,
      offsetX: e.clientX - centerX,
      offsetY: e.clientY - centerY,
    };
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore for synthetic events
    }
  };

  const handleWidgetPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const stage = stageRef.current;
    if (!stage) return;
    e.stopPropagation();
    e.preventDefault();

    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const rawX = (e.clientX - drag.offsetX - rect.left) / rect.width;
    const rawY = (e.clientY - drag.offsetY - rect.top) / rect.height;
    updateWidget(drag.id, {
      xPct: snapPct(rawX, snapToGrid),
      yPct: snapPct(rawY, snapToGrid),
    });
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

  const handleCreatePreset = () => {
    const trimmed = newPresetName.trim();
    if (!trimmed) return;
    createPreset(trimmed, true);
    setNewPresetName('');
    setCreatingPreset(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm select-none overflow-hidden"
      style={SAFE_AREA_STYLE}
      data-testid="touch-layout-editor"
    >
      {/* Drag Canvas Stage */}
      <div
        ref={stageRef}
        className="relative w-full h-full sm-tactical-grid"
      >
        {/* Center & thirds alignment guides */}
        <div className="absolute inset-0 pointer-events-none">
          <div className="absolute left-1/2 top-0 bottom-0 w-px bg-sky-400/20" />
          <div className="absolute top-1/2 left-0 right-0 h-px bg-sky-400/20" />
          <div className="absolute left-1/3 top-0 bottom-0 w-px bg-slate-400/10" />
          <div className="absolute left-2/3 top-0 bottom-0 w-px bg-slate-400/10" />
        </div>

        {/* Draggable Virtual Widgets */}
        {ALL_TOUCH_CONTROL_IDS.map((id) => {
          const widget = activePreset.widgets[id];
          const base = TOUCH_WIDGET_BASE_SIZES[id];
          const width = Math.round(base.width * widget.scale);
          const height = Math.round(base.height * widget.scale);
          const isSelected = id === selectedId;
          const roundedClass = base.shape === 'pad' ? 'rounded-2xl' : 'rounded-full';

          return (
            <div
              key={id}
              role="button"
              tabIndex={0}
              data-editor-widget-id={id}
              onClick={() => setSelectedId(id)}
              onPointerDown={(e) => handleWidgetPointerDown(e, widget)}
              onPointerMove={handleWidgetPointerMove}
              onPointerUp={handleWidgetPointerUp}
              onPointerCancel={handleWidgetPointerUp}
              style={{
                left: `${(widget.xPct * 100).toFixed(2)}%`,
                top: `${(widget.yPct * 100).toFixed(2)}%`,
                width: `${width}px`,
                height: `${height}px`,
                opacity: widget.visible ? widget.opacity : 0.28,
                transform: 'translate(-50%, -50%)',
              }}
              className={[
                'absolute cursor-grab active:cursor-grabbing touch-none flex flex-col items-center justify-center',
                'transition-shadow text-center font-medium',
                roundedClass,
                isSelected
                  ? 'bg-sky-500/35 border-2 border-sky-300 shadow-[0_0_20px_rgba(56,189,248,0.5)] text-white z-20'
                  : widget.visible
                    ? 'bg-slate-800/70 border border-slate-300/45 text-slate-100 z-10'
                    : 'bg-slate-900/50 border border-dashed border-slate-400/55 text-slate-400 z-10',
              ].join(' ')}
            >
              <span className="text-[11px] leading-tight pointer-events-none px-1">
                {widget.label}
              </span>
              {!widget.visible && (
                <span className="text-[9px] text-amber-300 pointer-events-none mt-0.5">
                  已隐藏
                </span>
              )}
            </div>
          );
        })}

        {/* Floating Top Inspector & Preset Bar */}
        <div
          className="absolute top-3 left-1/2 -translate-x-1/2 z-30 max-w-[96vw] w-[760px] sm-glass rounded-xl px-4 py-3 shadow-2xl border border-slate-400/25 text-slate-100 space-y-2.5"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {/* Row 1: Preset selector & global actions */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold tracking-wider text-sky-300 mr-1">
              触控布局编辑器
            </span>

            <select
              value={activePreset.id}
              onChange={(e) => selectPreset(e.target.value)}
              aria-label="选择布局方案"
              className="bg-slate-900/90 border border-slate-500/40 rounded px-2 py-1 text-xs text-slate-100 outline-none focus:border-sky-400"
            >
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>

            {creatingPreset ? (
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={newPresetName}
                  onChange={(e) => setNewPresetName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCreatePreset();
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setCreatingPreset(false);
                    }
                  }}
                  placeholder="方案名称"
                  className="bg-slate-900/90 border border-sky-400/60 rounded px-2 py-1 text-xs w-28 outline-none"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={handleCreatePreset}
                  className="rounded px-2 py-1 text-xs bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => setCreatingPreset(false)}
                  className="rounded px-2 py-1 text-xs bg-slate-800 hover:bg-slate-700 text-slate-300"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setCreatingPreset(true)}
                className="rounded px-2.5 py-1 text-xs bg-slate-800 hover:bg-slate-700 border border-slate-500/40 text-slate-100"
              >
                另存新方案
              </button>
            )}

            {!isBuiltinPreset(activePreset.id) && (
              <button
                type="button"
                onClick={() => deletePreset(activePreset.id)}
                className="rounded px-2 py-1 text-xs bg-red-950/70 hover:bg-red-900/80 border border-red-400/40 text-red-200"
              >
                删除方案
              </button>
            )}

            <label className="flex items-center gap-1 text-xs text-slate-300 ml-auto cursor-pointer">
              <input
                type="checkbox"
                checked={snapToGrid}
                onChange={(e) => setSnapToGrid(e.target.checked)}
                className="accent-sky-400"
              />
              网格吸附
            </label>

            <button
              type="button"
              onClick={resetActivePresetToDefault}
              className="rounded px-2.5 py-1 text-xs bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/45 text-amber-200"
            >
              恢复默认
            </button>

            <button
              type="button"
              onClick={onClose}
              className="rounded px-3 py-1 text-xs bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold"
            >
              完成
            </button>
          </div>

          {/* Row 2: Selected widget inspector */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-2 border-t border-slate-500/25 text-xs">
            <div className="flex items-center gap-2 min-w-[140px]">
              <span className="text-slate-400">当前组件</span>
              <span className="font-semibold text-sky-200">{selectedWidget.label}</span>
              <span className="font-mono text-[10px] text-slate-400">
                ({Math.round(selectedWidget.xPct * 100)}%, {Math.round(selectedWidget.yPct * 100)}%)
              </span>
            </div>

            <label className="flex items-center gap-2 flex-1 min-w-[170px]">
              <span className="text-slate-300 shrink-0">缩放</span>
              <input
                type="range"
                min={0.5}
                max={2.0}
                step={0.05}
                value={selectedWidget.scale}
                onChange={(e) =>
                  updateWidget(selectedWidget.id, { scale: Number(e.target.value) })
                }
                aria-label="缩放比例"
                className="flex-1 accent-sky-400"
              />
              <span className="font-mono w-10 text-right">{selectedWidget.scale.toFixed(2)}×</span>
            </label>

            <label className="flex items-center gap-2 flex-1 min-w-[170px]">
              <span className="text-slate-300 shrink-0">透明度</span>
              <input
                type="range"
                min={0.15}
                max={1.0}
                step={0.01}
                value={selectedWidget.opacity}
                onChange={(e) =>
                  updateWidget(selectedWidget.id, { opacity: Number(e.target.value) })
                }
                aria-label="透明度"
                className="flex-1 accent-sky-400"
              />
              <span className="font-mono w-10 text-right">
                {Math.round(selectedWidget.opacity * 100)}%
              </span>
            </label>

            <button
              type="button"
              onClick={() =>
                updateWidget(selectedWidget.id, { visible: !selectedWidget.visible })
              }
              className={[
                'rounded px-2.5 py-1 text-xs border font-medium',
                selectedWidget.visible
                  ? 'bg-emerald-500/20 border-emerald-400/45 text-emerald-200'
                  : 'bg-slate-800 border-slate-500/40 text-slate-300',
              ].join(' ')}
            >
              {selectedWidget.visible ? '显示中' : '已隐藏'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
