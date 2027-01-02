import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

const SCOPE_MIN_WIDTH = 760;
const SCOPE_MIN_HEIGHT = 380;
const SCOPE_DEFAULT_WIDTH = 1120;
const SCOPE_DEFAULT_HEIGHT = 556;
const SCOPE_VIEWPORT_MARGIN = 8;
/** Keep oscilloscope bottom >= 44px above viewport bottom so it never covers the 36px ControlHintStrip. */
const SCOPE_BOTTOM_CLEARANCE = 44;

function clampScopePosToViewport(
  posX: number,
  posY: number,
  width: number,
  height: number,
): { x: number; y: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const maxX = Math.max(
    SCOPE_VIEWPORT_MARGIN,
    vw - Math.min(width, vw) - SCOPE_VIEWPORT_MARGIN,
  );
  const maxY = Math.max(
    SCOPE_VIEWPORT_MARGIN,
    vh - Math.min(height, vh - SCOPE_BOTTOM_CLEARANCE) - SCOPE_BOTTOM_CLEARANCE,
  );
  return {
    x: Math.round(Math.max(SCOPE_VIEWPORT_MARGIN, Math.min(maxX, posX))),
    y: Math.round(Math.max(SCOPE_VIEWPORT_MARGIN, Math.min(maxY, posY))),
  };
}

function clampScopeSizeToViewport(
  width: number,
  height: number,
  posX: number,
  posY: number,
): { width: number; height: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const maxW = Math.max(SCOPE_MIN_WIDTH, vw - posX - SCOPE_VIEWPORT_MARGIN);
  const maxH = Math.max(SCOPE_MIN_HEIGHT, vh - posY - SCOPE_BOTTOM_CLEARANCE);
  return {
    width: Math.round(Math.max(SCOPE_MIN_WIDTH, Math.min(maxW, width))),
    height: Math.round(Math.max(SCOPE_MIN_HEIGHT, Math.min(maxH, height))),
  };
}

export function useScopeWindow() {
  const dragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const resizeRef = useRef<{
    startX: number;
    startY: number;
    originW: number;
    originH: number;
  } | null>(null);
  const [panelPos, setPanelPos] = useState(() => {
    const initialSize = clampScopeSizeToViewport(SCOPE_DEFAULT_WIDTH, SCOPE_DEFAULT_HEIGHT, 56, 60);
    return clampScopePosToViewport(56, 60, initialSize.width, initialSize.height);
  });
  const [panelSize, setPanelSize] = useState(() => {
    const initialSize = clampScopeSizeToViewport(SCOPE_DEFAULT_WIDTH, SCOPE_DEFAULT_HEIGHT, 56, 60);
    const initialPos = clampScopePosToViewport(56, 60, initialSize.width, initialSize.height);
    return clampScopeSizeToViewport(SCOPE_DEFAULT_WIDTH, SCOPE_DEFAULT_HEIGHT, initialPos.x, initialPos.y);
  });
  const panelBoundsRef = useRef({ pos: panelPos, size: panelSize });
  panelBoundsRef.current = { pos: panelPos, size: panelSize };
  const interactionCleanupRef = useRef<(() => void) | null>(null);

  const stopInteractionListeners = useCallback(() => {
    interactionCleanupRef.current?.();
    interactionCleanupRef.current = null;
  }, []);

  // Attach global pointermove/up/cancel/blur listeners strictly while dragging or resizing.
  const ensureInteractionListeners = useCallback(() => {
    if (typeof window === 'undefined' || interactionCleanupRef.current) return;
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (drag) {
        const curSize = panelBoundsRef.current.size;
        setPanelPos(
          clampScopePosToViewport(
            drag.originX + e.clientX - drag.startX,
            drag.originY + e.clientY - drag.startY,
            curSize.width,
            curSize.height,
          ),
        );
        return;
      }
      const resize = resizeRef.current;
      if (resize) {
        const curPos = panelBoundsRef.current.pos;
        setPanelSize(
          clampScopeSizeToViewport(
            resize.originW + (e.clientX - resize.startX),
            resize.originH + (e.clientY - resize.startY),
            curPos.x,
            curPos.y,
          ),
        );
      }
    };
    const onUp = () => {
      dragRef.current = null;
      resizeRef.current = null;
      stopInteractionListeners();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    interactionCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
    };
  }, [stopInteractionListeners]);

  useEffect(() => {
    const onViewportResize = () => {
      const { pos, size } = panelBoundsRef.current;
      const prelimSize = clampScopeSizeToViewport(size.width, size.height, SCOPE_VIEWPORT_MARGIN, SCOPE_VIEWPORT_MARGIN);
      const clampedPos = clampScopePosToViewport(pos.x, pos.y, prelimSize.width, prelimSize.height);
      const clampedSize = clampScopeSizeToViewport(prelimSize.width, prelimSize.height, clampedPos.x, clampedPos.y);
      setPanelPos(clampedPos);
      setPanelSize(clampedSize);
    };
    window.addEventListener('resize', onViewportResize);
    return () => {
      window.removeEventListener('resize', onViewportResize);
      stopInteractionListeners();
    };
  }, [stopInteractionListeners]);

  const startDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const curPos = panelBoundsRef.current.pos;
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originX: curPos.x,
      originY: curPos.y,
    };
    ensureInteractionListeners();
  }, [ensureInteractionListeners]);

  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    event.preventDefault();
    const curSize = panelBoundsRef.current.size;
    resizeRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originW: curSize.width,
      originH: curSize.height,
    };
    ensureInteractionListeners();
  }, [ensureInteractionListeners]);

  return { panelPos, panelSize, startDrag, startResize };
}
