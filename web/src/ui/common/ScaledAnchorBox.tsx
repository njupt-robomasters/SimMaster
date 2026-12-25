import React, { useEffect, useRef, useState } from 'react';

export type ScaledAnchor =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'
  | 'center';

export interface ScaledAnchorBoxProps {
  children: React.ReactNode;
  anchor?: ScaledAnchor;
  /** Explicit scale override; if omitted, auto-scales continuously from 1920x1080 viewport */
  scale?: number;
  referenceWidth?: number;
  referenceHeight?: number;
  minScale?: number;
  maxScale?: number;
  className?: string;
  style?: React.CSSProperties;
}

const ORIGIN_BY_ANCHOR: Record<ScaledAnchor, string> = {
  'top-left': 'top left',
  'top-center': 'top center',
  'top-right': 'top right',
  'bottom-left': 'bottom left',
  'bottom-center': 'bottom center',
  'bottom-right': 'bottom right',
  center: 'center center',
};

export function computeViewportHudScale(
  width: number,
  height: number,
  referenceWidth = 1920,
  referenceHeight = 1080,
  minScale = 0.5,
  maxScale = 2.0,
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 1;
  }
  const raw = Math.min(width / referenceWidth, height / referenceHeight);
  return Math.max(minScale, Math.min(maxScale, raw));
}

export function useViewportHudScale(
  referenceWidth = 1920,
  referenceHeight = 1080,
  minScale = 0.5,
  maxScale = 2.0,
): number {
  const [scale, setScale] = useState<number>(() => {
    if (typeof window === 'undefined') return 1;
    return computeViewportHudScale(
      window.innerWidth,
      window.innerHeight,
      referenceWidth,
      referenceHeight,
      minScale,
      maxScale,
    );
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => {
      const next = computeViewportHudScale(
        window.innerWidth,
        window.innerHeight,
        referenceWidth,
        referenceHeight,
        minScale,
        maxScale,
      );
      setScale((prev) => (Math.abs(prev - next) < 0.002 ? prev : next));
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [referenceWidth, referenceHeight, minScale, maxScale]);

  return scale;
}

/**
 * 1:1 Web port of native `SimMaster.DesignSystem.Controls.ScaledAnchorBox`:
 * Uniformly scales canonical 1920x1080 HUD clusters across 720p / 1080p / 1440p / 4K
 * while preserving exact scaled layout dimensions so anchored clusters never drift or clip.
 */
export function ScaledAnchorBox({
  children,
  anchor = 'top-left',
  scale: explicitScale,
  referenceWidth = 1920,
  referenceHeight = 1080,
  minScale = 0.5,
  maxScale = 2.0,
  className = '',
  style,
}: ScaledAnchorBoxProps) {
  const autoScale = useViewportHudScale(referenceWidth, referenceHeight, minScale, maxScale);
  const resolvedScale = Math.max(
    minScale,
    Math.min(maxScale, explicitScale !== undefined ? explicitScale : autoScale),
  );

  const innerRef = useRef<HTMLDivElement | null>(null);
  const [unscaled, setUnscaled] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w > 0 && h > 0) {
        setUnscaled((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children]);

  const isIdentity = Math.abs(resolvedScale - 1) < 0.002;
  const scaledW = unscaled ? Math.round(unscaled.w * resolvedScale * 100) / 100 : undefined;
  const scaledH = unscaled ? Math.round(unscaled.h * resolvedScale * 100) / 100 : undefined;

  return (
    <div
      className={`relative ${className}`}
      style={{
        width: scaledW !== undefined ? `${scaledW}px` : undefined,
        height: scaledH !== undefined ? `${scaledH}px` : undefined,
        ...style,
      }}
    >
      <div
        ref={innerRef}
        style={{
          position: unscaled ? 'absolute' : 'relative',
          top: unscaled ? 0 : undefined,
          left: unscaled ? 0 : undefined,
          transform: isIdentity ? undefined : `scale(${resolvedScale})`,
          transformOrigin: unscaled ? 'top left' : ORIGIN_BY_ANCHOR[anchor],
          willChange: isIdentity ? undefined : 'transform',
        }}
      >
        {children}
      </div>
    </div>
  );
}
