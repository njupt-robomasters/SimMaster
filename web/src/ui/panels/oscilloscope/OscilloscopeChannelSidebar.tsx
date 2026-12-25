import React, { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { OscilloscopeSample } from '@/contracts';
import type { RefereeSignalCategoryId, ResolvedScopeChannel } from './oscilloscopeTypes';
import {
  getSignalsForSubgroup,
  getSubgroupsForCategory,
  REFEREE_SIGNAL_CATEGORIES,
  resolveSampleSignalValue,
} from './refereeSignalCatalog';

export interface OscilloscopeChannelSidebarProps {
  channels: readonly ResolvedScopeChannel[];
  cursorSample: OscilloscopeSample | null;
  onAddChannel: (signalId: string) => void;
  onToggleChannel: (signalId: string, visible: boolean) => void;
  onRemoveChannel: (signalId: string) => void;
}

/**
 * Left column of the Oscilloscope `实时波形` tab:
 * 3-level cascading 2027 Referee / Motor signal adder + active channel list.
 */
export function OscilloscopeChannelSidebar({
  channels,
  cursorSample,
  onAddChannel,
  onToggleChannel,
  onRemoveChannel,
}: OscilloscopeChannelSidebarProps) {
  const [categoryId, setCategoryId] = useState<RefereeSignalCategoryId>('power_heat');
  const subgroups = useMemo(() => getSubgroupsForCategory(categoryId), [categoryId]);
  const [subgroupId, setSubgroupId] = useState<string>(
    () => getSubgroupsForCategory('power_heat')[0]?.id ?? '',
  );
  const fieldsInSubgroup = useMemo(
    () => getSignalsForSubgroup(categoryId, subgroupId),
    [categoryId, subgroupId],
  );
  const [selectedFieldId, setSelectedFieldId] = useState<string>(
    () =>
      getSignalsForSubgroup('power_heat', getSubgroupsForCategory('power_heat')[0]?.id ?? '')[0]
        ?.id ?? '',
  );

  const handleCategoryChange = (nextCategory: RefereeSignalCategoryId) => {
    setCategoryId(nextCategory);
    const nextGroups = getSubgroupsForCategory(nextCategory);
    const nextGroupId = nextGroups[0]?.id ?? '';
    setSubgroupId(nextGroupId);
    const nextFields = getSignalsForSubgroup(nextCategory, nextGroupId);
    setSelectedFieldId(nextFields[0]?.id ?? '');
  };

  const handleSubgroupChange = (nextSubgroup: string) => {
    setSubgroupId(nextSubgroup);
    const nextFields = getSignalsForSubgroup(categoryId, nextSubgroup);
    setSelectedFieldId(nextFields[0]?.id ?? '');
  };

  return (
    <aside className="w-full md:w-[292px] shrink-0 rounded-[4px] bg-[#091625] border border-[#243C54] p-2 flex flex-col gap-2 min-h-0">
      <div className="space-y-1.5 pb-2 border-b border-[#1E344B]" data-scope-adder>
        <div className="text-[10.5px] font-semibold tracking-wider text-[#7CE6FC]">
          添加裁判协议 / 电机信号
        </div>

        <select
          value={categoryId}
          onChange={(e) => handleCategoryChange(e.target.value as RefereeSignalCategoryId)}
          aria-label="一级分类"
          data-scope-select="category"
          className="w-full h-[25px] px-2 rounded-[3px] bg-[#0E1E30] border border-[#2C4663] text-[11px] text-[#E9F3FC] focus:outline-none focus:border-[#00D4FF]"
        >
          {REFEREE_SIGNAL_CATEGORIES.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.label} ({cat.packetTag})
            </option>
          ))}
        </select>

        <select
          value={subgroupId}
          onChange={(e) => handleSubgroupChange(e.target.value)}
          aria-label="二级子项"
          data-scope-select="subgroup"
          className="w-full h-[25px] px-2 rounded-[3px] bg-[#0E1E30] border border-[#2C4663] text-[11px] text-[#E9F3FC] focus:outline-none focus:border-[#00D4FF]"
        >
          {subgroups.map((grp) => (
            <option key={grp.id} value={grp.id}>
              {grp.label}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1.5">
          <select
            value={selectedFieldId}
            onChange={(e) => setSelectedFieldId(e.target.value)}
            aria-label="三级字段"
            data-scope-select="field"
            className="flex-1 min-w-0 h-[25px] px-2 rounded-[3px] bg-[#0E1E30] border border-[#2C4663] font-mono text-[10.5px] text-[#E9F3FC] focus:outline-none focus:border-[#00D4FF]"
          >
            {fieldsInSubgroup.map((sig) => (
              <option key={sig.id} value={sig.id}>
                {sig.fieldName} {sig.zhLabel}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => onAddChannel(selectedFieldId)}
            data-scope-add-channel
            className="shrink-0 h-[25px] px-2 rounded-[3px] bg-[#0F3F57] hover:bg-[#155474] border border-[#00D4FF]/70 text-[11px] font-semibold text-[#CCF6FF] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Plus className="w-3 h-3" />
            <span>添加</span>
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between text-[10.5px] text-[#7D9BB8]">
        <span className="font-semibold">已添加波形</span>
        <span className="font-mono">{channels.length} 通道</span>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-1 pr-0.5" data-scope-channel-list>
        {channels.length === 0 ? (
          <div className="py-6 text-center text-[11px] text-[#6D8AA8]">
            暂无已添加波形，请使用上方选择器添加
          </div>
        ) : (
          channels.map((ch) => {
            const val = resolveSampleSignalValue(cursorSample, ch.signal);
            return (
              <div
                key={ch.signalId}
                data-scope-channel={ch.signal.fieldName}
                className={`flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-[3px] border transition-colors ${
                  ch.visible
                    ? 'bg-[#0F2134] border-[#26425E]'
                    : 'bg-[#0B1726]/70 border-[#1A2E42] opacity-65'
                }`}
              >
                <label className="flex items-center gap-1.5 min-w-0 flex-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ch.visible}
                    onChange={(e) => onToggleChannel(ch.signalId, e.target.checked)}
                    className="accent-[#00D4FF] shrink-0"
                  />
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: ch.color }}
                  />
                  <div className="min-w-0 leading-tight">
                    <div className="font-mono text-[10.4px] text-[#EAF5FF] truncate">
                      {ch.signal.fieldName}
                    </div>
                    <div className="text-[10px] text-[#89A8C6] truncate">
                      {ch.signal.zhLabel}
                    </div>
                  </div>
                </label>

                <div className="flex items-center gap-1 shrink-0">
                  <span className="font-mono text-[10.2px] text-[#7CE6FC] sm-tabular">
                    {val !== undefined ? val.toFixed(ch.signal.precision) : '--'}
                    {ch.signal.unit ? ` ${ch.signal.unit}` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemoveChannel(ch.signalId)}
                    data-scope-remove={ch.signal.fieldName}
                    aria-label={`移除通道 ${ch.signal.fieldName}`}
                    className="w-4 h-4 rounded flex items-center justify-center text-[#7A94B0] hover:bg-[#3A2230] hover:text-[#FF9DAD] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
