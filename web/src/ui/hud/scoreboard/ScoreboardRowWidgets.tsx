import React from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Cpu } from 'lucide-react';
import type {
  MatchSnapshot,
  RenderStats,
  SimPerformanceStats,
} from '@/contracts';
import type { ArenaHudMemberInfo } from '../hudTypes';
import {
  formatRenderBackendBadge,
  formatRttMs,
  getArenaShortName,
  TACTICAL_COLORS,
  type RosterSlotMeta,
} from '../hudUtils';
import type { ArenaPrimaryMetric } from './scoreboardHelpers';
import { OfficialOutpostRing, SlantedGlossBar } from './ScoreboardPlatesSvg';
import { OfficialRobotRosterCardItem } from './RobotRosterCardItem';

export function TopScoreboardCornerChrome({
  snapshot,
  clockText,
  renderStats,
  perf,
  rttMs,
  collapsed,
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
  onToggleCollapse: () => void;
  topLeftSlot?: React.ReactNode;
  showTopRightStats: boolean;
  hudScale: number;
}) {
  const backendBadge = formatRenderBackendBadge(renderStats.backendId, renderStats.backendBadge);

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
        {collapsed && (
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
        {showTopRightStats && (
          <div
            className="flex items-center gap-2 rounded-[3px] border border-slate-500/40 px-2.5 py-1 text-[11.5px] text-slate-100"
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
    </>
  );
}

export function OutpostCluster({
  team,
  hp,
  rebuilds,
  fullOwner,
  tempOwner,
  canEdit,
  onEdit,
}: {
  team: 'red' | 'blue';
  hp: number;
  rebuilds: number;
  fullOwner?: string;
  tempOwner: string | null;
  canEdit: boolean;
  onEdit: (rect: DOMRect) => void;
}) {
  const isRed = team === 'red';
  const tempColor = tempOwner === 'red' ? '#FF4053' : tempOwner === 'blue' ? '#18A6E8' : null;
  const barColor = isRed
    ? fullOwner === 'blue'
      ? '#18A6E8'
      : '#D93B43'
    : fullOwner === 'red'
      ? '#D93B43'
      : '#18A6E8';
  const badgeBg =
    tempOwner === 'blue'
      ? '#18A6E8'
      : tempOwner === 'red'
        ? '#FF4053'
        : isRed
          ? 'rgba(126,34,40,0.80)'
          : 'rgba(21,88,128,0.80)';
  const badgeColor = tempOwner ? '#FFFFFF' : isRed ? '#F6D5D8' : '#D4F0FF';

  const ring = (
    <OfficialOutpostRing
      rebuildCount={rebuilds}
      factionColor={isRed ? '#E63946' : '#18A6E8'}
      temporaryColor={tempColor}
      hp={hp}
    />
  );

  const bar = (
    <div className={`${isRed ? 'ml-[2px] mr-[6px]' : 'ml-[6px] mr-[2px]'} flex w-[106px] flex-col gap-[2px]`}>
      <div className={`${isRed ? 'mr-[5px] justify-end' : 'ml-[5px] justify-start'} flex items-center gap-1`}>
        {isRed && <span className="text-[12.5px] font-semibold leading-none text-[#D4DCE6]">前哨站</span>}
        <span
          className="rounded-[2px] px-1.5 py-[1px] font-mono text-[11px] font-black leading-none"
          style={{ background: badgeBg, color: badgeColor }}
        >
          {tempOwner ? '临控' : 'A'}
        </span>
        {!isRed && <span className="text-[12.5px] font-semibold leading-none text-[#D4DCE6]">前哨站</span>}
      </div>
      <div
        className={`pointer-events-auto ${canEdit ? 'cursor-pointer' : ''}`}
        onContextMenu={(e) => {
          if (!canEdit) return;
          e.preventDefault();
          onEdit(e.currentTarget.getBoundingClientRect());
        }}
        title={canEdit ? (isRed ? '右键编辑红方前哨站血量' : '右键编辑蓝方前哨站血量') : undefined}
      >
        <SlantedGlossBar
          ratio={hp / 1000}
          barColor={barColor}
          trackColor="rgba(26, 31, 40, 0.60)"
          fillFromRight={isRed}
          slantOffset={isRed ? -7 : 7}
          height={21}
        >
          <span className="w-full text-center font-mono text-[14px] font-bold text-white drop-shadow">
            {hp}
          </span>
        </SlantedGlossBar>
      </div>
    </div>
  );

  return (
    <div className="mt-1 flex items-center">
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
}

export function BaseMetricBar({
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
  onEdit: (rect: DOMRect) => void;
}) {
  const isRed = team === 'red';
  return (
    <div
      className={`pointer-events-auto relative ${isRed ? 'mr-[4px]' : 'ml-[4px]'} mt-[18px] w-[236px] ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={(e) => {
        if (!canEdit) return;
        e.preventDefault();
        onEdit(e.currentTarget.getBoundingClientRect());
      }}
      title={canEdit ? (isRed ? '右键编辑红方数值' : '右键编辑蓝方数值') : undefined}
    >
      <SlantedGlossBar
        ratio={metric.value / metric.max}
        barColor={isRed ? '#E23A42' : '#18A6E8'}
        trackColor="rgba(25, 30, 38, 0.71)"
        fillFromRight={isRed}
        slantOffset={isRed ? -11 : 11}
        height={30}
      >
        <span
          className={
            isRed
              ? 'pl-[18px] font-mono text-[17px] font-black text-white drop-shadow'
              : 'w-full pr-[18px] text-right font-mono text-[17px] font-black text-white drop-shadow'
          }
        >
          {metric.text}
        </span>
      </SlantedGlossBar>
      {showInvincible && (
        <span
          className={`pointer-events-none absolute -top-[9px] ${isRed ? 'right-[6px]' : 'left-[6px]'} rounded-[2px] px-1.5 py-[1px] text-[9.5px] font-bold text-white`}
          style={{ background: isRed ? 'rgba(232, 179, 75, 0.85)' : 'rgba(121, 217, 239, 0.85)' }}
        >
          无敌
        </span>
      )}
    </div>
  );
}

export function TeamEmblem({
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
    <div className="mt-[8px] flex h-[50px] w-[54px] shrink-0 items-center justify-center">
      <div
        className={`flex h-[50px] w-[50px] items-center justify-center rounded-full border-2 ${isRed ? 'border-[#FF8D94]' : 'border-[#7BE0FF]'} shadow-md`}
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
            className="h-[28px] w-[28px] object-contain"
          />
        ) : (
          <span className="font-mono text-[23px] font-black text-white">R</span>
        )}
      </div>
    </div>
  );
}

export function RosterStrip({
  roster,
  snapshot,
  membersByRobotId,
  mirrorRight,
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
        return (
          <OfficialRobotRosterCardItem
            key={meta.robotId}
            meta={meta}
            unit={snapshot.robots.find((r) => r.robotId === meta.robotId)}
            member={membersByRobotId?.get(meta.robotId)}
            mirrorRight={mirrorRight}
            isSelected={isSpectator && isAttachedSlot}
            isLocalPlayer={!isSpectator && isAttachedSlot}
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
}
