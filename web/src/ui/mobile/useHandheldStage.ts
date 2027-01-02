import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { measureLogicalViewportSize } from '@/app/PhoneViewport';
import type { RobotControllerActionSpec } from '@/contracts';
import { resolveHandheldLayout, type HandheldPreset, type StageSize } from './handheldLayout';
import { useTouchViewport } from './touchViewport';

const EMPTY_ACTIONS: readonly RobotControllerActionSpec[] = [];

/** The element is inset via `--sm-safe-*`. Its logical size excludes notches and home bars even under 90° rotation. */
export function useHandheldStage(
  preset: HandheldPreset,
  override?: StageSize,
  actions: readonly RobotControllerActionSpec[] = EMPTY_ACTIONS,
) {
  const ref = useRef<HTMLDivElement>(null);
  const viewport = useTouchViewport(override);
  const [measured, setMeasured] = useState<StageSize>();
  useLayoutEffect(() => {
    const node = ref.current;
    if (override || !node) return;
    const measure = () => {
      const next = measureLogicalViewportSize(node);
      if (next) {
        setMeasured((old) => (old?.width === next.width && old?.height === next.height ? old : next));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [override, viewport.width, viewport.height]);

  // Drop stale pre-rotation measurements immediately on render so frame 1 never flashes physical portrait dimensions.
  const orientationMatches = measured
    ? (measured.width >= measured.height) === (viewport.width >= viewport.height)
    : false;
  const size = override ?? (orientationMatches ? measured : undefined) ?? viewport;
  const { width, height } = size;
  const widgets = useMemo(
    () => resolveHandheldLayout(preset, { width, height }, actions),
    [preset, width, height, actions],
  );
  return { ref, size, widgets };
}
