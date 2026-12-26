import React, { useMemo, useState } from 'react';
import { Check, Plus, Trash2, X } from 'lucide-react';
import type { OscilloscopeSample } from '@/contracts';
import type { ResolvedScopeChannel, ScopeCategoryId } from './oscilloscopeTypes';
import {
  formatSignalValue,
  getPacketById,
  getPacketsForCategory,
  getSignalsForPacket,
  resolveSampleSignalValue,
  SCOPE_CATEGORIES,
} from './refereeSignalCatalog';

export interface OscilloscopeChannelSidebarProps {
  channels: readonly ResolvedScopeChannel[];
  cursorSample: OscilloscopeSample | null;
  livePreviewSample: OscilloscopeSample | null;
  onAddChannel: (signalId: string) => void;
  onToggleChannel: (signalId: string, visible: boolean) => void;
  onCycleChannelColor: (signalId: string) => void;
  onRemoveChannel: (signalId: string) => void;
  onClearChannels: () => void;
}

/**
 * Left column of the Oscilloscope `实时波形` tab:
 * - Top: Strictly 2-level cascading selector (`裁判系统` default + `中文名 (0xXXXX 英文名)` packets)
 *        with a live scrollable list of all fields in the selected packet and one-click `+ 添加`.
 * - Bottom: Active Channels Manager with distinct color swatches, independent enable checkboxes,
 *           live numeric readouts, per-channel removal, and `清空`.
 */
