import React, { useEffect, useId, useRef, useState } from 'react';

export type ChamferAccent = 'sky' | 'cyan' | 'red' | 'blue' | 'amber' | 'gold' | 'emerald' | 'slate';
export type ChamferAccentEdge = 'left' | 'top' | 'bottom' | 'none';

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
 * 45-degree TOP-RIGHT & BOTTOM-LEFT chamfered tactical surface with crisp 1px SVG
 * bevel border, subtle top glass sheen, optional glowing accent edge, and L-brackets.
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
  className = '',
  style,
  children,
  ...rest
}: ChamferPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sheenId = useId();
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const resolvedCut = chamferSize ?? cutSize ?? 12;
  const resolvedAccent = accentColor ?? ACCENT_HEX[accent];
  const resolvedBorder = borderColor ?? BORDER_HEX[accent];
  const clipPath = buildChamferClipPath(
    resolvedCut,
    cutTopLeft,
    cutTopRight,
    cutBottomRight,
    cutBottomLeft,
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { w, h } = size;
  const clampedCut = w > 4 && h > 4 ? Math.max(0, Math.min(resolvedCut, Math.min(w, h) * 0.45)) : 0;
  const bracketLen = 10;

  return (
    <div
      ref={containerRef}
      className={`relative backdrop-blur-md text-[#F0F4F8] ${className}`}
      style={{
        clipPath,
        backgroundColor: surfaceColor,
        ...style,
      }}
      {...rest}
    >
      {/* Crisp pixel-accurate SVG chamfer border, glass sheen, accent bar & L-brackets */}
      {w > 4 && h > 4 && (
        <svg
          aria-hidden="true"
          width={w}
          height={h}
          viewBox={`0 0 ${w} ${h}`}
          className="pointer-events-none absolute inset-0 w-full h-full z-20 overflow-visible"
        >
          {sheen && (
            <defs>
              <linearGradient id={sheenId} x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0" />
                <stop offset="28%" stopColor="#FFFFFF" stopOpacity="0.14" />
                <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.04" />
              </linearGradient>
            </defs>
          )}

          {/* Subtle top glass sheen hairline */}
          {sheen && (
            <line
              x1={cutTopLeft ? clampedCut : 2}
              y1={1.25}
              x2={Math.max(2, w - (cutTopRight ? clampedCut : 2))}
              y2={1.25}
              stroke={`url(#${sheenId})`}
              strokeWidth={1}
            />
          )}

          {/* Exact 1px chamfer border following TR+BL 45 deg bevels */}
          <polygon
            points={buildChamferSvgPoints(
              w,
              h,
              clampedCut,
              cutTopLeft,
              cutTopRight,
              cutBottomRight,
              cutBottomLeft,
              0.6,
            )}
            fill="none"
            stroke={resolvedBorder}
            strokeWidth={1}
          />

          {/* Luminous accent edge bar */}
          {accentEdge === 'left' && (
            <>
              <rect
                x={0}
                y={cutTopLeft ? clampedCut : 0}
                width={3}
                height={Math.max(0, h - (cutTopLeft ? clampedCut : 0) - (cutBottomLeft ? clampedCut : 0))}
                fill={resolvedAccent}
              />
              <rect
                x={3}
                y={cutTopLeft ? clampedCut : 0}
                width={6}
                height={Math.max(0, h - (cutTopLeft ? clampedCut : 0) - (cutBottomLeft ? clampedCut : 0))}
                fill={resolvedAccent}
                opacity={0.12}
              />
            </>
          )}
          {accentEdge === 'top' && (
            <rect
              x={cutTopLeft ? clampedCut : 0}
              y={0}
              width={Math.max(0, w - (cutTopLeft ? clampedCut : 0) - (cutTopRight ? clampedCut : 0))}
              height={2.5}
              fill={resolvedAccent}
            />
          )}
          {accentEdge === 'bottom' && (
            <rect
              x={cutBottomLeft ? clampedCut : 0}
              y={Math.max(0, h - 2.5)}
              width={Math.max(0, w - (cutBottomLeft ? clampedCut : 0) - (cutBottomRight ? clampedCut : 0))}
              height={2.5}
              fill={resolvedAccent}
            />
          )}

          {/* Optional tactical L-brackets on uncut corners */}
          {showBrackets && (
            <g stroke={resolvedAccent} strokeWidth={1.6} fill="none" strokeLinecap="square">
              {!cutTopLeft && <polyline points={`0.8,${bracketLen} 0.8,0.8 ${bracketLen},0.8`} />}
              {!cutBottomRight && (
                <polyline
                  points={`${(w - bracketLen).toFixed(1)},${(h - 0.8).toFixed(1)} ${(w - 0.8).toFixed(1)},${(h - 0.8).toFixed(1)} ${(w - 0.8).toFixed(1)},${(h - bracketLen).toFixed(1)}`}
                />
              )}
            </g>
          )}
        </svg>
      )}

      {(header || headerRight) && (
        <div className="relative z-10 flex items-center justify-between gap-3 px-4 py-2.5 border-b border-[#24354B] bg-[#0B101A]/55">
          <div className="flex items-center gap-2 min-w-0 font-semibold text-xs tracking-wider uppercase text-[#F0F4F8]">
            {header}
          </div>
          {headerRight && <div className="flex items-center gap-2 shrink-0">{headerRight}</div>}
        </div>
      )}
      <div className={`relative z-10 ${bodyClassName}`}>{children}</div>
    </div>
  );
}
