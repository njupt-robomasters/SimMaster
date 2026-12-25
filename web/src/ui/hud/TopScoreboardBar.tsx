import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Cpu,
  X,
} from 'lucide-react';
import type {
  ArenaId,
  MatchRobotSnapshot,
  MatchSnapshot,
  RenderStats,
  SimPerformanceStats,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type {
  ArenaHudMemberInfo,
  ControlZoneDisplayItem,
  HudNoticeEntry,
  ScoreboardEditTarget,
} from './hudTypes';
import {
  computeScoreboardEditBounds,
  computeSlantedPolygon,
  derive3v3ControlZones,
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
import { ControlZoneStrip } from './ControlZoneStrip';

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
  onRefereeAction?: (action: string, targetRobotId?: number, value?: number) => void;
  onScoreEdit?: (target: ScoreboardEditTarget, value: number, extraValue?: number) => void;
  onMemberAction?: (action: 'toggle-admin' | 'kick', robotId: number) => void;
  canManageRoom?: boolean;
  topLeftSlot?: React.ReactNode;
  showEnemyInfo?: boolean;
  showTopRightStats?: boolean;
  hudScale?: number;
  controlZones?: readonly ControlZoneDisplayItem[];
  redOutpostRebuilds?: number;
  blueOutpostRebuilds?: number;
}

function SlantedGlossBar({
  ratio,
  barColor,
  trackColor = 'rgba(25, 30, 38, 0.72)',
  fillFromRight = false,
  slantOffset = 11,
  height = 30,
  children,
}: {
  ratio: number;
  barColor: string;
  trackColor?: string;
  fillFromRight?: boolean;
  slantOffset?: number;
  height?: number;
  children?: React.ReactNode;
}) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const pct = `${(clamped * 100).toFixed(2)}%`;
  const clip = computeSlantedPolygon(slantOffset);
  return (
    <div
      className="relative w-full overflow-hidden"
      style={{
        height,
        background: trackColor,
        clipPath: clip,
        boxShadow: 'inset 0 0 0 1px rgba(74, 86, 102, 0.65)',
      }}
    >
      <div
        className="absolute top-0 bottom-0 transition-[width] duration-150"
        style={{
          width: pct,
          [fillFromRight ? 'right' : 'left']: 0,
          background: `linear-gradient(180deg, color-mix(in srgb, ${barColor} 78%, white) 0%, ${barColor} 45%, color-mix(in srgb, ${barColor} 74%, black) 100%)`,
        }}
      />
      <div className="relative z-10 flex h-full w-full items-center">{children}</div>
    </div>
  );
}

/** 1:1 OfficialOutpostRing from OfficialEconomyFortressBar.cs (`56×54`) */
function OfficialOutpostRing({
  rebuildCount,
  factionColor,
  temporaryColor,
  hp,
}: {
  rebuildCount: number;
  factionColor: string;
  temporaryColor?: string | null;
  hp: number;
}) {
  const outerStroke = temporaryColor ?? 'rgba(110, 124, 142, 0.45)';
  return (
    <svg
      width="56"
      height="54"
      viewBox="0 0 48 44"
      className="shrink-0"
      aria-label={`前哨站重建 ${rebuildCount} HP ${hp}`}
    >
      <circle cx="24" cy="15" r="12" fill="rgba(24,28,35,0.68)" stroke={outerStroke} strokeWidth="2.4" />
      <circle cx="24" cy="15" r="8.2" fill="none" stroke={factionColor} strokeOpacity="0.55" strokeWidth="1.3" />
      <text
        x="24"
        y="15.4"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#DCE4EE"
        fontSize="11"
        fontWeight="900"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        A
      </text>
      <text
        x="24"
        y="36.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#9AA7B8"
        fontSize="8.2"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        重建:{rebuildCount}
      </text>
    </svg>
  );
}

