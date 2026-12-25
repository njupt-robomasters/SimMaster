import { useEffect, useState } from 'react';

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
