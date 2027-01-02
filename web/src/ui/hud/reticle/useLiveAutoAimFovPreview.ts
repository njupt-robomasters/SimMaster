import { useAppStore } from '@/store';

/**
 * Transient viewport-centered 4:3 Auto-Aim FOV reference preview value driven directly by
 * `TacticalNumberSlider` (`onPreviewChange`) via Zustand store — zero global DOM listeners
 * and zero `document.body` MutationObservers.
 */
export function useLiveAutoAimFovPreview(): number | null {
  return useAppStore((s) => s.autoAimFovPreviewDeg);
}
