import React, { useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Cpu,
  Shield,
  Volume2,
  WifiOff,
} from 'lucide-react';
import type {
  ArenaId,
  MatchRobotSnapshot,
  MatchSnapshot,
  MatchTerritorySnapshot,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';
import type { ArenaHudMemberInfo, HudNoticeEntry } from './hudTypes';
import {
  computeSlantedPolygon,
  formatMatchClock,
  formatRenderBackendBadge,
  formatRttMs,
  getArenaShortName,
  getRosterForArena,
  getStageMeta,
  hasOfficial7v7Props,
  isUrgentCountdown,
  TACTICAL_COLORS,
  type RosterSlotMeta,
} from './hudUtils';

export interface TopScoreboardBarProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  attachedRobotId?: number | null;
  renderStats: RenderStats;
  perf: SimPerformanceStats;
  rttMs?: number;
  notices?: readonly HudNoticeEntry[];
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onAttachRobot?: (robotId: number) => void;
  topLeftSlot?: React.ReactNode;
  showEnemyInfo?: boolean;
}

function SlantedBar({
  ratio,
  fillColor,
  glowColor,
  trackColor = 'rgba(18, 24, 34, 0.85)',
  fillFromRight = false,
  slantPx = 9,
  height = 24,
  children,
}: {
  ratio: number;
  fillColor: string;
  glowColor?: string;
  trackColor?: string;
  fillFromRight?: boolean;
  slantPx?: number;
  height?: number;
  children?: React.ReactNode;
}) {
  const pct = `${Math.max(0, Math.min(100, ratio * 100)).toFixed(2)}%`;
  const clip = computeSlantedPolygon(fillFromRight ? -slantPx : slantPx);
  return (
    <div
      className="relative w-full overflow-hidden border border-slate-400/20"
      style={{ height, background: trackColor, clipPath: clip }}
    >
      <div
        className="absolute top-0 bottom-0 transition-[width] duration-150"
        style={{
          width: pct,
          [fillFromRight ? 'right' : 'left']: 0,
          background: fillColor,
          boxShadow: glowColor ? `0 0 12px ${glowColor}` : undefined,
        }}
      />
      <div className="relative z-10 flex h-full w-full items-center">{children}</div>
    </div>
  );
}

function OutpostRingBadge({
  hp,
  owner,
  temporaryOwner,
}: {
  hp: number;
  owner: 'red' | 'blue';
  temporaryOwner: 'none' | 'red' | 'blue';
}) {
  const pct = Math.max(0, Math.min(1, hp / 1000));
  const strokeColor =
    temporaryOwner === 'red'
      ? '#FF4053'
      : temporaryOwner === 'blue'
        ? '#00B4D8'
        : owner === 'red'
          ? TACTICAL_COLORS.red
          : TACTICAL_COLORS.blue;
  const r = 16;
  const circ = 2 * Math.PI * r;
  return (
    <div
      className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
      style={{ background: 'rgba(15, 22, 34, 0.85)' }}
      title={`前哨站 HP: ${hp}`}
    >
      <svg className="h-11 w-11 -rotate-90" viewBox="0 0 40 40">
        <circle
          cx="20"
          cy="20"
          r={r}
          fill="none"
          stroke="rgba(100, 116, 139, 0.35)"
          strokeWidth="3"
        />
        <circle
          cx="20"
          cy="20"
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth="3"
          strokeDasharray={circ}
          strokeDashoffset={circ * (1 - pct)}
        />
      </svg>
      <span className="absolute font-mono text-[11px] font-black text-slate-100">
        {temporaryOwner !== 'none' ? '临' : 'A'}
      </span>
    </div>
  );
}

