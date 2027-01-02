import type { ButtonHTMLAttributes } from 'react';
import { actionColors, type ActionVariant } from './themePalette';

export interface TacticalActionBtnProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ActionVariant;
  active?: boolean;
}

/**
 * Clean full-corner subtle rounded action button aligned 1:1 with native `TacticalActionButton.cs`.
 */
export function TacticalActionBtn({
  variant = 'ghost',
  active = false,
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
