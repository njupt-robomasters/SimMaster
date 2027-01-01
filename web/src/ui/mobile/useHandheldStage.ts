import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { resolveHandheldLayout, type HandheldPreset, type StageSize } from './handheldLayout';
import { useTouchViewport } from './touchViewport';

/** The element is inset using env(safe-area-inset-*). Its own size excludes the cutout and home indicator. */
export function useHandheldStage(preset: HandheldPreset, override?: StageSize) {
  const ref = useRef<HTMLDivElement>(null);
  const viewport = useTouchViewport(override);
  const [measured, setMeasured] = useState<StageSize>();
  useLayoutEffect(() => {
    const node = ref.current;
    if (override || !node) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = node;
      if (width && height) setMeasured((old) => old?.width === width && old?.height === height ? old : { width, height });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [override, viewport.width, viewport.height]);
  const size = override ?? measured ?? viewport;
  const { width, height } = size;
  const widgets = useMemo(() => resolveHandheldLayout(preset, { width, height }), [preset, width, height]);
  return { ref, size, widgets };
}
