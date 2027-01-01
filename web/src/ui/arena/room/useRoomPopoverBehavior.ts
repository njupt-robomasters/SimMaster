import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from 'react';

const ESC_BLOCKING_SELECTORS =
  '[data-keybind-capturing="true"], [data-identity-modal], [data-settings-overlay], [data-player-settings-panel], [data-quick-graphics-popover], [data-quick-sim-popover]';

export interface UseRoomPopoverBehaviorParams {
  expanded: boolean;
  hudScale: number;
  setExpanded: (next: boolean) => void;
  blockingModalOpen: boolean;
  triggerRef: RefObject<HTMLDivElement | null>;
  popoverRef: RefObject<HTMLDivElement | null>;
}

const EDGE_GAP = 12;

/** The trigger is scaled with the HUD, its portal uses viewport CSS pixels. */
export function roomPopoverBounds(
  trigger: Pick<DOMRect, 'left' | 'bottom' | 'width' | 'height'>,
  viewportWidth: number,
  viewportHeight: number,
) {
  const measured = trigger.width > 0 || trigger.height > 0;
  const top = measured ? Math.max(8, Math.round(trigger.bottom + 6)) : 52;
  const left = measured ? Math.max(8, Math.round(trigger.left)) : 12;
  const availableWidth = viewportWidth - left - EDGE_GAP;
  const availableHeight = viewportHeight - top - EDGE_GAP;
  return {
    top,
    left,
    maxWidth: `calc(100vw - ${left + EDGE_GAP}px)`,
    maxHeight: `calc(100dvh - ${top + EDGE_GAP}px)`,
    splitSettings: availableWidth >= 800 && availableHeight < 800,
  };
}

/**
 * Manages portal anchor coordinates, blocking-modal auto-dismiss, outside pointer-down dismiss,
 * and priority-ordered Escape handling for `HudRoomPanel`.
 */
export function useRoomPopoverBehavior({
  expanded,
  hudScale,
  setExpanded,
  blockingModalOpen,
  triggerRef,
  popoverRef,
}: UseRoomPopoverBehaviorParams) {
  const [anchorPos, setAnchorPos] = useState(() => roomPopoverBounds(
    { left: 0, bottom: 0, width: 0, height: 0 }, 0, 0,
  ));

  const updateAnchorPos = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const next = roomPopoverBounds(el.getBoundingClientRect(), window.innerWidth, window.innerHeight);
    setAnchorPos((prev) => prev.left === next.left && prev.top === next.top &&
      prev.splitSettings === next.splitSettings ? prev : next);
  }, [triggerRef]);

  // A resize event still sees the previous HUD transform. Measure after React commits the new scale.
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!expanded || !trigger) return;
    updateAnchorPos();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateAnchorPos);
    observer?.observe(trigger);
    window.addEventListener('resize', updateAnchorPos);
    window.addEventListener('scroll', updateAnchorPos);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateAnchorPos);
      window.removeEventListener('scroll', updateAnchorPos);
    };
  }, [expanded, hudScale, triggerRef, updateAnchorPos]);

  useEffect(() => {
    if (blockingModalOpen && expanded) setExpanded(false);
  }, [blockingModalOpen, expanded, setExpanded]);

  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t || triggerRef.current?.contains(t) || popoverRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest('[data-member-uid-popover]')) return;
      setExpanded(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || blockingModalOpen) return;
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
  }, [expanded, blockingModalOpen, triggerRef, popoverRef, setExpanded]);

  return anchorPos;
}
