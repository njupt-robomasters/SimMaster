import React, { useEffect, useRef, useState } from 'react';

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
  className?: string;
  labelClassName?: string;
  /** Optional fixed width class for the numeric input + unit box (defaults to uniform `w-[96px]`). */
  valueBoxClassName?: string;
  /** Optional custom formatter shown in the input box when not actively editing (e.g. `10m - 小装甲板`). */
  formatDisplayValue?: (value: number) => string;
  id?: string;
}

const clampVal = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function inferPrecision(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 2;
  const s = step.toString();
  const dot = s.indexOf('.');
  return dot >= 0 ? Math.min(4, s.length - dot - 1) : 0;
}

/**
 * Single-row tactical numeric slider with uniform cyan accent (`#00D4FF`)
 * and fixed-width right-aligned manual numeric input (Enter/blur clamps & commits,
 * Escape cancels, key propagation stopped so game hotkeys never fire while typing).
 */
export function TacticalNumberSlider({
  label, value, min, max, step = 0.1, unit, precision, disabled = false,
  onChange, className = '', labelClassName = '', valueBoxClassName = 'w-[96px]', formatDisplayValue, id,
}: TacticalNumberSliderProps) {
  const digits = precision ?? inferPrecision(step);
  const safeVal = clampVal(Number.isFinite(value) ? value : min, min, max);
  const formatted = safeVal.toFixed(digits);
  const displayValue = formatDisplayValue ? formatDisplayValue(safeVal) : formatted;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(formatted);
  const skipBlurCommitRef = useRef(false);

  useEffect(() => { if (!editing) setDraft(formatted); }, [formatted, editing]);

  const pct = Math.max(0, Math.min(100, ((safeVal - min) / Math.max(1e-9, max - min)) * 100));

  const commitDraft = () => {
    const parsed = Number.parseFloat(draft.trim());
    setEditing(false);
    if (!Number.isFinite(parsed)) { setDraft(formatted); return; }
    const rounded = Number(clampVal(parsed, min, max).toFixed(digits));
    setDraft(rounded.toFixed(digits));
    if (Math.abs(rounded - safeVal) > 1e-9 || rounded !== value) onChange(rounded);
  };

  const cancelDraft = (el?: HTMLInputElement) => {
    skipBlurCommitRef.current = true;
    setEditing(false);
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
        onChange={(e) => {
          const next = clampVal(Number(e.target.value), min, max);
          if (Number.isFinite(next)) onChange(next);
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
          aria-label={`${label} 数值`}
          onFocus={(e) => { skipBlurCommitRef.current = false; setEditing(true); setDraft(formatted); e.currentTarget.select(); }}
          onChange={(e) => { setEditing(true); setDraft(e.target.value); }}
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
