import React from 'react';
import { buildChamferClipPath } from './ChamferPanel';

export interface SegmentedOption<T extends string | number> {
  value: T;
  label: React.ReactNode;
  badge?: string;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string | number> {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  accentColor?: string;
  className?: string;
}

const SIZE_CLASSES = {
  xs: 'px-2.5 py-1 text-[11px] min-h-[26px]',
  sm: 'px-3 py-1 text-[12px] min-h-[30px]',
  md: 'px-4 py-1.5 text-[13px] min-h-[34px]',
};

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.SegmentedSelector`:
 * Chamfered dark trough with crisp vertical dividers and glowing cyan bottom bar on active option.
 */
export function SegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  size = 'sm',
  fullWidth = false,
  accentColor = '#00B4D8',
  className = '',
}: SegmentedControlProps<T>) {
  const troughClip = buildChamferClipPath(7, false, true, false, true);

  return (
    <div
      role="tablist"
      className={`inline-flex items-stretch p-[2px] bg-[#080D16]/85 ${fullWidth ? 'w-full' : ''} ${className}`}
      style={{
        clipPath: troughClip,
        boxShadow: 'inset 0 0 0 1px #2B3E57',
      }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value;
        const isFirst = idx === 0;
        const isLast = idx === options.length - 1;
        const segClip = buildChamferClipPath(5.5, false, isLast, false, isFirst);

        return (
          <React.Fragment key={String(opt.value)}>
            {idx > 0 && (
              <span
                aria-hidden="true"
                className="w-[1px] self-stretch my-1.5 bg-[#223247] shrink-0"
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
              className={`relative inline-flex items-center justify-center gap-1.5 font-semibold transition-all cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                fullWidth ? 'flex-1' : ''
              } ${SIZE_CLASSES[size]} ${
                active
                  ? 'text-white'
                  : 'text-[#8AA0BA] hover:text-[#DCE8F5] hover:bg-[#283952]/55'
              }`}
              style={{
                clipPath: segClip,
                backgroundColor: active ? `${accentColor}3B` : undefined,
                boxShadow: active ? `inset 0 0 0 1.1px ${accentColor}` : undefined,
              }}
            >
              <span>{opt.label}</span>
              {opt.badge && (
                <span
                  className="px-1.5 py-0.2 rounded-[2px] text-[10px] sm-mono"
                  style={{
                    backgroundColor: active ? `${accentColor}38` : 'rgba(19, 29, 45, 0.9)',
                    color: active ? '#F0F4F8' : '#7F97B4',
                  }}
                >
                  {opt.badge}
                </span>
              )}
              {active && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 right-2 bottom-0 h-[2.5px]"
                  style={{ backgroundColor: accentColor }}
                />
              )}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}
