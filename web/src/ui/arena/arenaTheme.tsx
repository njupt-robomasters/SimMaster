import React, { useEffect, useState } from 'react';
import type { PeerConnectionPath } from '@/contracts';

/**
 * Exact 1:1 SimMaster native `TacticalTheme.axaml` color palette.
 */
export const SM_THEME = {
  obsidian: '#070B12',
  surface: 'rgba(15, 22, 34, 0.80)',
  surfaceDeep: 'rgba(11, 16, 26, 0.92)',
  surfacePopover: 'rgba(11, 18, 31, 0.95)',
  surfaceElevated: 'rgba(23, 34, 51, 0.90)',
  surfaceCard: 'rgba(10, 17, 29, 0.72)',
  surfaceInset: 'rgba(7, 12, 21, 0.56)',
  border: '#334964',
  borderBright: '#4A6B92',
  borderPill: '#3888C5',
  borderSoft: '#24354B',
  divider: '#253852',
  red: '#E63946',
  blue: '#00B4D8',
  blueBright: '#7CE6FC',
  amber: '#F4A261',
  gold: '#F4C461',
  green: '#2ECC71',
  greenBright: '#36D97C',
  textPrimary: '#F1F6FC',
  textSecondary: '#95ABC6',
  textDim: '#5F7591',
} as const;

/**
 * Exact native `ChamferFrame.cs` Top-Right + Bottom-Left 45° chamfer clip-path.
 */
export function trBlChamferClipPath(cutPx = 10): string {
  const c = Math.max(0, Math.round(cutPx));
  return `polygon(0 0, calc(100% - ${c}px) 0, 100% ${c}px, 100% 100%, ${c}px 100%, 0 calc(100% - ${c}px))`;
}

/**
 * Responsive 1920×1080 HUD scale factor matching native `ScaledAnchorBox`.
 */
export function computeHudScale(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 1;
  }
  return Math.max(0.5, Math.min(2.0, Math.min(width / 1920, height / 1080)));
}

