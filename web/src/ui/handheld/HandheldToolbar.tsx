import {
  Boxes, Gauge, Gavel, HeartPulse, LogOut, Map, Monitor, UsersRound, Volume2, VolumeX, Zap,
  type LucideIcon,
} from 'lucide-react';
import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { OfficialBuffDisplayItem, OfficialBuffIconKind, SupplyModalMode } from '@/ui/hud/hudTypes';
import { formatOfficialBuffItems, getRobotShortCode } from '@/ui/hud/hudUtils';
import { scoreboardMatch, scoreboardTeam } from '@/ui/hud/scoreboard/bar/scoreboardState';
import { chassisEnergyDisplay } from '@/ui/hud/status/robotStatus';
import type { HandheldPage } from './handheldAccess';
import type { HandheldNavigation } from './useHandheldNavigation';
import './handheldArena.css';

interface HandheldToolbarProps {
  navigation: HandheldNavigation;
  snapshot: MatchSnapshot;
  robot?: MatchRobotSnapshot;
  viewerTeam: TeamSide;
  showBothTeams: boolean;
  onOpenPlayerSettings?: () => void;
  onSupplyModalChange?: (mode: SupplyModalMode) => void;
}

const BUFF_COLOR: Record<OfficialBuffIconKind, string> = {
  defense: '#F4C461',
  invincible: '#FFE27A',
  vulnerability: '#EE7D75',
  healing: '#A7E68A',
  cooling: '#F4A261',
  reserve: '#68F078',
  attack: '#45D795',
  power: '#7CE6FC',
  rfid: '#52E8FF',
};

function HandheldBuffStrip({ items }: { items: readonly OfficialBuffDisplayItem[] }) {
  if (items.length === 0) return null;
  return (
    <div
      className="hh-buffs"
      data-handheld-buff-strip
      title={items.map((item) => item.detail).join('\n')}
    >
      {items.map((item) => {
        const color = BUFF_COLOR[item.icon];
        return (
          <span
            key={item.id}
            className="hh-buff-pill"
            data-handheld-buff={item.icon}
            aria-label={item.detail}
            style={{ borderColor: `${color}88` }}
          >
            <span className="hh-buff-dot" style={{ background: color }} aria-hidden="true" />
            <span>{item.valueText}</span>
          </span>
        );
      })}
    </div>
  );
}

