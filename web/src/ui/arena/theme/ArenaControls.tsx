import { Fragment, type ButtonHTMLAttributes } from 'react';
import { actionColors, SM_THEME, type ActionVariant } from './palette';

export interface NativeSegmentedOption<T extends string | number> {
  value: T;
  label: string;
  badge?: string;
  disabled?: boolean;
  title?: string;
}

export interface NativeSegmentedSelectorProps<T extends string | number> {
  value: T;
  options: ReadonlyArray<NativeSegmentedOption<T>>;
  onChange: (value: T) => void;
  accentColor?: string;
  height?: number;
  className?: string;
}

/**
 * Clean full-corner rectangular segmented selector with enclosed active pill.
 */
export function NativeSegmentedSelector<T extends string | number>({
  value,
  options,
  onChange,
  accentColor = SM_THEME.blue,
  height = 30,
  className = '',
}: NativeSegmentedSelectorProps<T>) {
  const activeIdx = options.findIndex((o) => o.value === value);
  const innerHeight = Math.max(20, height - 4);

  return (
    <div
      role="tablist"
      className={`flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85 ${className}`}
      style={{ minHeight: height }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value;
        const showDivider = idx > 0 && idx !== activeIdx && idx - 1 !== activeIdx;
        return (
          <Fragment key={String(opt.value)}>
            {idx > 0 && (
              <span
                aria-hidden="true"
                className={`w-[1px] h-[14px] shrink-0 transition-opacity ${
                  showDivider ? 'bg-[#223247] opacity-100' : 'opacity-0'
                }`}
              />
            )}
            <button
              type="button"
              role="tab"
              aria-selected={active}
              disabled={opt.disabled}
              title={opt.title}
              onClick={() => {
                if (!opt.disabled) onChange(opt.value);
              }}
              className={`relative flex-1 inline-flex items-center justify-center gap-1 px-2 rounded-[3px] border text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                active
                  ? 'text-white'
                  : 'border-transparent text-[#8AA0BA] hover:text-[#DCE8F5] hover:bg-[#283952]/75'
              }`}
              style={{
                height: innerHeight,
                ...(active
                  ? {
                      backgroundColor: `${accentColor}3D`,
                      borderColor: accentColor,
                      boxShadow: `inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 8px ${accentColor}26`,
                    }
                  : undefined),
              }}
            >
              <span className="truncate">{opt.label}</span>
              {opt.badge && (
                <span className="px-1 py-0.2 rounded-[2px] bg-slate-900/80 text-[9.5px] font-mono text-[#7CE6FC]">
                  {opt.badge}
                </span>
              )}
              {active && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-1.5 bottom-0 h-[2px] rounded-full"
                  style={{ backgroundColor: accentColor }}
                />
              )}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

export interface TacticalToggleSwitchProps {
  title: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  accentColor?: string;
  disabled?: boolean;
  compact?: boolean;
  showDivider?: boolean;
  description?: string;
  ariaLabel?: string;
}

/**
 * Clean full-corner rectangular ON/OFF toggle switch matching native SimMaster.
 */
export function TacticalToggleSwitch({
  title,
  checked,
  onChange,
  accentColor = SM_THEME.blue,
  disabled = false,
  compact = false,
  showDivider = false,
  description,
  ariaLabel,
}: TacticalToggleSwitchProps) {
  const swW = compact ? 48 : 54;
  const swH = compact ? 20 : 22;
  const knobW = compact ? 16 : 18;

  return (
    <div
      className={`flex items-center justify-between gap-3 ${
        compact ? 'py-1' : 'py-1.5'
      } ${showDivider ? 'border-b border-[#1C2A3D]/90' : ''} ${
        disabled ? 'opacity-50 pointer-events-none' : ''
      }`}
    >
      <div className="min-w-0">
        <div className={`${compact ? 'text-[11.5px]' : 'text-[12.2px]'} text-[#C2D4E8] truncate`}>
          {title}
        </div>
        {description && (
          <div className="text-[10.5px] text-[#7A92AD] truncate">{description}</div>
        )}
      </div>
      <button
        type="button"
        role="switch"
        aria-label={ariaLabel ?? title}
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="shrink-0 relative inline-flex items-center rounded-[3px] border transition-colors duration-150 cursor-pointer select-none"
        style={{
          width: `${swW}px`,
          height: `${swH}px`,
          backgroundColor: checked ? `${accentColor}40` : 'rgba(8, 13, 21, 0.78)',
          borderColor: checked ? accentColor : '#364C69',
          boxShadow: checked ? `0 0 8px ${accentColor}26` : undefined,
        }}
      >
        <span
          className="absolute text-[9px] font-mono font-bold tracking-wider leading-none select-none"
          style={{
            left: checked ? '6px' : undefined,
            right: checked ? undefined : '5px',
            color: checked ? '#FFFFFF' : '#6F86A3',
          }}
        >
          {checked ? 'ON' : 'OFF'}
        </span>
        <span
          className="absolute top-[2px] rounded-[2px] transition-all duration-150"
          style={{
            width: `${knobW}px`,
            height: `${swH - 6}px`,
            left: checked ? `${swW - knobW - 4}px` : '2px',
            backgroundColor: checked ? accentColor : '#607691',
          }}
        />
      </button>
    </div>
  );
}

export interface TacticalActionBtnProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ActionVariant;
  active?: boolean;
  cutSize?: number;
}

/**
 * Clean full-corner subtle rounded action button aligned 1:1 with native `TacticalActionButton.cs`.
 */
export function TacticalActionBtn({
  variant = 'ghost',
  active = false,
  cutSize: _cutSize,
  className = '',
  style,
  children,
  type = 'button',
  ...rest
}: TacticalActionBtnProps) {
  const p = actionColors(variant, active);

  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-[4px] text-[12.5px] ${
        p.bold ? 'font-bold' : 'font-semibold'
      } transition-all cursor-pointer select-none whitespace-nowrap hover:brightness-115 active:brightness-95 disabled:opacity-45 disabled:cursor-not-allowed ${className}`}
      style={{
        backgroundColor: p.bg,
        border: `1px solid ${p.border}`,
        color: p.fg,
        ...style,
      }}
      {...rest}
    >
      {children}
    </button>
  );
}
