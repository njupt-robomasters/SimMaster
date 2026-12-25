import React from 'react';
import { Loader2 } from 'lucide-react';
import { buildChamferClipPath } from './ChamferPanel';
import { KeyCapBadge } from './KeyCapBadge';

export type TacticalButtonVariant =
  | 'nav'
  | 'primary'
  | 'secondary'
  | 'danger'
  | 'success'
  | 'amber'
  | 'ghost';
export type TacticalButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface TacticalButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: TacticalButtonVariant;
  size?: TacticalButtonSize;
  loading?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
  /** Optional subtitle rendered beneath label (ideal for native `nav` hero buttons) */
  subtitle?: React.ReactNode;
  /** Optional right-side keycap hint */
  keyHint?: string;
  /** Optional leading accent bar color (especially for `nav` and `ghost`) */
  accentColor?: string;
  /** Active highlight state */
  isActive?: boolean;
  cutSize?: number;
}

const VARIANT_CLASSES: Record<Exclude<TacticalButtonVariant, 'nav'>, string> = {
  primary:
    'bg-[#009EC0] hover:bg-[#14C6EB] active:bg-[#007E9A] text-[#060B12] font-bold shadow-[inset_0_0_0_1px_#7EE7FC]',
  secondary:
    'bg-[#1E2F44]/85 hover:bg-[#263C55]/92 active:bg-[#182738] text-[#F1F7FD] font-semibold shadow-[inset_0_0_0_1px_#364D68] hover:shadow-[inset_0_0_0_1px_#6898C4]',
  danger:
    'bg-[#D93644]/16 hover:bg-[#D93644]/85 text-[#E88B94] hover:text-white font-semibold shadow-[inset_0_0_0_1px_#9E3D47] hover:shadow-[inset_0_0_0_1px_#FF6B77]',
  success:
    'bg-[#2ECC71]/90 hover:bg-[#41E084] text-[#061410] font-bold shadow-[inset_0_0_0_1px_#8FF2B9]',
  amber:
    'bg-[#EE9B52] hover:bg-[#FFB474] active:bg-[#D8823B] text-[#080D15] font-bold shadow-[inset_0_0_0_1px_#FFD0A3]',
  ghost:
    'bg-[#111A29]/65 hover:bg-[#1D2C42]/82 text-[#F1F6FC] font-semibold shadow-[inset_0_0_0_1px_#334A66] hover:shadow-[inset_0_0_0_1px_#00B4D8]',
};

