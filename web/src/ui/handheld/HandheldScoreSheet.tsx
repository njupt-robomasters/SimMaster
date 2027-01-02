import { ChartNoAxesColumn, Eye } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { PlayerNameUidPopover } from '@/ui/common/PlayerNameUidPopover';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import type { ArenaHudRootProps } from '@/ui/hud/hudTypes';
import { getRosterForArena } from '@/ui/hud/hudUtils';
import { scoreboardMatch, scoreboardTeam } from '@/ui/hud/scoreboard/bar/scoreboardState';
import { resolveRosterDisplay } from '@/ui/hud/scoreboard/roster/rosterState';
import { isRobotOnlineForSpectator } from '@/ui/viewport/playerView';

interface ScoreProps extends Pick<ArenaHudRootProps,
  'snapshot' | 'viewerTeam' | 'localRobotId' | 'attachedRobotId' | 'membersByRobotId' | 'onAttachRobot' | 'notices'
> {
  showBothTeams: boolean;
  onClose: () => void;
}

export function HandheldScoreSheet({
  snapshot, viewerTeam, localRobotId, attachedRobotId, membersByRobotId, showBothTeams, notices, onAttachRobot, onClose,
}: ScoreProps) {
  const identity = useAppStore(s => s.identity);
  const { language } = useI18n();
  const en = language === 'en-US';
  const { clockText, is3v3, is7v7, isFreeRoam } = scoreboardMatch(snapshot);
  const metricName = is7v7 ? (en ? 'Base' : '基地') : is3v3 ? (en ? 'Control' : '控制度') : 'HP';
  const title = en ? 'Match status' : '战况';
  const renderTeam = (side: 'red' | 'blue') => {
    const red = side === 'red';
    const visible = showBothTeams || side === viewerTeam;
    const { metric, outpostHp } = scoreboardTeam(snapshot, side, is7v7);
    const gold = red ? snapshot.redGold : snapshot.blueGold;
    const name = red ? (en ? 'Red' : '红方') : (en ? 'Blue' : '蓝方');
    return (
      <section data-handheld-roster={side} className="min-w-0 space-y-1.5">
        <h3 className="flex min-h-9 flex-wrap items-center gap-x-3 rounded-lg bg-[#112236] px-3 py-1 text-xs font-semibold tabular-nums">
          <span style={{ color: red ? '#ff8781' : '#7accff' }}>{name} {red ? snapshot.redScore : snapshot.blueScore}</span>
          {!isFreeRoam && <span>{metricName} {visible ? metric.text : '—'}</span>}
          {is7v7 && <span>{en ? 'Outpost' : '前哨'} {visible ? outpostHp : '—'}</span>}
          <span className="ml-auto text-[#f8ce76]">{en ? 'Gold' : '金币'} {visible ? gold : '—'}</span>
        </h3>
        {getRosterForArena(snapshot.arenaId, side, language).map(meta => {
          const id = meta.robotId;
          const member = membersByRobotId?.get(id);
          const self = id === localRobotId && viewerTeam !== 'spectator' ? identity : null;
          const unit = snapshot.robots.find(robot => robot.robotId === id);
          const selected = viewerTeam === 'spectator' && id === attachedRobotId;
          const { status, level } = resolveRosterDisplay({
            meta, unit, member, canSeeTeamInfo: visible, matchStage: snapshot.stage, isSelected: selected,
            hasRosterMembership: Boolean(membersByRobotId?.size), isLocalPlayer: id === localRobotId,
          });
          const canFollow = viewerTeam === 'spectator' && onAttachRobot && status !== 'standby' &&
            isRobotOnlineForSpectator(snapshot, id, membersByRobotId);
          const detail = !visible ? '—'
            : status === 'standby' ? (en ? 'Waiting' : '未参战')
            : status === 'offline' ? (en ? 'Offline' : '离线')
            : unit?.isRedCardEjected ? (en ? 'Ejected' : '罚下')
            : status === 'dead' ? (en ? 'Down' : '阵亡')
            : `${unit?.hp} / ${unit?.maxHp}`;
          return (
            <div key={id} data-handheld-slot={id} className={`flex min-h-11 items-center gap-2 rounded-lg border bg-[#112234] pl-2 pr-1 ${selected ? 'border-[#7ce6fc]' : 'border-[#2d465e]'}`}>
              <img className="size-8 shrink-0 object-contain" alt="" src={meta.iconUrl} />
              <b className="text-[13px]">{meta.shortCode}</b>
              <PlayerNameUidPopover uid={member?.uid ?? self?.publicPlayerId} className="min-w-0 flex-1 truncate py-2 text-xs text-[#c7dbec]">
                {member?.displayName ?? self?.displayName}
              </PlayerNameUidPopover>
              {level !== null && <span className="text-xs text-[#f8ce76]">Lv.{level}</span>}
              <span className="pr-1 font-mono text-xs">{detail}</span>
              {canFollow && (
                <button type="button" className="flex items-center justify-center rounded-lg bg-[#1a3850] text-[#86e4ff]"
                  data-handheld-follow={id} aria-label={`${en ? 'Follow' : '跟随'} ${meta.shortCode}`}
                  onClick={() => { onAttachRobot(id); onClose(); }}>
                  <Eye size={19} aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </section>
    );
  };
  return (
    <HandheldFrame panel="score" icon={ChartNoAxesColumn} title={title} onClose={onClose}
      actions={<span className="pr-2 font-mono text-base font-bold">{clockText}</span>}>
      <div className="sm-handheld-scroll" data-handheld-sheet="score">
        <div className="mx-auto grid max-w-[984px] grid-cols-2 gap-3">
          {renderTeam('red')}
          {renderTeam('blue')}
        </div>
        {!!notices?.length && (
          <ul data-handheld-score-notices className="mx-auto mt-3 max-w-[984px] space-y-1 rounded-lg bg-black/20 p-3 text-[13px]">
            {notices.map(entry => (
              <li key={entry.id}><time className="mr-2 font-mono text-slate-400">{entry.timestamp24h}</time>{entry.message}</li>
            ))}
          </ul>
        )}
      </div>
    </HandheldFrame>
  );
}