function RobotVitals({ robot, snapshot }: { robot: MatchRobotSnapshot; snapshot: MatchSnapshot }) {
  const { language } = useI18n();
  const en = language === 'en-US';
  const health = Math.max(0, Math.min(1, robot.hp / Math.max(1, robot.maxHp)));
  const teamColor = robot.team === 'blue' ? '#3AA7FF' : '#E64A50';
  const cut = Math.ceil(Math.max(robot.chassisCutSeconds, robot.overpowerRemainingSeconds));
  const energy = chassisEnergyDisplay(robot, snapshot, {});
  const buffItems = formatOfficialBuffItems(robot, language);

  return (
    <div className="flex w-full flex-col items-center gap-1">
      <HandheldBuffStrip items={buffItems} />
      <div className="hh-vitals" data-handheld-vitals data-team={robot.team}>
        <div className="flex justify-between gap-1 font-mono font-bold tabular-nums">
          <span
            className="inline-flex items-center gap-1"
            data-handheld-hp
            style={{ color: teamColor }}
            aria-label={en ? 'HP' : '血量'}
          >
            <HeartPulse size={14} aria-hidden />{Math.round(robot.hp)}
          </span>
          <span
            className="inline-flex items-center gap-1"
            aria-label={en ? 'Rounds remaining' : '剩余弹量'}
            style={{ color: robot.ammoRemaining <= 0 ? '#ff655a' : '#f4f8fe' }}
          >
            <Boxes size={14} aria-hidden />{robot.ammoRemaining}
          </span>
          <span
            className="inline-flex items-center gap-0.5"
            data-handheld-power
            aria-label={en ? 'Chassis' : '底盘'}
            style={{ color: cut > 0 ? '#ffb569' : '#b6d4f1' }}
          >
            <Zap size={13} aria-hidden />{cut > 0 ? `${cut}s` : `${Math.round(robot.chassisPowerWatts)}W`}
          </span>
        </div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-sm bg-[#1f3042]">
          <div
            className="h-full transition-[width] duration-100"
            data-handheld-hp-bar
            style={{ width: `${health * 100}%`, background: teamColor }}
          />
        </div>
        {energy.superCap !== null && (
          <div
            className="hh-supercap"
            data-handheld-supercap-bar
            aria-label={en ? 'Supercapacitor' : '超级电容'}
          >
            <div
              className="h-full transition-[width] duration-100"
              data-handheld-supercap-fill
              style={{ width: `${(energy.superCap.ratio * 100).toFixed(1)}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}

export function HandheldToolbar({
  navigation,
  snapshot,
  robot,
  viewerTeam,
  showBothTeams,
  onOpenPlayerSettings,
  onSupplyModalChange,
}: HandheldToolbarProps) {
  const { language } = useI18n();
  const en = language === 'en-US';
  const audioEnabled = useAppStore((s) => s.audioConfig.enabled);
  const { clockText, stageMeta, urgent, isFreeRoam, is7v7 } = scoreboardMatch(snapshot);
  const { refereeButtons } = navigation;

  const button = (id: HandheldPage, Icon: LucideIcon, label: string, extra?: { ariaLabel?: string; exit?: boolean }) =>
    navigation.pages[id] && (
      <button
        type="button"
        className="hh-launcher"
        data-handheld-open={id}
        data-handheld-exit={extra?.exit || undefined}
        aria-label={extra?.ariaLabel ?? label}
        onClick={() => navigation.open(id)}
      >
        <Icon size={18} strokeWidth={1.8} aria-hidden />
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

  const refItems: ReadonlyArray<{
    key: 'P' | 'O' | 'I' | 'H' | 'F';
    sub: string;
    ariaLabel: string;
    enabled: boolean;
    onClick: () => void;
  }> = [
    {
      key: 'P',
      sub: en ? 'Seat' : '席位',
      ariaLabel: en ? 'Seat & player settings (P)' : '战车登录与设置 (P)',
      enabled: refereeButtons.P,
      onClick: () => onOpenPlayerSettings?.(),
    },
    {
      key: refereeButtons.ammo.label,
      sub: en ? 'Ammo' : '补给',
      ariaLabel: refereeButtons.ammo.label === 'I'
        ? (en ? '42 mm ammunition supply (I)' : '42mm 弹药补给 (I)')
        : (en ? '17 mm ammunition supply (O)' : '17mm 弹药补给 (O)'),
      enabled: refereeButtons.ammo.enabled,
      onClick: () => onSupplyModalChange?.('ammo'),
    },
    {
      key: 'H',
      sub: en ? 'Exch' : '兑换',
      ariaLabel: en ? 'Remote HP & ammo exchange (H)' : '远程回血与补给 (H)',
      enabled: refereeButtons.H,
      onClick: () => onSupplyModalChange?.('hp'),
    },
    {
      key: 'F',
      sub: en ? 'Rune' : '打符',
      ariaLabel: en ? 'Power Rune panel (F)' : '能量机关面板 (F)',
      enabled: refereeButtons.F,
      onClick: () => navigation.open('rune'),
    },
  ];

  return (
    <div data-handheld-arena className="hh-arena">
      <div className="hh-top">
        <div className="flex gap-1">
          {button('exit', LogOut, en ? 'Menu' : '主菜单', {
            ariaLabel: en ? 'Return to main menu' : '返回主菜单',
            exit: true,
          })}
          {button('room', UsersRound, en ? 'Room' : '房间')}
          {button('referee', Gavel, en ? 'Referee' : '裁判')}
        </div>
        {navigation.pages.score ? (
          <button
            type="button"
            data-handheld-open="score"
            aria-label={en ? 'Match status' : '战况'}
            onClick={() => navigation.open('score')}
            className="hh-score"
          >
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
          <button
            type="button"
            className="hh-launcher hh-mute"
            data-handheld-mute
            data-top-chrome-audio-btn
            aria-pressed={!audioEnabled}
            aria-label={audioEnabled ? (en ? 'Mute audio' : '静音') : (en ? 'Unmute audio' : '取消静音')}
            onClick={() => useAppStore.getState().patchAudioConfig({ enabled: !audioEnabled })}
          >
            {audioEnabled
              ? <Volume2 size={18} strokeWidth={1.8} aria-hidden />
              : <VolumeX size={18} strokeWidth={1.8} className="text-[#9BA9BC]" aria-hidden />}
            <span className={audioEnabled ? undefined : 'text-[#9BA9BC]'}>
              {en ? (audioEnabled ? 'Mute' : 'Muted') : (audioEnabled ? '静音' : '已静音')}
            </span>
          </button>
        </div>
      </div>

      {navigation.pages.score && (
        <div className="hh-ref-strip" data-handheld-referee-strip role="group" aria-label={en ? 'Referee actions' : '裁判快捷操作'}>
          {refItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className="hh-ref-btn"
              disabled={!item.enabled}
              data-handheld-ref-btn={item.key}
              data-handheld-action={item.key}
              aria-label={item.ariaLabel}
              onClick={item.onClick}
            >
              <b>{item.key}</b>
              <span>{item.sub}</span>
            </button>
          ))}
        </div>
      )}

      {robot && navigation.pages.score && (
        <div data-handheld-robot={getRobotShortCode(robot.robotId)} className="hh-status">
          <RobotVitals robot={robot} snapshot={snapshot} />
        </div>
      )}
    </div>
  );
}
