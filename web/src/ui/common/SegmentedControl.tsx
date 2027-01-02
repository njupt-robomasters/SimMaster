import React from 'react';
import { Loader2 } from 'lucide-react';

export interface SegmentedOption<T extends string | number> {
  value: T;
  label: React.ReactNode;
  badge?: string;
  disabled?: boolean;
  /** Keep the button hoverable (aria-disabled instead of native disabled) for tooltip wrappers. */
  allowDisabledHover?: boolean;
  loading?: boolean;
  title?: string;
}

export interface SegmentedControlProps<T extends string | number> {
  value: T;
  options: ReadonlyArray<SegmentedOption<T>>;
  onChange: (value: T) => void;
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  accentColor?: string;
  /** Optional explicit container min-height (px); sets inner tab height to `max(20, height - 4)` (or `height` in `'enclosed'` variant). */
  height?: number;
  /** `'default'` = classic divider + bottom accent indicator; `'enclosed'` = full 4-sided bordered pill (Room panel). */
  variant?: 'default' | 'enclosed';
  /** Optional wrapper per option button (e.g. capability hover tooltip). */
  wrapOption?: (opt: SegmentedOption<T>, button: React.ReactNode) => React.ReactNode;
  className?: string;
}

const SIZE_CLASSES = {
  xs: 'px-2.5 py-0.5 text-[11.5px] min-h-[24px]',
  sm: 'px-3 py-1 text-[12px] min-h-[28px]',
  md: 'px-4 py-1.5 text-[13px] min-h-[32px]',
};

/**
 * Unified rectangular segmented selector backing `SegmentedControl`, `NativeSegmentedSelector`,
 * `CapabilitySegmentedBar`, and `EnclosedSegmentedControl`.
 */
export function SegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  size = 'sm',
  fullWidth = false,
  accentColor = '#00B4D8',
  height,
  variant = 'default',
  wrapOption,
  className = '',
}: SegmentedControlProps<T>) {
  if (variant === 'enclosed') {
    const tabHeight = height ?? 26;
    return (
      <div
        role="tablist"
        data-segmented-control
        data-enclosed-segmented="true"
        className={`flex w-full items-center gap-1 p-1 rounded-md border border-[#2C415C] bg-[#08101C]/95 ${className}`}
      >
        {options.map((opt) => {
          const active = opt.value === value && !opt.disabled;
          const btn = (
            <button
              key={String(opt.value)}
              type="button"
              role="tab"
              aria-selected={active}
              data-segmented-active={active ? 'true' : 'false'}
              disabled={opt.disabled}
              title={opt.title}
              onClick={() => {
                if (!opt.disabled) onChange(opt.value);
              }}
              className={`flex-1 inline-flex items-center justify-center px-2 rounded-[4px] border text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                active
                  ? 'border-[#38BDF8] bg-[rgba(0,180,216,0.22)] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.18)]'
                  : 'border-[#1E3148] bg-[#101C2D]/80 text-[#9EB5CE] hover:border-[#3A5678] hover:text-white'
              }`}
              style={{ height: tabHeight }}
            >
              <span className="truncate">{opt.label}</span>
            </button>
          );
          return wrapOption ? <React.Fragment key={String(opt.value)}>{wrapOption(opt, btn)}</React.Fragment> : btn;
        })}
      </div>
    );
  }

  const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
  const innerHeight = height !== undefined ? Math.max(20, height - 4) : undefined;
  const containerClass = height !== undefined
    ? `flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85 ${className}`
    : `inline-flex items-center p-[2px] rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85 ${fullWidth ? 'w-full' : ''} ${className}`;

  return (
    <div
      role="tablist"
      data-segmented-control
      className={containerClass}
      style={height !== undefined ? { minHeight: height } : undefined}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value && !opt.disabled;
        const loading = Boolean(opt.loading && !opt.disabled);
        const showDivider = idx > 0 && idx !== activeIdx && idx - 1 !== activeIdx;
        const flexClass = wrapOption ? 'w-full min-w-0' : (fullWidth || height !== undefined ? 'flex-1' : '');
        const sizeClass = height !== undefined ? 'px-2 text-[11.5px] gap-1' : `${SIZE_CLASSES[size]} gap-1.5`;

        const button = (
          <button
            type="button"
            role="tab"
            aria-selected={active}
            aria-busy={loading ? true : undefined}
            data-backend-starting={loading ? 'true' : undefined}
            aria-disabled={opt.disabled ? true : undefined}
            disabled={opt.disabled && !opt.allowDisabledHover}
            title={opt.title}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`relative inline-flex items-center justify-center rounded-[3px] border font-semibold transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${flexClass} ${sizeClass} ${
              opt.disabled
                ? 'border-transparent opacity-45 cursor-not-allowed text-[#5E738E]'
                : active
                  ? 'cursor-pointer text-white'
                  : loading
                    ? 'cursor-wait text-[#9EEBFF] animate-pulse'
                    : 'cursor-pointer border-transparent text-[#8AA0BA] hover:text-[#DCE8F5] hover:bg-[#283952]/75'
            }`}
            style={{
              ...(innerHeight !== undefined ? { height: innerHeight } : undefined),
              ...(active
                ? {
                    backgroundColor: `${accentColor}3D`,
                    borderColor: accentColor,
                    boxShadow: `inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 8px ${accentColor}26`,
                  }
                : loading
                  ? {
                      backgroundColor: `${accentColor}24`,
                      borderColor: `${accentColor}B3`,
                    }
                  : undefined),
            }}
          >
            {loading && (
              <Loader2 className="w-3 h-3 mr-1 shrink-0 animate-spin text-[#7CE6FC]" aria-hidden="true" />
            )}
            <span className={height !== undefined ? 'truncate' : undefined}>{opt.label}</span>
            {opt.badge && (
              <span
                className={height !== undefined
                  ? 'px-1 py-0.2 rounded-[2px] bg-slate-900/80 text-[9.5px] font-mono text-[#7CE6FC]'
                  : 'px-1.5 py-0.2 rounded-[2px] text-[10px] sm-mono'}
                style={height === undefined ? {
                  backgroundColor: active ? `${accentColor}40` : 'rgba(19, 29, 45, 0.9)',
                  color: active ? '#FFFFFF' : '#7F97B4',
                } : undefined}
              >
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
        );

        return (
          <React.Fragment key={String(opt.value)}>
            {idx > 0 && (
              <span
                aria-hidden="true"
                className={`w-[1px] h-[14px] shrink-0 transition-opacity ${
                  showDivider ? 'bg-[#223247] opacity-100' : 'opacity-0'
                }`}
              />
            )}
            {wrapOption ? <div className="flex-1 min-w-0 flex">{wrapOption(opt, button)}</div> : button}
          </React.Fragment>
        );
      })}
    </div>
  );
}
