import { useFloatingWindow } from '@/ui/common/useFloatingWindow';

const SCOPE_WINDOW_CONFIG = {
  defaultPos: { x: 56, y: 60 },
  defaultSize: { width: 1120, height: 556 },
  minWidth: 760,
  minHeight: 380,
  viewportMargin: 8,
  /** Keep oscilloscope bottom >= 44px above viewport bottom so it never covers the 36px ControlHintStrip. */
  bottomClearance: 44,
};

export function useScopeWindow() {
  return useFloatingWindow(SCOPE_WINDOW_CONFIG);
}
