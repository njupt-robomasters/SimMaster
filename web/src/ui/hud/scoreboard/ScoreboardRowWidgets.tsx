import React from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Cpu } from 'lucide-react';
import type {
  MatchSnapshot,
  MatchTerritorySnapshot,
  RenderStats,
  SimPerformanceStats,
} from '@/contracts';
import type { ArenaHudMemberInfo } from '../hudTypes';
import { useAppStore } from '@/store';
import { getFpsStatusColor } from '@/ui/arena/arenaTheme';
import {
  formatRenderBackendBadge,
  formatRttMs,
  getArenaShortName,
  TACTICAL_COLORS,
  type RosterSlotMeta,
} from '../hudUtils';
import type { ArenaPrimaryMetric } from './scoreboardHelpers';
import { OfficialOutpostRing, SlantedGlossBar } from './ScoreboardPlatesSvg';
import { OfficialRobotRosterCardItem, sameRosterDisplay } from './RobotRosterCardItem';

export function TopScoreboardCornerChrome({
  snapshot,
  clockText,
  renderStats,
  perf,
  rttMs,
  collapsed,
  controlsOnly,
  onToggleCollapse,
  topLeftSlot,
  showTopRightStats,
  hudScale,
}: {
  snapshot: MatchSnapshot;
  clockText: string;
  renderStats: RenderStats;
  perf: SimPerformanceStats;
  rttMs?: number;
  collapsed: boolean;
  controlsOnly?: boolean;
  onToggleCollapse: () => void;
  topLeftSlot?: React.ReactNode;
  showTopRightStats: boolean;
  hudScale: number;
}) {
  const maxFps = useAppStore((s) => s.renderQuality.maxFps);
  const backendBadge = formatRenderBackendBadge(renderStats.backendId, renderStats.backendBadge);
  const fpsColor = getFpsStatusColor(renderStats.fps, maxFps);

  return (
    <>
      {/* Top-left slot & collapsed restore pill */}
      <div
        className="pointer-events-none absolute left-0 top-0 z-30 flex items-center gap-2"
        style={{
          marginLeft: Math.round(12 * hudScale),
          marginTop: Math.round(8 * hudScale),
          transform: `scale(${hudScale})`,
          transformOrigin: 'top left',
        }}
      >
        {topLeftSlot}
        {!controlsOnly && collapsed && (
          <button
            type="button"
            onClick={onToggleCollapse}
            className="pointer-events-auto inline-flex items-center gap-1 rounded-[3px] border border-slate-500/40 px-2.5 py-1 text-[12px] font-semibold text-slate-200 transition hover:border-sky-400/70 hover:text-white"
            style={{ background: 'rgba(15, 22, 34, 0.84)', backdropFilter: 'blur(10px)' }}
            aria-expanded={!collapsed}
          >
            <ChevronDown className="h-3.5 w-3.5" />
            <span>{`${getArenaShortName(snapshot.arenaId)} · ${clockText}`}</span>
          </button>
        )}
      </div>

      {/* Top-right render stats badge & local slowdown banner */}
      <div
        className="pointer-events-none absolute right-0 top-0 z-30 flex flex-col items-end gap-1"
        style={{
          marginRight: Math.round(12 * hudScale),
          marginTop: Math.round(8 * hudScale),
          transform: `scale(${hudScale})`,
          transformOrigin: 'top right',
        }}
      >
        {!controlsOnly && showTopRightStats && (
          <div
            className="flex items-center gap-2 rounded-[3px] border border-slate-500/40 px-2.5 py-1 text-[11.5px] text-slate-100"
            style={{ background: 'rgba(15, 22, 34, 0.86)', backdropFilter: 'blur(12px)' }}
          >
            <span className="inline-flex items-center gap-1 font-semibold text-sky-300">
              <Cpu className="h-3 w-3" />
              {backendBadge}
            </span>
            <span className="h-3 w-px bg-slate-600/70" />
            <span className="font-mono font-bold" style={{ color: fpsColor }}>
              {Math.round(renderStats.fps)} FPS
            </span>
            <span className="h-3 w-px bg-slate-600/70" />
            <span
              className="font-mono font-semibold"
              style={{
                color: rttMs !== undefined && rttMs >= 100 ? TACTICAL_COLORS.amber : '#36D97C',
              }}
            >
              {formatRttMs(rttMs)}
            </span>
            {!collapsed && (
              <button
                type="button"
                onClick={onToggleCollapse}
                className="pointer-events-auto ml-0.5 rounded p-0.5 text-slate-400 hover:bg-slate-700/60 hover:text-white"
                title="收起顶部记分牌"
                aria-label="收起顶部记分牌"
              >
                <ChevronUp className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {!controlsOnly && perf.isLocalSlowdownActive && (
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
    </>
  );
}

const OUTPOST_HP_BAR_MAX = 1000;

export const OutpostCluster = React.memo(function OutpostCluster({
  team,
  hp,
  territory,
  canEdit,
  onEdit,
}: {
  team: 'red' | 'blue';
  hp: number;
  territory?: MatchTerritorySnapshot;
  canEdit: boolean;
  onEdit: (target: 'red-outpost-hp' | 'blue-outpost-hp', rect: DOMRect) => void;
}) {
  const isRed = team === 'red';
  const fullOwner = territory?.fullOwner;
  const resolvedOwner = fullOwner ?? team;
  const tempOwner =
    territory && territory.temporaryOwner !== 'none' ? territory.temporaryOwner : null;
  const barColor = isRed
    ? fullOwner === 'blue'
      ? '#18A6E8'
      : '#D93B43'
    : fullOwner === 'red'
      ? '#D93B43'
      : '#18A6E8';
  const badgeIsRed = fullOwner ? fullOwner === 'red' : isRed;
  const badgeBg =
    tempOwner === 'blue'
      ? '#18A6E8'
      : tempOwner === 'red'
        ? '#FF4053'
        : badgeIsRed
          ? 'rgba(126,34,40,0.80)'
          : 'rgba(21,88,128,0.80)';
  const badgeColor = tempOwner ? '#FFFFFF' : badgeIsRed ? '#F6D5D8' : '#D4F0FF';

  const ring = (
    <OfficialOutpostRing
      team={team}
      territory={territory}
      hp={hp}
    />
  );

  const bar = (
    <div
      className={`relative ${isRed ? 'ml-[5px] mr-0' : 'ml-0 mr-[5px]'} w-[108px] shrink-0`}
      data-outpost-bar={team}
      data-outpost-hp={hp}
      data-outpost-max-hp={OUTPOST_HP_BAR_MAX}
      data-outpost-owner={resolvedOwner}
    >
      {/* Floating outpost label sits cleanly above the bar so Outpost HP and Base HP share exact y=24..56 */}
      <div
        className={`pointer-events-none absolute bottom-[calc(100%+4px)] inset-x-0 flex items-center gap-1 ${isRed ? 'justify-end pr-[14px]' : 'justify-start pl-[14px]'}`}
        data-outpost-label={team}
      >
        {isRed && <span className="text-[12px] font-semibold leading-none text-[#D4DCE6]">前哨站</span>}
        <span
          className="rounded-[2px] px-1.5 py-[1px] font-mono text-[10.5px] font-black leading-none"
          style={{ background: badgeBg, color: badgeColor }}
        >
          {tempOwner ? '临控' : 'A'}
        </span>
        {!isRed && <span className="text-[12px] font-semibold leading-none text-[#D4DCE6]">前哨站</span>}
      </div>
      <div
        className={`pointer-events-auto ${canEdit ? 'cursor-pointer' : ''}`}
        onContextMenu={(e) => {
          if (!canEdit) return;
          e.preventDefault();
          onEdit(isRed ? 'red-outpost-hp' : 'blue-outpost-hp', e.currentTarget.getBoundingClientRect());
        }}
        title={canEdit ? (isRed ? '右键编辑红方前哨站血量' : '右键编辑蓝方前哨站血量') : undefined}
      >
        <SlantedGlossBar
          ratio={hp / OUTPOST_HP_BAR_MAX}
          barColor={barColor}
          trackColor="rgba(26, 31, 40, 0.62)"
          fillFromRight={isRed}
          slantOffset={isRed ? -11 : 11}
          height={32}
          widthPx={108}
        >
          <span
            className="w-full text-center text-[15.5px] font-bold text-white drop-shadow"
            style={{
              fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {hp}
          </span>
        </SlantedGlossBar>
      </div>
    </div>
  );

  return (
    <div className="flex items-center" data-outpost-cluster={team}>
      {isRed ? (
        <>
          {ring}
          {bar}
        </>
      ) : (
        <>
          {bar}
          {ring}
        </>
      )}
    </div>
  );
}, (a, b) => a.team === b.team && a.hp === b.hp && a.canEdit === b.canEdit && a.onEdit === b.onEdit &&
  a.territory?.fullOwner === b.territory?.fullOwner && a.territory?.temporaryOwner === b.territory?.temporaryOwner &&
  a.territory?.redActive === b.territory?.redActive && a.territory?.blueActive === b.territory?.blueActive &&
  a.territory?.captureProgressSeconds === b.territory?.captureProgressSeconds &&
  a.territory?.fullControlProgressSeconds === b.territory?.fullControlProgressSeconds);

export const BaseMetricBar = React.memo(function BaseMetricBar({
  team,
  metric,
  showInvincible,
  canEdit,
  onEdit,
}: {
  team: 'red' | 'blue';
  metric: ArenaPrimaryMetric;
  showInvincible: boolean;
  canEdit: boolean;
  onEdit: (target: 'red-base-hp' | 'blue-base-hp', rect: DOMRect) => void;
}) {
  const isRed = team === 'red';
  const ratio = metric.max > 0 ? metric.value / metric.max : 0;
  const isLowHp = !showInvincible && ratio > 0 && ratio < 0.2;

  return (
    <div
      className={`pointer-events-auto relative z-0 ${isRed ? '-mr-[9px]' : '-ml-[9px]'} w-[252px] shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={(e) => {
        if (!canEdit) return;
        e.preventDefault();
        onEdit(isRed ? 'red-base-hp' : 'blue-base-hp', e.currentTarget.getBoundingClientRect());
      }}
      title={canEdit ? (isRed ? '右键编辑红方数值' : '右键编辑蓝方数值') : undefined}
      data-base-metric-bar={team}
      data-base-invincible={showInvincible ? 'true' : undefined}
      data-base-low-hp={isLowHp ? 'true' : undefined}
    >
      <SlantedGlossBar
        ratio={ratio}
        barColor={isRed ? '#E23A42' : '#18A6E8'}
        trackColor="rgba(25, 30, 38, 0.71)"
        fillFromRight={isRed}
        slantOffset={isRed ? -11 : 11}
        height={32}
        widthPx={252}
        invincible={showInvincible}
        lowHpPulse={isLowHp}
      >
        <span
          className={
            isRed
              ? 'pl-[18px] text-[19px] font-black text-white drop-shadow'
              : 'w-full pr-[18px] text-right text-[19px] font-black text-white drop-shadow'
          }
          style={{
            fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {metric.text}
        </span>
      </SlantedGlossBar>
    </div>
  );
}, (a, b) => a.team === b.team && a.canEdit === b.canEdit && a.onEdit === b.onEdit &&
  a.showInvincible === b.showInvincible && a.metric.value === b.metric.value &&
  a.metric.max === b.metric.max && a.metric.text === b.metric.text);

export const TeamEmblem = React.memo(function TeamEmblem({
  team,
  imgError,
  onImgError,
}: {
  team: 'red' | 'blue';
  imgError: boolean;
  onImgError: () => void;
}) {
  const isRed = team === 'red';
  return (
    <div
      className={`relative z-10 ${isRed ? '-mr-[9px]' : '-ml-[9px]'} flex h-[56px] w-[56px] shrink-0 items-center justify-center`}
      data-team-emblem={team}
    >
      <div
        className={`flex h-[56px] w-[56px] items-center justify-center rounded-full border-2 ${isRed ? 'border-[#FF8D94]' : 'border-[#7BE0FF]'} shadow-md`}
        style={{
          background: isRed
            ? 'radial-gradient(circle at 38% 35%, #F44952 0%, #C9222C 72%, #7E131B 100%)'
            : 'radial-gradient(circle at 38% 35%, #38C4F5 0%, #0D84C4 72%, #0A4B78 100%)',
        }}
      >
        {!imgError ? (
          <img
            src="./assets/images/brand/emblem.png"
            alt={isRed ? 'Red Emblem' : 'Blue Emblem'}
            onError={onImgError}
            className="h-[32px] w-[32px] object-contain"
          />
        ) : (
          <span className="font-mono text-[24px] font-black italic text-white">S</span>
        )}
      </div>
    </div>
  );
});

export const RosterStrip = React.memo(function RosterStrip({
  roster,
  snapshot,
  membersByRobotId,
  mirrorRight,
  localRobotId = null,
  attachedRobotId,
  isSpectator = false,
  canSeeTeamInfo,
  hasRosterMembership,
  canManageRoom,
  onClick,
  onHoverStart,
  onHoverEnd,
  onRightClick,
}: {
  roster: readonly RosterSlotMeta[];
  snapshot: MatchSnapshot;
  membersByRobotId?: ReadonlyMap<number, ArenaHudMemberInfo>;
  mirrorRight: boolean;
  localRobotId?: number | null;
  attachedRobotId: number | null;
  isSpectator?: boolean;
  canSeeTeamInfo: boolean;
  hasRosterMembership: boolean;
  canManageRoom: boolean;
  onClick: (robotId: number) => void;
  onHoverStart: (meta: RosterSlotMeta, rect: DOMRect) => void;
  onHoverEnd: (robotId: number) => void;
  onRightClick: (meta: RosterSlotMeta, rect: DOMRect) => void;
}) {
  return (
    <div
      className={`${mirrorRight ? 'ml-[8px] justify-start' : 'mr-[8px] justify-end'} flex items-start gap-[4px]`}
    >
      {roster.map((meta) => {
        const isAttachedSlot = attachedRobotId === meta.robotId;
        const isLocalSlot = !isSpectator && (localRobotId ?? attachedRobotId) === meta.robotId;
        return (
          <OfficialRobotRosterCardItem
            key={meta.robotId}
            meta={meta}
            unit={snapshot.robots.find((r) => r.robotId === meta.robotId)}
            member={membersByRobotId?.get(meta.robotId)}
            mirrorRight={mirrorRight}
            isSelected={isSpectator && isAttachedSlot}
            isLocalPlayer={isLocalSlot}
            canSeeTeamInfo={canSeeTeamInfo}
            matchStage={snapshot.stage}
            hasRosterMembership={hasRosterMembership}
            onClick={() => onClick(meta.robotId)}
            onHoverStart={(rect) => onHoverStart(meta, rect)}
            onHoverEnd={() => onHoverEnd(meta.robotId)}
            onRightClick={canManageRoom ? (rect) => onRightClick(meta, rect) : undefined}
          />
        );
      })}
    </div>
  );
}, (prev, next) => {
  if (prev.roster !== next.roster || prev.snapshot.stage !== next.snapshot.stage ||
      prev.membersByRobotId !== next.membersByRobotId || prev.mirrorRight !== next.mirrorRight ||
      prev.localRobotId !== next.localRobotId || prev.attachedRobotId !== next.attachedRobotId ||
      prev.isSpectator !== next.isSpectator || prev.canSeeTeamInfo !== next.canSeeTeamInfo ||
      prev.hasRosterMembership !== next.hasRosterMembership || prev.canManageRoom !== next.canManageRoom ||
      prev.onClick !== next.onClick || prev.onHoverStart !== next.onHoverStart ||
      prev.onHoverEnd !== next.onHoverEnd || prev.onRightClick !== next.onRightClick) return false;
  return next.roster.every(({ robotId }) => sameRosterDisplay(
    prev.snapshot.robots.find((r) => r.robotId === robotId),
    next.snapshot.robots.find((r) => r.robotId === robotId),
  ));
});
