import { useEffect, useRef, useState } from 'react';
import { Crosshair, GripHorizontal, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { useDiagnosticWindowZIndex } from './diagnosticFocusOrder';
import { Oscilloscope3dMarkerTab } from './oscilloscope/Oscilloscope3dMarkerTab';

const POS_MIN_WIDTH = 680;
const POS_MIN_HEIGHT = 360;
const POS_DEFAULT_WIDTH = 940;
const POS_DEFAULT_HEIGHT = 532;
const POS_VIEWPORT_MARGIN = 8;
/** Keep floating window bottom >= 44px above viewport bottom so it never covers the 36px ControlHintStrip. */
const POS_BOTTOM_CLEARANCE = 44;

function clampPosToViewport(
  posX: number,
  posY: number,
  width: number,
  height: number,
): { x: number; y: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const maxX = Math.max(
    POS_VIEWPORT_MARGIN,
    vw - Math.min(width, vw) - POS_VIEWPORT_MARGIN,
  );
  const maxY = Math.max(
    POS_VIEWPORT_MARGIN,
    vh - Math.min(height, vh - POS_BOTTOM_CLEARANCE) - POS_BOTTOM_CLEARANCE,
  );
  return {
    x: Math.round(Math.max(POS_VIEWPORT_MARGIN, Math.min(maxX, posX))),
    y: Math.round(Math.max(POS_VIEWPORT_MARGIN, Math.min(maxY, posY))),
  };
}

function clampSizeToViewport(
  width: number,
  height: number,
  posX: number,
  posY: number,
): { width: number; height: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
  const maxW = Math.max(POS_MIN_WIDTH, vw - posX - POS_VIEWPORT_MARGIN);
  const maxH = Math.max(POS_MIN_HEIGHT, vh - posY - POS_BOTTOM_CLEARANCE);
  return {
    width: Math.round(Math.max(POS_MIN_WIDTH, Math.min(maxW, width))),
    height: Math.round(Math.max(POS_MIN_HEIGHT, Math.min(maxH, height))),
  };
}

export interface PositionIndicatorsOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
}

/**
 * Dedicated independent floating window for `3D 位置指示` (manifest-driven 3D component
 * pose inspector & live 3D viewport marker selector).
 * Opening this window activates `Robot3dMarkerOverlay`; closing hides the 3D markers while
 * preserving the user's selected components & robot origin toggle for the next reopen.
 */
export function PositionIndicatorsOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
}: PositionIndicatorsOverlayProps) {
  const { t } = useI18n();
  const storeOpen = useAppStore((s) => s.openOverlays.positionIndicators);
  const isOpen = controlledOpen ?? storeOpen;
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);

  const closeOverlay = () =>
    controlledClose ? controlledClose() : closeOverlayStore('positionIndicators');
  const { zIndex, bringToFront } = useDiagnosticWindowZIndex('positionIndicators', isOpen);

  useEffect(() => {
    if (isOpen && useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, [isOpen]);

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
    const initialSize = clampSizeToViewport(POS_DEFAULT_WIDTH, POS_DEFAULT_HEIGHT, 84, 76);
    return clampPosToViewport(84, 76, initialSize.width, initialSize.height);
  });
  const [panelSize, setPanelSize] = useState(() => {
    const initialSize = clampSizeToViewport(POS_DEFAULT_WIDTH, POS_DEFAULT_HEIGHT, 84, 76);
    const initialPos = clampPosToViewport(84, 76, initialSize.width, initialSize.height);
    return clampSizeToViewport(POS_DEFAULT_WIDTH, POS_DEFAULT_HEIGHT, initialPos.x, initialPos.y);
  });
  const panelBoundsRef = useRef({ pos: panelPos, size: panelSize });
  panelBoundsRef.current = { pos: panelPos, size: panelSize };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (dragRef.current) {
        const dx = e.clientX - dragRef.current.startX;
        const dy = e.clientY - dragRef.current.startY;
        const { width, height } = panelBoundsRef.current.size;
        setPanelPos(
          clampPosToViewport(
            dragRef.current.originX + dx,
            dragRef.current.originY + dy,
            width,
            height,
          ),
        );
      } else if (resizeRef.current) {
        const dx = e.clientX - resizeRef.current.startX;
        const dy = e.clientY - resizeRef.current.startY;
        const { x, y } = panelBoundsRef.current.pos;
        setPanelSize(
          clampSizeToViewport(
            resizeRef.current.originW + dx,
            resizeRef.current.originH + dy,
            x,
            y,
          ),
        );
      }
    };
    const onUp = () => {
      dragRef.current = null;
      resizeRef.current = null;
    };
    const onResize = () => {
      const { pos, size } = panelBoundsRef.current;
      const nextPos = clampPosToViewport(pos.x, pos.y, size.width, size.height);
      const nextSize = clampSizeToViewport(size.width, size.height, nextPos.x, nextPos.y);
      setPanelPos(nextPos);
      setPanelSize(nextSize);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  if (!isOpen) return null;

  return (
    <div
      className="fixed select-none"
      style={{
        left: panelPos.x,
        top: panelPos.y,
        width: panelSize.width,
        height: panelSize.height,
        zIndex,
        maxWidth: 'calc(100vw - 16px)',
        maxHeight: `calc(100vh - ${POS_BOTTOM_CLEARANCE + POS_VIEWPORT_MARGIN}px)`,
      }}
      data-position-indicators-view
      data-diagnostic-window="positionIndicators"
      onPointerDownCapture={bringToFront}
    >
      <div className="relative h-full w-full flex flex-col p-3 rounded-[8px] bg-[#0B1522]/96 border border-[#2A445E] shadow-[0_18px_46px_rgba(2,8,18,0.72),inset_0_1px_0_rgba(124,230,252,0.16)] overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-[#00D4FF]/90 via-[#38BDF8]/55 to-transparent"
        />

        {/* Header & Drag Bar */}
        <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-[#1E354D]">
          <div
            className="flex-1 flex items-center gap-2 cursor-move pr-2"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              dragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                originX: panelPos.x,
                originY: panelPos.y,
              };
            }}
          >
            <GripHorizontal className="w-4 h-4 text-[#7A94B0]" />
            <Crosshair className="w-4 h-4 text-[#00D4FF]" />
            <span className="text-[13px] font-semibold text-[#F1F6FC]">{t('web.posIndicators.title')}</span>
          </div>

          <button
            type="button"
            onClick={closeOverlay}
            className="w-6 h-6 rounded-[5px] flex items-center justify-center text-[#ABC0D3] hover:bg-[#3E2635]/60 hover:text-[#FF9DAD] cursor-pointer transition-colors"
            aria-label={t('globalTopChrome.CloseIndicators')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Manifest-Driven 3D Component Inspector */}
        <div className="flex-1 min-h-0 overflow-y-auto">
          <Oscilloscope3dMarkerTab profileId={selectedProfileId} robotId={selectedRobotId} />
        </div>

        {/* Bottom-right resize grip */}
        <div
          role="separator"
          aria-label={t('web.posIndicators.resizeAria')}
          title={t('web.common.dragToResize')}
          data-position-indicators-resize-grip
          onPointerDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            resizeRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              originW: panelSize.width,
              originH: panelSize.height,
            };
          }}
          className="absolute right-0.5 bottom-0.5 w-4 h-4 flex items-end justify-end p-0.5 cursor-nwse-resize text-[#799AB4] hover:text-[#00D4FF] transition-colors z-10"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <path
              d="M 0,9 L 9,0 M 5,9 L 9,5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      </div>
    </div>
  );
}
