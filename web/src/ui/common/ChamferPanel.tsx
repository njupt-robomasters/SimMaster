import React from 'react';

export type ChamferAccent = 'sky' | 'red' | 'blue' | 'amber' | 'emerald' | 'slate';

export interface ChamferPanelProps extends React.HTMLAttributes<HTMLDivElement> {
  accent?: ChamferAccent;
  cutSize?: number;
  header?: React.ReactNode;
  headerRight?: React.ReactNode;
  bodyClassName?: string;
}

const ACCENT_BORDER: Record<ChamferAccent, string> = {
  sky: 'border-sky-400/30',
  red: 'border-red-500/35',
  blue: 'border-blue-500/35',
  amber: 'border-amber-400/35',
  emerald: 'border-emerald-400/35',
  slate: 'border-slate-500/25',
};

const ACCENT_RAIL: Record<ChamferAccent, string> = {
  sky: 'bg-sky-400',
  red: 'bg-red-500',
  blue: 'bg-blue-500',
  amber: 'bg-amber-400',
  emerald: 'bg-emerald-400',
  slate: 'bg-slate-400/60',
};

export function ChamferPanel({
  accent = 'slate',
  cutSize = 12,
  header,
  headerRight,
  bodyClassName = 'p-4',
  className = '',
  style,
  children,
  ...rest
}: ChamferPanelProps) {
  const clipPath = `polygon(${cutSize}px 0, 100% 0, 100% calc(100% - ${cutSize}px), calc(100% - ${cutSize}px) 100%, 0 100%, 0 ${cutSize}px)`;

  return (
    <div
      className={`relative bg-[#0b121e]/88 backdrop-blur-md border ${ACCENT_BORDER[accent]} shadow-[0_12px_40px_rgba(2,6,14,0.55)] ${className}`}
      style={{ clipPath, ...style }}
      {...rest}
    >
      <span
        aria-hidden
        className={`pointer-events-none absolute top-0 left-0 w-10 h-[2px] ${ACCENT_RAIL[accent]} opacity-80`}
      />
      <span
        aria-hidden
        className={`pointer-events-none absolute bottom-0 right-0 w-8 h-[2px] ${ACCENT_RAIL[accent]} opacity-60`}
      />
      {(header || headerRight) && (
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-slate-700/50 bg-slate-900/55">
          <div className="flex items-center gap-2 min-w-0 font-semibold text-xs tracking-wider uppercase text-slate-200">
            {header}
          </div>
          {headerRight && <div className="flex items-center gap-2 shrink-0">{headerRight}</div>}
        </div>
      )}
      <div className={bodyClassName}>{children}</div>
    </div>
  );
}
