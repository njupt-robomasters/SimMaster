import React from 'react';
import { MatchStage } from '@/contracts';
import type { VerdictChoice } from './propsConsoleState';

export interface RefereeGridActionDef {
  id: string;
  label: string;
  command: string;
  tone: 'emerald' | 'light' | 'slate' | 'amber' | 'red';
}

export const REFEREE_GRID_ACTIONS: ReadonlyArray<RefereeGridActionDef> = [
  { id: 'prep', label: '进入准备阶段', command: 'start', tone: 'emerald' },
  { id: 'self-check', label: '15s 自检', command: 'self-check', tone: 'light' },
  { id: 'countdown-5s', label: '5s 倒计时', command: 'countdown-5s', tone: 'light' },
  { id: 'pause-resume', label: '官方暂停', command: 'pause-toggle', tone: 'slate' },
  { id: 'reset', label: '重置比赛', command: 'reset', tone: 'light' },
  { id: 'verdict', label: '判定胜负', command: 'verdict-menu', tone: 'slate' },
  { id: 'yellow-both', label: '双方黄牌', command: 'yellow-both', tone: 'amber' },
  { id: 'eject-all', label: '罚下所有', command: 'eject-all', tone: 'red' },
  { id: 'revive-all', label: '复活所有', command: 'revive-all', tone: 'light' },
];

export interface RefereeActionGridProps {
  matchStage?: MatchStage;
  verdictMenuOpen: boolean;
  onDispatch: (action: string, targetId?: number, value?: number, toastLabel?: string) => void;
  onVerdictChoice: (choice: VerdictChoice) => void;
}

const BUTTON_TONE_STYLES: Record<RefereeGridActionDef['tone'], React.CSSProperties> = {
  emerald: { backgroundColor: '#55B59C', color: '#FFFFFF', border: '1px solid #66C4AC' },
  light: { backgroundColor: '#F2F5F8', color: '#1A1A1A', border: '1px solid #D8E0E8' },
  slate: { backgroundColor: '#3A424E', color: '#F0F4F8', border: '1px solid #525C6B' },
  amber: { backgroundColor: '#5B3F16', color: '#E8C37D', border: '1px solid #7A5622' },
  red: { backgroundColor: '#EF3B31', color: '#FFFFFF', border: '1px solid #F5554C' },
};

const AMBER_IN_MATCH_STYLE: React.CSSProperties = {
  backgroundColor: '#F29708',
  color: '#FFFFFF',
  border: '1px solid #FFA928',
};

/** Referee 3×3 batch command grid with collapsible 3-way match verdict submenu. */
export function RefereeActionGrid({
  matchStage,
  verdictMenuOpen,
  onDispatch,
  onVerdictChoice,
}: RefereeActionGridProps) {
  const isInMatch = matchStage === MatchStage.InProgress;
  return (
    <div className="mt-[7px] space-y-[5px]">
      {/* Row 1 & Row 2 */}
      <div className="grid grid-cols-3 gap-[5px]">
        {REFEREE_GRID_ACTIONS.slice(0, 6).map((btn) => {
          const dynamicLabel =
            btn.id === 'pause-resume'
              ? matchStage === MatchStage.Paused
                ? '恢复比赛'
                : btn.label
              : btn.id === 'verdict'
                ? `${btn.label} ${verdictMenuOpen ? '▴' : '▾'}`
                : btn.label;
          return (
            <button
              key={btn.id}
              type="button"
              onClick={() => onDispatch(btn.command, undefined, undefined, dynamicLabel)}
              className="py-[6px] px-1.5 rounded-[3px] text-[12px] leading-tight font-bold cursor-pointer hover:brightness-110 active:brightness-95 transition whitespace-nowrap"
              style={BUTTON_TONE_STYLES[btn.tone]}
            >
              {dynamicLabel}
            </button>
          );
        })}
      </div>

      {/* Collapsible 3-way verdict submenu */}
      {verdictMenuOpen && (
        <div
          className="grid grid-cols-3 gap-[5px] p-[5px] rounded-[3px] bg-[rgba(30,35,43,0.95)] border border-[#4C5564]"
          data-verdict-menu
        >
          <button
            type="button"
            onClick={() => onVerdictChoice('red-win')}
            className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#D9424A] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer"
          >
            判红胜
          </button>
          <button
            type="button"
            onClick={() => onVerdictChoice('blue-win')}
            className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#2EA4E8] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer"
          >
            判蓝胜
          </button>
          <button
            type="button"
            onClick={() => onVerdictChoice('draw')}
            className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#D49A3E] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer"
          >
            判平局
          </button>
        </div>
      )}

      {/* Row 3 */}
      <div className="grid grid-cols-3 gap-[5px]">
        {REFEREE_GRID_ACTIONS.slice(6, 9).map((btn) => (
          <button
            key={btn.id}
            type="button"
            onClick={() => onDispatch(btn.command, undefined, undefined, btn.label)}
            className="py-[6px] px-1.5 rounded-[3px] text-[12px] leading-tight font-bold cursor-pointer hover:brightness-110 active:brightness-95 transition whitespace-nowrap"
            style={
              btn.tone === 'amber' && isInMatch
                ? AMBER_IN_MATCH_STYLE
                : BUTTON_TONE_STYLES[btn.tone]
            }
          >
            {btn.label}
          </button>
        ))}
      </div>
    </div>
  );
}
