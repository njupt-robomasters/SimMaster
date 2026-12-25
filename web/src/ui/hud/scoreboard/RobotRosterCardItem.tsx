import React, { useState } from 'react';
import type { MatchRobotSnapshot } from '@/contracts';
import { MatchStage } from '@/contracts';
import type { ArenaHudMemberInfo } from '../hudTypes';
import type { RosterSlotMeta } from '../hudUtils';

export interface OfficialRobotRosterCardItemProps {
  meta: RosterSlotMeta;
  unit?: MatchRobotSnapshot;
  member?: ArenaHudMemberInfo;
  mirrorRight: boolean;
  isSelected: boolean;
  isLocalPlayer?: boolean;
  canSeeTeamInfo: boolean;
  matchStage: MatchStage;
  hasRosterMembership: boolean;
  onClick?: () => void;
  onHoverStart: (rect: DOMRect) => void;
  onHoverEnd: () => void;
  onRightClick?: (rect: DOMRect) => void;
}

/** Single red/blue robot roster card (`104×72` or `104×84` with ammo readout). */
export function OfficialRobotRosterCardItem({
  meta,
  unit,
  member,
  mirrorRight,
  isSelected,
  isLocalPlayer = false,
  canSeeTeamInfo,
  matchStage,
  hasRosterMembership,
  onClick,
  onHoverStart,
  onHoverEnd,
  onRightClick,
}: OfficialRobotRosterCardItemProps) {
  const [hovered, setHovered] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  const showSpectatorSelection = isSelected && !isLocalPlayer;

  const isStandbyPlaceholder = Boolean(
    unit &&
      !member &&
      !isSelected &&
      !isLocalPlayer &&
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

  const factionHex = meta.team === 'red' ? '#EE3026' : '#18A6E8';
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

  const statusBadge = resolveStatusBadge(notJoined, offlineMidMatch, dead, unit);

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

  const cardOpacity =
    showSpectatorSelection || isLocalPlayer ? 1 : notJoined ? (hovered ? 0.84 : 0.48) : hovered ? 1 : 0.88;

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
      style={{ width: 104, height: showAmmo ? 84 : 72, opacity: cardOpacity }}
      data-roster-card={meta.robotId}
      data-spectator-selected={showSpectatorSelection ? 'true' : undefined}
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
            {renderBodyGradientStops(notJoined, offlineMidMatch, dead)}
          </linearGradient>
        </defs>

        {/* Outer cyan selection ring strictly for Spectator target; subtle hover ring otherwise */}
        {showSpectatorSelection ? (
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

        {/* Slanted parallelogram body */}
        <polygon
          points={slantPoly(bodyX0, bodyX1, topReserve, bodyBot)}
          fill={`url(#${gradId})`}
          stroke={borderCol}
          strokeWidth="1"
        />

        {/* Robot silhouette icon */}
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

        {/* Diagonal red slash when dead or ejected */}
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

        {/* Dark nameplate strip */}
        <polygon
          points={slantPoly(bodyX0 + 0.6, bodyX1 + 0.6, plateY0, bodyBot)}
          fill={notJoined ? 'rgba(11,14,20,0.80)' : 'rgba(16,21,30,0.90)'}
        />

        {/* Bottom slanted HP bar */}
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

        {/* Large italic unit number on outer corner */}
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

        {/* Centered role or status label */}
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

        {/* Optional ammo counter pill below HP bar */}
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

        {/* Top mini badge: standby status or level */}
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

function resolveStatusBadge(
  notJoined: boolean,
  offlineMidMatch: boolean,
  dead: boolean,
  unit?: MatchRobotSnapshot,
): string {
  if (notJoined) return '';
  if (unit?.isRedCardEjected) return '罚下';
  if (dead) {
    return unit && unit.respawnRemainingSeconds > 0.1
      ? `复活 ${Math.ceil(unit.respawnRemainingSeconds)}s`
      : '阵亡';
  }
  if (offlineMidMatch) return '离线';
  if (unit && unit.yellowCards > 0) return `黄 ${unit.yellowCards}/3`;
  return '';
}

function renderBodyGradientStops(notJoined: boolean, offlineMidMatch: boolean, dead: boolean) {
  if (notJoined) {
    return (
      <>
        <stop offset="0%" stopColor="#171B21" stopOpacity="0.66" />
        <stop offset="100%" stopColor="#0E1116" stopOpacity="0.80" />
      </>
    );
  }
  if (offlineMidMatch) {
    return (
      <>
        <stop offset="0%" stopColor="#222832" stopOpacity="0.77" />
        <stop offset="100%" stopColor="#12161E" stopOpacity="0.87" />
      </>
    );
  }
  if (dead) {
    return (
      <>
        <stop offset="0%" stopColor="#1C2028" stopOpacity="0.75" />
        <stop offset="100%" stopColor="#101319" stopOpacity="0.86" />
      </>
    );
  }
  return (
    <>
      <stop offset="0%" stopColor="#28323F" stopOpacity="0.85" />
      <stop offset="100%" stopColor="#141922" stopOpacity="0.93" />
    </>
  );
}
