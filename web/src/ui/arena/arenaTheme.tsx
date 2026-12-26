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
  consoleSurface: 'rgba(24, 29, 37, 0.93)',
  consoleBorder: '#4B5B70',
  border: '#334964',
  borderBright: '#4A6B92',
  borderPill: '#3888C5',
  borderSoft: '#24354B',
  divider: '#253852',
  red: '#E63946',
  redBright: '#FF4D5A',
  redTeam: '#EE3026',
  blue: '#00B4D8',
  blueCyan: '#38C8E8',
  blueTeam: '#18A6E8',
  blueBright: '#7CE6FC',
  amber: '#F4A261',
  gold: '#F4C461',
  green: '#2ECC71',
  greenBright: '#36D97C',
  refereeGreen: '#3AA886',
  propsAmber: '#D69848',
  textPrimary: '#F1F6FC',
  textSecondary: '#95ABC6',
  textDim: '#5F7591',
} as const;

/**
 * Resolves live FPS color relative to the configured FPS cap (`30 / 60 / 120 / 0=unlimited`):
 * - Green (`#36D97C`): meets target cap (`>= min(cap - 2, floor(cap * 0.90))`; `>= 54` when unlimited)
 * - Amber (`#F4C461`): moderate drop (`>= cap * 0.65`; `>= 30` when unlimited) or unmeasured
 * - Red (`#E63946`): severe drop (`< cap * 0.65`; `< 30` when unlimited)
 */
export function getFpsStatusColor(fps: number, fpsLimit: number): string {
  if (!Number.isFinite(fps) || fps <= 0.5) return SM_THEME.gold;
  const rounded = Math.round(fps);
  if (fpsLimit > 0) {
    const greenFloor = Math.min(fpsLimit - 2, Math.floor(fpsLimit * 0.9));
    if (rounded >= greenFloor) return SM_THEME.greenBright;
    if (rounded >= fpsLimit * 0.65) return SM_THEME.gold;
    return SM_THEME.red;
  }
  if (rounded >= 54) return SM_THEME.greenBright;
  if (rounded >= 30) return SM_THEME.gold;
  return SM_THEME.red;
}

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
      className={`flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85 ${className}`}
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
  accentColor?: string;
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
  accentColor = SM_THEME.blue,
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

export interface TacticalActionBtnProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'amber' | 'success';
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
  const palette: Record<
    NonNullable<TacticalActionBtnProps['variant']>,
    { bg: string; border: string; fg: string; bold?: boolean }
  > = {
    primary: { bg: '#009EC0', border: '#7EE7FC', fg: '#060B12', bold: true },
    secondary: active
      ? { bg: 'rgba(0, 180, 216, 0.24)', border: '#00B4D8', fg: '#FFFFFF' }
      : { bg: 'rgba(30, 47, 68, 0.85)', border: '#364D68', fg: '#F1F7FD' },
    ghost: active
      ? { bg: 'rgba(0, 180, 216, 0.24)', border: '#00B4D8', fg: '#FFFFFF' }
      : { bg: 'rgba(17, 26, 41, 0.72)', border: '#334A66', fg: '#F1F6FC' },
    danger: { bg: 'rgba(217, 54, 68, 0.20)', border: '#E63946', fg: '#FF8C96' },
    amber: { bg: '#EE9B52', border: '#FFD0A3', fg: '#080D15', bold: true },
    success: { bg: 'rgba(46, 204, 113, 0.24)', border: '#36D97C', fg: '#E8FFF2', bold: true },
  };
  const p = palette[variant];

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
