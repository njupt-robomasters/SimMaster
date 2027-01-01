import {
  Boxes, Gauge, Gavel, HeartPulse, Map, Monitor, PanelsTopLeft, Settings, UsersRound, Zap,
  type LucideIcon,
} from 'lucide-react';
import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import { scoreboardMatch, scoreboardTeam } from '@/ui/hud/scoreboard/bar/scoreboardState';
import { getRobotShortCode } from '@/ui/hud/hudUtils';
import type { HandheldPage } from './handheldAccess';
import type { HandheldNavigation } from './useHandheldNavigation';
import './handheldArena.css';

interface HandheldToolbarProps {
  navigation: HandheldNavigation;
  snapshot: MatchSnapshot;
  robot?: MatchRobotSnapshot;
  viewerTeam: TeamSide;
  showBothTeams: boolean;
}

function RobotVitals({ robot }: { robot: MatchRobotSnapshot }) {
  const { language } = useI18n();
  const en = language === 'en-US';
  const health = Math.max(0, Math.min(1, robot.hp / Math.max(1, robot.maxHp)));
  const color = health <= 0.2 ? '#ff655a' : health <= 0.4 ? '#f6bc60' : '#53e8bd';
  const cut = Math.ceil(Math.max(robot.chassisCutSeconds, robot.overpowerRemainingSeconds));
  return (
    <div className="hh-vitals" data-handheld-vitals>
      <div className="flex justify-between gap-1 font-mono font-bold tabular-nums">
        <span className="inline-flex items-center gap-1" style={{ color }} aria-label={en ? 'HP' : '血量'}>
          <HeartPulse size={14} aria-hidden />{Math.round(robot.hp)}
        </span>
        <span className="inline-flex items-center gap-1" aria-label={en ? 'Rounds remaining' : '剩余弹量'}
          style={{ color: robot.ammoRemaining <= 0 ? '#ff655a' : '#f4f8fe' }}>
          <Boxes size={14} aria-hidden />{robot.ammoRemaining}
        </span>
        <span className="inline-flex items-center gap-0.5" data-handheld-power aria-label={en ? 'Chassis' : '底盘'}
          style={{ color: cut > 0 ? '#ffb569' : '#b6d4f1' }}>
          <Zap size={13} aria-hidden />{cut > 0 ? `${cut}s` : `${Math.round(robot.chassisPowerWatts)}W`}
        </span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-sm bg-[#345069]">
        <div className="h-full" style={{ width: `${health * 100}%`, background: color }} />
      </div>
    </div>
  );
}

export function HandheldToolbar({ navigation, snapshot, robot, viewerTeam, showBothTeams }: HandheldToolbarProps) {
  const { language } = useI18n();
  const en = language === 'en-US';
  const { clockText, stageMeta, urgent, isFreeRoam, is7v7 } = scoreboardMatch(snapshot);
  const button = (id: HandheldPage, Icon: LucideIcon, label: string) => navigation.pages[id] && (
    <button type="button" className="hh-launcher" data-handheld-open={id} aria-label={label}
      onClick={() => navigation.open(id)}>
      <Icon size={19} strokeWidth={1.8} aria-hidden />
      <span>{label}</span>
    </button>
  );
  const team = (side: 'red' | 'blue') => {
    const red = side === 'red';
    const visible = showBothTeams || viewerTeam === side;
    const { metric } = scoreboardTeam(snapshot, side, is7v7);
    return (
      <span className="hh-team" data-handheld-team={side}>
        <b>{red ? snapshot.redScore : snapshot.blueScore}</b>
        <span>{isFreeRoam ? (red ? 'R' : 'B') : visible ? metric.text : '—'}</span>
      </span>
    );
  };
  return (
    <div data-handheld-arena className="hh-arena">
      <div className="hh-top">
        <div className="flex gap-1">
          {button('room', UsersRound, en ? 'Room' : '房间')}
          {button('referee', Gavel, en ? 'Referee' : '裁判')}
        </div>
        {navigation.pages.score ? (
          <button type="button" data-handheld-open="score" aria-label={en ? 'Match status' : '战况'}
            onClick={() => navigation.open('score')} className="hh-score">
            {team('red')}
            <span className="flex flex-col items-center justify-center">
              <b className="font-mono text-[19px] leading-5" style={{ color: urgent ? '#ffba5d' : '#fff' }}>{clockText}</b>
              <span className="text-[10px] font-bold leading-3 text-[#b7cadb]">{en ? stageMeta.labelEn : stageMeta.labelZh}</span>
            </span>
            {team('blue')}
          </button>
        ) : <span />}
        <div className="flex justify-end gap-1">
          {button('map', Map, en ? 'Map' : '地图')}
          {button('graphics', Monitor, en ? 'Video' : '画质')}
          {button('robot', Gauge, en ? 'Robot' : '战车')}
          {button('system', Settings, en ? 'System' : '系统')}
        </div>
      </div>
      {button('actions', PanelsTopLeft, en ? 'Actions' : '操作')}
      {robot && navigation.pages.score && (
        <div data-handheld-robot={getRobotShortCode(robot.robotId)} className="hh-status">
          <RobotVitals robot={robot} />
        </div>
      )}
    </div>
  );
}
