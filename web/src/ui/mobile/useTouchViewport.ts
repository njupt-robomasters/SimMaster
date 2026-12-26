import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

export const SAFE_AREA_STYLE: CSSProperties = {
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingRight: 'env(safe-area-inset-right, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
  paddingLeft: 'env(safe-area-inset-left, 0px)',
};

interface ViewportSize { width: number; height: number }

/** Both editing and gameplay use the same inner box after the parent's safe-area padding. */
export function useTouchViewport(visible: boolean, override?: ViewportSize) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<ViewportSize>(() => ({
    width: globalThis.innerWidth || 844,
    height: globalThis.innerHeight || 390,
  }));

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!visible || !stage || override) return;
    const measure = () => {
      const { width, height } = stage.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      setSize(prev => prev.width === width && prev.height === height ? prev : { width, height });
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(stage);
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [visible, override?.width, override?.height]);

  return { stageRef, viewport: override ?? size };
}

/** A gesture can end without pointerup when the OS takes focus or rotates the device. */
export function useGestureReset(visible: boolean, viewport: ViewportSize, reset: () => void) {
  useLayoutEffect(() => {
    if (!visible) return;
    const onHidden = () => { if (document.hidden) reset(); };
    window.addEventListener('blur', reset);
    window.addEventListener('pagehide', reset);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('blur', reset);
      window.removeEventListener('pagehide', reset);
      document.removeEventListener('visibilitychange', onHidden);
      reset();
    };
  }, [visible, viewport.width, viewport.height, reset]);
}
