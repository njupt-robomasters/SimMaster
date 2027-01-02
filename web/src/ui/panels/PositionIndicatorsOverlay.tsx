import { useEffect } from 'react';
import { Crosshair, GripHorizontal, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { useFloatingWindow } from '@/ui/common/useFloatingWindow';
import { useDiagnosticWindowZIndex } from './diagnosticFocusOrder';
import { Oscilloscope3dMarkerTab } from './oscilloscope/Oscilloscope3dMarkerTab';

const POS_VIEWPORT_MARGIN = 8;
/** Keep floating window bottom >= 44px above viewport bottom so it never covers the 36px ControlHintStrip. */
const POS_BOTTOM_CLEARANCE = 44;

const POS_WINDOW_CONFIG = {
  defaultPos: { x: 84, y: 76 },
  defaultSize: { width: 940, height: 532 },
  minWidth: 680,
  minHeight: 360,
  viewportMargin: POS_VIEWPORT_MARGIN,
  bottomClearance: POS_BOTTOM_CLEARANCE,
};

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

  const { panelPos, panelSize, startDrag, startResize } = useFloatingWindow(POS_WINDOW_CONFIG);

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
            onPointerDown={startDrag}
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
          onPointerDown={startResize}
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