function RosterCard({
  meta,
  unit,
  member,
  mirrorRight,
  isSelected,
  canSeeTeamInfo,
  onClick,
}: {
  meta: RosterSlotMeta;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  mirrorRight: boolean;
  isSelected: boolean;
  canSeeTeamInfo: boolean;
  onClick?: () => void;
}) {
  const [imgError, setImgError] = useState(false);

  const hasJoined = Boolean(unit || member);
  const isOnline = Boolean(unit ? unit.isOnline : member?.isOnline);
  const isRed = meta.team === 'red';
  const factionHex = isRed ? '#E63946' : '#00B4D8';
  const hpRatio =
    hasJoined && unit && unit.maxHp > 0 ? Math.max(0, Math.min(1, unit.hp / unit.maxHp)) : 0;
  const isAlive = Boolean(unit && unit.isAlive && !unit.isRedCardEjected && unit.hp > 0);
  const isOffline = hasJoined && !isOnline;
  const isUnjoined = !hasJoined;

  const borderColor = isSelected
    ? '#F4C461'
    : isUnjoined
      ? 'rgba(71, 85, 105, 0.35)'
      : isOffline
        ? 'rgba(244, 162, 97, 0.5)'
        : isRed
          ? 'rgba(230, 57, 70, 0.55)'
          : 'rgba(0, 180, 216, 0.55)';

  return (
    <button
      type="button"
      onClick={onClick}
      className="pointer-events-auto relative flex h-[54px] w-[76px] shrink-0 flex-col justify-between overflow-hidden rounded-[3px] px-1.5 py-1 text-left transition-transform hover:brightness-110 active:scale-[0.98] sm:h-[60px] sm:w-[88px]"
      style={{
        background: isUnjoined
          ? 'rgba(11, 16, 26, 0.52)'
          : isOffline
            ? 'rgba(18, 24, 34, 0.72)'
            : 'rgba(15, 22, 34, 0.86)',
        border: `1px solid ${borderColor}`,
        opacity: isUnjoined ? 0.52 : isOffline ? 0.82 : 1,
        boxShadow: isSelected ? '0 0 10px rgba(244, 196, 97, 0.45)' : undefined,
      }}
      title={`${meta.shortCode} ${meta.roleLabel}${member ? ` · ${member.displayName}` : ''}`}
    >
      {/* Top row: slot code / icon / status badges */}
      <div
        className={`flex w-full items-center justify-between gap-1 ${mirrorRight ? 'flex-row-reverse' : ''}`}
      >
        <div className="flex items-center gap-1">
          <span
            className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-[2px] px-0.5 font-mono text-[10px] font-black text-white"
            style={{ background: isUnjoined ? '#334155' : factionHex }}
          >
            {meta.slotNumber}
          </span>
          {!imgError ? (
            <img
              src={meta.iconUrl}
              alt={meta.shortCode}
              onError={() => setImgError(true)}
              className="h-5 w-5 object-contain"
              style={{
                filter: isUnjoined || isOffline || !isAlive ? 'grayscale(1) opacity(0.55)' : undefined,
              }}
            />
          ) : (
            <span className="text-[10px] font-bold text-slate-300">{meta.roleLabel}</span>
          )}
        </div>

        {/* Cards / level / offline indicators */}
        <div className="flex items-center gap-0.5">
          {unit && unit.yellowCards > 0 && (
            <span
              className="inline-flex h-3.5 items-center rounded-[1px] bg-amber-400 px-0.5 font-mono text-[9px] font-black text-slate-950"
              title={`黄牌 ×${unit.yellowCards}`}
            >
              {unit.yellowCards}
            </span>
          )}
          {unit?.isRedCardEjected && (
            <span
              className="inline-block h-3.5 w-2.5 rounded-[1px] bg-red-500 ring-1 ring-red-200/70"
              title="红牌罚下"
            />
          )}
          {hasJoined && canSeeTeamInfo && meta.supportsLevel && unit && (
            <span className="font-mono text-[9px] font-bold text-amber-200">L{unit.level}</span>
          )}
        </div>
      </div>

      {/* Middle status text */}
      <div
        className={`flex items-center justify-between text-[9px] leading-none ${mirrorRight ? 'flex-row-reverse' : ''}`}
      >
        {isUnjoined ? (
          <span className="text-slate-500">未加入</span>
        ) : isOffline ? (
          <span className="inline-flex items-center gap-0.5 font-semibold text-amber-300">
            <WifiOff className="h-2.5 w-2.5" />
            离线
          </span>
        ) : unit?.isRedCardEjected ? (
          <span className="font-bold text-red-400">罚下</span>
        ) : !isAlive ? (
          <span className="font-bold text-red-400">阵亡</span>
        ) : (
          <span className="font-mono font-semibold text-slate-200">
            {unit ? `${unit.hp}` : '—'}
          </span>
        )}
        {hasJoined && canSeeTeamInfo && unit && (
          <span
            className="font-mono text-[9px]"
            style={{ color: unit.ammoRemaining < 0 ? '#FF5258' : '#95ABC6' }}
          >
            {unit.ammoRemaining}
          </span>
        )}
      </div>

      {/* Bottom slanted HP bar (preserved for offline robots!) */}
      <SlantedBar
        ratio={isUnjoined ? 0 : hpRatio}
        fillColor={
          isOffline
            ? 'rgba(148, 163, 184, 0.7)'
            : isAlive
              ? factionHex
              : 'rgba(230, 57, 70, 0.25)'
        }
        fillFromRight={!mirrorRight}
        slantPx={4}
        height={5}
        trackColor="rgba(7, 11, 18, 0.9)"
      />
    </button>
  );
}

