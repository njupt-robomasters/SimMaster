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
}: {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="grid grid-cols-[62px_1fr_58px] items-center gap-1.5">
      <span className="text-[11px] text-[#B4C6DA]">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="accent-[#00B4D8]"
      />
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || 0)))}
        className="h-[22px] px-1.5 rounded-[2px] bg-[#090F18] border border-[#2D425C] text-right font-mono text-[11px] text-[#F1F6FC]"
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
  valueTextClass?: string;
}) {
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
        className={accentClass}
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
}: {
  team: PropTeamSide;
  blades: PropsConsoleState['energy']['blades'];
  onCycleBlade: (index: number) => void;
  onLockAll: () => void;
}) {
  const activeColor = team === 'red' ? SM_THEME.red : SM_THEME.blue;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[10.8px] text-[#B4C6DA]">
        <span>扇叶点亮 / 锁定</span>
        <button
          type="button"
          onClick={onLockAll}
          className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
        >
          全锁定
        </button>
      </div>
      <div className="grid grid-cols-5 gap-1">
        {blades.map((bState, idx) => {
          const style: React.CSSProperties =
            bState === 'locked'
              ? { backgroundColor: `${activeColor}44`, borderColor: activeColor, color: '#FFFFFF' }
              : bState === 'lit'
                ? { backgroundColor: 'rgba(244, 162, 97, 0.25)', borderColor: SM_THEME.amber, color: '#FFE0B5' }
                : { backgroundColor: '#101824', borderColor: '#2E435E', color: '#8FA5BF' };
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
