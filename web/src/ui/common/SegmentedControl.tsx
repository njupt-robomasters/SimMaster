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
  className?: string;
}

const SIZE_CLASSES = {
  xs: 'px-2 py-1 text-[11px]',
  sm: 'px-3 py-1.5 text-xs',
  md: 'px-4 py-2 text-sm',
};

export function SegmentedControl<T extends string | number>({
  value,
  options,
  onChange,
  size = 'sm',
  fullWidth = false,
  className = '',
}: SegmentedControlProps<T>) {
  return (
    <div
      role="tablist"
      className={`inline-flex items-center gap-1 p-1 rounded-md bg-slate-950/75 border border-slate-700/55 ${fullWidth ? 'w-full' : ''} ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`relative inline-flex items-center justify-center gap-1.5 rounded font-medium transition-all cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${fullWidth ? 'flex-1' : ''} ${SIZE_CLASSES[size]} ${
              active
                ? 'bg-sky-500/20 text-sky-200 border border-sky-400/50 shadow-[inset_0_0_12px_rgba(56,189,248,0.18)]'
                : 'text-slate-400 hover:text-slate-200 border border-transparent hover:bg-slate-800/60'
            }`}
          >
            {opt.label}
            {opt.badge && (
              <span
                className={`px-1.5 py-0.2 rounded text-[10px] font-mono ${
                  active ? 'bg-sky-400/25 text-sky-100' : 'bg-slate-800 text-slate-400'
                }`}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