function getTerritoryProgress(
  territories: readonly MatchTerritorySnapshot[],
  team: 'red' | 'blue',
): { pct: number; owner: 'red' | 'blue' | 'none'; label: string } {
  const fortress = territories.find((t) => t.team === team && t.kind === 0);
  if (!fortress) {
    return { pct: 0, owner: 'none', label: '' };
  }
  const maxSec = 5;
  const pct = Math.max(0, Math.min(1, fortress.captureProgressSeconds / maxSec));
  return {
    pct,
    owner: fortress.temporaryOwner !== 'none' ? fortress.temporaryOwner : fortress.fullOwner,
    label: fortress.highGroundHolder !== 'none' ? '高地' : '堡垒',
  };
}

function formatArenaPrimaryMetric(
  snapshot: MatchSnapshot,
  team: 'red' | 'blue',
): { value: number; max: number; text: string } {
  const arenaId: ArenaId = snapshot.arenaId;
  if (arenaId === 'rmul2027_1v1') {
    const unit = snapshot.robots.find((r) => r.team === team && r.robotId % 100 === 3);
    const max = Math.max(1, unit?.maxHp ?? 200);
    const val = Math.max(0, Math.min(max, unit?.hp ?? 0));
    return { value: val, max, text: unit ? String(val) : '—' };
  }
  if (arenaId === 'rmul2027_3v3') {
    const val = team === 'red' ? snapshot.redControl : snapshot.blueControl;
    return { value: Math.max(0, Math.min(600, val)), max: 600, text: String(val) };
  }
  const val = team === 'red' ? snapshot.redBaseHp : snapshot.blueBaseHp;
  return { value: Math.max(0, Math.min(10000, val)), max: 10000, text: String(val) };
}

