import { useEffect, useState, type HTMLAttributes } from 'react';
import { SM_THEME } from './theme/palette';

export { SM_THEME, getFpsStatusColor } from './theme/palette';
export {
  DualSegmentUsageBar, computeDualSegmentPercents,
  type DualSegmentPercents, type DualSegmentUsageBarProps,
} from './theme/DualSegmentUsageBar';
export {
  NativeSegmentedSelector, TacticalActionBtn, TacticalToggleSwitch,
  type NativeSegmentedOption, type NativeSegmentedSelectorProps,
  type TacticalActionBtnProps, type TacticalToggleSwitchProps,
} from './theme/ArenaControls';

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

export interface ArenaChamferFrameProps extends HTMLAttributes<HTMLDivElement> {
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
