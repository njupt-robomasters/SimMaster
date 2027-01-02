import React, { useMemo } from 'react';
import { SM_THEME } from './themePalette';

export type ChamferAccent = 'sky' | 'cyan' | 'red' | 'blue' | 'amber' | 'gold' | 'emerald' | 'slate';
export type ChamferAccentEdge = 'left' | 'top' | 'bottom' | 'none';

/**
 * Exact native `ChamferFrame.cs` Top-Right + Bottom-Left 45° chamfer clip-path.
 */
export function trBlChamferClipPath(cutPx = 10): string {
  const c = Math.max(0, Math.round(cutPx));
  return `polygon(0 0, calc(100% - ${c}px) 0, 100% ${c}px, 100% 100%, ${c}px 100%, 0 calc(100% - ${c}px))`;
}

export interface ChamferPanelProps extends React.HTMLAttributes<HTMLDivElement> {
  accent?: ChamferAccent;
  /** Alias for `cutSize` matching native ChamferFrame naming */
  chamferSize?: number;
  cutSize?: number;
  /** Native ChamferFrame corner booleans (default: TR + BL cut at 45 deg) */
  cutTopLeft?: boolean;
  cutTopRight?: boolean;
  cutBottomRight?: boolean;
  cutBottomLeft?: boolean;
  /** Luminous 3px accent edge bar */
  accentEdge?: ChamferAccentEdge;
  /** Optional explicit hex accent override */
  accentColor?: string;
  /** Optional explicit border stroke color override */
  borderColor?: string;
  /** Optional explicit background fill color override */
  surfaceColor?: string;
  /** Subtle L-brackets on uncut TL & BR corners */
  showBrackets?: boolean;
  /** Subtle top white glass sheen hairline */
  sheen?: boolean;
  header?: React.ReactNode;
  headerRight?: React.ReactNode;
  bodyClassName?: string;
  /** Render children directly inside the chamfered container (no extra inner wrapper div). */
  unwrapBody?: boolean;
}

const ACCENT_HEX: Record<ChamferAccent, string> = {
  sky: '#38BDF8',
  cyan: '#00B4D8',
  red: '#E63946',
  blue: '#00B4D8',
  amber: '#F4A261',
  gold: '#F4A261',
  emerald: '#2ECC71',
  slate: '#334964',
};

const BORDER_HEX: Record<ChamferAccent, string> = {
  sky: '#38BDF855',
  cyan: '#334964',
  red: '#E6394677',
  blue: '#00B4D866',
  amber: '#F4A26177',
  gold: '#F4A26177',
  emerald: '#2ECC7166',
  slate: '#334964',
};

export function buildChamferClipPath(
  cut: number,
  tl: boolean,
  tr: boolean,
  br: boolean,
  bl: boolean,
): string {
  const c = Math.max(0, cut);
  const pts: string[] = [];
  pts.push(tl ? `${c}px 0` : '0 0');
  if (tr) {
    pts.push(`calc(100% - ${c}px) 0`, `100% ${c}px`);
  } else {
    pts.push('100% 0');
  }
  if (br) {
    pts.push(`100% calc(100% - ${c}px)`, `calc(100% - ${c}px) 100%`);
  } else {
    pts.push('100% 100%');
  }
  if (bl) {
    pts.push(`${c}px 100%`, `0 calc(100% - ${c}px)`);
  } else {
    pts.push('0 100%');
  }
  if (tl) {
    pts.push(`0 ${c}px`);
  }
  return `polygon(${pts.join(', ')})`;
}

