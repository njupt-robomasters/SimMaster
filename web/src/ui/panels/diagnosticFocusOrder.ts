import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import type { AppStoreData } from '@/store/appState';
import { Z_INDEX } from '@/ui/common/zIndex';

export type DiagnosticWindowId = 'vt13' | 'oscilloscope' | 'positionIndicators';

export const DIAGNOSTIC_BASE_Z_INDEX = Z_INDEX.diagnosticBase;

const DEFAULT_ORDER: readonly DiagnosticWindowId[] = [
  'vt13',
  'oscilloscope',
  'positionIndicators',
];

let windowOrder: DiagnosticWindowId[] = [...DEFAULT_ORDER];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Moves the given floating diagnostic window to the top of the diagnostic tier (`37..39`). */
export function bringDiagnosticWindowToFront(id: DiagnosticWindowId): void {
  const idx = windowOrder.indexOf(id);
  if (idx === -1 || idx === windowOrder.length - 1) return;
  windowOrder = [...windowOrder.slice(0, idx), ...windowOrder.slice(idx + 1), id];
  emit();
}

/** Returns bottom-to-top ordering of the floating diagnostic windows. */
export function getDiagnosticWindowOrder(): readonly DiagnosticWindowId[] {
  return windowOrder;
}

/** Returns the current z-index (`37..39`) for a floating diagnostic window. */
export function getDiagnosticWindowZIndex(id: DiagnosticWindowId): number {
  const idx = windowOrder.indexOf(id);
  return DIAGNOSTIC_BASE_Z_INDEX + (idx >= 0 ? idx : 0);
}

/** Resets diagnostic window stacking order back to default (primarily for deterministic tests). */
export function resetDiagnosticWindowOrder(): void {
  windowOrder = [...DEFAULT_ORDER];
  emit();
}

/**
 * Shared predicate matching `App.tsx`'s mount condition for floating robot diagnostic tools
 * (`Vt13Overlay`, `OscilloscopeOverlay`, `PositionIndicatorsOverlay`).
 */
export function canShowRobotTools(
  state: Pick<AppStoreData, 'handheld' | 'selectedTeam' | 'selectedRobotId' | 'matchSnapshot'>,
): boolean {
  if (state.handheld || state.selectedTeam === 'spectator' || state.selectedRobotId <= 0) {
    return false;
  }
  const snap = state.matchSnapshot;
  return !snap || !playerScreenMask(snap.stage, snap.robots.find((r) => r.robotId === state.selectedRobotId));
}

/**
 * Subscribes a floating diagnostic window to its live z-index within `37..39`
 * (strictly below all modals and top-bar popovers) and brings it to front when opened or clicked.
 */
export function useDiagnosticWindowZIndex(id: DiagnosticWindowId, isOpen: boolean) {
  const zIndex = useSyncExternalStore(
    subscribe,
    () => getDiagnosticWindowZIndex(id),
    () => getDiagnosticWindowZIndex(id),
  );

  useEffect(() => {
    if (isOpen) {
      bringDiagnosticWindowToFront(id);
    }
  }, [id, isOpen]);

  const bringToFront = useCallback(() => {
    bringDiagnosticWindowToFront(id);
  }, [id]);

  return { zIndex, bringToFront };
}
