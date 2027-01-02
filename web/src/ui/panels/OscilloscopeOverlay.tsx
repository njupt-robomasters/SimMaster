import { useEffect } from 'react';
import {
  Activity,
  Download,
  GripHorizontal,
  Pause,
  Play,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { NativeSegmentedSelector } from '@/ui/arena';
import { useDiagnosticWindowZIndex } from './diagnosticFocusOrder';
import { OscilloscopeAddedSignalsPanel } from './oscilloscope/OscilloscopeAddedSignalsPanel';
import { OscilloscopeCanvas } from './oscilloscope/OscilloscopeCanvas';
import { OscilloscopeChannelSidebar } from './oscilloscope/OscilloscopeChannelSidebar';
import { formatScopeCsv } from '@/sim/diagnostics/scopeSeries';
import { useScopePreferences } from './oscilloscope/useScopePreferences';
import { useScopeSamples } from './oscilloscope/useScopeSamples';
import { useScopeWindow } from './oscilloscope/useScopeWindow';

export interface OscilloscopeOverlayProps {
  isOpen?: boolean;
  onClose?: () => void;
}

/**
 * Real-Time Referee-Packet Oscilloscope floating window:
 * 3-column layout — Left full-height signal browser (2-level `裁判系统` +
 * `中文名 (0xXXXX 英文名)` packet selector), Center high-DPI Canvas2D waveform chart,
 * and Right dedicated `已添加信号` manager.
 */
export function OscilloscopeOverlay({
  isOpen: controlledOpen,
  onClose: controlledClose,
}: OscilloscopeOverlayProps) {
  const { t } = useI18n();
  const storeOpen = useAppStore((s) => s.openOverlays.oscilloscope);
  const isOpen = controlledOpen ?? storeOpen;
  const closeOverlayStore = useAppStore((s) => s.closeOverlay);
  const pushToast = useAppStore((s) => s.pushToast);

  const closeOverlay = () =>
    controlledClose ? controlledClose() : closeOverlayStore('oscilloscope');

  const { zIndex, bringToFront } = useDiagnosticWindowZIndex('oscilloscope', isOpen);
  const { panelPos, panelSize, startDrag, startResize } = useScopeWindow();
  const {
    timebaseSec, autoScale, normalize, resolvedChannels, activeChannels,
    handleTimebaseChange, handleToggleAutoScale, handleToggleNormalize,
    handleAddChannel, handleToggleChannel, handleCycleChannelColor, handleRemoveChannel, handleClearChannels,
  } = useScopePreferences();
  const {
    paused, setPaused, cursorRatio, setCursorRatio, handleClearSamples,
    visibleSamples, cursorSample, livePreviewSample, latestTime,
  } = useScopeSamples(isOpen, timebaseSec);

  useEffect(() => {
    if (isOpen && useAppStore.getState().openOverlays.settings) {
      useAppStore.getState().closeOverlay('settings');
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleExportCsv = () => {
    if (activeChannels.length === 0) {
      pushToast('warning', t('web.scope.exportNoChannel'));
      return;
    }
    if (visibleSamples.length === 0) {
      pushToast('warning', t('web.scope.exportNoSamples'));
      return;
    }
    const csv = formatScopeCsv(visibleSamples, activeChannels);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `simmaster-scope-${Date.now()}.csv`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    pushToast('success', t('web.scope.exportSuccess', visibleSamples.length));
  };

  return (
    <div
      className="fixed max-w-[calc(100vw-16px)] max-h-[calc(100vh-52px)] select-none"
      style={{ left: panelPos.x, top: panelPos.y, width: panelSize.width, height: panelSize.height, zIndex }}
      data-scope-view
      data-diagnostic-window="oscilloscope"
      onPointerDownCapture={bringToFront}
    >
      {/* Crisp rounded dark-glass shell with zero missing-corner chamfer clips (no backdrop-blur over live 3D) */}
      <div className="relative flex flex-col h-full rounded-[8px] border border-[#4D6E90]/90 bg-[#0B1726]/96 shadow-[0_18px_48px_rgba(2,8,18,0.78)] p-2.5 overflow-hidden">
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 left-0 right-0 h-[2px] bg-gradient-to-r from-[#00D4FF]/90 via-[#38BDF8]/55 to-transparent"
        />

        {/* Header & Drag Bar */}
        <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-[#1E354D]">
          <div
            className="flex-1 flex items-center justify-between gap-3 cursor-move pr-2"
            onPointerDown={startDrag}
          >
            <div className="flex items-center gap-2">
              <GripHorizontal className="w-4 h-4 text-[#7A94B0]" />
              <Activity className="w-4 h-4 text-[#00D4FF]" />
              <span className="text-[13px] font-semibold text-[#F1F6FC]">{t('globalTopChrome.Oscilloscope')}</span>
            </div>

            <div className="flex items-center gap-3">
              <span
                data-scope-status={paused ? 'paused' : 'sampling'}
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[4px] border text-[11px] font-medium ${
                  paused
                    ? 'bg-[#2B241A]/85 border-[#F4A261]/45 text-[#F6C88F]'
                    : 'bg-[#0F2C23]/85 border-[#36D97C]/45 text-[#7CF0A8]'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    paused ? 'bg-[#F4A261]' : 'bg-[#36D97C] animate-pulse'
                  }`}
                />
                <span>{paused ? t('web.scope.paused') : t('web.scope.sampling')}</span>
              </span>
              <span className="font-mono text-[11.5px] text-[#9FB6D1] sm-tabular" data-scope-clock>
                t = {latestTime.toFixed(2)}s
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={closeOverlay}
            className="w-6 h-6 rounded-[5px] flex items-center justify-center text-[#ABC0D3] hover:bg-[#3E2635]/60 hover:text-[#FF9DAD] cursor-pointer transition-colors"
            aria-label={t('globalTopChrome.CloseScope')}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 min-h-0 flex flex-col gap-2">
          <div className="flex-1 min-h-0 flex flex-col md:flex-row gap-2 overflow-hidden" data-scope-columns>
            <OscilloscopeChannelSidebar
              channels={resolvedChannels}
              cursorSample={cursorSample}
              livePreviewSample={livePreviewSample}
              onAddChannel={handleAddChannel}
              onRemoveChannel={handleRemoveChannel}
            />
            <OscilloscopeCanvas
              visibleSamples={visibleSamples}
              activeChannels={activeChannels}
              totalChannelCount={resolvedChannels.length}
              timebaseSec={timebaseSec}
              autoScale={autoScale}
              normalize={normalize}
              cursorRatio={cursorRatio}
              cursorSample={cursorSample}
              onCursorRatioChange={setCursorRatio}
            />
            <OscilloscopeAddedSignalsPanel
              channels={resolvedChannels}
              cursorSample={cursorSample}
              livePreviewSample={livePreviewSample}
              onToggleChannel={handleToggleChannel}
              onCycleChannelColor={handleCycleChannelColor}
              onRemoveChannel={handleRemoveChannel}
              onClearChannels={handleClearChannels}
            />
          </div>

          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pt-1 pr-4 text-[11.5px]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[#B4C6DA]">{t('web.scope.timeWindow')}</span>
              <div className="w-[180px]">
                <NativeSegmentedSelector<number>
                  height={26}
                  value={timebaseSec}
                  options={[
                    { value: 5, label: '5s' },
                    { value: 10, label: '10s' },
                    { value: 30, label: '30s' },
                  ]}
                  onChange={handleTimebaseChange}
                />
              </div>
              <button
                type="button"
                onClick={() => setPaused((v) => !v)}
                data-scope-toggle-pause
                className="h-[26px] px-2.5 rounded-[5px] bg-[#163046] border border-[#294966] text-[#C5E9FF] hover:brightness-115 cursor-pointer inline-flex items-center gap-1 transition-all"
              >
                {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                {paused ? t('web.scope.resume') : t('web.scope.pause')}
              </button>
              <button
                type="button"
                onClick={handleClearSamples}
                data-scope-clear-samples
                className="h-[26px] px-2.5 rounded-[5px] bg-[#163046] border border-[#294966] text-[#C5E9FF] hover:brightness-115 cursor-pointer inline-flex items-center gap-1 transition-all"
              >
                <Trash2 className="w-3 h-3" />
                {t('web.scope.clearSamples')}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleToggleAutoScale}
                className={`h-[26px] px-2.5 rounded-[5px] border cursor-pointer transition-colors ${
                  autoScale
                    ? 'bg-[#194A67] border-[#00D4FF]/60 text-white'
                    : 'bg-[#163046] border-[#294966] text-[#C5E9FF]'
                }`}
              >
                {t('web.scope.autoYAxis')}
              </button>
              <button
                type="button"
                onClick={handleToggleNormalize}
                className={`h-[26px] px-2.5 rounded-[5px] border cursor-pointer transition-colors ${
                  normalize
                    ? 'bg-[#194A67] border-[#00D4FF]/60 text-white'
                    : 'bg-[#163046] border-[#294966] text-[#C5E9FF]'
                }`}
              >
                {t('web.scope.normalize')}
              </button>
              <button
                type="button"
                onClick={handleExportCsv}
                className="h-[26px] px-2.5 rounded-[5px] bg-[#12364E] border border-[#00D4FF]/60 text-[#7CE6FC] hover:brightness-115 cursor-pointer inline-flex items-center gap-1 transition-all"
              >
                <Download className="w-3 h-3" />
                {t('web.scope.exportCsv')}
              </button>
            </div>
          </div>
        </div>

        {/* Bottom-right resize grip matching native ScopeView.axaml */}
        <div
          role="separator"
          aria-label={t('web.scope.resizeAria')}
          title={t('web.common.dragToResize')}
          data-scope-resize-grip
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
