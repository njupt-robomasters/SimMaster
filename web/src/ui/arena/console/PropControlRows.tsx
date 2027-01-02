import React, { useRef, useState } from 'react';
import { useI18n } from '@/i18n';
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
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const skipBlurCommitRef = useRef(false);
  const rangeDirtyRef = useRef(false);
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-9, max - min)) * 100));

  const commitRange = (rawValue: string) => {
    if (!rangeDirtyRef.current) return;
    rangeDirtyRef.current = false;
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return;
    onCommit?.(Math.max(min, Math.min(max, parsed)));
  };

  const commitDraft = (rawValue: string) => {
    const trimmed = rawValue.trim();
    setDraft(null);
    if (trimmed === '') return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.max(min, Math.min(max, parsed));
    onChange(clamped);
    onCommit?.(clamped);
  };

  return (
    <div className="grid grid-cols-[62px_1fr_64px] items-center gap-1.5">
      <span className="text-[11px] text-[#B4C6DA]">{label}</span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => {
          rangeDirtyRef.current = true;
          onChange(Number(e.target.value));
        }}
        onPointerUp={(e) => commitRange((e.target as HTMLInputElement).value)}
        onKeyUp={(e) => commitRange((e.target as HTMLInputElement).value)}
        onBlur={(e) => commitRange(e.target.value)}
        className="sm-range-slider w-full cursor-pointer accent-[#00B4D8]"
        style={{
          background: `linear-gradient(to right, #00B4D8 0%, #00B4D8 ${pct}%, #253447 ${pct}%, #253447 100%)`,
        }}
      />
      <input
        type="number"
        aria-label={t('web.props.valueInputAria', label)}
        min={min}
        max={max}
        value={draft ?? String(value)}
        onFocus={() => {
          skipBlurCommitRef.current = false;
          setDraft(String(value));
        }}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          const trimmed = raw.trim();
          if (trimmed === '') return;
          const parsed = Number(trimmed);
          if (!Number.isFinite(parsed)) return;
          onChange(Math.max(min, Math.min(max, parsed)));
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            skipBlurCommitRef.current = true;
            setDraft(null);
            e.currentTarget.blur();
            return;
          }
          if (e.key === 'Enter') {
            e.preventDefault();
            skipBlurCommitRef.current = true;
            commitDraft(draft ?? e.currentTarget.value);
            e.currentTarget.blur();
          }
        }}
        onBlur={(e) => {
          if (skipBlurCommitRef.current) {
            skipBlurCommitRef.current = false;
            setDraft(null);
            return;
          }
          commitDraft(draft ?? e.currentTarget.value);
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
        aria-label={label}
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
  const { t } = useI18n();
  const activeColor = team === 'red' ? SM_THEME.red : SM_THEME.blue;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[10.8px] text-[#B4C6DA]">
        <span>{t('web.props.bladeTitle')}</span>
        <div className="flex items-center gap-2">
          {onClearAll && (
            <button
              type="button"
              onClick={onClearAll}
              className="text-[10.5px] text-[#95ABC6] hover:text-white hover:underline cursor-pointer"
            >
              {t('web.props.bladeStandbyOff')}
            </button>
          )}
          <button
            type="button"
            onClick={onLockAll}
            className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
          >
            {t('web.props.bladeLockAll')}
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
              <div>{t('web.props.bladeIndex', idx + 1)}</div>
              <div className="text-[9.5px] font-mono opacity-90">
                {bState === 'locked' ? t('web.props.bladeLocked') : bState === 'lit' ? t('web.props.bladeLit') : t('web.props.bladeOff')}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
