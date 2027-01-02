import { useEffect, useState } from 'react';
import { isLandscapeFallback, subscribePhoneViewport } from '@/app/PhoneViewport';

export interface ViewportSize {
  width: number;
  height: number;
}

function isRotatedLandscapeFallback(): boolean {
  if (isLandscapeFallback()) return true;
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    document.documentElement.hasAttribute('data-landscape-fallback') &&
    window.innerHeight > window.innerWidth
  );
}

export function readTouchViewport(): ViewportSize {
  if (typeof window === 'undefined') return { width: 844, height: 390 };
  const fallback = isRotatedLandscapeFallback();
  const rawW = fallback ? window.innerHeight : window.innerWidth;
  const rawH = fallback ? window.innerWidth : window.innerHeight;
  return {
    width: Math.max(320, rawW || 844),
    height: Math.max(240, rawH || 390),
  };
}

export function useTouchViewport(override?: ViewportSize): ViewportSize {
  const [size, setSize] = useState(() => override ?? readTouchViewport());
  useEffect(() => {
    if (override) {
      setSize(override);
      return;
    }
    if (typeof window === 'undefined') return;
    const onResize = () => {
      const next = readTouchViewport();
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    onResize();
    window.addEventListener('resize', onResize);
    const unsubPhone = subscribePhoneViewport(onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      unsubPhone();
    };
  }, [override?.width, override?.height]);
  return override ?? size;
}
