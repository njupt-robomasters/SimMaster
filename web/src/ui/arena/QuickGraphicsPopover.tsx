import { memo } from 'react';
import { Monitor, X } from 'lucide-react';
import { useI18n } from '@/i18n';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import { useAppStore } from '@/store';
import { ArenaChamferFrame, SM_THEME } from './arenaTheme';
import { GraphicsReadout } from './quickGraphics/GraphicsReadout';
import { ImagingSettings } from './quickGraphics/ImagingSettings';
import { BackendSettings, QualitySettings, useRenderBackend } from './quickGraphics/RenderControls';

export { resolveGraphicsLoadTelemetry, type GraphicsLoadTelemetry } from './quickGraphics/GraphicsReadout';

export interface QuickGraphicsPopoverProps {
  onClose: () => void;
  handheld?: boolean;
  /** Optional initial state for the collapsible quality details drawer (used by deep-links). */
  defaultQualityDetailsOpen?: boolean;
  /** Optional initial state for the collapsible imaging details drawer (used by deep-links). */
  defaultImagingDetailsOpen?: boolean;
  /** Maximum logical height before touching the bottom hint bar */
  maxHeightPx?: number;
  className?: string;
}

export const QuickGraphicsPopover = memo(function QuickGraphicsPopover({
  onClose, handheld = false,
  defaultQualityDetailsOpen = false,
  defaultImagingDetailsOpen = false,
  maxHeightPx,
  className = '',
}: QuickGraphicsPopoverProps) {
  const { t } = useI18n();
  const renderQuality = useAppStore((s) => s.renderQuality);
  const backend = useRenderBackend();

  const stats = <GraphicsReadout maxFps={renderQuality.maxFps} />;
  const renderer = <BackendSettings handheld={handheld} backend={backend} maxFps={renderQuality.maxFps} />;
  const quality = <QualitySettings handheld={handheld} backend={backend} renderQuality={renderQuality} defaultOpen={defaultQualityDetailsOpen} />;
  const imaging = <ImagingSettings renderQuality={renderQuality} defaultOpen={defaultImagingDetailsOpen} />;
  if (handheld) return (
    <HandheldFrame panel="graphics" icon={Monitor} title={t('settings.Graphics')} actions={stats} onClose={onClose}>
      <div data-quick-graphics-popover className="sm-handheld-scroll sm-handheld-columns">
        <div className="sm-handheld-card">{renderer}</div>
        <div className="sm-handheld-card">{quality}{imaging}</div>
      </div>
    </HandheldFrame>
  );

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={SM_THEME.blue}
      showBrackets
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
      className={`w-[468px] max-w-[94vw] ${maxHeightPx ? '' : 'max-h-[calc(100vh-92px)]'} flex flex-col p-3 ${className}`}
      data-quick-graphics-popover
    >
      {/* Header Row */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC]">{t('web.graphics.title')}</span>
        <div className="flex items-center gap-2">
          {stats}
          <button
            type="button"
            onClick={onClose}
            className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer"
            aria-label={t('web.graphics.closeAria')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="mt-2 flex-1 overflow-y-auto sm-scroll pr-1 space-y-2 text-xs">
        {renderer}
        <div className="h-px bg-[#253852]/80" />
        {quality}
        <div className="h-px bg-[#253852]/80" />
        {imaging}
      </div>
    </ArenaChamferFrame>
  );
});
