import React from 'react';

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
  xs: 'px-2.5 py-0.5 text-[11.5px] min-h-[24px]',
  sm: 'px-3 py-1 text-[12px] min-h-[28px]',
  md: 'px-4 py-1.5 text-[13px] min-h-[32px]',
};

/**
 * Clean full-corner rectangular segmented selector with enclosed active pill.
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
  const activeIdx = options.findIndex((o) => o.value === value);

  return (
    <div
      role="tablist"
      data-segmented-control
      className={`inline-flex items-center p-[2px] rounded-[4px] border border-[#2B3F59] bg-[#080E18]/90 ${fullWidth ? 'w-full' : ''} ${className}`}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value;
        const showDivider = idx > 0 && idx !== activeIdx && idx - 1 !== activeIdx;

        return (
          <React.Fragment key={String(opt.value)}>
            {idx > 0 && (
              <span
                aria-hidden="true"
                className={`w-[1px] h-[14px] shrink-0 transition-opacity ${
                  showDivider ? 'bg-[#22344B] opacity-100' : 'opacity-0'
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
              className={`relative inline-flex items-center justify-center gap-1.5 rounded-[3px] border font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                fullWidth ? 'flex-1' : ''
              } ${SIZE_CLASSES[size]} ${
                active
                  ? 'text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.18)]'
                  : 'border-transparent text-[#8FA6C2] hover:text-[#E2EEF9] hover:bg-[#172438]/75'
              }`}
              style={
                active
                  ? {
                      backgroundColor: `${accentColor}2E`,
                      borderColor: accentColor,
                    }
                  : undefined
              }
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
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}