export function TopScoreboardBar({
  snapshot,
  viewerTeam,
  attachedRobotId = null,
  renderStats,
  perf,
  rttMs,
  notices = [],
  membersByRobotId,
  collapsed,
  onToggleCollapse,
  onAttachRobot,
  topLeftSlot,
  showEnemyInfo = false,
}: TopScoreboardBarProps) {
  const [tickerExpanded, setTickerExpanded] = useState(false);

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const isFreeRoam = snapshot.arenaId === 'lab_flat';
  const stageMeta = getStageMeta(snapshot.stage, snapshot.arenaId);
  const clockText = formatMatchClock(snapshot.phaseRemainingSeconds, isFreeRoam, snapshot.stage);
  const urgent = isUrgentCountdown(snapshot.stage, snapshot.phaseRemainingSeconds);

  const redMetric = formatArenaPrimaryMetric(snapshot, 'red');
  const blueMetric = formatArenaPrimaryMetric(snapshot, 'blue');

  const redOutpostTerritory = snapshot.territories.find(
    (t) => t.team === 'red' && t.kind === 1,
  );
  const blueOutpostTerritory = snapshot.territories.find(
    (t) => t.team === 'blue' && t.kind === 1,
  );

  const redFortress = getTerritoryProgress(snapshot.territories, 'red');
  const blueFortress = getTerritoryProgress(snapshot.territories, 'blue');

  const redRoster = getRosterForArena(snapshot.arenaId, 'red');
  const blueRoster = getRosterForArena(snapshot.arenaId, 'blue');

  const canSeeRed = viewerTeam === 'spectator' || viewerTeam === 'red' || showEnemyInfo;
  const canSeeBlue = viewerTeam === 'spectator' || viewerTeam === 'blue' || showEnemyInfo;

  const latestNotice = notices.length > 0 ? notices[notices.length - 1] : null;
  const noticeToneColor = (tone: HudNoticeEntry['tone']) => {
    switch (tone) {
      case 'success':
        return '#77F1AE';
      case 'warning':
        return '#FFDA65';
      case 'error':
        return '#FF808A';
      default:
        return '#E6F0FA';
    }
  };

  const backendBadge = formatRenderBackendBadge(renderStats.backendId, renderStats.backendBadge);

  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-20 flex flex-col items-center">
      {/* Subtle top gradient scrim for contrast */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 h-28"
        style={{
          background:
            'linear-gradient(180deg, rgba(7,11,18,0.82) 0%, rgba(7,11,18,0.34) 55%, rgba(7,11,18,0) 100%)',
        }}
      />

      {/* Left corner slot */}
      <div className="pointer-events-none absolute left-2 top-2 z-30 flex items-center gap-2 sm:left-3">
        {topLeftSlot}
        <button
          type="button"
          onClick={onToggleCollapse}
          className="pointer-events-auto inline-flex items-center gap-1 rounded-[3px] border border-slate-500/40 px-2 py-1 text-[11px] font-semibold text-slate-200 transition hover:border-sky-400/70 hover:text-white"
          style={{ background: 'rgba(15, 22, 34, 0.84)', backdropFilter: 'blur(10px)' }}
          aria-expanded={!collapsed}
          title={collapsed ? '展开顶部记分牌' : '收起顶部记分牌'}
        >
          {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          <span>{collapsed ? `${getArenaShortName(snapshot.arenaId)} · ${clockText}` : '收起'}</span>
        </button>
      </div>

      {/* Right corner Render Backend Badge + FPS / RTT + Local Slowdown Amber Alert */}
      <div className="pointer-events-none absolute right-2 top-2 z-30 flex flex-col items-end gap-1 sm:right-3">
        <div
          className="flex items-center gap-2 rounded-[3px] border border-slate-500/40 px-2.5 py-1 text-[11px] text-slate-100"
          style={{ background: 'rgba(15, 22, 34, 0.86)', backdropFilter: 'blur(12px)' }}
        >
          <span className="inline-flex items-center gap-1 font-semibold text-sky-300">
            <Cpu className="h-3 w-3" />
            {backendBadge}
          </span>
          <span className="h-3 w-px bg-slate-600/70" />
          <span className="font-mono font-bold text-slate-100">
            {Math.round(renderStats.fps)} FPS
          </span>
          <span className="h-3 w-px bg-slate-600/70" />
          <span
            className="font-mono font-semibold"
            style={{
              color:
                rttMs !== undefined && rttMs >= 100 ? TACTICAL_COLORS.amber : '#36D97C',
            }}
          >
            {formatRttMs(rttMs)}
          </span>
        </div>

        {perf.isLocalSlowdownActive && (
          <div
            className="flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 text-[11px] font-bold"
            style={{
              background: 'rgba(68, 42, 12, 0.90)',
              borderColor: 'rgba(244, 162, 97, 0.8)',
              color: '#FFE0A3',
            }}
            role="status"
          >
            <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
            <span className="font-mono">
              本机降速 {perf.localRobotTimeScale.toFixed(2)}× · 世界时钟 {perf.worldTimeScale.toFixed(2)}×
            </span>
          </div>
        )}
      </div>

      {/* Main Official 2027 Top Scoreboard */}
      {!collapsed && (
        <div className="relative z-20 mt-0 flex w-full max-w-[1280px] origin-top flex-col items-center gap-1 px-2 pt-0.5 scale-[0.76] sm:scale-[0.86] lg:scale-100">
          {/* Row A: Outposts | Base HP | Emblem | Scoreboard Plate | Emblem | Base HP | Outposts */}
          <div className="flex items-center justify-center gap-1.5">
            {is7v7 && (
              <div className="hidden items-center gap-1.5 md:flex">
                <OutpostRingBadge
                  hp={snapshot.redOutpostHp}
                  owner={redOutpostTerritory?.fullOwner ?? 'red'}
                  temporaryOwner={redOutpostTerritory?.temporaryOwner ?? 'none'}
                />
                <div className="flex w-[92px] flex-col gap-0.5">
                  <div className="flex items-center justify-end gap-1 text-[10px] text-slate-300">
                    <span>前哨</span>
                    <span className="rounded-[2px] bg-[#7E2228CC] px-1 font-mono text-[9px] font-black text-rose-100">
                      A
                    </span>
                  </div>
                  <SlantedBar
                    ratio={snapshot.redOutpostHp / 1000}
                    fillColor="#D93B43"
                    fillFromRight
                    slantPx={6}
                    height={18}
                  >
                    <span className="w-full text-center font-mono text-[11px] font-bold text-white drop-shadow">
                      {snapshot.redOutpostHp}
                    </span>
                  </SlantedBar>
                </div>
              </div>
            )}

            {/* Red Base / VP / 1v1 HP */}
            <div className="relative w-[132px] sm:w-[196px]">
              <SlantedBar
                ratio={redMetric.value / redMetric.max}
                fillColor="linear-gradient(90deg, #B51F29 0%, #E63946 100%)"
                glowColor="rgba(230, 57, 70, 0.38)"
                fillFromRight
                slantPx={10}
                height={28}
              >
                <span className="pl-4 font-mono text-[15px] font-black text-white drop-shadow">
                  {redMetric.text}
                </span>
              </SlantedBar>
              {is7v7 && snapshot.redOutpostHp > 0 && (
                <span className="absolute -top-2 right-2 inline-flex items-center gap-0.5 rounded-[2px] bg-amber-500/85 px-1 text-[9px] font-bold text-slate-950">
                  <Shield className="h-2.5 w-2.5" />
                  护盾
                </span>
              )}
            </div>

            {/* Red Emblem */}
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-rose-300/80 shadow"
              style={{
                background: 'radial-gradient(circle at 35% 30%, #F44952 0%, #C9222C 68%, #7E131B 100%)',
              }}
            >
              <span className="font-mono text-base font-black text-white">R</span>
            </div>

            {/* Brushed-metal 3-compartment Scoreboard Plate */}
            <div
              className="flex h-[62px] w-[238px] shrink-0 flex-col items-center sm:w-[266px]"
              style={{
                filter: urgent
                  ? 'drop-shadow(0 0 10px rgba(255, 78, 80, 0.45))'
                  : 'drop-shadow(0 2px 8px rgba(0, 0, 0, 0.55))',
              }}
            >
              <div
                className="flex h-4 w-[184px] items-center justify-center text-[10px] font-semibold tracking-wider text-slate-200"
                style={{
                  background: 'linear-gradient(180deg, #2C323B 0%, #1C2027 100%)',
                  clipPath: 'polygon(0 0, 100% 0, calc(100% - 10px) 100%, 10px 100%)',
                  borderBottom: '1px solid rgba(148, 163, 184, 0.35)',
                }}
              >
                Round {Math.max(1, snapshot.currentRound)}/{Math.max(1, snapshot.totalRounds)}
              </div>
              <div className="flex h-[46px] w-full items-stretch justify-center gap-0.5">
                {/* Red Score Wing */}
                <div
                  className="flex w-[56px] items-center justify-center border border-slate-400/50"
                  style={{
                    background: 'linear-gradient(180deg, #252A33 0%, #171B22 100%)',
                    clipPath: 'polygon(0 0, 100% 0, 100% 100%, 11px 100%)',
                  }}
                >
                  <span className="pl-2 font-mono text-2xl font-black italic text-slate-100">
                    {snapshot.redScore}
                  </span>
                </div>
                {/* Center Timer */}
                <div
                  className="flex flex-1 flex-col items-center justify-center border px-2"
                  style={{
                    background: 'linear-gradient(180deg, #1E242D 0%, #0F141D 100%)',
                    borderColor: urgent ? '#FF5A5F' : '#8CA8C0',
                    clipPath: 'polygon(0 0, 100% 0, calc(100% - 8px) 100%, 8px 100%)',
                  }}
                >
                  <span
                    className="font-mono text-[22px] font-black leading-none tracking-wider"
                    style={{ color: urgent ? '#FF4E50' : '#F5F8FC' }}
                  >
                    {clockText}
                  </span>
                  <span
                    className="mt-0.5 text-[9.5px] font-bold tracking-wider"
                    style={{ color: stageMeta.color }}
                  >
                    {stageMeta.labelZh}
                  </span>
                </div>
                {/* Blue Score Wing */}
                <div
                  className="flex w-[56px] items-center justify-center border border-slate-400/50"
                  style={{
                    background: 'linear-gradient(180deg, #252A33 0%, #171B22 100%)',
                    clipPath: 'polygon(0 0, 100% 0, calc(100% - 11px) 100%, 0 100%)',
                  }}
                >
                  <span className="pr-2 font-mono text-2xl font-black italic text-slate-100">
                    {snapshot.blueScore}
                  </span>
                </div>
              </div>
            </div>

            {/* Blue Emblem */}
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-sky-300/80 shadow"
              style={{
                background: 'radial-gradient(circle at 35% 30%, #38C4F5 0%, #0D84C4 68%, #0A4B78 100%)',
              }}
            >
              <span className="font-mono text-base font-black text-white">R</span>
            </div>

            {/* Blue Base / VP / 1v1 HP */}
            <div className="relative w-[132px] sm:w-[196px]">
              <SlantedBar
                ratio={blueMetric.value / blueMetric.max}
                fillColor="linear-gradient(90deg, #00B4D8 0%, #0077B6 100%)"
                glowColor="rgba(0, 180, 216, 0.38)"
                slantPx={10}
                height={28}
              >
                <span className="w-full pr-4 text-right font-mono text-[15px] font-black text-white drop-shadow">
                  {blueMetric.text}
                </span>
              </SlantedBar>
              {is7v7 && snapshot.blueOutpostHp > 0 && (
                <span className="absolute -top-2 left-2 inline-flex items-center gap-0.5 rounded-[2px] bg-sky-400/90 px-1 text-[9px] font-bold text-slate-950">
                  <Shield className="h-2.5 w-2.5" />
                  护盾
                </span>
              )}
            </div>

            {is7v7 && (
              <div className="hidden items-center gap-1.5 md:flex">
                <div className="flex w-[92px] flex-col gap-0.5">
                  <div className="flex items-center justify-start gap-1 text-[10px] text-slate-300">
                    <span className="rounded-[2px] bg-[#155880CC] px-1 font-mono text-[9px] font-black text-sky-100">
                      A
                    </span>
                    <span>前哨</span>
                  </div>
                  <SlantedBar
                    ratio={snapshot.blueOutpostHp / 1000}
                    fillColor="#00B4D8"
                    slantPx={6}
                    height={18}
                  >
                    <span className="w-full text-center font-mono text-[11px] font-bold text-white drop-shadow">
                      {snapshot.blueOutpostHp}
                    </span>
                  </SlantedBar>
                </div>
                <OutpostRingBadge
                  hp={snapshot.blueOutpostHp}
                  owner={blueOutpostTerritory?.fullOwner ?? 'blue'}
                  temporaryOwner={blueOutpostTerritory?.temporaryOwner ?? 'none'}
                />
              </div>
            )}
          </div>

          {/* Row B: Red Roster Strip | Vertically-Centered Gold Bar + Territory + Ticker | Blue Roster Strip */}
          <div className="flex w-full items-start justify-center gap-2">
            {/* Red Roster */}
            <div className="hidden items-center justify-end gap-1 lg:flex">
              {redRoster.map((meta) => {
                const unit = snapshot.robots.find((r) => r.robotId === meta.robotId);
                return (
                  <RosterCard
                    key={meta.robotId}
                    meta={meta}
                    unit={unit}
                    member={membersByRobotId?.get(meta.robotId)}
                    mirrorRight={false}
                    isSelected={attachedRobotId === meta.robotId}
                    canSeeTeamInfo={canSeeRed}
                    onClick={onAttachRobot ? () => onAttachRobot(meta.robotId) : undefined}
                  />
                );
              })}
            </div>

            {/* Center Gold Capsule + Control/Fortress + Global Notification Ticker */}
            <div className="flex w-[268px] shrink-0 flex-col items-center gap-1 sm:w-[300px]">
              <div className="flex items-center justify-center gap-1.5">
                {is7v7 && (
                  <div className="flex items-center gap-1 rounded-[3px] border border-rose-500/55 bg-[#34141A]/85 px-2 py-0.5 text-[10px]">
                    <span className="text-rose-200">控制</span>
                    <span className="font-mono text-xs font-bold text-white">
                      {snapshot.redControl}
                    </span>
                  </div>
                )}

                {/* Team Gold Capsule */}
                <div
                  className="relative flex h-[30px] w-[198px] items-center justify-between px-4"
                  style={{
                    background:
                      'linear-gradient(90deg, rgba(97,38,43,0.92) 0%, rgba(20,27,38,0.95) 44%, rgba(20,27,38,0.95) 56%, rgba(23,75,110,0.92) 100%)',
                    clipPath: 'polygon(10px 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 10px 100%, 0 50%)',
                    border: '1px solid rgba(152, 174, 196, 0.5)',
                  }}
                >
                  <span className="font-mono text-[13px] font-bold text-white">
                    {canSeeRed ? snapshot.redGold : '—'}
                  </span>
                  <div
                    className="flex h-6 w-6 items-center justify-center rounded-full border border-amber-200 font-mono text-[11px] font-black text-amber-950 shadow"
                    style={{
                      background: 'radial-gradient(circle at 35% 30%, #FFF4B2 0%, #EAB33A 68%, #9B6816 100%)',
                    }}
                  >
                    R
                  </div>
                  <span className="font-mono text-[13px] font-bold text-white">
                    {canSeeBlue ? snapshot.blueGold : '—'}
                  </span>
                </div>

                {is7v7 && (
                  <div className="flex items-center gap-1 rounded-[3px] border border-sky-400/55 bg-[#102B40]/85 px-2 py-0.5 text-[10px]">
                    <span className="font-mono text-xs font-bold text-white">
                      {snapshot.blueControl}
                    </span>
                    <span className="text-sky-200">控制</span>
                  </div>
                )}
              </div>

              {/* Territory / Fortress Capture Progress Indicator */}
              {(redFortress.pct > 0 || blueFortress.pct > 0 || snapshot.territories.length > 0) && (
                <div className="flex w-full items-center gap-2 px-1">
                  <div className="flex flex-1 items-center gap-1">
                    <span className="text-[9px] text-rose-200/90">{redFortress.label || '红阵'}</span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-900/80">
                      <div
                        className="h-full transition-all"
                        style={{
                          width: `${(redFortress.pct * 100).toFixed(1)}%`,
                          background:
                            redFortress.owner === 'blue' ? TACTICAL_COLORS.blue : TACTICAL_COLORS.red,
                        }}
                      />
                    </div>
                  </div>
                  <div className="flex flex-1 items-center gap-1">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-900/80">
                      <div
                        className="ml-auto h-full transition-all"
                        style={{
                          width: `${(blueFortress.pct * 100).toFixed(1)}%`,
                          background:
                            blueFortress.owner === 'red' ? TACTICAL_COLORS.red : TACTICAL_COLORS.blue,
                        }}
                      />
                    </div>
                    <span className="text-[9px] text-sky-200/90">{blueFortress.label || '蓝阵'}</span>
                  </div>
                </div>
              )}

              {/* Global Notification Ticker pinned directly beneath Gold Bar */}
              {latestNotice && (
                <div className="pointer-events-auto relative w-full">
                  <button
                    type="button"
                    onClick={() => setTickerExpanded((v) => !v)}
                    className="flex w-full items-center gap-1.5 rounded-[3px] border border-slate-500/35 px-2 py-0.5 text-left text-[10.5px] transition hover:border-sky-400/50"
                    style={{ background: 'rgba(11, 16, 26, 0.80)', backdropFilter: 'blur(8px)' }}
                    aria-expanded={tickerExpanded}
                  >
                    <Volume2 className="h-3 w-3 shrink-0 text-sky-400" />
                    <span className="shrink-0 font-mono text-[10px] text-slate-400">
                      {latestNotice.timestamp24h}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate font-medium"
                      style={{ color: noticeToneColor(latestNotice.tone) }}
                    >
                      {latestNotice.message}
                    </span>
                  </button>
                  {tickerExpanded && notices.length > 1 && (
                    <div
                      className="mt-1 flex max-h-28 flex-col gap-0.5 overflow-y-auto rounded-[3px] border border-slate-500/40 p-1.5 text-[10.5px]"
                      style={{ background: 'rgba(7, 11, 18, 0.92)', backdropFilter: 'blur(12px)' }}
                    >
                      {[...notices].reverse().slice(0, 8).map((n) => (
                        <div key={n.id} className="flex items-start gap-1.5">
                          <span className="shrink-0 font-mono text-slate-500">{n.timestamp24h}</span>
                          <span style={{ color: noticeToneColor(n.tone) }}>{n.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Blue Roster */}
            <div className="hidden items-center justify-start gap-1 lg:flex">
              {blueRoster.map((meta) => {
                const unit = snapshot.robots.find((r) => r.robotId === meta.robotId);
                return (
                  <RosterCard
                    key={meta.robotId}
                    meta={meta}
                    unit={unit}
                    member={membersByRobotId?.get(meta.robotId)}
                    mirrorRight
                    isSelected={attachedRobotId === meta.robotId}
                    canSeeTeamInfo={canSeeBlue}
                    onClick={onAttachRobot ? () => onAttachRobot(meta.robotId) : undefined}
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
