import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';

export interface TacticalNumberSliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  precision?: number;
  disabled?: boolean;
  onChange: (next: number) => void;
  /** Optional transient live-preview hook fired while dragging/keyboard-stepping/editing (null on release/blur/unmount). */
  onPreviewChange?: (previewValue: number | null) => void;
  className?: string;
  labelClassName?: string;
  /** Optional fixed width class for the numeric input + unit box (defaults to uniform `w-[96px]`). */
  valueBoxClassName?: string;
  /** Optional custom formatter shown in the input box when not actively editing (e.g. `10m - 小装甲板`). */
  formatDisplayValue?: (value: number) => string;
  id?: string;
}

const SLIDER_PREVIEW_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

const clampVal = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function inferPrecision(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 2;
  const s = step.toString();
  const dot = s.indexOf('.');
  return dot >= 0 ? Math.min(4, s.length - dot - 1) : 0;
}

function parseDraftNumber(raw: string): number | null {
  const cleaned = raw.trim().replace(',', '.');
  if (!cleaned) return null;
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Single-row tactical numeric slider with uniform cyan accent (`#00D4FF`)
 * and fixed-width right-aligned manual numeric input (Enter/blur clamps & commits,
 * Escape cancels, key propagation stopped so game hotkeys never fire while typing).
 */
export function TacticalNumberSlider({
  label, value, min, max, step = 0.1, unit, precision, disabled = false,
  onChange, onPreviewChange, className = '', labelClassName = '', valueBoxClassName = 'w-[96px]', formatDisplayValue, id,
}: TacticalNumberSliderProps) {
  const { t } = useI18n();
  const digits = precision ?? inferPrecision(step);
  const safeVal = clampVal(Number.isFinite(value) ? value : min, min, max);
  const formatted = safeVal.toFixed(digits);
  const displayValue = formatDisplayValue ? formatDisplayValue(safeVal) : formatted;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(formatted);
  const skipBlurCommitRef = useRef(false);

  const onPreviewChangeRef = useRef(onPreviewChange);
  onPreviewChangeRef.current = onPreviewChange;
  const pointerDraggingRef = useRef(false);
  const keyAdjustingRef = useRef(false);
  const textEditingRef = useRef(false);
  const previewActiveRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const emitPreview = useCallback((next: number | null) => {
    const cb = onPreviewChangeRef.current;
    if (!cb) {
      previewActiveRef.current = false;
      return;
    }
    if (next === null) {
      if (!previewActiveRef.current) return;
      previewActiveRef.current = false;
      cb(null);
      return;
    }
    previewActiveRef.current = true;
    cb(next);
  }, []);

  const stopDragListeners = useCallback(() => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);

  const endAllPreview = useCallback(() => {
    pointerDraggingRef.current = false;
    keyAdjustingRef.current = false;
    textEditingRef.current = false;
    stopDragListeners();
    emitPreview(null);
  }, [emitPreview, stopDragListeners]);

  useEffect(() => { if (!editing) setDraft(formatted); }, [formatted, editing]);

  useEffect(() => {
    if (disabled && previewActiveRef.current) {
      endAllPreview();
    }
  }, [disabled, endAllPreview]);

  useEffect(() => () => {
    endAllPreview();
  }, [endAllPreview]);

  const startPointerDrag = (currentValue: number) => {
    if (disabled || !onPreviewChangeRef.current) return;
    pointerDraggingRef.current = true;
    emitPreview(currentValue);
    if (typeof window === 'undefined' || dragCleanupRef.current) return;
    const onPointerEnd = () => {
      if (!pointerDraggingRef.current) return;
      pointerDraggingRef.current = false;
      stopDragListeners();
      if (!keyAdjustingRef.current && !textEditingRef.current) {
        emitPreview(null);
      }
    };
    const onWindowBlur = () => {
      endAllPreview();
    };
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    window.addEventListener('mouseup', onPointerEnd, true);
    window.addEventListener('blur', onWindowBlur);
    dragCleanupRef.current = () => {
      window.removeEventListener('pointerup', onPointerEnd, true);
      window.removeEventListener('pointercancel', onPointerEnd, true);
      window.removeEventListener('mouseup', onPointerEnd, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  };

  const pct = Math.max(0, Math.min(100, ((safeVal - min) / Math.max(1e-9, max - min)) * 100));

  const commitDraft = () => {
    const parsed = parseDraftNumber(draft);
    setEditing(false);
    textEditingRef.current = false;
    if (!pointerDraggingRef.current && !keyAdjustingRef.current) {
      emitPreview(null);
    }
    if (parsed === null) { setDraft(formatted); return; }
    const rounded = Number(clampVal(parsed, min, max).toFixed(digits));
    setDraft(rounded.toFixed(digits));
    if (Math.abs(rounded - safeVal) > 1e-9 || rounded !== value) onChange(rounded);
  };

  const cancelDraft = (el?: HTMLInputElement) => {
    skipBlurCommitRef.current = true;
    setEditing(false);
    textEditingRef.current = false;
    if (!pointerDraggingRef.current && !keyAdjustingRef.current) {
      emitPreview(null);
    }
    setDraft(formatted);
    el?.blur();
  };

  return (
    <div
      className={`flex items-center flex-nowrap gap-2 min-h-[26px] ${disabled ? 'opacity-45 pointer-events-none' : ''} ${className}`}
      data-tactical-number-slider
    >
      <span className={`shrink-0 w-[108px] text-[11.5px] text-[#C5D8EC] whitespace-nowrap truncate ${labelClassName}`} title={label}>
        {label}
      </span>

      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={safeVal}
        disabled={disabled}
        aria-label={label}
        onPointerDown={() => startPointerDrag(safeVal)}
        onMouseDown={() => startPointerDrag(safeVal)}
        onKeyDown={(e) => {
          if (!disabled && onPreviewChangeRef.current && SLIDER_PREVIEW_KEYS.has(e.key)) {
            keyAdjustingRef.current = true;
            emitPreview(safeVal);
          }
        }}
        onKeyUp={(e) => {
          if (keyAdjustingRef.current && SLIDER_PREVIEW_KEYS.has(e.key)) {
            keyAdjustingRef.current = false;
            if (!pointerDraggingRef.current && !textEditingRef.current) {
              emitPreview(null);
            }
          }
        }}
        onBlur={() => {
          if (keyAdjustingRef.current) {
            keyAdjustingRef.current = false;
            if (!pointerDraggingRef.current && !textEditingRef.current) {
              emitPreview(null);
            }
          }
        }}
        onChange={(e) => {
          const next = clampVal(Number(e.target.value), min, max);
          if (Number.isFinite(next)) {
            if (pointerDraggingRef.current || keyAdjustingRef.current) {
              emitPreview(next);
            }
            onChange(next);
          }
        }}
        className="sm-range-slider flex-1 min-w-[72px] cursor-pointer accent-[#00D4FF] focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00D4FF]"
        style={{ background: `linear-gradient(to right, #00D4FF 0%, #00D4FF ${pct}%, #253447 ${pct}%, #253447 100%)` }}
      />

      <div className={`shrink-0 inline-flex items-center justify-end gap-1 h-[24px] px-2 rounded-[3px] bg-[#08121E] border border-[#2A4462] focus-within:border-[#00D4FF] transition-colors ${valueBoxClassName}`}>
        <input
          type="text"
          inputMode="decimal"
          value={editing ? draft : displayValue}
          disabled={disabled}
          aria-label={t('web.common.numericValueAria', label)}
          onFocus={(e) => {
            skipBlurCommitRef.current = false;
            setEditing(true);
            textEditingRef.current = true;
            setDraft(formatted);
            emitPreview(safeVal);
            e.currentTarget.select();
          }}
          onChange={(e) => {
            const raw = e.target.value;
            setEditing(true);
            textEditingRef.current = true;
            setDraft(raw);
            const parsed = parseDraftNumber(raw);
            if (parsed !== null) {
              emitPreview(clampVal(parsed, min, max));
            }
          }}
          onBlur={() => {
            if (skipBlurCommitRef.current) { skipBlurCommitRef.current = false; return; }
            commitDraft();
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') { e.preventDefault(); skipBlurCommitRef.current = true; commitDraft(); e.currentTarget.blur(); }
            else if (e.key === 'Escape') { e.preventDefault(); cancelDraft(e.currentTarget); }
          }}
          onKeyUp={(e) => e.stopPropagation()}
          className="flex-1 min-w-0 bg-transparent text-right font-mono text-[11px] text-[#E6F8FF] sm-tabular focus:outline-none"
        />
        {unit && !formatDisplayValue && <span className="shrink-0 w-[30px] text-left font-mono text-[10px] text-[#5CE1FF] whitespace-nowrap select-none">{unit}</span>}
      </div>
    </div>
  );
}
