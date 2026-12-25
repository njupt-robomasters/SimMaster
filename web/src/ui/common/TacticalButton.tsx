import React from 'react';
import { Loader2 } from 'lucide-react';

export type TacticalButtonVariant = 'primary' | 'secondary' | 'danger' | 'success' | 'amber' | 'ghost';
export type TacticalButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface TacticalButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: TacticalButtonVariant;
  size?: TacticalButtonSize;
  loading?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
  cutSize?: number;
}

const VARIANT_CLASSES: Record<TacticalButtonVariant, string> = {
  primary:
    'bg-sky-500/90 hover:bg-sky-400 text-slate-950 border border-sky-300/70 shadow-[0_0_20px_rgba(56,189,248,0.25)]',
  secondary:
    'bg-slate-800/85 hover:bg-slate-700/90 text-slate-100 border border-slate-500/40',
  danger:
    'bg-red-500/85 hover:bg-red-400 text-white border border-red-300/60 shadow-[0_0_18px_rgba(239,68,68,0.2)]',
  success:
    'bg-emerald-500/85 hover:bg-emerald-400 text-slate-950 border border-emerald-300/60',
  amber:
    'bg-amber-500/85 hover:bg-amber-400 text-slate-950 border border-amber-300/60',
  ghost:
    'bg-transparent hover:bg-slate-800/70 text-slate-200 border border-transparent hover:border-slate-600/40',
};

const SIZE_CLASSES: Record<TacticalButtonSize, string> = {
  xs: 'px-2.5 py-1 text-[11px] gap-1.5',
  sm: 'px-3 py-1.5 text-xs gap-1.5',
  md: 'px-4 py-2 text-sm gap-2',
  lg: 'px-6 py-3 text-sm font-semibold tracking-wide gap-2.5',
};

export function TacticalButton({
  variant = 'secondary',
  size = 'md',
  loading = false,
  leftIcon,
  rightIcon,
  cutSize = 7,
  disabled,
  className = '',
  style,
  children,
  type = 'button',
  ...rest
}: TacticalButtonProps) {
  const isDisabled = disabled || loading;
  const clipPath =
    variant === 'ghost' || cutSize <= 0
      ? undefined
      : `polygon(${cutSize}px 0, 100% 0, 100% calc(100% - ${cutSize}px), calc(100% - ${cutSize}px) 100%, 0 100%, 0 ${cutSize}px)`;

  return (
    <button
      type={type}
      disabled={isDisabled}
      className={`inline-flex items-center justify-center font-medium transition-all duration-150 cursor-pointer select-none whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70 disabled:opacity-45 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      style={{ clipPath, ...style }}
      {...rest}
    >
      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" /> : leftIcon}
      {children}
      {rightIcon}
    </button>
  );
}