export function buildChamferSvgPoints(
  w: number,
  h: number,
  cut: number,
  tl: boolean,
  tr: boolean,
  br: boolean,
  bl: boolean,
  inset = 0.5,
): string {
  const c = Math.max(0, Math.min(cut, Math.min(w, h) * 0.45));
  const x0 = inset;
  const y0 = inset;
  const x1 = Math.max(inset, w - inset);
  const y1 = Math.max(inset, h - inset);
  const ci = Math.max(0, c - inset * 0.35);

  const pts: Array<[number, number]> = [];
  pts.push(tl ? [x0 + ci, y0] : [x0, y0]);
  if (tr) {
    pts.push([x1 - ci, y0], [x1, y0 + ci]);
  } else {
    pts.push([x1, y0]);
  }
  if (br) {
    pts.push([x1, y1 - ci], [x1 - ci, y1]);
  } else {
    pts.push([x1, y1]);
  }
  if (bl) {
    pts.push([x0 + ci, y1], [x0, y1 - ci]);
  } else {
    pts.push([x0, y1]);
  }
  if (tl) {
    pts.push([x0, y0 + ci]);
  }
  return pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
}

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.ChamferFrame`:
 * Pure-CSS 45-degree chamfered tactical surface with crisp bevel border hairlines,
 * top glass sheen, optional luminous accent edge bar, and corner L-brackets.
 * Zero per-instance `ResizeObserver`, zero `offsetWidth`/`offsetHeight` reflows.
 */
export function ChamferPanel({
  accent = 'slate',
  chamferSize,
  cutSize,
  cutTopLeft = false,
  cutTopRight = true,
  cutBottomRight = false,
  cutBottomLeft = true,
  accentEdge = 'none',
  accentColor,
  borderColor,
  surfaceColor = 'rgba(15, 22, 34, 0.82)',
  showBrackets = false,
  sheen = true,
  header,
  headerRight,
  bodyClassName = 'p-4',
  unwrapBody = false,
  className = '',
  style,
  children,
  ...rest
}: ChamferPanelProps) {
  const resolvedCut = Math.max(0, chamferSize ?? cutSize ?? 12);
  const resolvedAccent = accentColor ?? ACCENT_HEX[accent];
  const resolvedBorder = borderColor ?? BORDER_HEX[accent];
  const clipPath = useMemo(
    () => buildChamferClipPath(resolvedCut, cutTopLeft, cutTopRight, cutBottomRight, cutBottomLeft),
    [resolvedCut, cutTopLeft, cutTopRight, cutBottomRight, cutBottomLeft],
  );

  // Build pure-CSS 1px diagonal bevel lines for each active chamfered corner.
  const bevelSize = resolvedCut > 0 ? `${resolvedCut}px` : '0px';
  const diagStop = Math.max(0, resolvedCut * Math.SQRT1_2 - 0.8).toFixed(2);
  const diagEnd = (resolvedCut * Math.SQRT1_2 + 0.6).toFixed(2);

  return (
    <div
      className={`relative backdrop-blur-md text-[#F0F4F8] ${className}`}
      style={{
        clipPath,
        backgroundColor: surfaceColor,
        boxShadow: `inset 0 0 0 1px ${resolvedBorder}`,
        ...style,
      }}
      {...rest}
    >
      {/* Pure-CSS 1px 45-degree chamfer bevel lines */}
      {resolvedCut > 0 && cutTopRight && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-0 z-20"
          style={{
            width: bevelSize,
            height: bevelSize,
            background: `linear-gradient(225deg, transparent ${diagStop}px, ${resolvedBorder} ${diagStop}px, ${resolvedBorder} ${diagEnd}px, transparent ${diagEnd}px)`,
          }}
        />
      )}
      {resolvedCut > 0 && cutBottomLeft && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 left-0 z-20"
          style={{
            width: bevelSize,
            height: bevelSize,
            background: `linear-gradient(45deg, transparent ${diagStop}px, ${resolvedBorder} ${diagStop}px, ${resolvedBorder} ${diagEnd}px, transparent ${diagEnd}px)`,
          }}
        />
      )}
      {resolvedCut > 0 && cutTopLeft && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 z-20"
          style={{
            width: bevelSize,
            height: bevelSize,
            background: `linear-gradient(135deg, transparent ${diagStop}px, ${resolvedBorder} ${diagStop}px, ${resolvedBorder} ${diagEnd}px, transparent ${diagEnd}px)`,
          }}
        />
      )}
      {resolvedCut > 0 && cutBottomRight && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 right-0 z-20"
          style={{
            width: bevelSize,
            height: bevelSize,
            background: `linear-gradient(315deg, transparent ${diagStop}px, ${resolvedBorder} ${diagStop}px, ${resolvedBorder} ${diagEnd}px, transparent ${diagEnd}px)`,
          }}
        />
      )}

      {/* Subtle top glass sheen hairline */}
      {sheen && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-[1px] h-[1px] z-20"
          style={{
            left: cutTopLeft ? resolvedCut : 2,
            right: cutTopRight ? resolvedCut : 2,
            background:
              'linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.14) 28%, rgba(255,255,255,0.04) 100%)',
          }}
        />
      )}

      {/* Luminous accent edge bar */}
      {accentEdge === 'left' && (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-0 w-[3px] z-20"
            style={{
              top: cutTopLeft ? resolvedCut : 0,
              bottom: cutBottomLeft ? resolvedCut : 0,
              backgroundColor: resolvedAccent,
            }}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-[3px] w-[6px] z-20"
            style={{
              top: cutTopLeft ? resolvedCut : 0,
              bottom: cutBottomLeft ? resolvedCut : 0,
              backgroundColor: resolvedAccent,
              opacity: 0.12,
            }}
          />
        </>
      )}
      {accentEdge === 'top' && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 h-[2.5px] z-20"
          style={{
            left: cutTopLeft ? resolvedCut : 0,
            right: cutTopRight ? resolvedCut : 0,
            backgroundColor: resolvedAccent,
          }}
        />
      )}
      {accentEdge === 'bottom' && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 h-[2.5px] z-20"
          style={{
            left: cutBottomLeft ? resolvedCut : 0,
            right: cutBottomRight ? resolvedCut : 0,
            backgroundColor: resolvedAccent,
          }}
        />
      )}

      {/* Optional tactical L-brackets on uncut corners */}
      {showBrackets && !cutTopLeft && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 w-[10px] h-[10px] z-20"
          style={{
            borderTop: `1.6px solid ${resolvedAccent}`,
            borderLeft: `1.6px solid ${resolvedAccent}`,
          }}
        />
      )}
      {showBrackets && !cutBottomRight && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 right-0 w-[10px] h-[10px] z-20"
          style={{
            borderBottom: `1.6px solid ${resolvedAccent}`,
            borderRight: `1.6px solid ${resolvedAccent}`,
          }}
        />
      )}

      {(header || headerRight) && (
        <div className="relative z-10 flex items-center justify-between gap-3 px-4 py-2.5 border-b border-[#24354B] bg-[#0B101A]/55">
          <div className="flex items-center gap-2 min-w-0 font-semibold text-xs tracking-wider uppercase text-[#F0F4F8]">
            {header}
          </div>
          {headerRight && <div className="flex items-center gap-2 shrink-0">{headerRight}</div>}
        </div>
      )}
      {unwrapBody && !header && !headerRight ? children : (
        <div className={`relative z-10 ${bodyClassName}`}>{children}</div>
      )}
    </div>
  );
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
  ...rest
}: ArenaChamferFrameProps) {
  return (
    <ChamferPanel
      cutSize={cutSize}
      accentColor={accentColor}
      accentEdge={accentEdge}
      showBrackets={showBrackets}
      surfaceColor={surfaceColor}
      borderColor={borderColor}
      unwrapBody
      className={`shadow-[0_12px_36px_rgba(2,6,14,0.72)] ${className}`}
      {...rest}
    />
  );
}
