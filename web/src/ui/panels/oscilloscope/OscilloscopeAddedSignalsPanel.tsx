import React, { useMemo } from 'react';
import { Trash2, X } from 'lucide-react';
import type { OscilloscopeSample } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ResolvedScopeChannel } from '@/sim/diagnostics/oscilloscopeTypes';
import { formatScopeSignalLabel, formatSignalValue, resolveSampleSignalValue } from '@/sim/diagnostics/refereeSignalCatalog';

export interface OscilloscopeAddedSignalsPanelProps {
  channels: readonly ResolvedScopeChannel[];
  cursorSample: OscilloscopeSample | null;
  livePreviewSample: OscilloscopeSample | null;
  onToggleChannel: (signalId: string, visible: boolean) => void;
  onCycleChannelColor: (signalId: string) => void;
  onRemoveChannel: (signalId: string) => void;
  onClearChannels: () => void;
}

/**
 * Right column of the Oscilloscope `实时波形` tab:
 * Dedicated full-height `已添加信号` manager with show/hide checkboxes,
 * clickable color bars, live numeric readouts, per-channel removal, and `清空`.
 */
export const OscilloscopeAddedSignalsPanel = React.memo(function OscilloscopeAddedSignalsPanel({
  channels,
  cursorSample,
  livePreviewSample,
  onToggleChannel,
  onCycleChannelColor,
  onRemoveChannel,
  onClearChannels,
}: OscilloscopeAddedSignalsPanelProps) {
  const { t, language } = useI18n();
  const activeCount = useMemo(
    () => channels.filter((ch) => ch.visible).length,
    [channels],
  );

  const readoutSample = cursorSample ?? livePreviewSample;

  return (
    <aside
      className="w-full md:w-[256px] md:min-w-[210px] md:grow-0 md:shrink rounded-[6px] bg-[#07111E] border border-[#233C55] flex flex-col min-h-0 overflow-hidden"
      data-scope-channel-manager
    >
      <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-[#0B192A] border-b border-[#1A3046] shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[10.8px] font-semibold text-[#DCEBF8] truncate">{t('web.scope.addedSignals')}</span>
          <span
            className="px-1.5 py-0.5 rounded-[3px] bg-[#122940] font-mono text-[9.8px] text-[#7CE6FC] sm-tabular shrink-0"
            data-scope-channel-count
          >
            {activeCount}/{channels.length}
          </span>
        </div>

        <button
          type="button"
          onClick={onClearChannels}
          disabled={channels.length === 0}
          data-scope-clear-channels
          className="h-[20px] px-1.5 rounded-[4px] text-[10px] text-[#9BB6CE] hover:bg-[#2F1F2C] hover:text-[#FFA3B1] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1 shrink-0 transition-colors"
          title={t('web.scope.clearAllTooltip')}
        >
          <Trash2 className="w-2.5 h-2.5" />
          <span>{t('web.common.clear')}</span>
        </button>
      </div>

      <div
        className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-1"
        data-scope-channel-list
      >
        {channels.length === 0 ? (
          <div className="h-full flex items-center justify-center px-3 py-6 text-center text-[11px] leading-relaxed text-[#6E8BA8]">
            {t('web.scope.emptyAdded')}
          </div>
        ) : (
          channels.map((ch) => {
            const val = resolveSampleSignalValue(readoutSample, ch.signal);
            const sigLabel = formatScopeSignalLabel(ch.signal, language);
            return (
              <div
                key={ch.signalId}
                data-scope-channel={ch.signal.fieldName}
                data-channel-enabled={ch.visible ? 'true' : 'false'}
                data-channel-color={ch.color}
                className={`px-1.5 py-1 rounded-[5px] border transition-colors ${
                  ch.visible
                    ? 'bg-[#0E2135] border-[#274461]'
                    : 'bg-[#0A1624]/70 border-[#182B3F] opacity-65'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={ch.visible}
                    onChange={(e) => onToggleChannel(ch.signalId, e.target.checked)}
                    data-channel-checkbox={ch.signal.fieldName}
                    aria-label={t('web.scope.toggleWaveAria', sigLabel)}
                    title={ch.visible ? t('web.scope.hideWaveTooltip') : t('web.scope.showWaveTooltip')}
                    className="accent-[#00D4FF] shrink-0 cursor-pointer"
                  />

                  <button
                    type="button"
                    onClick={() => onCycleChannelColor(ch.signalId)}
                    data-channel-color-swatch={ch.signal.fieldName}
                    aria-label={t('web.scope.cycleColorAria', sigLabel)}
                    title={t('web.scope.cycleColorTooltip')}
                    className="w-[7px] h-[16px] rounded-[2px] shrink-0 cursor-pointer ring-1 ring-white/20 hover:scale-110 transition-transform"
                    style={{ backgroundColor: ch.color }}
                  />

                  <div
                    className="min-w-0 flex-1 leading-tight cursor-pointer"
                    onClick={() => onToggleChannel(ch.signalId, !ch.visible)}
                    title={ch.signal.packetCode
                      ? `${sigLabel} (${ch.signal.packetCode} · ${ch.signal.fieldName})`
                      : sigLabel}
                  >
                    <div className="text-[11px] font-medium text-[#EEF6FF] truncate">
                      {sigLabel}
                    </div>
                  </div>

                  {!ch.signal.packetCode && (
                    <span
                      className="font-mono text-[10.8px] font-semibold sm-tabular text-right shrink-0"
                      style={{ color: ch.visible ? ch.color : '#8AA6C2' }}
                      data-channel-value={ch.signal.fieldName}
                    >
                      {formatSignalValue(val, ch.signal, language)}
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={() => onRemoveChannel(ch.signalId)}
                    data-scope-remove={ch.signal.fieldName}
                    aria-label={t('web.scope.removeChannelAria', sigLabel)}
                    className="w-4 h-4 rounded-[3px] flex items-center justify-center text-[#7B96B2] hover:bg-[#3A2230] hover:text-[#FF9DAD] cursor-pointer shrink-0 transition-colors"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>

                {ch.signal.packetCode && (
                  <div
                    className="mt-0.5 pl-[27px] flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 leading-tight cursor-pointer"
                    onClick={() => onToggleChannel(ch.signalId, !ch.visible)}
                  >
                    <span className="font-mono text-[9.3px] text-[#7F9DBA]">
                      {ch.signal.packetCode} · {ch.signal.fieldName}
                    </span>
                    <span
                      className="font-mono text-[10.5px] font-semibold sm-tabular text-right ml-auto shrink-0"
                      style={{ color: ch.visible ? ch.color : '#8AA6C2' }}
                      data-channel-value={ch.signal.fieldName}
                    >
                      {formatSignalValue(val, ch.signal, language)}
                    </span>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
});
