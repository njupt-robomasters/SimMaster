import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export interface FloatingWindowConfig {
  defaultPos: { x: number; y: number };
  defaultSize: { width: number; height: number };
  minWidth: number;
  minHeight: number;
  viewportMargin?: number;
  bottomClearance?: number;
}

export interface FloatingWindowState {
  panelPos: { x: number; y: number };
  panelSize: { width: number; height: number };
  startDrag: (event: ReactPointerEvent<HTMLDivElement>) => void;
  startResize: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

function viewportBounds(): { vw: number; vh: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  return { vw, vh };
}

export function clampFloatingPos(
  posX: number,
  posY: number,
  width: number,
  height: number,
  margin = 8,
  bottomClearance = 44,
): { x: number; y: number } {
  const { vw, vh } = viewportBounds();
  const maxX = Math.max(margin, vw - Math.min(width, vw) - margin);
  const maxY = Math.max(margin, vh - Math.min(height, vh - bottomClearance) - bottomClearance);
  return {
    x: Math.round(Math.max(margin, Math.min(maxX, posX))),
    y: Math.round(Math.max(margin, Math.min(maxY, posY))),
  };
}

function clampFloatingSize(
  width: number,
  height: number,
  posX: number,
  posY: number,
  minWidth: number,
  minHeight: number,
  margin: number,
  bottomClearance: number,
): { width: number; height: number } {
  const { vw, vh } = viewportBounds();
  const maxW = Math.max(minWidth, vw - posX - margin);
  const maxH = Math.max(minHeight, vh - posY - bottomClearance);
  return {
    width: Math.round(Math.max(minWidth, Math.min(maxW, width))),
    height: Math.round(Math.max(minHeight, Math.min(maxH, height))),
  };
}

/**
 * Shared floating-window drag & resize controller with viewport clamping.
 * Attaches global `pointermove`/`pointerup`/`pointercancel`/`blur` listeners ONLY while
 * actively dragging or resizing (zero idle global pointer overhead).
 */
export function useFloatingWindow(config: FloatingWindowConfig): FloatingWindowState {
  const margin = config.viewportMargin ?? 8;
  const bottomClearance = config.bottomClearance ?? 44;
  const { minWidth, minHeight, defaultPos, defaultSize } = config;

  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null);
  const resizeRef = useRef<{ startX: number; startY: number; originW: number; originH: number } | null>(null);

  const [panelPos, setPanelPos] = useState(() => {
    const initSize = clampFloatingSize(
      defaultSize.width, defaultSize.height, defaultPos.x, defaultPos.y, minWidth, minHeight, margin, bottomClearance,
    );
    return clampFloatingPos(defaultPos.x, defaultPos.y, initSize.width, initSize.height, margin, bottomClearance);
  });

  const [panelSize, setPanelSize] = useState(() => {
    const initSize = clampFloatingSize(
      defaultSize.width, defaultSize.height, defaultPos.x, defaultPos.y, minWidth, minHeight, margin, bottomClearance,
    );
    const initPos = clampFloatingPos(
      defaultPos.x, defaultPos.y, initSize.width, initSize.height, margin, bottomClearance,
    );
    return clampFloatingSize(
      defaultSize.width, defaultSize.height, initPos.x, initPos.y, minWidth, minHeight, margin, bottomClearance,
    );
  });

  const boundsRef = useRef({ pos: panelPos, size: panelSize });
  boundsRef.current = { pos: panelPos, size: panelSize };
  const cleanupRef = useRef<(() => void) | null>(null);

  const stopInteractionListeners = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  const ensureInteractionListeners = useCallback(() => {
    if (typeof window === 'undefined' || cleanupRef.current) return;
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (drag) {
        const curSize = boundsRef.current.size;
        setPanelPos(
          clampFloatingPos(
            drag.originX + e.clientX - drag.startX,
            drag.originY + e.clientY - drag.startY,
            curSize.width,
            curSize.height,
            margin,
            bottomClearance,
          ),
        );
        return;
      }
      const resize = resizeRef.current;
      if (resize) {
        const curPos = boundsRef.current.pos;
        setPanelSize(
          clampFloatingSize(
            resize.originW + (e.clientX - resize.startX),
            resize.originH + (e.clientY - resize.startY),
            curPos.x,
            curPos.y,
            minWidth,
            minHeight,
            margin,
            bottomClearance,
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
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
    };
  }, [bottomClearance, margin, minHeight, minWidth, stopInteractionListeners]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onViewportResize = () => {
      const { pos, size } = boundsRef.current;
      const prelimSize = clampFloatingSize(
        size.width, size.height, margin, margin, minWidth, minHeight, margin, bottomClearance,
      );
      const clampedPos = clampFloatingPos(pos.x, pos.y, prelimSize.width, prelimSize.height, margin, bottomClearance);
      const clampedSize = clampFloatingSize(
        prelimSize.width, prelimSize.height, clampedPos.x, clampedPos.y, minWidth, minHeight, margin, bottomClearance,
      );
      setPanelPos(clampedPos);
      setPanelSize(clampedSize);
    };
    window.addEventListener('resize', onViewportResize);
    return () => {
      window.removeEventListener('resize', onViewportResize);
      stopInteractionListeners();
    };
  }, [bottomClearance, margin, minHeight, minWidth, stopInteractionListeners]);

  const startDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const curPos = boundsRef.current.pos;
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
    const curSize = boundsRef.current.size;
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

export interface FloatingDragOptions {
  getOriginAndSize: () => { originX: number; originY: number; width: number; height: number };
  onMove: (pos: { x: number; y: number }) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  viewportMargin?: number;
  bottomClearance?: number;
}

/**
 * Lightweight drag-only floating dock controller (e.g. VT13 dock) that attaches global
 * `pointermove` listeners strictly during an active drag gesture.
 */
export function useFloatingDrag(options: FloatingDragOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const dragRef = useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
  } | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const stopDrag = useCallback(() => {
    dragRef.current = null;
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  useEffect(() => stopDrag, [stopDrag]);

  const startDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    optionsRef.current.onDragStart?.();
    const { originX, originY, width, height } = optionsRef.current.getOriginAndSize();
    dragRef.current = { startX: e.clientX, startY: e.clientY, originX, originY, width, height };
    if (!cleanupRef.current && typeof window !== 'undefined') {
      const margin = optionsRef.current.viewportMargin ?? 8;
      const bottomClearance = optionsRef.current.bottomClearance ?? 44;
      const onMove = (ev: PointerEvent) => {
        const d = dragRef.current;
        if (!d) return;
        optionsRef.current.onMove(
          clampFloatingPos(
            d.originX + ev.clientX - d.startX,
            d.originY + ev.clientY - d.startY,
            d.width,
            d.height,
            margin,
            bottomClearance,
          ),
        );
      };
      const onUp = () => {
        stopDrag();
        optionsRef.current.onDragEnd?.();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
      };
    }
  }, [stopDrag]);

  return { startDrag, stopDrag };
}