/** 1:1 OfficialScoreboardPlate (`280×68` vector SVG matching OfficialScoreboardPlate.cs) */
function OfficialScoreboardPlateSvg({
  redScore,
  blueScore,
  clockText,
  roundText,
  phaseSubText,
  phaseSubColor,
  isUrgent,
  canEdit,
  onRightClickRegion,
}: {
  redScore: number;
  blueScore: number;
  clockText: string;
  roundText: string;
  phaseSubText: string;
  phaseSubColor: string;
  isUrgent: boolean;
  canEdit: boolean;
  onRightClickRegion?: (region: 'red-score' | 'rounds' | 'blue-score', rect: DOMRect) => void;
}) {
  const handleContextMenu = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!canEdit || !onRightClickRegion) return;
    e.preventDefault();
    const bounds = e.currentTarget.getBoundingClientRect();
    const nx = bounds.width > 0 ? (e.clientX - bounds.left) / bounds.width : 0.5;
    if (nx < 0.28) onRightClickRegion('red-score', bounds);
    else if (nx > 0.72) onRightClickRegion('blue-score', bounds);
    else onRightClickRegion('rounds', bounds);
  };

  return (
    <svg
      width="280"
      height="68"
      viewBox="0 0 224 50"
      className={`pointer-events-auto shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      aria-label={`比分 ${redScore} 比 ${blueScore} · ${clockText}`}
    >
      <defs>
        <linearGradient id="sb-top-metal" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2C323B" stopOpacity="0.86" />
          <stop offset="100%" stopColor="#1C2027" stopOpacity="0.92" />
        </linearGradient>
        <linearGradient id="sb-dark-bezel" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#252A33" stopOpacity="0.93" />
          <stop offset="55%" stopColor="#171B22" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#1E242D" stopOpacity="0.93" />
        </linearGradient>
      </defs>

      {/* Top Round Trapezoid */}
      <polygon
        points="0,0 224,0 212,14 12,14"
        fill="url(#sb-top-metal)"
        stroke="rgba(139,151,166,0.35)"
        strokeWidth="0.9"
      />
      <text
        x="112"
        y="7.4"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#C8D2DE"
        fontSize="8.8"
        fontWeight="600"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        {roundText}
      </text>

      {/* Left Wing (Red Score) */}
      <polygon
        points="8,13.5 46,13.5 58,44 20,44"
        fill="url(#sb-dark-bezel)"
        stroke="#9AA8B8"
        strokeWidth="1.2"
      />
      <text
        x="32.7"
        y="29.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#F4F7FA"
        fontSize="17.5"
        fontWeight="900"
        fontStyle="italic"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {redScore}
      </text>

      {/* Right Wing (Blue Score) */}
      <polygon
        points="178,13.5 216,13.5 204,44 166,44"
        fill="url(#sb-dark-bezel)"
        stroke="#9AA8B8"
        strokeWidth="1.2"
      />
      <text
        x="191.3"
        y="29.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#F4F7FA"
        fontSize="17.5"
        fontWeight="900"
        fontStyle="italic"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {blueScore}
      </text>

      {/* Center Clock Trapezoid */}
      <polygon
        points="51,13.5 173,13.5 161,47 63,47"
        fill="url(#sb-dark-bezel)"
        stroke={isUrgent ? 'rgba(255,90,95,0.38)' : 'rgba(185,214,226,0.35)'}
        strokeWidth="3.2"
      />
      <polygon
        points="51,13.5 173,13.5 161,47 63,47"
        fill="none"
        stroke={isUrgent ? '#FF5A5F' : '#B9D6E2'}
        strokeWidth="1.35"
      />
      <text
        x="112"
        y="25.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill={isUrgent ? '#FF4E50' : '#F5F8FC'}
        fontSize="18"
        fontWeight="800"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {clockText}
      </text>
      <text
        x="112"
        y="40.8"
        textAnchor="middle"
        dominantBaseline="central"
        fill={phaseSubColor}
        fontSize="8.2"
        fontWeight="600"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        {phaseSubText}
      </text>
    </svg>
  );
}

/** 1:1 OfficialEconomyFortressBar (`244×38` SVG matching OfficialEconomyFortressBar.cs) */
function OfficialEconomyFortressBarSvg({
  redGold,
  blueGold,
  showRed,
  showBlue,
  isBlueViewer,
  redFortressState,
  blueFortressState,
  canEdit,
  onRightClickHalf,
}: {
  redGold: number;
  blueGold: number;
  showRed: boolean;
  showBlue: boolean;
  isBlueViewer: boolean;
  redFortressState: 'occupied' | 'neutral' | 'contested';
  blueFortressState: 'occupied' | 'neutral' | 'contested';
  canEdit: boolean;
  onRightClickHalf?: (side: 'red-gold' | 'blue-gold', rect: DOMRect) => void;
}) {
  const hexPoints = (cx: number, cy: number, r: number) =>
    Array.from({ length: 6 }, (_, i) => {
      const a = (i * Math.PI) / 3 - Math.PI / 6;
      return `${(cx + Math.cos(a) * r).toFixed(2)},${(cy + Math.sin(a) * r).toFixed(2)}`;
    }).join(' ');

  const medColor = (
    team: 'red' | 'blue',
    state: 'occupied' | 'neutral' | 'contested',
    visible: boolean,
  ) => {
    if (!visible) return { core: '#667688', ring: 'rgba(102,118,136,0.22)' };
    if (state === 'contested') return { core: '#F4C461', ring: 'rgba(244,196,97,0.45)' };
    if (team === 'red') {
      return state === 'occupied'
        ? { core: '#FF4A54', ring: 'rgba(255,74,84,0.65)' }
        : { core: '#E64A4A', ring: 'rgba(230,74,74,0.34)' };
    }
    return state === 'occupied'
      ? { core: '#4CD2FF', ring: 'rgba(76,210,255,0.65)' }
      : { core: '#38B6FF', ring: 'rgba(56,182,255,0.34)' };
  };

  const redMed = medColor('red', redFortressState, showRed);
  const blueMed = medColor('blue', blueFortressState, showBlue);

  const handleContextMenu = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!canEdit || !onRightClickHalf) return;
    e.preventDefault();
    const bounds = e.currentTarget.getBoundingClientRect();
    const isBlueHalf = e.clientX - bounds.left >= bounds.width * 0.5;
    onRightClickHalf(isBlueHalf ? 'blue-gold' : 'red-gold', bounds);
  };

  return (
    <svg
      width="244"
      height="38"
      viewBox="0 0 224 30"
      className={`pointer-events-auto shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      aria-label={`红方金币 ${showRed ? redGold : '隐藏'} · 蓝方金币 ${showBlue ? blueGold : '隐藏'}`}
    >
      <defs>
        <linearGradient id="econ-cap-grad" x1="0" y1="0.5" x2="1" y2="0.5">
          <stop offset="0%" stopColor="#61262B" stopOpacity="0.84" />
          <stop offset="44%" stopColor="#1A2029" stopOpacity="0.90" />
          <stop offset="56%" stopColor="#1A2029" stopOpacity="0.90" />
          <stop offset="100%" stopColor="#174B6E" stopOpacity="0.84" />
        </linearGradient>
        <radialGradient id="econ-coin-grad" cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#FFF4B2" />
          <stop offset="68%" stopColor="#EAB33A" />
          <stop offset="100%" stopColor="#9B6816" />
        </radialGradient>
      </defs>

      {/* Left Red Hexagonal Fortress Medallion */}
      <circle cx="14.5" cy="15" r="10" fill="rgba(20,24,31,0.72)" stroke={redMed.ring} strokeWidth="1.4" />
      <polygon
        points={hexPoints(14.5, 15, 5.8)}
        fill={redMed.core}
        fillOpacity={redFortressState === 'occupied' ? 0.88 : 0.56}
        stroke={redMed.core}
        strokeWidth="1"
      />
      <circle cx="14.5" cy="15" r="2" fill="#E8F2FC" />

      {/* Right Blue Hexagonal Fortress Medallion */}
      <circle cx="209.5" cy="15" r="10" fill="rgba(20,24,31,0.72)" stroke={blueMed.ring} strokeWidth="1.4" />
      <polygon
        points={hexPoints(209.5, 15, 5.8)}
        fill={blueMed.core}
        fillOpacity={blueFortressState === 'occupied' ? 0.88 : 0.56}
        stroke={blueMed.core}
        strokeWidth="1"
      />
      <circle cx="209.5" cy="15" r="2" fill="#E8F2FC" />

      {/* Center Dual Economy Capsule (width 166, height 22, cut 6) */}
      <polygon
        points="35,4 189,4 195,15 189,26 35,26 29,15"
        fill="url(#econ-cap-grad)"
        stroke="rgba(152,174,196,0.54)"
        strokeWidth="1"
      />

      {/* Centered Golden R Coin */}
      <circle cx="112" cy="15" r="9.2" fill="url(#econ-coin-grad)" stroke="#FFE699" strokeWidth="1.05" />
      <text
        x="112"
        y="15.3"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#442703"
        fontSize="10.8"
        fontWeight="900"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        R
      </text>

      {/* Red Economy Value */}
      <text
        x="68.25"
        y="15.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill={showRed ? (isBlueViewer ? '#D6DEE8' : '#FFFFFF') : '#8B9AAC'}
        fontSize="12.2"
        fontWeight="700"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {showRed ? redGold : '—'}
      </text>

      {/* Blue Economy Value */}
      <text
        x="155.75"
        y="15.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill={showBlue ? (isBlueViewer ? '#FFFFFF' : '#D6DEE8') : '#8B9AAC'}
        fontSize="12.2"
        fontWeight="700"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {showBlue ? blueGold : '—'}
      </text>
    </svg>
  );
}

