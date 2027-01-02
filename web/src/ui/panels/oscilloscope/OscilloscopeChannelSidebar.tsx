import React, { useMemo, useState } from 'react';
import { Check, Plus } from 'lucide-react';
import type { OscilloscopeSample } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ResolvedScopeChannel, ScopeCategoryId } from '@/sim/diagnostics/oscilloscopeTypes';
import {
  formatScopeCategoryLabel,
  formatScopePacketCadenceLabel,
  formatScopePacketDisplayLabel,
  formatScopeSignalLabel,
  formatSignalValue,
  getPacketById,
  getPacketsForCategory,
  getSignalsForPacket,
  resolveSampleSignalValue,
  SCOPE_CATEGORIES,
} from '@/sim/diagnostics/refereeSignalCatalog';

export interface OscilloscopeChannelSidebarProps {
  channels: readonly ResolvedScopeChannel[];
  cursorSample: OscilloscopeSample | null;
  livePreviewSample: OscilloscopeSample | null;
  onAddChannel: (signalId: string) => void;
  onRemoveChannel: (signalId: string) => void;
}

/**
 * Left column of the Oscilloscope `实时波形` tab:
 * Full-height 2-level cascading selector (`裁判系统` default + `中文名 (0xXXXX 英文名)` packets)
 * with a live scrollable list of all fields in the selected packet and one-click `+ 添加` / `已添加`.
 */
