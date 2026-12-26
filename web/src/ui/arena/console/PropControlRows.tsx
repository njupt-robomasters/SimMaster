import React from 'react';
import { SM_THEME } from '../arenaTheme';
import type { PropTeamSide, PropsConsoleState } from './propsConsoleState';

export function PropRangeNumberRow({
  label,
  min,
  max,
  step,
  value,
  onChange,
  onCommit,
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-9, max - min)) * 100));
  return (
    <div className="grid grid-cols-[62px_1fr_64px] items-center gap-1.5">
      <span className="text-[11px] text-[#B4C6DA]">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={(e) => onCommit?.(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => onCommit?.(Number((e.target as HTMLInputElement).value))}
        onBlur={(e) => onCommit?.(Number(e.target.value))}
        className="sm-range-slider w-full cursor-pointer accent-[#00B4D8]"
        style={{
          background: `linear-gradient(to right, #00B4D8 0%, #00B4D8 ${pct}%, #253447 ${pct}%, #253447 100%)`,
        }}
      />
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => {
          const clamped = Math.max(min, Math.min(max, Number(e.target.value) || 0));
          onChange(clamped);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            const clamped = Math.max(min, Math.min(max, Number((e.target as HTMLInputElement).value) || 0));
            onCommit?.(clamped);
          }
        }}
        onBlur={(e) => {
          const clamped = Math.max(min, Math.min(max, Number(e.target.value) || 0));
          onCommit?.(clamped);
        }}
        className="h-[22px] px-1.5 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-right font-mono text-[11px] text-[#F1F6FC] [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
      />
    </div>
  );
}

export function PropRangeValueRow({
  label,
  min,
  max,
  step,
  value,
  display,
  onChange,
  valueWidthClass = 'grid-cols-[62px_1fr_50px]',
  accentClass = 'accent-[#00B4D8]',
  trackColor,
  valueTextClass = 'text-[11px] text-[#7CE6FC]',
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  display: string;
  onChange: (value: number) => void;
  valueWidthClass?: string;
  accentClass?: string;
  trackColor?: string;
  valueTextClass?: string;
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-9, max - min)) * 100));
  const fillColor = trackColor ?? (accentClass.includes('#F4C461') ? '#F4C461' : '#00B4D8');
  return (
    <div className={`grid ${valueWidthClass} items-center gap-1.5`}>
      <span className="text-[11px] text-[#B4C6DA]">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className={`sm-range-slider w-full cursor-pointer ${accentClass}`}
        style={{
          background: `linear-gradient(to right, ${fillColor} 0%, ${fillColor} ${pct}%, #253447 ${pct}%, #253447 100%)`,
        }}
      />
      <span className={`text-right font-mono ${valueTextClass}`}>{display}</span>
    </div>
  );
}

export function EnergyBladeGrid({
  team,
  blades,
  onCycleBlade,
  onLockAll,
  onClearAll,
}: {
  team: PropTeamSide;
  blades: PropsConsoleState['energy']['blades'];
  onCycleBlade: (index: number) => void;
  onLockAll: () => void;
  onClearAll?: () => void;
}) {
  const activeColor = team === 'red' ? SM_THEME.red : SM_THEME.blue;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[10.8px] text-[#B4C6DA]">
        <span>扇叶点亮 / 锁定</span>
        <div className="flex items-center gap-2">
          {onClearAll && (
            <button
              type="button"
              onClick={onClearAll}
              className="text-[10.5px] text-[#95ABC6] hover:text-white hover:underline cursor-pointer"
            >
              待机熄灭
            </button>
          )}
          <button
            type="button"
            onClick={onLockAll}
            className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
          >
            全锁定
          </button>
        </div>
      </div>
      <div className="grid grid-cols-5 gap-1">
        {blades.map((bState, idx) => {
          const lockedBorder = team === 'red' ? SM_THEME.redBright : '#00D4FF';
          const style: React.CSSProperties =
            bState === 'locked'
              ? {
                  backgroundColor: `${activeColor}52`,
                  borderColor: lockedBorder,
                  color: '#FFFFFF',
                  boxShadow: `0 0 8px ${activeColor}33`,
                }
              : bState === 'lit'
                ? {
                    backgroundColor: 'rgba(244, 162, 97, 0.30)',
                    borderColor: SM_THEME.amber,
                    color: '#FFE8C8',
                  }
                : {
                    backgroundColor: 'rgba(8, 13, 22, 0.85)',
                    borderColor: '#2B3E57',
                    color: '#8AA0BA',
                  };
          return (
            <button
              key={idx}
              type="button"
              onClick={() => onCycleBlade(idx)}
              className="py-1 rounded-[3px] border text-[10.5px] font-semibold cursor-pointer transition"
              style={style}
            >
              <div>叶{idx + 1}</div>
              <div className="text-[9.5px] font-mono opacity-90">
                {bState === 'locked' ? '已锁' : bState === 'lit' ? '点亮' : '熄灭'}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