export function useHudScale(): number {
  const [scale, setScale] = useState<number>(() =>
    typeof window !== 'undefined'
      ? computeHudScale(window.innerWidth, window.innerHeight)
      : 1
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setScale(computeHudScale(window.innerWidth, window.innerHeight));
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return scale;
}

export interface ArenaChamferFrameProps extends React.HTMLAttributes<HTMLDivElement> {
  cutSize?: number;
  accentColor?: string;
  accentEdge?: 'none' | 'top' | 'left' | 'bottom';
  showBrackets?: boolean;
  surfaceColor?: string;
  borderColor?: string;
}

/**
 * 1:1 web counterpart of native `ChamferFrame.cs`:
 * TR + BL 45° chamfers, subtle glass sheen, luminous accent edge, optional TL+BR L-brackets.
 */
export function ArenaChamferFrame({
  cutSize = 10,
  accentColor = SM_THEME.blue,
  accentEdge = 'top',
  showBrackets = false,
  surfaceColor = SM_THEME.surfacePopover,
  borderColor = SM_THEME.borderBright,
  className = '',
  style,
  children,
  ...rest
}: ArenaChamferFrameProps) {
  const clipPath = trBlChamferClipPath(cutSize);

  return (
    <div
      className={`relative backdrop-blur-md shadow-[0_12px_36px_rgba(2,6,14,0.72)] ${className}`}
      style={{
        clipPath,
        backgroundColor: surfaceColor,
        border: `1px solid ${borderColor}`,
        ...style,
      }}
      {...rest}
    >
      {/* Top subtle glass sheen */}
      <span
        aria-hidden
        className="pointer-events-none absolute top-0 left-0 right-0 h-px"
        style={{
          background:
            'linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.16) 28%, rgba(255,255,255,0.04) 100%)',
        }}
      />

      {/* Luminous accent edge */}
      {accentEdge === 'top' && (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 left-0 h-[2.5px]"
          style={{
            right: `${cutSize}px`,
            backgroundColor: accentColor,
          }}
        />
      )}
      {accentEdge === 'left' && (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 left-0 w-[3px]"
          style={{
            bottom: `${cutSize}px`,
            backgroundColor: accentColor,
          }}
        />
      )}
      {accentEdge === 'bottom' && (
        <span
          aria-hidden
          className="pointer-events-none absolute bottom-0 right-0 h-[2.5px]"
          style={{
            left: `${cutSize}px`,
            backgroundColor: accentColor,
          }}
        />
      )}

      {/* Optional tactical L-brackets on uncut Top-Left & Bottom-Right corners */}
      {showBrackets && (
        <>
          <span
            aria-hidden
            className="pointer-events-none absolute top-0 left-0 w-[10px] h-[10px]"
            style={{
              borderTop: `1.6px solid ${accentColor}`,
              borderLeft: `1.6px solid ${accentColor}`,
            }}
          />
          <span
            aria-hidden
            className="pointer-events-none absolute bottom-0 right-0 w-[10px] h-[10px]"
            style={{
              borderBottom: `1.6px solid ${accentColor}`,
              borderRight: `1.6px solid ${accentColor}`,
            }}
          />
        </>
      )}

      {children}
    </div>
  );
}

export interface DualSegmentPercents {
  appPct: number;
  totalPct: number;
  showDivider: boolean;
}

/**
 * Pure clamping helper matching native `DualSegmentUsageBar.cs` math.
 */
export function computeDualSegmentPercents(
  appRatio: number,
  totalRatio: number
): DualSegmentPercents {
  const safeApp = Number.isFinite(appRatio) ? Math.max(0, Math.min(1, appRatio)) : 0;
  const safeTotalRaw = Number.isFinite(totalRatio) ? Math.max(0, Math.min(1, totalRatio)) : 0;
  const safeTotal = Math.max(safeApp, safeTotalRaw);
  return {
    appPct: safeApp * 100,
    totalPct: safeTotal * 100,
    showDivider: safeApp > 0.002 && safeApp < 0.985 && safeTotal > safeApp + 0.005,
  };
}

export interface DualSegmentUsageBarProps {
  appRatio: number;
  totalRatio: number;
  appColor?: string;
  systemColor?: string;
  trackColor?: string;
  borderColor?: string;
  height?: number;
  label?: string;
  readout?: string;
  className?: string;
}

/**
 * Exact 1:1 port of native `DualSegmentUsageBar.cs`:
 * Background segment shows System/Budget total, foreground highlight shows App usage with crisp white seam.
 */
export function DualSegmentUsageBar({
  appRatio,
  totalRatio,
  appColor = '#00D4FF',
  systemColor = '#3D5878',
  trackColor = '#0E1725',
  borderColor = '#263A54',
  height = 9,
  label,
  readout,
  className = '',
}: DualSegmentUsageBarProps) {
  const { appPct, totalPct, showDivider } = computeDualSegmentPercents(appRatio, totalRatio);

  return (
    <div className={`space-y-1 ${className}`}>
      {(label || readout) && (
        <div className="flex items-center justify-between gap-2 text-[11.5px]">
          <span className="font-semibold text-[#DCE8F5]">{label}</span>
          <span className="font-mono text-[11px] text-[#B8CCE0]">{readout}</span>
        </div>
      )}
      <div
        className="relative w-full overflow-hidden rounded-[3px]"
        style={{
          height,
          backgroundColor: trackColor,
          border: `1px solid ${borderColor}`,
        }}
        role="progressbar"
        aria-valuenow={Math.round(appPct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {totalPct > 0.2 && (
          <div
            className="absolute inset-y-0 left-0 rounded-[2px] transition-all duration-150"
            style={{ width: `${totalPct}%`, backgroundColor: systemColor }}
          />
        )}
        {appPct > 0.2 && (
          <div
            className="absolute inset-y-0 left-0 rounded-[2px] transition-all duration-150"
            style={{ width: `${appPct}%`, backgroundColor: appColor }}
          />
        )}
        {showDivider && (
          <div
            aria-hidden
            className="absolute inset-y-0 w-px bg-white/85"
            style={{ left: `${appPct}%` }}
          />
        )}
      </div>
    </div>
  );
}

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
      className={`flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3F59] bg-[#080E18]/90 ${className}`}
      style={{ minHeight: height }}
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
              className={`relative flex-1 inline-flex items-center justify-center gap-1 px-2 rounded-[3px] border text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                active
                  ? 'text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.18)]'
                  : 'border-transparent text-[#8FA6C2] hover:text-[#E2EEF9] hover:bg-[#172438]/75'
              }`}
              style={{
                height: innerHeight,
                ...(active
                  ? {
                      backgroundColor: `${accentColor}2E`,
                      borderColor: accentColor,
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
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}

export interface TacticalToggleSwitchProps {
  title: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  compact?: boolean;
  showDivider?: boolean;
  description?: string;
}

/**
 * Clean full-corner rectangular ON/OFF toggle switch matching native SimMaster.
 */
export function TacticalToggleSwitch({
  title,
  checked,
  onChange,
  disabled = false,
  compact = false,
  showDivider = false,
  description,
}: TacticalToggleSwitchProps) {
  const swW = compact ? 48 : 54;
  const swH = compact ? 20 : 22;
  const knobW = compact ? 16 : 18;

  return (
    <div
      className={`flex items-center justify-between gap-3 ${
        compact ? 'py-1' : 'py-1.5'
      } ${showDivider ? 'border-b border-[#1D2D42]/80' : ''} ${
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
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="shrink-0 relative inline-flex items-center rounded-[3px] border transition-colors duration-150 cursor-pointer select-none"
        style={{
          width: `${swW}px`,
          height: `${swH}px`,
          backgroundColor: checked ? '#0E364A' : '#0E1624',
          borderColor: checked ? '#00B4D8' : '#354D69',
        }}
      >
        <span
          className="absolute text-[9px] font-mono font-bold tracking-wider leading-none select-none"
          style={{
            left: checked ? '6px' : undefined,
            right: checked ? undefined : '5px',
            color: checked ? '#E6FAFF' : '#7F95B0',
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
            backgroundColor: checked ? '#00B4D8' : '#6A7E96',
          }}
        />
      </button>
    </div>
  );
}

export interface TacticalActionBtnProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'ghost' | 'danger' | 'amber' | 'success';
  active?: boolean;
  cutSize?: number;
}

/**
 * Clean full-corner subtle rounded action button for popovers, dialogs, and utility strips.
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
  const palette: Record<
    NonNullable<TacticalActionBtnProps['variant']>,
    { bg: string; border: string; fg: string }
  > = {
    primary: { bg: '#009FC2', border: '#46DCFF', fg: '#06121C' },
    ghost: active
      ? { bg: '#12384C', border: '#00C8EC', fg: '#FFFFFF' }
      : { bg: '#101A2A', border: '#324B6B', fg: '#D9E8F6' },
    danger: { bg: '#2A1219', border: '#C93844', fg: '#FF9DA6' },
    amber: { bg: '#3B2814', border: '#F4A261', fg: '#FFE0B5' },
    success: { bg: '#14382A', border: '#2ECC71', fg: '#A7F3C9' },
  };
  const p = palette[variant];

  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-[4px] text-[12.5px] font-semibold transition-all cursor-pointer select-none whitespace-nowrap hover:brightness-115 active:brightness-95 disabled:opacity-45 disabled:cursor-not-allowed ${className}`}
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

export interface ConnectionPathMeta {
  label: string;
  shortLabel: string;
  color: string;
  bg: string;
  border: string;
}

export function formatConnectionPath(path: PeerConnectionPath): ConnectionPathMeta {
  switch (path) {
    case 'local-host':
      return {
        label: '本机',
        shortLabel: '本机',
        color: '#36D97C',
        bg: 'rgba(46, 204, 113, 0.16)',
        border: 'rgba(46, 204, 113, 0.45)',
      };
    case 'lan-direct':
      return {
        label: '局域网直连',
        shortLabel: '局域网直连',
        color: '#7CE6FC',
        bg: 'rgba(0, 180, 216, 0.18)',
        border: 'rgba(0, 180, 216, 0.5)',
      };
    case 'ipv6-direct':
      return {
        label: 'IPv6 直连',
        shortLabel: 'IPv6',
        color: '#5CE1FF',
        bg: 'rgba(0, 180, 216, 0.16)',
        border: 'rgba(92, 225, 255, 0.45)',
      };
    case 'ipv4-stun':
      return {
        label: 'IPv4 打洞',
        shortLabel: 'IPv4打洞',
        color: '#F4C461',
        bg: 'rgba(244, 162, 97, 0.16)',
        border: 'rgba(244, 162, 97, 0.45)',
      };
    case 'turn-relay':
      return {
        label: 'TURN 中继',
        shortLabel: 'TURN',
        color: '#FF9A76',
        bg: 'rgba(230, 57, 70, 0.16)',
        border: 'rgba(244, 162, 97, 0.55)',
      };
    case 'offline-lan':
      return {
        label: '离线 LAN',
        shortLabel: '离线LAN',
        color: '#36D97C',
        bg: 'rgba(54, 217, 124, 0.16)',
        border: 'rgba(54, 217, 124, 0.45)',
      };
    default:
      return {
        label: '连接中',
        shortLabel: '连接中',
        color: '#95ABC6',
        bg: 'rgba(149, 171, 198, 0.14)',
        border: 'rgba(149, 171, 198, 0.35)',
      };
  }
}

export function ConnectionPathBadge({
  path,
  compact = false,
}: {
  path: PeerConnectionPath;
  compact?: boolean;
}) {
  const meta = formatConnectionPath(path);
  return (
    <span
      className="inline-flex items-center rounded-[3px] px-1.5 py-[1px] text-[10px] font-semibold font-mono whitespace-nowrap"
      style={{
        color: meta.color,
        backgroundColor: meta.bg,
        border: `1px solid ${meta.border}`,
      }}
    >
      {compact ? meta.shortLabel : meta.label}
    </span>
  );
}