export const OscilloscopeChannelSidebar = React.memo(function OscilloscopeChannelSidebar({
  channels,
  cursorSample,
  livePreviewSample,
  onAddChannel,
  onRemoveChannel,
}: OscilloscopeChannelSidebarProps) {
  const { t, language } = useI18n();
  const [categoryId, setCategoryId] = useState<ScopeCategoryId>('referee');
  const packets = useMemo(() => getPacketsForCategory(categoryId), [categoryId]);
  const [packetId, setPacketId] = useState<string>(
    () => getPacketsForCategory('referee')[0]?.id ?? '0x0001',
  );

  const selectedPacket = useMemo(() => getPacketById(packetId), [packetId]);
  const fieldsInPacket = useMemo(() => getSignalsForPacket(packetId), [packetId]);

  const channelBySignalId = useMemo(
    () => new Map(channels.map((ch) => [ch.signalId, ch])),
    [channels],
  );

  const handleCategoryChange = (nextCategory: ScopeCategoryId) => {
    setCategoryId(nextCategory);
    const nextPackets = getPacketsForCategory(nextCategory);
    setPacketId(nextPackets[0]?.id ?? '');
  };

  return (
    <aside
      className="w-full md:w-[272px] md:min-w-[220px] md:grow-0 md:shrink rounded-[6px] bg-[#081422] border border-[#233C55] flex flex-col min-h-0 overflow-hidden"
      data-scope-sidebar
    >
      {/* Full-Height 2-Level Selector + Live Packet Field Browser */}
      <div className="flex-1 flex flex-col min-h-0" data-scope-adder>
        <div className="p-2 pb-1.5 space-y-1.5 shrink-0 border-b border-[#1A3046]/70">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold tracking-wide text-[#7CE6FC]">
              {t('web.scope.browseAndAdd')}
            </span>
            {selectedPacket && (
              <span
                className={`px-1.5 py-0.5 rounded-[3px] text-[9.5px] font-medium border ${
                  selectedPacket.triggered
                    ? 'bg-[#2B2214]/80 border-[#F4A261]/40 text-[#F6C88F]'
                    : 'bg-[#0F2A36]/80 border-[#36D97C]/35 text-[#85EFC0]'
                }`}
              >
                {formatScopePacketCadenceLabel(selectedPacket, t)}
              </span>
            )}
          </div>

          {/* Dropdown 1: Category (default: 裁判系统) */}
          <select
            value={categoryId}
            onChange={(e) => handleCategoryChange(e.target.value as ScopeCategoryId)}
            aria-label={t('web.scope.signalCategoryAria')}
            data-scope-select="category"
            className="w-full h-[27px] px-2 rounded-[5px] bg-[#0F2033] border border-[#2C4866] text-[11.5px] font-medium text-[#ECF5FF] focus:outline-none focus:border-[#00D4FF] cursor-pointer"
          >
            {SCOPE_CATEGORIES.map((cat) => (
              <option key={cat.id} value={cat.id} className="bg-[#0D1B2A] text-[#ECF5FF]">
                {formatScopeCategoryLabel(cat, t)}
              </option>
            ))}
          </select>

          {packets.length > 1 && (
            <select
              value={packetId}
              onChange={(e) => setPacketId(e.target.value)}
              aria-label={selectedPacket?.packetHex ? t('web.scope.packetSelectAria') : t('web.scope.motorGroupAria')}
              data-scope-select="packet"
              className="w-full h-[27px] px-2 rounded-[5px] bg-[#0F2033] border border-[#2C4866] text-[11.2px] text-[#E6F3FF] focus:outline-none focus:border-[#00D4FF] cursor-pointer"
            >
              {packets.map((pkt) => (
                <option key={pkt.id} value={pkt.id} className="bg-[#0D1B2A] text-[#ECF5FF]">
                  {formatScopePacketDisplayLabel(pkt, language)}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Full-height scrollable list of ALL fields in the selected packet */}
        <div
          className="flex-1 min-h-0 overflow-y-auto px-1.5 py-1.5 space-y-0.5"
          data-scope-field-list
        >
          {fieldsInPacket.map((sig) => {
            const addedChannel = channelBySignalId.get(sig.id);
            const isAdded = Boolean(addedChannel);
            const liveVal = resolveSampleSignalValue(livePreviewSample ?? cursorSample, sig);
            const sigLabel = formatScopeSignalLabel(sig, language);

            return (
              <div
                key={sig.id}
                data-scope-field={sig.fieldName}
                className={`px-1.5 py-1 rounded-[4px] border transition-colors ${
                  isAdded
                    ? 'bg-[#0D2333]/85 border-[#21455F]'
                    : 'bg-[#0A1828]/50 border-transparent hover:bg-[#0F2236] hover:border-[#233E5A]'
                }`}
              >
                {sig.wireType ? (
                  <div className="space-y-0.5 leading-tight">
                    <div className="flex items-center justify-between gap-1.5">
                      <div
                        className="flex items-center gap-1 min-w-0 flex-1"
                        title={`${sigLabel} (${sig.fieldName} · ${sig.wireType})`}
                      >
                        <span className="text-[11px] font-medium text-[#E8F3FE] truncate">
                          {sigLabel}
                        </span>
                        <span
                          className="shrink-0 px-1 rounded-[2px] bg-[#10253A] border border-[#1E3B56] font-mono text-[8.5px] leading-[13px] text-[#68A8CC]"
                          data-scope-field-type={sig.fieldName}
                        >
                          {sig.wireType}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => (isAdded ? onRemoveChannel(sig.id) : onAddChannel(sig.id))}
                        data-scope-add-field={sig.fieldName}
                        data-scope-field-added={isAdded ? 'true' : 'false'}
                        title={isAdded ? t('web.scope.removeTooltip', sigLabel) : t('web.scope.addTooltip', sigLabel)}
                        className={`h-[21px] px-1.5 rounded-[4px] border text-[10.2px] font-medium inline-flex items-center gap-0.5 shrink-0 cursor-pointer transition-colors ${
                          isAdded
                            ? 'bg-[#10342A] border-[#36D97C]/50 text-[#86F2B8] hover:bg-[#3A2230] hover:border-[#FF7A90]/60 hover:text-[#FFB3BF]'
                            : 'bg-[#0F3C54] border-[#00D4FF]/55 text-[#CCF6FF] hover:bg-[#165170] hover:border-[#00D4FF]'
                        }`}
                      >
                        {isAdded ? (
                          <>
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: addedChannel?.color }}
                            />
                            <Check className="w-2.5 h-2.5 shrink-0" />
                            <span>{t('web.scope.added')}</span>
                          </>
                        ) : (
                          <>
                            <Plus className="w-2.5 h-2.5 shrink-0" />
                            <span>{t('web.scope.add')}</span>
                          </>
                        )}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span
                        className="font-mono text-[9.5px] text-[#7A9AB8] truncate min-w-0"
                        title={sig.fieldName}
                      >
                        {sig.fieldName}
                      </span>
                      <span
                        className="font-mono text-[10.5px] text-[#7CE6FC] sm-tabular text-right shrink-0"
                        data-scope-field-value={sig.fieldName}
                      >
                        {formatSignalValue(liveVal, sig, language)}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="min-w-0 flex-1 leading-tight" title={sigLabel}>
                      <div className="text-[11px] font-medium text-[#E8F3FE] truncate">
                        {sigLabel}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className="font-mono text-[10.5px] text-[#7CE6FC] sm-tabular text-right min-w-[44px]"
                        data-scope-field-value={sig.fieldName}
                      >
                        {formatSignalValue(liveVal, sig, language)}
                      </span>

                      <button
                        type="button"
                        onClick={() => (isAdded ? onRemoveChannel(sig.id) : onAddChannel(sig.id))}
                        data-scope-add-field={sig.fieldName}
                        data-scope-field-added={isAdded ? 'true' : 'false'}
                        title={isAdded ? t('web.scope.removeTooltip', sigLabel) : t('web.scope.addTooltip', sigLabel)}
                        className={`h-[21px] px-1.5 rounded-[4px] border text-[10.2px] font-medium inline-flex items-center gap-0.5 cursor-pointer transition-colors ${
                          isAdded
                            ? 'bg-[#10342A] border-[#36D97C]/50 text-[#86F2B8] hover:bg-[#3A2230] hover:border-[#FF7A90]/60 hover:text-[#FFB3BF]'
                            : 'bg-[#0F3C54] border-[#00D4FF]/55 text-[#CCF6FF] hover:bg-[#165170] hover:border-[#00D4FF]'
                        }`}
                      >
                        {isAdded ? (
                          <>
                            <span
                              className="w-1.5 h-1.5 rounded-full shrink-0"
                              style={{ backgroundColor: addedChannel?.color }}
                            />
                            <Check className="w-2.5 h-2.5 shrink-0" />
                            <span>{t('web.scope.added')}</span>
                          </>
                        ) : (
                          <>
                            <Plus className="w-2.5 h-2.5 shrink-0" />
                            <span>{t('web.scope.add')}</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
});
