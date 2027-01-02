import React from 'react';
import type { ArenaId } from '@/contracts';
import { useI18n } from '@/i18n';
import type { ScoreboardEditTarget } from '../hudTypes';
import { hasOfficial7v7Props, type RosterSlotMeta } from '../hudUtils';

interface RefereeControlsProps {
  arenaId: ArenaId;
  red: readonly RosterSlotMeta[];
  blue: readonly RosterSlotMeta[];
  hudScale: number;
  onRobot: (meta: RosterSlotMeta, rect: DOMRect) => void;
  onEdit: (target: ScoreboardEditTarget, rect: DOMRect) => void;
}

/** Keep the referee targets in scoreboard order without rendering any live match data. */
export const RefereeControls = React.memo(function RefereeControls({
  arenaId, red, blue, hudScale, onRobot, onEdit,
}: RefereeControlsProps) {
  const { t, language } = useI18n();
  const en = language === 'en-US';
  const is7v7 = hasOfficial7v7Props(arenaId);
  const is3v3 = arenaId === 'rmul2027_3v3';
  const control = t('web.scoreboard.controlShort');
  const metric = is3v3 ? control : arenaId === 'rmul2027_1v1' ? t('web.scoreboard.hpShort') : t('web.props.base');
  const score = t('web.scoreboard.winsShort');
  const outpost = t('web.props.outpost');
  const gold = t('web.scoreboard.goldShort');

  function button(target: ScoreboardEditTarget | RosterSlotMeta, label: string, width?: number) {
    const robot = typeof target !== 'string' ? target : undefined;
    const team = typeof target === 'string' ? target.split('-')[0] : target.team;
    const side = team === 'red' ? t('web.team.red') : team === 'blue' ? t('web.team.blue') : '';
    const title = robot ? (en ? robot.shortCode : robot.fullLabel) : (side ? `${side}${en ? ' ' : ''}${label}` : label);
    const colors = team === 'red' ? 'border-rose-300/40 text-rose-100 hover:bg-rose-950'
      : team === 'blue' ? 'border-sky-300/40 text-sky-100 hover:bg-sky-950'
        : 'border-slate-300/40 text-slate-100 hover:bg-slate-700';
    const open = (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      if (typeof target === 'string') onEdit(target, rect);
      else onRobot(target, rect);
    };
    return (
      <button
        type="button" key={robot?.robotId ?? String(target)}
        data-referee-edit={typeof target === 'string' ? target : undefined}
        data-referee-robot={robot?.robotId}
        data-roster-card={robot?.robotId}
        aria-label={title} title={title}
        className={`pointer-events-auto h-8 cursor-pointer rounded border bg-slate-950/75 text-sm font-semibold hover:border-white focus-visible:outline-white ${colors}`}
        style={{ width: width && `min(${width}px, ${robot ? 14 : 25}vw)` }} onClick={open} onContextMenu={open}
      >
        {label}
      </button>
    );
  }

  return (
    <div
      data-referee-controls
      className="relative flex w-max shrink-0 flex-col items-center gap-[10px] max-[960px]:mt-12"
      style={{ transform: `scale(${hudScale})`, transformOrigin: 'top center' }}
    >
      <div className="flex h-[70px] items-center gap-2 pt-[10px]">
        {is7v7 && button('red-outpost-hp', outpost, 108)}
        {arenaId !== 'lab_flat' && button('red-base-hp', metric, 252)}
        {button('red-score', score, 80)}
        {button('rounds', t('web.scoreboard.roundsShort'), 120)}
        {button('blue-score', score, 80)}
        {arenaId !== 'lab_flat' && button('blue-base-hp', metric, 252)}
        {is7v7 && button('blue-outpost-hp', outpost, 108)}
      </div>
      <div className="flex items-center gap-2 max-[480px]:flex-col">
        <div className="flex gap-1">{red.map((m) => button(m, m.shortCode, 104))}</div>
        <div className="grid grid-cols-2 gap-1.5 min-[480px]:max-w-[44vw]" style={{ width: is7v7 ? 340 : is3v3 ? 522 : 328 }}>
          {is7v7 && button('red-control', control)}
          {is7v7 && button('blue-control', control)}
          {button('red-gold', gold)}
          {button('blue-gold', gold)}
        </div>
        <div className="flex gap-1">{blue.map((m) => button(m, m.shortCode, 104))}</div>
      </div>
    </div>
  );
});