/** 1:1 OfficialRobotRosterCard (`104×72` scaled vector + icon card matching OfficialRobotRosterCard.cs) */
function OfficialRobotRosterCardItem({
  meta,
  unit,
  member,
  mirrorRight,
  isSelected,
  canSeeTeamInfo,
  matchStage,
  hasRosterMembership,
  onClick,
  onHoverStart,
  onHoverEnd,
  onRightClick,
}: {
  meta: RosterSlotMeta;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  mirrorRight: boolean;
  isSelected: boolean;
  canSeeTeamInfo: boolean;
  matchStage: MatchStage;
  hasRosterMembership: boolean;
  onClick?: () => void;
  onHoverStart: (rect: DOMRect) => void;
  onHoverEnd: () => void;
  onRightClick?: (rect: DOMRect) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  const isStandbyPlaceholder = Boolean(
    unit &&
      !member &&
      !isSelected &&
      !hasRosterMembership &&
      matchStage === MatchStage.NotStarted &&
      unit.isOnline &&
      unit.isAlive &&
      unit.hp >= unit.maxHp &&
      unit.damageDealt === 0 &&
      unit.kills === 0 &&
      unit.experience === 0 &&
      unit.yellowCards === 0 &&
      !unit.isRedCardEjected &&
      unit.buffs.length === 0 &&
      unit.chassisPowerWatts < 0.5,
  );

  const hasJoined = Boolean((unit && !isStandbyPlaceholder) || member);
  const isOccupied = Boolean(hasJoined && (unit ? unit.isOnline : member?.isOnline));
  const isAlive = Boolean(hasJoined && unit && unit.isAlive && !unit.isRedCardEjected && unit.hp > 0);
  const notJoined = !hasJoined;
  const offlineMidMatch = !isOccupied && hasJoined && isAlive;
  const dead = !notJoined && !isAlive;

  const isRed = meta.team === 'red';
  const factionHex = isRed ? '#EE3026' : '#18A6E8';
  const hpRatio =
    hasJoined && unit && unit.maxHp > 0 ? Math.max(0, Math.min(1, unit.hp / unit.maxHp)) : 0;

  const showHpBar = hasJoined;
  const ammoText =
    canSeeTeamInfo && hasJoined && unit
      ? matchStage === MatchStage.Settlement
        ? '0'
        : String(unit.ammoRemaining)
      : '';
  const showAmmo = showHpBar && ammoText.length > 0;

  const statusBadge = notJoined
    ? ''
    : unit?.isRedCardEjected
      ? '罚下'
      : dead
        ? unit && unit.respawnRemainingSeconds > 0.1
          ? `复活 ${Math.ceil(unit.respawnRemainingSeconds)}s`
          : '阵亡'
        : offlineMidMatch
          ? '离线'
          : unit && unit.yellowCards > 0
            ? `黄 ${unit.yellowCards}/3`
            : '';

  const vbH = showAmmo ? 79 : 66;
  const padX = 4;
  const padTop = 4;
  const padBot = 4.5;
  const slant = 7.5;
  const topReserve = padTop + 18;
  const bodyBot = showHpBar ? 54 : 61.5;
  const bodyX0 = mirrorRight ? padX + 2 : padX + 14;
  const bodyX1 = mirrorRight ? 96 - padX - 21.5 : 96 - padX - 9.5;
  const centerBodyX = (bodyX0 + bodyX1) * 0.5 + slant * 0.5;
  const plateY0 = padTop + 29.5;

  const slantPoly = (x0: number, x1: number, y0: number, y1: number) =>
    !mirrorRight
      ? `${x0},${y0} ${x1},${y0} ${x1 + slant},${y1} ${x0 + slant},${y1}`
      : `${x0 + slant},${y0} ${x1 + slant},${y0} ${x1},${y1} ${x0},${y1}`;

  const borderCol = notJoined
    ? 'rgba(88,104,120,0.32)'
    : offlineMidMatch
      ? 'rgba(138,120,88,0.52)'
      : dead
        ? '#586372'
        : 'rgba(138,160,184,0.48)';

  const numCol = notJoined
    ? '#657282'
    : offlineMidMatch
      ? '#B4C0CE'
      : dead
        ? '#FF5964'
        : '#ECF3FB';

  const lblText = statusBadge || meta.roleLabel;
  const lblCol = notJoined
    ? '#748294'
    : offlineMidMatch
      ? '#FFD474'
      : dead
        ? '#FF5E69'
        : statusBadge
          ? '#F4C461'
          : '#F2F7FC';

  const gradId = `rc-body-${meta.robotId}`;
  const barY0 = bodyBot + 1.4;
  const barY1 = 66 - padBot;
  const barW = (bodyX1 - bodyX0) * hpRatio;
  const bx0 = mirrorRight ? bodyX0 + 1.8 : bodyX1 + 1.8 - barW;
  const bx1 = bx0 + barW;

  const iconW = Math.max(46, bodyX1 - bodyX0 + 6);
  const iconH = 29;
  const iconX = (bodyX0 + bodyX1 + slant) * 0.5 - iconW * 0.5;

  const ammoNum = Number(ammoText);
  const ammoColor = Number.isFinite(ammoNum) && ammoNum > 0 ? '#FFFFFF' : '#E64A50';

  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={(e) => {
        setHovered(true);
        onHoverStart(e.currentTarget.getBoundingClientRect());
      }}
      onMouseLeave={() => {
        setHovered(false);
        onHoverEnd();
      }}
      onContextMenu={(e) => {
        if (!onRightClick) return;
        e.preventDefault();
        onRightClick(e.currentTarget.getBoundingClientRect());
      }}
      className="pointer-events-auto relative shrink-0 cursor-pointer border-0 bg-transparent p-0 transition-opacity duration-150 focus:outline-none"
      style={{
        width: 104,
        height: showAmmo ? 84 : 72,
        opacity: isSelected ? 1 : notJoined ? (hovered ? 0.84 : 0.48) : hovered ? 1 : 0.88,
      }}
      data-roster-card={meta.robotId}
      aria-label={`${meta.fullLabel} ${lblText}`}
    >
      <svg
        width="104"
        height={showAmmo ? 84 : 72}
        viewBox={`0 0 96 ${vbH}`}
        className="block overflow-visible"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            {notJoined ? (
              <>
                <stop offset="0%" stopColor="#171B21" stopOpacity="0.66" />
                <stop offset="100%" stopColor="#0E1116" stopOpacity="0.80" />
              </>
            ) : offlineMidMatch ? (
              <>
                <stop offset="0%" stopColor="#222832" stopOpacity="0.77" />
                <stop offset="100%" stopColor="#12161E" stopOpacity="0.87" />
              </>
            ) : dead ? (
              <>
                <stop offset="0%" stopColor="#1C2028" stopOpacity="0.75" />
                <stop offset="100%" stopColor="#101319" stopOpacity="0.86" />
              </>
            ) : (
              <>
                <stop offset="0%" stopColor="#28323F" stopOpacity="0.85" />
                <stop offset="100%" stopColor="#141922" stopOpacity="0.93" />
              </>
            )}
          </linearGradient>
        </defs>

        {/* UI-1.2.2: Outer bounding rect highlight ONLY on selected or hovered */}
        {isSelected ? (
          <>
            <rect
              x="1.8"
              y="1.8"
              width="92.4"
              height={vbH - 3.6}
              rx="5"
              fill="rgba(0,229,255,0.11)"
              stroke="rgba(0,229,255,0.34)"
              strokeWidth="3.4"
            />
            <rect
              x="1.8"
              y="1.8"
              width="92.4"
              height={vbH - 3.6}
              rx="5"
              fill="none"
              stroke="#36EEFF"
              strokeWidth="1.6"
            />
          </>
        ) : hovered ? (
          <>
            <rect
              x="1.8"
              y="1.8"
              width="92.4"
              height={vbH - 3.6}
              rx="5"
              fill="rgba(200,232,255,0.08)"
              stroke="rgba(200,232,255,0.24)"
              strokeWidth="2.6"
            />
            <rect
              x="1.8"
              y="1.8"
              width="92.4"
              height={vbH - 3.6}
              rx="5"
              fill="none"
              stroke="rgba(230,245,255,0.85)"
              strokeWidth="1.35"
            />
          </>
        ) : null}

        {/* Slanted Parallelogram Body */}
        <polygon
          points={slantPoly(bodyX0, bodyX1, topReserve, bodyBot)}
          fill={`url(#${gradId})`}
          stroke={borderCol}
          strokeWidth="1"
        />

        {/* Robot 3D Silhouette Icon */}
        {!imgFailed && (
          <image
            href={meta.iconUrl}
            x={iconX}
            y={padTop + 1}
            width={iconW}
            height={iconH}
            preserveAspectRatio="xMidYMid meet"
            opacity={notJoined ? 0.24 : offlineMidMatch || dead ? 0.32 : 1}
            style={{ filter: notJoined || offlineMidMatch || dead ? 'grayscale(1)' : undefined }}
            onError={() => setImgFailed(true)}
          />
        )}

        {/* Official Bold Diagonal Red Slash when dead or ejected */}
        {dead && (
          <line
            x1={centerBodyX - 15}
            y1={padTop + 5.5}
            x2={centerBodyX + 15}
            y2={padTop + 26}
            stroke="rgba(232, 59, 72, 0.88)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        )}

        {/* Dark Nameplate Strip */}
        <polygon
          points={slantPoly(bodyX0 + 0.6, bodyX1 + 0.6, plateY0, bodyBot)}
          fill={notJoined ? 'rgba(11,14,20,0.80)' : 'rgba(16,21,30,0.90)'}
        />

        {/* Bottom Slanted HP Bar */}
        {showHpBar && (
          <>
            <polygon
              points={slantPoly(bodyX0 + 1.8, bodyX1 + 1.8, barY0, barY1)}
              fill={notJoined ? 'rgba(20,24,31,0.4)' : dead ? 'rgba(21,25,32,0.53)' : 'rgba(23,28,38,0.67)'}
            />
            {!dead && hpRatio > 0.01 && (
              <polygon
                points={slantPoly(bx0, bx1, barY0, barY1)}
                fill={factionHex}
                fillOpacity={offlineMidMatch ? 0.65 : 0.95}
              />
            )}
          </>
        )}

        {/* Large Italic Unit Number on outer corner */}
        <text
          x={mirrorRight ? 96 - padX - 8 : padX + 8}
          y={bodyBot - 7}
          textAnchor="middle"
          dominantBaseline="central"
          fill={numCol}
          fontSize="19"
          fontWeight="900"
          fontStyle="italic"
          fontFamily='"Consolas", "Cascadia Mono", monospace'
        >
          {meta.slotNumber}
        </text>

        {/* Centered Role / Status Label inside Nameplate */}
        <text
          x={centerBodyX}
          y={(plateY0 + bodyBot) * 0.5 + 0.5}
          textAnchor="middle"
          dominantBaseline="central"
          fill={lblCol}
          fontSize={lblText.length > 4 ? '9.8' : '12.6'}
          fontWeight="700"
          fontFamily='"Microsoft YaHei UI", sans-serif'
        >
          {lblText}
        </text>

        {/* Optional Ammo Counter Pill directly below HP Bar (matches 04b screenshot) */}
        {showAmmo && (
          <>
            <rect x={centerBodyX - 23} y="62" width="46" height="14" rx="2" fill="rgba(16,23,33,0.86)" />
            <text
              x={centerBodyX}
              y="69.2"
              textAnchor="middle"
              dominantBaseline="central"
              fill={ammoColor}
              fontSize="11.5"
              fontWeight="700"
              fontFamily='"Consolas", "Cascadia Mono", monospace'
            >
              {ammoText}
            </text>
          </>
        )}

        {/* Top Mini Badge: 未参战 OR L1..L10 */}
        {notJoined ? (
          <g>
            <rect
              x={mirrorRight ? bodyX0 + 4 : bodyX1 - 32}
              y={padTop + 1}
              width="31"
              height="13"
              rx="2.5"
              fill="rgba(17,21,29,0.82)"
              stroke="rgba(93,107,125,0.32)"
              strokeWidth="0.8"
            />
            <text
              x={mirrorRight ? bodyX0 + 19.5 : bodyX1 - 16.5}
              y={padTop + 7.6}
              textAnchor="middle"
              dominantBaseline="central"
              fill="#7D8C9E"
              fontSize="8.4"
              fontWeight="700"
              fontFamily='"Microsoft YaHei UI", sans-serif'
            >
              未参战
            </text>
          </g>
        ) : !offlineMidMatch && meta.supportsLevel && canSeeTeamInfo && unit ? (
          <g>
            <rect
              x={mirrorRight ? bodyX0 + 5 : bodyX1 - 22}
              y={padTop + 1}
              width="21"
              height="13.5"
              rx="2.5"
              fill="rgba(16,22,32,0.88)"
              stroke={dead ? 'rgba(196,84,94,0.55)' : 'rgba(244,196,97,0.62)'}
              strokeWidth="0.9"
            />
            <text
              x={mirrorRight ? bodyX0 + 15.5 : bodyX1 - 11.5}
              y={padTop + 7.9}
              textAnchor="middle"
              dominantBaseline="central"
              fill={dead ? '#E66E76' : '#F4C461'}
              fontSize="9.8"
              fontWeight="700"
              fontFamily='"Consolas", "Cascadia Mono", monospace'
            >
              L{Math.max(1, Math.min(10, unit.level))}
            </text>
          </g>
        ) : null}
      </svg>
    </button>
  );
}

function getStandbyStandardClockText(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return '07:00';
    case 'rmul2027_3v3':
      return '05:00';
    case 'rmul2027_1v1':
      return '03:00';
    case 'lab_flat':
      return 'FREE';
  }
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
  const rawVal = team === 'red' ? snapshot.redBaseHp : snapshot.blueBaseHp;
  const val = arenaId === 'lab_flat' && rawVal <= 0 ? 10000 : rawVal;
  return { value: Math.max(0, Math.min(10000, val)), max: 10000, text: String(val) };
}

function resolveFortressState(
  snapshot: MatchSnapshot,
  team: 'red' | 'blue',
): 'occupied' | 'neutral' | 'contested' {
  const t = snapshot.territories.find((x) => x.team === team && x.kind === 0);
  if (!t) return 'neutral';
  if (t.temporaryOwner !== 'none') return 'contested';
  if (t.captureProgressSeconds > 0.1) return 'contested';
  return t.fullOwner === team ? 'occupied' : 'neutral';
}

interface AnchorPos {
  left: number;
  top: number;
}

function computeAnchoredPos(rect: DOMRect, popupWidth: number): AnchorPos {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const cx = rect.left + rect.width * 0.5;
  const left = Math.max(10, Math.min(vw - popupWidth - 10, cx - popupWidth * 0.5));
  const top = Math.max(48, rect.bottom + 6);
  return { left, top };
}

export function TopScoreboardBar({
  snapshot,
  viewerTeam,
  attachedRobotId = null,
  renderStats,
  perf,
  rttMs,
  membersByRobotId,
  collapsed,
  onToggleCollapse,
  onAttachRobot,
  onRefereeAction,
  onScoreEdit,
  onMemberAction,
  canManageRoom = true,
  topLeftSlot,
  showEnemyInfo = false,
  showTopRightStats = true,
  hudScale = 1,
  controlZones,
  redOutpostRebuilds = 0,
  blueOutpostRebuilds = 0,
}: TopScoreboardBarProps) {
  const [redEmblemErr, setRedEmblemErr] = useState(false);
  const [blueEmblemErr, setBlueEmblemErr] = useState(false);

  // Floating popups: Hover (2-line), Robot Context Menu, Value Editor, Round Editor
  const [hoverInfo, setHoverInfo] = useState<{ meta: RosterSlotMeta; pos: AnchorPos } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ meta: RosterSlotMeta; pos: AnchorPos } | null>(null);
  const [valEditor, setValEditor] = useState<{
    target: ScoreboardEditTarget;
    pos: AnchorPos;
    draft: string;
  } | null>(null);
  const [roundEditor, setRoundEditor] = useState<{
    pos: AnchorPos;
    curDraft: string;
    totDraft: string;
  } | null>(null);

  const closeAllFloating = () => {
    setHoverInfo(null);
    setCtxMenu(null);
    setValEditor(null);
    setRoundEditor(null);
  };

  useEffect(() => {
    if (!ctxMenu && !valEditor && !roundEditor) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Escape') closeAllFloating();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ctxMenu, valEditor, roundEditor]);

  const is7v7 = hasOfficial7v7Props(snapshot.arenaId);
  const is3v3 = snapshot.arenaId === 'rmul2027_3v3';
  const isFreeRoam = snapshot.arenaId === 'lab_flat';
  const stageMeta = getStageMeta(snapshot.stage, snapshot.arenaId);
  const clockText =
    snapshot.stage === MatchStage.NotStarted && snapshot.phaseRemainingSeconds <= 0
      ? getStandbyStandardClockText(snapshot.arenaId)
      : formatMatchClock(snapshot.phaseRemainingSeconds, isFreeRoam, snapshot.stage);
  const urgent = isUrgentCountdown(snapshot.stage, snapshot.phaseRemainingSeconds);
  const hasRosterMembership = Boolean(membersByRobotId && membersByRobotId.size > 0);

  const redMetric = formatArenaPrimaryMetric(snapshot, 'red');
  const blueMetric = formatArenaPrimaryMetric(snapshot, 'blue');

  const redOutpostTerritory = snapshot.territories.find((t) => t.team === 'red' && t.kind === 1);
  const blueOutpostTerritory = snapshot.territories.find((t) => t.team === 'blue' && t.kind === 1);

  const redRoster = getRosterForArena(snapshot.arenaId, 'red');
  const blueRoster = getRosterForArena(snapshot.arenaId, 'blue');

  const canSeeBoth = viewerTeam === 'spectator' || showEnemyInfo || canManageRoom;
  const canSeeRed = canSeeBoth || viewerTeam === 'red';
  const canSeeBlue = canSeeBoth || viewerTeam === 'blue';

  const backendBadge = formatRenderBackendBadge(renderStats.backendId, renderStats.backendBadge);
  const resolved3v3Zones = is3v3 ? derive3v3ControlZones(snapshot, controlZones) : [];

  const openValueEditorAt = (target: ScoreboardEditTarget, rect: DOMRect) => {
    if (!canManageRoom) return;
    closeAllFloating();
    if (target === 'rounds') {
      setRoundEditor({
        pos: computeAnchoredPos(rect, 252),
        curDraft: String(Math.max(1, snapshot.currentRound)),
        totDraft: String(Math.max(1, snapshot.totalRounds)),
      });
      return;
    }
    const bounds = computeScoreboardEditBounds(target, snapshot);
    setValEditor({
      target,
      pos: computeAnchoredPos(rect, 236),
      draft: String(bounds.current),
    });
  };

  const commitValueEditor = (closeAfter: boolean, overrideVal?: number) => {
    if (!valEditor) return;
    const bounds = computeScoreboardEditBounds(valEditor.target, snapshot);
    const parsed = overrideVal ?? Number.parseInt(valEditor.draft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.max(bounds.min, Math.min(bounds.max, parsed))
      : bounds.current;
    setValEditor((prev) => (prev ? { ...prev, draft: String(clamped) } : null));
    onScoreEdit?.(valEditor.target, clamped);
    // Also route gold/hp adjustments cleanly through onRefereeAction when provided
    if (!onScoreEdit && onRefereeAction) {
      if (valEditor.target === 'red-gold') {
        onRefereeAction('add-gold', 1, clamped - snapshot.redGold);
      } else if (valEditor.target === 'blue-gold') {
        onRefereeAction('add-gold', 2, clamped - snapshot.blueGold);
      } else {
        onRefereeAction(`set-${valEditor.target}`, undefined, clamped);
      }
    }
    if (closeAfter) setValEditor(null);
  };

  const commitRoundEditor = () => {
    if (!roundEditor) return;
    const tot = Math.max(
      1,
      Math.min(99, Number.parseInt(roundEditor.totDraft.trim(), 10) || Math.max(1, snapshot.totalRounds)),
    );
    const cur = Math.max(
      1,
      Math.min(tot, Number.parseInt(roundEditor.curDraft.trim(), 10) || Math.max(1, snapshot.currentRound)),
    );
    onScoreEdit?.('rounds', cur, tot);
    if (!onScoreEdit) onRefereeAction?.('set-rounds', cur, tot);
    setRoundEditor(null);
  };

  const hoveredUnit = hoverInfo
    ? snapshot.robots.find((r) => r.robotId === hoverInfo.meta.robotId)
    : undefined;
  const hoveredMember = hoverInfo ? membersByRobotId?.get(hoverInfo.meta.robotId) : undefined;

  const ctxUnit = ctxMenu
    ? snapshot.robots.find((r) => r.robotId === ctxMenu.meta.robotId)
    : undefined;
  const ctxMember = ctxMenu ? membersByRobotId?.get(ctxMenu.meta.robotId) : undefined;

  const redOutpostTemp =
    redOutpostTerritory && redOutpostTerritory.temporaryOwner !== 'none'
      ? redOutpostTerritory.temporaryOwner
      : null;
  const blueOutpostTemp =
    blueOutpostTerritory && blueOutpostTerritory.temporaryOwner !== 'none'
      ? blueOutpostTerritory.temporaryOwner
      : null;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-20 flex flex-col items-center">
      {/* Top Soft Gradient Scrim (Flush at y=0, matching OfficialArenaHudView.axaml) */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0"
        style={{
          height: Math.round(150 * hudScale),
          background:
            'linear-gradient(180deg, rgba(10,15,22,0.77) 0%, rgba(14,20,30,0.40) 58%, rgba(14,20,30,0) 100%)',
        }}
      />

      {/* Top-Left Optional Slot & Collapse Toggle */}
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

      {/* Top-Right Compact Render Backend + FPS + RTT Badge & Local Slowdown Alert */}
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
                color:
                  rttMs !== undefined && rttMs >= 100 ? TACTICAL_COLORS.amber : '#36D97C',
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

      {/* Main Official 2027 Top Scoreboard (1920x1080 canonical coordinates scaled via hudScale) */}
      {!collapsed && (
        <div
          className="relative z-20 flex w-max shrink-0 flex-col items-center gap-[3px]"
          style={{
            transform: `scale(${hudScale})`,
            transformOrigin: 'top center',
          }}
          data-official-scoreboard
        >
          {/* Row A: OutpostRing | OutpostBar | BaseBar(236) | Emblem(54) | ScoreboardPlate(280) | Emblem(54) | BaseBar(236) | OutpostBar | OutpostRing */}
          <div className="flex items-start justify-center">
            {is7v7 && (
              <div className="mt-1 flex items-center">
                <OfficialOutpostRing
                  rebuildCount={redOutpostRebuilds}
                  factionColor="#E63946"
                  temporaryColor={
                    redOutpostTemp === 'red' ? '#FF4053' : redOutpostTemp === 'blue' ? '#18A6E8' : null
                  }
                  hp={snapshot.redOutpostHp}
                />
                <div className="ml-[2px] mr-[6px] flex w-[106px] flex-col gap-[2px]">
                  <div className="mr-[5px] flex items-center justify-end gap-1">
                    <span className="text-[12.5px] font-semibold leading-none text-[#D4DCE6]">
                      前哨站
                    </span>
                    <span
                      className="rounded-[2px] px-1.5 py-[1px] font-mono text-[11px] font-black leading-none"
                      style={{
                        background:
                          redOutpostTemp === 'blue'
                            ? '#18A6E8'
                            : redOutpostTemp === 'red'
                              ? '#FF4053'
                              : 'rgba(126,34,40,0.80)',
                        color: redOutpostTemp ? '#FFFFFF' : '#F6D5D8',
                      }}
                    >
                      {redOutpostTemp ? '临控' : 'A'}
                    </span>
                  </div>
                  <div
                    className={`pointer-events-auto ${canManageRoom ? 'cursor-pointer' : ''}`}
                    onContextMenu={(e) => {
                      if (!canManageRoom) return;
                      e.preventDefault();
                      openValueEditorAt('red-outpost-hp', e.currentTarget.getBoundingClientRect());
                    }}
                    title={canManageRoom ? '右键编辑红方前哨站血量' : undefined}
                  >
                    <SlantedGlossBar
                      ratio={snapshot.redOutpostHp / 1000}
                      barColor={redOutpostTerritory?.fullOwner === 'blue' ? '#18A6E8' : '#D93B43'}
                      trackColor="rgba(26, 31, 40, 0.60)"
                      fillFromRight
                      slantOffset={-7}
                      height={21}
                    >
                      <span className="w-full text-center font-mono text-[14px] font-bold text-white drop-shadow">
                        {snapshot.redOutpostHp}
                      </span>
                    </SlantedGlossBar>
                  </div>
                </div>
              </div>
            )}

            {/* Red Base HP / 3V3 Control / 1V1 HP (236px) */}
            <div
              className={`pointer-events-auto relative mr-[4px] mt-[18px] w-[236px] ${canManageRoom ? 'cursor-pointer' : ''}`}
              onContextMenu={(e) => {
                if (!canManageRoom) return;
                e.preventDefault();
                openValueEditorAt('red-base-hp', e.currentTarget.getBoundingClientRect());
              }}
              title={canManageRoom ? '右键编辑红方数值' : undefined}
            >
              <SlantedGlossBar
                ratio={redMetric.value / redMetric.max}
                barColor="#E23A42"
                trackColor="rgba(25, 30, 38, 0.71)"
                fillFromRight
                slantOffset={-11}
                height={30}
              >
                <span className="pl-[18px] font-mono text-[17px] font-black text-white drop-shadow">
                  {redMetric.text}
                </span>
              </SlantedGlossBar>
              {(is7v7 || isFreeRoam) && (snapshot.redOutpostHp > 0 || isFreeRoam) && !redOutpostTemp && (
                <span
                  className="pointer-events-none absolute -top-[9px] right-[6px] rounded-[2px] px-1.5 py-[1px] text-[9.5px] font-bold text-white"
                  style={{ background: 'rgba(232, 179, 75, 0.85)' }}
                >
                  无敌
                </span>
              )}
            </div>

            {/* Red Emblem (54px column, 50x50 circle) */}
            <div className="mt-[8px] flex h-[50px] w-[54px] shrink-0 items-center justify-center">
              <div
                className="flex h-[50px] w-[50px] items-center justify-center rounded-full border-2 border-[#FF8D94] shadow-md"
                style={{
                  background:
                    'radial-gradient(circle at 38% 35%, #F44952 0%, #C9222C 72%, #7E131B 100%)',
                }}
              >
                {!redEmblemErr ? (
                  <img
                    src="./assets/images/brand/emblem.png"
                    alt="Red Emblem"
                    onError={() => setRedEmblemErr(true)}
                    className="h-[28px] w-[28px] object-contain"
                  />
                ) : (
                  <span className="font-mono text-[23px] font-black text-white">R</span>
                )}
              </div>
            </div>

            {/* Brushed-Metal 3-Compartment Scoreboard Plate (280x68) */}
            <OfficialScoreboardPlateSvg
              redScore={snapshot.redScore}
              blueScore={snapshot.blueScore}
              clockText={clockText}
              roundText={`Round ${Math.max(1, snapshot.currentRound)}/${Math.max(1, snapshot.totalRounds)}`}
              phaseSubText={stageMeta.labelZh}
              phaseSubColor={stageMeta.color}
              isUrgent={urgent}
              canEdit={canManageRoom}
              onRightClickRegion={(region, rect) => openValueEditorAt(region, rect)}
            />

            {/* Blue Emblem (54px column, 50x50 circle) */}
            <div className="mt-[8px] flex h-[50px] w-[54px] shrink-0 items-center justify-center">
              <div
                className="flex h-[50px] w-[50px] items-center justify-center rounded-full border-2 border-[#7BE0FF] shadow-md"
                style={{
                  background:
                    'radial-gradient(circle at 38% 35%, #38C4F5 0%, #0D84C4 72%, #0A4B78 100%)',
                }}
              >
                {!blueEmblemErr ? (
                  <img
                    src="./assets/images/brand/emblem.png"
                    alt="Blue Emblem"
                    onError={() => setBlueEmblemErr(true)}
                    className="h-[28px] w-[28px] object-contain"
                  />
                ) : (
                  <span className="font-mono text-[23px] font-black text-white">R</span>
                )}
              </div>
            </div>

            {/* Blue Base HP / 3V3 Control / 1V1 HP (236px) */}
            <div
              className={`pointer-events-auto relative ml-[4px] mt-[18px] w-[236px] ${canManageRoom ? 'cursor-pointer' : ''}`}
              onContextMenu={(e) => {
                if (!canManageRoom) return;
                e.preventDefault();
                openValueEditorAt('blue-base-hp', e.currentTarget.getBoundingClientRect());
              }}
              title={canManageRoom ? '右键编辑蓝方数值' : undefined}
            >
              <SlantedGlossBar
                ratio={blueMetric.value / blueMetric.max}
                barColor="#18A6E8"
                trackColor="rgba(25, 30, 38, 0.71)"
                fillFromRight={false}
                slantOffset={11}
                height={30}
              >
                <span className="w-full pr-[18px] text-right font-mono text-[17px] font-black text-white drop-shadow">
                  {blueMetric.text}
                </span>
              </SlantedGlossBar>
              {(is7v7 || isFreeRoam) && (snapshot.blueOutpostHp > 0 || isFreeRoam) && !blueOutpostTemp && (
                <span
                  className="pointer-events-none absolute -top-[9px] left-[6px] rounded-[2px] px-1.5 py-[1px] text-[9.5px] font-bold text-white"
                  style={{ background: 'rgba(121, 217, 239, 0.85)' }}
                >
                  无敌
                </span>
              )}
            </div>

            {is7v7 && (
              <div className="mt-1 flex items-center">
                <div className="ml-[6px] mr-[2px] flex w-[106px] flex-col gap-[2px]">
                  <div className="ml-[5px] flex items-center justify-start gap-1">
                    <span
                      className="rounded-[2px] px-1.5 py-[1px] font-mono text-[11px] font-black leading-none"
                      style={{
                        background:
                          blueOutpostTemp === 'red'
                            ? '#FF4053'
                            : blueOutpostTemp === 'blue'
                              ? '#18A6E8'
                              : 'rgba(21,88,128,0.80)',
                        color: blueOutpostTemp ? '#FFFFFF' : '#D4F0FF',
                      }}
                    >
                      {blueOutpostTemp ? '临控' : 'A'}
                    </span>
                    <span className="text-[12.5px] font-semibold leading-none text-[#D4DCE6]">
                      前哨站
                    </span>
                  </div>
                  <div
                    className={`pointer-events-auto ${canManageRoom ? 'cursor-pointer' : ''}`}
                    onContextMenu={(e) => {
                      if (!canManageRoom) return;
                      e.preventDefault();
                      openValueEditorAt('blue-outpost-hp', e.currentTarget.getBoundingClientRect());
                    }}
                    title={canManageRoom ? '右键编辑蓝方前哨站血量' : undefined}
                  >
                    <SlantedGlossBar
                      ratio={snapshot.blueOutpostHp / 1000}
                      barColor={blueOutpostTerritory?.fullOwner === 'red' ? '#D93B43' : '#18A6E8'}
                      trackColor="rgba(26, 31, 40, 0.60)"
                      fillFromRight={false}
                      slantOffset={7}
                      height={21}
                    >
                      <span className="w-full text-center font-mono text-[14px] font-bold text-white drop-shadow">
                        {snapshot.blueOutpostHp}
                      </span>
                    </SlantedGlossBar>
                  </div>
                </div>
                <OfficialOutpostRing
                  rebuildCount={blueOutpostRebuilds}
                  factionColor="#18A6E8"
                  temporaryColor={
                    blueOutpostTemp === 'red' ? '#FF4053' : blueOutpostTemp === 'blue' ? '#18A6E8' : null
                  }
                  hp={snapshot.blueOutpostHp}
                />
              </div>
            )}
          </div>

          {/* Row B: Red Roster (548px) | Center Control + EconomyFortressBar + 3V3 ControlZones | Blue Roster (548px) */}
          <div className="grid grid-cols-[548px_auto_548px] items-start">
            {/* Red Roster Strip */}
            <div className="mr-[8px] flex items-start justify-end gap-[4px]">
              {redRoster.map((meta) => {
                const unit = snapshot.robots.find((r) => r.robotId === meta.robotId);
                return (
                  <OfficialRobotRosterCardItem
                    key={meta.robotId}
                    meta={meta}
                    unit={unit}
                    member={membersByRobotId?.get(meta.robotId)}
                    mirrorRight={false}
                    isSelected={attachedRobotId === meta.robotId}
                    canSeeTeamInfo={canSeeRed}
                    matchStage={snapshot.stage}
                    hasRosterMembership={hasRosterMembership}
                    onClick={() => {
                      closeAllFloating();
                      onAttachRobot?.(meta.robotId);
                    }}
                    onHoverStart={(rect) => {
                      if (ctxMenu || valEditor || roundEditor) return;
                      setHoverInfo({ meta, pos: computeAnchoredPos(rect, 224) });
                    }}
                    onHoverEnd={() =>
                      setHoverInfo((prev) => (prev?.meta.robotId === meta.robotId ? null : prev))
                    }
                    onRightClick={
                      canManageRoom
                        ? (rect) => {
                            closeAllFloating();
                            setCtxMenu({ meta, pos: computeAnchoredPos(rect, 244) });
                          }
                        : undefined
                    }
                  />
                );
              })}
            </div>

            {/* Center Economy + Control Pills + 3V3 ControlZoneStrip */}
            <div className="flex shrink-0 flex-col items-center gap-1 pt-1">
              <div className="flex shrink-0 flex-nowrap items-center justify-center gap-[6px]">
                {is7v7 && (
                  <div
                    className={`pointer-events-auto flex shrink-0 items-center gap-[5px] whitespace-nowrap rounded-[3px] border border-[#E64A4A]/60 bg-[#34141A]/80 px-[8px] py-[3px] ${canManageRoom ? 'cursor-pointer' : ''}`}
                    onContextMenu={(e) => {
                      if (!canManageRoom) return;
                      e.preventDefault();
                      openValueEditorAt('red-control', e.currentTarget.getBoundingClientRect());
                    }}
                  >
                    <span className="shrink-0 whitespace-nowrap text-[11.5px] font-semibold text-[#F0B8BE]">控制</span>
                    <span className="shrink-0 whitespace-nowrap font-mono text-[13.5px] font-bold text-white">
                      {snapshot.redControl}
                    </span>
                  </div>
                )}

                <OfficialEconomyFortressBarSvg
                  redGold={snapshot.redGold}
                  blueGold={snapshot.blueGold}
                  showRed={canSeeRed}
                  showBlue={canSeeBlue}
                  isBlueViewer={viewerTeam === 'blue'}
                  redFortressState={resolveFortressState(snapshot, 'red')}
                  blueFortressState={resolveFortressState(snapshot, 'blue')}
                  canEdit={canManageRoom}
                  onRightClickHalf={(side, rect) => openValueEditorAt(side, rect)}
                />

                {is7v7 && (
                  <div
                    className={`pointer-events-auto flex shrink-0 items-center gap-[5px] whitespace-nowrap rounded-[3px] border border-[#38B6FF]/60 bg-[#102B40]/80 px-[8px] py-[3px] ${canManageRoom ? 'cursor-pointer' : ''}`}
                    onContextMenu={(e) => {
                      if (!canManageRoom) return;
                      e.preventDefault();
                      openValueEditorAt('blue-control', e.currentTarget.getBoundingClientRect());
                    }}
                  >
                    <span className="shrink-0 whitespace-nowrap font-mono text-[13.5px] font-bold text-white">
                      {snapshot.blueControl}
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-[11.5px] font-semibold text-[#B6E4FF]">控制</span>
                  </div>
                )}
              </div>

              {is3v3 && (
                <ControlZoneStrip
                  zones={resolved3v3Zones}
                  width={522}
                  countdownSeconds={
                    snapshot.stage === MatchStage.InProgress
                      ? Math.min(200, snapshot.phaseRemainingSeconds)
                      : undefined
                  }
                />
              )}
            </div>

            {/* Blue Roster Strip */}
            <div className="ml-[8px] flex items-start justify-start gap-[4px]">
              {blueRoster.map((meta) => {
                const unit = snapshot.robots.find((r) => r.robotId === meta.robotId);
                return (
                  <OfficialRobotRosterCardItem
                    key={meta.robotId}
                    meta={meta}
                    unit={unit}
                    member={membersByRobotId?.get(meta.robotId)}
                    mirrorRight
                    isSelected={attachedRobotId === meta.robotId}
                    canSeeTeamInfo={canSeeBlue}
                    matchStage={snapshot.stage}
                    hasRosterMembership={hasRosterMembership}
                    onClick={() => {
                      closeAllFloating();
                      onAttachRobot?.(meta.robotId);
                    }}
                    onHoverStart={(rect) => {
                      if (ctxMenu || valEditor || roundEditor) return;
                      setHoverInfo({ meta, pos: computeAnchoredPos(rect, 224) });
                    }}
                    onHoverEnd={() =>
                      setHoverInfo((prev) => (prev?.meta.robotId === meta.robotId ? null : prev))
                    }
                    onRightClick={
                      canManageRoom
                        ? (rect) => {
                            closeAllFloating();
                            setCtxMenu({ meta, pos: computeAnchoredPos(rect, 244) });
                          }
                        : undefined
                    }
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Anchored 2-Line Robot Hover Detail Popup (1:1 HudPopups.axaml RobotHoverPopup) */}
      {hoverInfo && !ctxMenu && !valEditor && !roundEditor && (
        <div
          className="pointer-events-none fixed z-50 w-[224px] rounded-[4px] border px-2.5 py-2 shadow-xl"
          style={{
            left: hoverInfo.pos.left,
            top: hoverInfo.pos.top,
            background: 'rgba(12, 18, 29, 0.96)',
            borderColor: 'rgba(122, 160, 196, 0.45)',
          }}
          data-robot-hover-popup
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[11.5px] font-bold text-[#F2F7FC]">
              {hoverInfo.meta.fullLabel}
              {hoverInfo.meta.supportsLevel && hoveredUnit ? ` · Lv.${hoveredUnit.level}` : ''}
            </span>
            {hoveredUnit && (
              <span className="shrink-0 font-mono text-[10.8px] text-[#A2B7CE]">
                {hoveredUnit.hp}/{hoveredUnit.maxHp}
                {hoveredUnit.ammoRemaining !== undefined ? ` · ${hoveredUnit.ammoRemaining}发` : ''}
              </span>
            )}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-[11px]">
            <span
              className="truncate"
              style={{
                color:
                  hoveredMember?.isOnline
                    ? '#7CE6FC'
                    : hoveredUnit
                      ? '#F4A261'
                      : '#8B9AAC',
              }}
            >
              {hoveredMember?.isOnline
                ? `${hoveredMember.displayName}${hoveredMember.isHost ? ' ★房主' : hoveredMember.isAdmin ? ' ◆管理' : ''}`
                : hoveredUnit
                  ? hoveredUnit.isOnline
                    ? '在线战车'
                    : '离线'
                  : '未参战'}
              {hoveredUnit && hoveredUnit.yellowCards > 0 ? ` · 黄牌 ${hoveredUnit.yellowCards}/3` : ''}
              {hoveredUnit?.isRedCardEjected ? ' · 罚下' : ''}
            </span>
            {hoveredMember?.isOnline && hoveredMember.rttMs !== undefined && (
              <span
                className="shrink-0 font-mono text-[10.8px] font-semibold"
                style={{ color: hoveredMember.rttMs >= 100 ? '#F4A261' : '#36D97C' }}
              >
                {formatRttMs(hoveredMember.rttMs)}
              </span>
            )}
          </div>
          {hoveredUnit && (
            <div className="mt-1 flex items-center justify-between border-t border-slate-700/60 pt-1 font-mono text-[10px] text-slate-400">
              <span>功率 {Math.round(hoveredUnit.chassisPowerWatts)}/{Math.round(hoveredUnit.chassisPowerLimitWatts)}W</span>
              <span>热量 {Math.round(hoveredUnit.currentHeat)}/{hoveredUnit.heatLimit}</span>
              <span>增益 {hoveredUnit.buffs.length}</span>
            </div>
          )}
        </div>
      )}

      {/* Anchored Right-Click Robot Context Menu (1:1 HudPopups.axaml RobotContextMenuPopup) */}
      {ctxMenu && (
        <div
          className="pointer-events-auto fixed z-50 w-[244px] rounded-[4px] border p-2.5 shadow-2xl"
          style={{
            left: ctxMenu.pos.left,
            top: ctxMenu.pos.top,
            background: 'rgba(11, 17, 28, 0.97)',
            borderColor: 'rgba(0, 180, 216, 0.58)',
          }}
          data-robot-context-menu
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[12px] font-bold text-[#F4F8FC]">{ctxMenu.meta.fullLabel}</div>
              <div className="text-[10.5px] text-[#8FA8C6]">
                {ctxMember
                  ? `玩家：${ctxMember.displayName}${ctxMember.isHost ? ' ★房主' : ctxMember.isAdmin ? ' ◆管理' : ''}`
                  : ctxUnit
                    ? ctxUnit.isOnline
                      ? '状态：在线'
                      : '离线（保留场上车体）'
                    : '玩家：未上场'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCtxMenu(null)}
              className="rounded p-0.5 text-[#95ABC6] hover:bg-slate-800 hover:text-white"
              aria-label="关闭菜单"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Penalty / Revive 3-Button Row */}
          <div className="mt-2 grid grid-cols-3 gap-1.5">
            <button
              type="button"
              disabled={ctxUnit?.isRedCardEjected}
              onClick={() => onRefereeAction?.('yellow-card', ctxMenu.meta.robotId)}
              className="rounded-[3px] border border-[#8F6A2E] bg-[#5C431C] py-1 text-[10.8px] font-bold text-[#E8C37D] hover:brightness-110 disabled:opacity-40"
            >
              {ctxUnit && ctxUnit.yellowCards > 0 ? `黄牌 (${ctxUnit.yellowCards}/3)` : '黄牌 5s'}
            </button>
            <button
              type="button"
              disabled={ctxUnit?.isRedCardEjected}
              onClick={() => onRefereeAction?.('red-card', ctxMenu.meta.robotId)}
              className="rounded-[3px] bg-[#E03B34] py-1 text-[10.8px] font-bold text-white hover:brightness-110 disabled:opacity-40"
            >
              红牌罚下
            </button>
            <button
              type="button"
              onClick={() => onRefereeAction?.('revive', ctxMenu.meta.robotId)}
              className="rounded-[3px] bg-[#F2F5F8] py-1 text-[10.8px] font-bold text-[#151922] hover:brightness-95"
            >
              复活
            </button>
          </div>

          {/* Quick HP Actions */}
          <div className="mt-1.5 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => onRefereeAction?.('damage', ctxMenu.meta.robotId, 50)}
              className="rounded-[3px] border border-rose-500/45 bg-rose-950/60 py-1 text-[10.5px] font-semibold text-rose-200 hover:bg-rose-900/60"
            >
              扣血 -50
            </button>
            <button
              type="button"
              onClick={() => onRefereeAction?.('full-hp', ctxMenu.meta.robotId, ctxUnit?.maxHp ?? 200)}
              className="rounded-[3px] border border-emerald-500/45 bg-emerald-950/60 py-1 text-[10.5px] font-semibold text-emerald-200 hover:bg-emerald-900/60"
            >
              满血
            </button>
          </div>

          {/* Level 1-10 Quick Controls */}
          {ctxMenu.meta.supportsLevel && (
            <div className="mt-2 space-y-1.5 border-t border-[#253852] pt-2">
              <div className="flex items-center justify-between">
                <span className="text-[10.5px] text-[#9FB6CF]">修改等级 (1–10)</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      onRefereeAction?.(
                        'set-level',
                        ctxMenu.meta.robotId,
                        Math.max(1, (ctxUnit?.level ?? 1) - 1),
                      )
                    }
                    className="flex h-6 w-6 items-center justify-center rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
                  >
                    −
                  </button>
                  <span className="font-mono text-[11px] font-bold text-[#F4C461]">
                    Lv.{ctxUnit?.level ?? 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      onRefereeAction?.(
                        'set-level',
                        ctxMenu.meta.robotId,
                        Math.min(10, (ctxUnit?.level ?? 1) + 1),
                      )
                    }
                    className="flex h-6 w-6 items-center justify-center rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
                  >
                    +
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-5 gap-1">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    onClick={() => onRefereeAction?.('set-level', ctxMenu.meta.robotId, lv)}
                    className="rounded-[2px] border border-[#364D6B] bg-[#1D2A3C] py-0.5 font-mono text-[10px] font-bold text-[#DCE8F5] hover:border-amber-300/70 hover:text-amber-200"
                  >
                    {lv}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Member Management Actions */}
          {(ctxMember || onMemberAction) && (
            <div className="mt-2 space-y-1.5 border-t border-[#253852] pt-2">
              <button
                type="button"
                onClick={() => {
                  onMemberAction?.('toggle-admin', ctxMenu.meta.robotId);
                  setCtxMenu(null);
                }}
                className="w-full rounded-[3px] border border-[#8F6A2E] bg-[#3B2E1A] py-1 text-[10.8px] font-semibold text-[#E8C37D] hover:brightness-110"
              >
                {ctxMember?.isAdmin ? '撤销管理员' : '设为管理员'}
              </button>
              <button
                type="button"
                onClick={() => {
                  onMemberAction?.('kick', ctxMenu.meta.robotId);
                  setCtxMenu(null);
                }}
                className="w-full rounded-[3px] border border-[#D9424A] border-l-[3px] bg-[#2B313B] py-1 text-[10.8px] font-semibold text-[#F2F5F8] hover:brightness-110"
              >
                踢出战车
              </button>
            </div>
          )}
        </div>
      )}

      {/* Anchored Value Editor Popup (1:1 HudPopups.axaml ValueEditorPopup) */}
      {valEditor && (() => {
        const bounds = computeScoreboardEditBounds(valEditor.target, snapshot);
        return (
          <div
            className="pointer-events-auto fixed z-50 w-[236px] rounded-[4px] border p-2.5 shadow-2xl"
            style={{
              left: valEditor.pos.left,
              top: valEditor.pos.top,
              background: 'rgba(11, 17, 28, 0.97)',
              borderColor: 'rgba(244, 162, 97, 0.58)',
            }}
            data-value-editor-popup
          >
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-bold text-[#F4C461]">{bounds.title}</span>
              <button
                type="button"
                onClick={() => setValEditor(null)}
                className="rounded p-0.5 text-[#95ABC6] hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const cur = Number.parseInt(valEditor.draft, 10) || bounds.current;
                  commitValueEditor(false, cur - bounds.step);
                }}
                className="rounded-[3px] border border-[#E63946]/50 bg-[#E63946]/15 px-2 py-1 text-[10.5px] font-bold text-[#FF9BA4]"
              >
                -{bounds.step}
              </button>
              <input
                type="text"
                value={valEditor.draft}
                onChange={(e) => setValEditor({ ...valEditor, draft: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitValueEditor(true);
                  if (e.key === 'Escape') setValEditor(null);
                }}
                className="h-[28px] min-w-0 flex-1 rounded-[3px] border border-slate-600 bg-slate-950 px-2 text-center font-mono text-[11.5px] text-white outline-none focus:border-amber-400"
              />
              <button
                type="button"
                onClick={() => {
                  const cur = Number.parseInt(valEditor.draft, 10) || bounds.current;
                  commitValueEditor(false, cur + bounds.step);
                }}
                className="rounded-[3px] border border-[#36D97C]/50 bg-[#36D97C]/15 px-2 py-1 text-[10.5px] font-bold text-[#7CF0B0]"
              >
                +{bounds.step}
              </button>
            </div>
            <div className="mt-2 flex items-center justify-between">
              <span className="text-[9.8px] text-[#8FA8C6]">
                范围 {bounds.min} – {bounds.max} · 回车确认
              </span>
              <button
                type="button"
                onClick={() => commitValueEditor(true)}
                className="rounded-[3px] bg-[#F4A261] px-3 py-1 text-[10.5px] font-bold text-[#081018]"
              >
                确定
              </button>
            </div>
          </div>
        );
      })()}

      {/* Anchored Round Editor Popup (1:1 HudPopups.axaml RoundEditorPopup) */}
      {roundEditor && (
        <div
          className="pointer-events-auto fixed z-50 w-[252px] rounded-[4px] border p-2.5 shadow-2xl"
          style={{
            left: roundEditor.pos.left,
            top: roundEditor.pos.top,
            background: 'rgba(11, 17, 28, 0.97)',
            borderColor: 'rgba(56, 200, 232, 0.58)',
          }}
          data-round-editor-popup
        >
          <div className="flex items-center justify-between">
            <span className="text-[11.8px] font-bold text-[#7CE6FC]">编辑比赛局数</span>
            <button
              type="button"
              onClick={() => setRoundEditor(null)}
              className="rounded p-0.5 text-[#95ABC6] hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-2 space-y-2">
            <div className="grid grid-cols-[64px_24px_1fr_24px] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">当前局数</span>
              <button
                type="button"
                onClick={() =>
                  setRoundEditor((p) =>
                    p
                      ? { ...p, curDraft: String(Math.max(1, (Number.parseInt(p.curDraft, 10) || 1) - 1)) }
                      : null,
                  )
                }
                className="h-6 w-6 rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                −
              </button>
              <input
                type="text"
                value={roundEditor.curDraft}
                onChange={(e) => setRoundEditor({ ...roundEditor, curDraft: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && commitRoundEditor()}
                className="h-6 min-w-0 rounded-[3px] border border-slate-600 bg-slate-950 text-center font-mono text-[11.5px] text-white outline-none"
              />
              <button
                type="button"
                onClick={() =>
                  setRoundEditor((p) =>
                    p
                      ? { ...p, curDraft: String(Math.min(99, (Number.parseInt(p.curDraft, 10) || 1) + 1)) }
                      : null,
                  )
                }
                className="h-6 w-6 rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                +
              </button>
            </div>
            <div className="grid grid-cols-[64px_24px_1fr_24px] items-center gap-1.5">
              <span className="text-[11px] text-[#B4C6DA]">总局数</span>
              <button
                type="button"
                onClick={() =>
                  setRoundEditor((p) =>
                    p
                      ? { ...p, totDraft: String(Math.max(1, (Number.parseInt(p.totDraft, 10) || 3) - 1)) }
                      : null,
                  )
                }
                className="h-6 w-6 rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                −
              </button>
              <input
                type="text"
                value={roundEditor.totDraft}
                onChange={(e) => setRoundEditor({ ...roundEditor, totDraft: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && commitRoundEditor()}
                className="h-6 min-w-0 rounded-[3px] border border-slate-600 bg-slate-950 text-center font-mono text-[11.5px] text-white outline-none"
              />
              <button
                type="button"
                onClick={() =>
                  setRoundEditor((p) =>
                    p
                      ? { ...p, totDraft: String(Math.min(99, (Number.parseInt(p.totDraft, 10) || 3) + 1)) }
                      : null,
                  )
                }
                className="h-6 w-6 rounded-[3px] border border-[#3B5270] bg-[#223146] text-xs font-bold text-[#E4EEF8]"
              >
                +
              </button>
            </div>
            <button
              type="button"
              onClick={commitRoundEditor}
              className="w-full rounded-[3px] bg-[#34C0EC] py-1 text-[11px] font-bold text-[#081018]"
            >
              确定
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