export function OscilloscopeChannelSidebar({
  channels,
  cursorSample,
  livePreviewSample,
  onAddChannel,
  onToggleChannel,
  onCycleChannelColor,
  onRemoveChannel,
  onClearChannels,
}: OscilloscopeChannelSidebarProps) {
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

  const activeCount = useMemo(
    () => channels.filter((ch) => ch.visible).length,
    [channels],
  );

  const readoutSample = cursorSample ?? livePreviewSample;

  const handleCategoryChange = (nextCategory: ScopeCategoryId) => {
    setCategoryId(nextCategory);
    const nextPackets = getPacketsForCategory(nextCategory);
    setPacketId(nextPackets[0]?.id ?? '');
  };

  return (
    <aside
      className="w-full md:w-[300px] shrink-0 rounded-[6px] bg-[#081422] border border-[#233C55] flex flex-col min-h-0 overflow-hidden"
      data-scope-sidebar
    >
      {/* Top Section: Strictly 2-Level Selector + Live Packet Field Browser */}
      <div
        className="flex flex-col min-h-0 basis-[52%] border-b border-[#1E354D]"
        data-scope-adder
      >
        <div className="p-2 pb-1.5 space-y-1.5 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold tracking-wide text-[#7CE6FC]">
              信号浏览与添加
            </span>
            {selectedPacket && (
              <span
                className={`px-1.5 py-0.5 rounded-[3px] text-[9.5px] font-medium border ${
                  selectedPacket.triggered
                    ? 'bg-[#2B2214]/80 border-[#F4A261]/40 text-[#F6C88F]'
                    : 'bg-[#0F2A36]/80 border-[#36D97C]/35 text-[#85EFC0]'
                }`}
              >
                {selectedPacket.cadenceLabel}
              </span>
            )}
          </div>

          {/* Dropdown 1: Category (default: 裁判系统) */}
          <select
            value={categoryId}
            onChange={(e) => handleCategoryChange(e.target.value as ScopeCategoryId)}
            aria-label="信号分类"
            data-scope-select="category"
            className="w-full h-[27px] px-2 rounded-[5px] bg-[#0F2033] border border-[#2C4866] text-[11.5px] font-medium text-[#ECF5FF] focus:outline-none focus:border-[#00D4FF] cursor-pointer"
          >
            {SCOPE_CATEGORIES.map((cat) => (
              <option key={cat.id} value={cat.id} className="bg-[#0D1B2A] text-[#ECF5FF]">
                {cat.label}
              </option>
            ))}
          </select>

          {/* Dropdown 2: Packet / Group (`中文名 (0xXXXX 英文名)`) */}
          <select
            value={packetId}
            onChange={(e) => setPacketId(e.target.value)}
            aria-label="报文选择"
            data-scope-select="packet"
            className="w-full h-[27px] px-2 rounded-[5px] bg-[#0F2033] border border-[#2C4866] text-[11.2px] text-[#E6F3FF] focus:outline-none focus:border-[#00D4FF] cursor-pointer"
          >
            {packets.map((pkt) => (
              <option key={pkt.id} value={pkt.id} className="bg-[#0D1B2A] text-[#ECF5FF]">
                {pkt.displayLabel}
              </option>
            ))}
          </select>
        </div>

        {/* Scrollable list of ALL fields in the selected packet */}
        <div
          className="flex-1 min-h-0 overflow-y-auto px-1.5 pb-1.5 space-y-0.5"
          data-scope-field-list
        >
          {fieldsInPacket.map((sig) => {
            const addedChannel = channelBySignalId.get(sig.id);
            const isAdded = Boolean(addedChannel);
            const liveVal = resolveSampleSignalValue(livePreviewSample ?? cursorSample, sig);

            return (
              <div
                key={sig.id}
                data-scope-field={sig.fieldName}
                className={`flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-[4px] border transition-colors ${
                  isAdded
                    ? 'bg-[#0D2333]/85 border-[#21455F]'
                    : 'bg-[#0A1828]/50 border-transparent hover:bg-[#0F2236] hover:border-[#233E5A]'
                }`}
              >
                <div className="min-w-0 flex-1 leading-tight" title={`${sig.zhLabel} (${sig.fieldName})`}>
                  <div className="text-[11px] font-medium text-[#E8F3FE] truncate">
                    {sig.zhLabel}
                  </div>
                  <div className="font-mono text-[9.5px] text-[#7A9AB8] truncate">
                    {sig.fieldName}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <span
                    className="font-mono text-[10.5px] text-[#7CE6FC] sm-tabular text-right min-w-[44px]"
                    data-scope-field-value={sig.fieldName}
                  >
                    {formatSignalValue(liveVal, sig)}
                  </span>

                  <button
                    type="button"
                    onClick={() => (isAdded ? onRemoveChannel(sig.id) : onAddChannel(sig.id))}
                    data-scope-add-field={sig.fieldName}
                    data-scope-field-added={isAdded ? 'true' : 'false'}
                    title={isAdded ? `点击移出示波器 (${sig.zhLabel})` : `添加到示波器 (${sig.zhLabel})`}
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
                        <span>已添加</span>
                      </>
                    ) : (
                      <>
                        <Plus className="w-2.5 h-2.5 shrink-0" />
                        <span>添加</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Bottom Section: Left-Side Added Channels Manager */}
      <div className="flex-1 min-h-0 flex flex-col bg-[#07111E]" data-scope-channel-manager>
        <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-[#0B192A] border-b border-[#1A3046] shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[10.8px] font-semibold text-[#DCEBF8]">已添加信号</span>
            <span
              className="px-1.5 py-0.5 rounded-[3px] bg-[#122940] font-mono text-[9.8px] text-[#7CE6FC] sm-tabular"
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
            className="h-[20px] px-1.5 rounded-[4px] text-[10px] text-[#9BB6CE] hover:bg-[#2F1F2C] hover:text-[#FFA3B1] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1 transition-colors"
            title="清空所有已添加信号"
          >
            <Trash2 className="w-2.5 h-2.5" />
            <span>清空</span>
          </button>
        </div>

        <div
          className="flex-1 min-h-0 overflow-y-auto p-1.5 space-y-1"
          data-scope-channel-list
        >
          {channels.length === 0 ? (
            <div className="py-6 px-2 text-center text-[11px] text-[#6E8BA8]">
              暂无已添加信号，请在上方报文列表点击「+ 添加」
            </div>
          ) : (
            channels.map((ch) => {
              const val = resolveSampleSignalValue(readoutSample, ch.signal);
              return (
                <div
                  key={ch.signalId}
                  data-scope-channel={ch.signal.fieldName}
                  data-channel-enabled={ch.visible ? 'true' : 'false'}
                  data-channel-color={ch.color}
                  className={`flex items-center gap-1.5 px-1.5 py-1 rounded-[5px] border transition-colors ${
                    ch.visible
                      ? 'bg-[#0E2135] border-[#274461]'
                      : 'bg-[#0A1624]/70 border-[#182B3F] opacity-65'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={ch.visible}
                    onChange={(e) => onToggleChannel(ch.signalId, e.target.checked)}
                    data-channel-checkbox={ch.signal.fieldName}
                    aria-label={`显示波形 ${ch.signal.zhLabel}`}
                    title={ch.visible ? '取消勾选以隐藏波形' : '勾选以显示波形'}
                    className="accent-[#00D4FF] shrink-0 cursor-pointer"
                  />

                  <button
                    type="button"
                    onClick={() => onCycleChannelColor(ch.signalId)}
                    data-channel-color-swatch={ch.signal.fieldName}
                    aria-label={`切换 ${ch.signal.zhLabel} 波形颜色`}
                    title="点击切换波形颜色"
                    className="w-[7px] h-[18px] rounded-[2px] shrink-0 cursor-pointer ring-1 ring-white/20 hover:scale-110 transition-transform"
                    style={{ backgroundColor: ch.color }}
                  />

                  <div
                    className="min-w-0 flex-1 leading-tight cursor-pointer"
                    onClick={() => onToggleChannel(ch.signalId, !ch.visible)}
                    title={`${ch.signal.zhLabel} (${ch.signal.packetCode} · ${ch.signal.fieldName})`}
                  >
                    <div className="text-[11px] font-medium text-[#EEF6FF] truncate">
                      {ch.signal.zhLabel}
                    </div>
                    <div className="font-mono text-[9.3px] text-[#7F9DBA] truncate">
                      {ch.signal.packetCode} · {ch.signal.fieldName}
                    </div>
                  </div>

                  <span
                    className="font-mono text-[10.8px] font-semibold sm-tabular text-right shrink-0"
                    style={{ color: ch.visible ? ch.color : '#8AA6C2' }}
                    data-channel-value={ch.signal.fieldName}
                  >
                    {formatSignalValue(val, ch.signal)}
                  </span>

                  <button
                    type="button"
                    onClick={() => onRemoveChannel(ch.signalId)}
                    data-scope-remove={ch.signal.fieldName}
                    aria-label={`移除通道 ${ch.signal.fieldName}`}
                    className="w-4 h-4 rounded-[3px] flex items-center justify-center text-[#7B96B2] hover:bg-[#3A2230] hover:text-[#FF9DAD] cursor-pointer shrink-0 transition-colors"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}
