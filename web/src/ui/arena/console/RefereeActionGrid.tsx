import React from 'react';
import { MatchStage } from '@/contracts';
import { useI18n } from '@/i18n';
import type { VerdictChoice } from './propsConsoleState';

export interface RefereeGridActionDef {
  id: string;
  label: string;
  i18nKey: string;
  command: string;
  tone: 'emerald' | 'light' | 'slate' | 'amber' | 'red';
}

export const REFEREE_GRID_ACTIONS: ReadonlyArray<RefereeGridActionDef> = [
  { id: 'prep', label: '进入准备阶段', i18nKey: 'hud.StartPrep', command: 'start', tone: 'emerald' },
  { id: 'self-check', label: '15s 自检', i18nKey: 'arenaModels.15SCheck', command: 'self-check', tone: 'light' },
  { id: 'countdown-5s', label: '5s 倒计时', i18nKey: 'arenaModels.5SCountdown', command: 'countdown-5s', tone: 'light' },
  { id: 'pause-resume', label: '官方暂停', i18nKey: 'arenaModels.OfficialPause', command: 'pause-toggle', tone: 'slate' },
  { id: 'reset', label: '重置比赛', i18nKey: 'hud.ResetMatch', command: 'reset', tone: 'light' },
  { id: 'verdict', label: '判定胜负', i18nKey: 'web.referee.verdict', command: 'verdict-menu', tone: 'slate' },
  { id: 'yellow-both', label: '双方黄牌', i18nKey: 'hud.YellowBoth', command: 'yellow-both', tone: 'amber' },
  { id: 'eject-all', label: '罚下所有', i18nKey: 'hud.EjectAll', command: 'eject-all', tone: 'red' },
  { id: 'revive-all', label: '复活所有', i18nKey: 'hud.ReviveAll', command: 'revive-all', tone: 'light' },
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
  slate: { backgroundColor: '#525862', color: '#F0F4F8', border: '1px solid #68707C' },
  amber: { backgroundColor: '#5B3F16', color: '#E8C37D', border: '1px solid #7A5622' },
  red: { backgroundColor: '#EF3B31', color: '#FFFFFF', border: '1px solid #F5554C' },
};

const PAUSE_ACTIVE_STYLE: React.CSSProperties = {
  backgroundColor: '#C89A3E',
  color: '#141922',
  border: '1px solid #E0B456',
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
  const { t } = useI18n();
  const isInMatch = matchStage === MatchStage.InProgress;
  return (
    <div className="mt-[7px] space-y-[5px]">
      {/* Row 1 & Row 2 */}
      <div className="grid grid-cols-3 gap-[5px]">
        {REFEREE_GRID_ACTIONS.slice(0, 6).map((btn) => {
          const baseLabel = t(btn.i18nKey);
          const dynamicLabel =
            btn.id === 'pause-resume'
              ? matchStage === MatchStage.Paused
                ? t('web.referee.resumeMatch')
                : baseLabel
              : btn.id === 'verdict'
                ? `${baseLabel} ${verdictMenuOpen ? '▴' : '▾'}`
                : baseLabel;
          const btnStyle =
            btn.id === 'pause-resume' && matchStage === MatchStage.Paused
              ? PAUSE_ACTIVE_STYLE
              : BUTTON_TONE_STYLES[btn.tone];
          const pauseDisabled = btn.id === 'pause-resume' && matchStage === MatchStage.Settlement;
          return (
            <button
              key={btn.id}
              data-referee-command={btn.command}
              type="button"
              disabled={pauseDisabled}
              onClick={() => onDispatch(btn.command, undefined, undefined, dynamicLabel)}
              className={`py-[6px] px-1.5 rounded-[3px] text-[12px] leading-tight font-bold transition whitespace-nowrap ${
                pauseDisabled
                  ? 'opacity-45 cursor-not-allowed'
                  : 'cursor-pointer hover:brightness-110 active:brightness-95'
              }`}
              style={btnStyle}
            >
              {dynamicLabel}
            </button>
          );
        })}
      </div>

      {/* Collapsible 3-way verdict submenu (native HudConsole.axaml parity: Red Loses -> Blue wins, Blue Loses -> Red wins, Abort) */}
      {verdictMenuOpen && (
        <div
          className="grid grid-cols-3 gap-[5px] p-[5px] rounded-[3px] bg-[rgba(30,35,43,0.95)] border border-[#4C5564]"
          data-verdict-menu
        >
          <button
            type="button"
            onClick={() => onVerdictChoice('blue-win')}
            data-verdict-choice="red-loses"
            className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#D9424A] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer whitespace-nowrap"
          >
            {t('hud.RedLoses')}
          </button>
          <button
            type="button"
            onClick={() => onVerdictChoice('red-win')}
            data-verdict-choice="blue-loses"
            className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#2EA4E8] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer whitespace-nowrap"
          >
            {t('hud.BlueLoses')}
          </button>
          <button
            type="button"
            onClick={() => onVerdictChoice('draw')}
            data-verdict-choice="abort"
            className="py-[5px] px-1 rounded-[2px] bg-[#2B313B] border border-[#4C5564] border-l-[3px] border-l-[#D49A3E] text-[11.8px] font-semibold text-[#F2F5F8] hover:brightness-120 cursor-pointer whitespace-nowrap"
          >
            {t('web.referee.abortMatch')}
          </button>
        </div>
      )}

      {/* Row 3 */}
      <div className="grid grid-cols-3 gap-[5px]">
        {REFEREE_GRID_ACTIONS.slice(6, 9).map((btn) => {
          const label = t(btn.i18nKey);
          return (
            <button
              key={btn.id}
              data-referee-command={btn.command}
              type="button"
              onClick={() => onDispatch(btn.command, undefined, undefined, label)}
              className="py-[6px] px-1.5 rounded-[3px] text-[12px] leading-tight font-bold cursor-pointer hover:brightness-110 active:brightness-95 transition whitespace-nowrap"
              style={
                btn.tone === 'amber' && isInMatch
                  ? AMBER_IN_MATCH_STYLE
                  : BUTTON_TONE_STYLES[btn.tone]
              }
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