const SIZE_CLASSES: Record<TacticalButtonSize, string> = {
  xs: 'px-2.5 py-1 text-[11px] gap-1.5 min-h-[26px]',
  sm: 'px-3.5 py-1.5 text-xs gap-1.5 min-h-[32px]',
  md: 'px-4 py-2 text-[13px] gap-2 min-h-[38px]',
  lg: 'px-6 py-2.5 text-sm font-bold tracking-wide gap-2.5 min-h-[42px]',
};

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.TacticalActionButton`:
 * Supports both TR+BL chamfered action CTAs (`primary`, `amber`, `secondary`, `ghost`, `danger`, `success`)
 * and borderless AAA floating hero menu entries (`nav`).
 */
export function TacticalButton({
  variant = 'secondary',
  size = 'md',
  loading = false,
  leftIcon,
  rightIcon,
  subtitle,
  keyHint,
  accentColor,
  isActive = false,
  cutSize = 8,
  disabled,
  className = '',
  style,
  children,
  type = 'button',
  ...rest
}: TacticalButtonProps) {
  const isDisabled = disabled || loading;

  if (variant === 'nav') {
    const resolvedAccent = accentColor ?? '#00B4D8';
    const navClip = buildChamferClipPath(10, false, true, false, false);
    return (
      <button
        type={type}
        disabled={isDisabled}
        className={`group relative w-full flex items-center justify-between text-left transition-all duration-150 cursor-pointer select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-[#00B4D8] disabled:opacity-45 disabled:cursor-not-allowed ${
          subtitle ? 'min-h-[60px] py-2' : 'min-h-[46px] py-1.5'
        } pr-3 ${className}`}
        style={{ clipPath: navClip, ...style }}
        {...rest}
      >
        {/* Hover/Active left-to-right gradient sweep */}
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 transition-opacity duration-150 ${
            isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          style={{
            background: `linear-gradient(90deg, ${resolvedAccent}36 0%, rgba(25,40,59,0.22) 65%, rgba(25,40,59,0) 100%)`,
          }}
        />
        {/* Bottom hairline accent on hover/active */}
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute left-0 bottom-0 h-[1.2px] w-[72%] transition-opacity duration-150 ${
            isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          style={{ backgroundColor: resolvedAccent }}
        />
        {/* Dynamic leading vertical tactical bar (expands on hover) */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 transition-all duration-150 group-hover:w-[4.5px] group-hover:h-[calc(100%-8px)]"
          style={{
            width: isActive ? '4.5px' : '2.5px',
            height: isActive ? 'calc(100% - 8px)' : '44%',
            backgroundColor: isActive ? resolvedAccent : undefined,
          }}
        >
          <span
            className="block w-full h-full transition-colors duration-150 bg-[#446080] group-hover:opacity-0"
            style={{ opacity: isActive ? 0 : 1 }}
          />
          <span
            className="absolute inset-0 transition-opacity duration-150 opacity-0 group-hover:opacity-100"
            style={{ backgroundColor: resolvedAccent, opacity: isActive ? 1 : undefined }}
          />
        </span>

        {/* Label + optional subtitle with tactile horizontal shift on hover */}
        <span className="relative z-10 flex items-center gap-2.5 pl-3.5 group-hover:pl-5 transition-all duration-150 min-w-0 flex-1">
          {leftIcon && <span className="shrink-0 opacity-85 group-hover:opacity-100">{leftIcon}</span>}
          <span className="min-w-0 flex-1">
            <span className="block text-[22px] font-bold leading-tight tracking-wide text-[#E2ECF7] group-hover:text-white transition-colors truncate">
              {children}
            </span>
            {subtitle && (
              <span className="block text-[11.5px] text-[#7F97B4] group-hover:text-[#BBD0E8] transition-colors mt-0.5 truncate">
                {subtitle}
              </span>
            )}
          </span>
        </span>

        {/* Right keycap / badge / hover chevron */}
        <span className="relative z-10 flex items-center gap-2 shrink-0 pl-2">
          {rightIcon}
          {keyHint ? (
            <KeyCapBadge keyText={keyHint} />
          ) : (
            <span
              aria-hidden="true"
              className="text-base font-bold opacity-0 -translate-x-1 group-hover:opacity-100 group-hover:translate-x-0 transition-all duration-150"
              style={{ color: resolvedAccent }}
            >
              ▸
            </span>
          )}
        </span>
      </button>
    );
  }

  const resolvedCut = cutSize > 0 ? cutSize : 0;
  const clipPath =
    resolvedCut > 0 ? buildChamferClipPath(resolvedCut, false, true, false, true) : undefined;
  const activeGhostAccent = accentColor ?? '#00B4D8';

  return (
    <button
      type={type}
      disabled={isDisabled}
      className={`group relative inline-flex items-center justify-center transition-all duration-150 cursor-pointer select-none whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00B4D8]/70 disabled:opacity-45 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      style={{
        clipPath,
        ...(isActive && variant === 'ghost'
          ? {
              backgroundColor: `${activeGhostAccent}33`,
              boxShadow: `inset 0 0 0 1.4px ${activeGhostAccent}`,
            }
          : undefined),
        ...style,
      }}
      {...rest}
    >
      {/* Leading notch on ghost hover/active matching native TacticalActionButton */}
      {variant === 'ghost' && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute left-0 top-1 bottom-2.5 w-[3px] transition-opacity ${
            isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          style={{ backgroundColor: activeGhostAccent }}
        />
      )}
      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" /> : leftIcon}
      {keyHint && <KeyCapBadge keyText={keyHint} />}
      <span>{children}</span>
      {rightIcon}
    </button>
  );
}
