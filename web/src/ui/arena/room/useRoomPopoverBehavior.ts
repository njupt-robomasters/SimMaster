import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';

const ESC_BLOCKING_SELECTORS =
  '[data-keybind-capturing="true"], [data-identity-modal], [data-settings-overlay], [data-player-settings-panel], [data-quick-graphics-popover], [data-quick-sim-popover], [data-mesh-topology-window]';

export interface UseRoomPopoverBehaviorParams {
  expanded: boolean;
  hudScale: number;
  setExpanded: (next: boolean) => void;
  topologyOpen: boolean;
  blockingModalOpen: boolean;
  triggerRef: RefObject<HTMLDivElement | null>;
  popoverRef: RefObject<HTMLDivElement | null>;
}

/**
 * Manages portal anchor coordinates, blocking-modal auto-dismiss, outside pointer-down dismiss,
 * and priority-ordered Escape handling for `HudRoomPanel`.
 */
export function useRoomPopoverBehavior({
  expanded,
  hudScale,
  setExpanded,
  topologyOpen,
  blockingModalOpen,
  triggerRef,
  popoverRef,
}: UseRoomPopoverBehaviorParams): { top: number; left: number } {
  const [anchorPos, setAnchorPos] = useState({ top: 52, left: 12 });

  const updateAnchorPos = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    setAnchorPos(
      rect.width > 0 || rect.height > 0
        ? { top: Math.max(8, Math.round(rect.bottom + 6)), left: Math.max(8, Math.round(rect.left)) }
        : { top: 52, left: 12 },
    );
  }, [triggerRef]);

  // A resize event still sees the previous HUD transform. Measure after React commits the new scale.
  useLayoutEffect(() => {
    if (!expanded) return;
    updateAnchorPos();
    window.addEventListener('scroll', updateAnchorPos, true);
    return () => window.removeEventListener('scroll', updateAnchorPos, true);
  }, [expanded, hudScale, updateAnchorPos]);

  useEffect(() => {
    if (blockingModalOpen && expanded) setExpanded(false);
  }, [blockingModalOpen, expanded, setExpanded]);

  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t || triggerRef.current?.contains(t) || popoverRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest('[data-mesh-topology-window], [data-member-uid-popover]')) return;
      setExpanded(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || topologyOpen || blockingModalOpen) return;
      const t = e.target;
      if (
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLInputElement && !['range', 'checkbox', 'radio', 'button'].includes(t.type))
      ) {
        return;
      }
      if (typeof document !== 'undefined' && document.querySelector(ESC_BLOCKING_SELECTORS)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [expanded, topologyOpen, blockingModalOpen, triggerRef, popoverRef, setExpanded]);

  return anchorPos;
}
