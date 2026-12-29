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

function areRosterCardPropsEqual(
  prev: OfficialRobotRosterCardItemProps,
  next: OfficialRobotRosterCardItemProps,
): boolean {
  if (
    prev.mirrorRight !== next.mirrorRight ||
    prev.isSelected !== next.isSelected ||
    Boolean(prev.isLocalPlayer) !== Boolean(next.isLocalPlayer) ||
    prev.canSeeTeamInfo !== next.canSeeTeamInfo ||
    prev.matchStage !== next.matchStage ||
    prev.hasRosterMembership !== next.hasRosterMembership ||
    Boolean(prev.onClick) !== Boolean(next.onClick) ||
    Boolean(prev.onRightClick) !== Boolean(next.onRightClick)
  ) {
    return false;
  }
  if (
    prev.meta !== next.meta &&
    (prev.meta.robotId !== next.meta.robotId ||
      prev.meta.slotNumber !== next.meta.slotNumber ||
      prev.meta.team !== next.meta.team ||
      prev.meta.roleLabel !== next.meta.roleLabel ||
      prev.meta.fullLabel !== next.meta.fullLabel ||
      prev.meta.iconUrl !== next.meta.iconUrl ||
      prev.meta.supportsLevel !== next.meta.supportsLevel)
  ) {
    return false;
  }
  if (
    Boolean(prev.member) !== Boolean(next.member) ||
    prev.member?.isOnline !== next.member?.isOnline
  ) {
    return false;
  }
  return sameRosterDisplay(prev.unit, next.unit);
}

/** Shared by the row and individual card so hover details can still follow the live match. */
export function sameRosterDisplay(pu?: MatchRobotSnapshot, nu?: MatchRobotSnapshot): boolean {
  if (pu === nu) return true;
  if (!pu || !nu) return false;
  const prevShooterOff =
    (pu as MatchRobotSnapshot & { shooterPowered?: boolean }).shooterPowered === false;
  const nextShooterOff =
    (nu as MatchRobotSnapshot & { shooterPowered?: boolean }).shooterPowered === false;
  const prevRespawnSec =
    pu.respawnRemainingSeconds > 0.1 ? Math.ceil(pu.respawnRemainingSeconds) : 0;
  const nextRespawnSec =
    nu.respawnRemainingSeconds > 0.1 ? Math.ceil(nu.respawnRemainingSeconds) : 0;
  return (
    pu.robotId === nu.robotId &&
    pu.hp === nu.hp &&
    pu.maxHp === nu.maxHp &&
    pu.level === nu.level &&
    Boolean(pu.hasCustomPerformanceOverride) === Boolean(nu.hasCustomPerformanceOverride) &&
    pu.ammoRemaining === nu.ammoRemaining &&
    pu.isOnline === nu.isOnline &&
    pu.hasParticipated === nu.hasParticipated &&
    pu.isAlive === nu.isAlive &&
    pu.isDisabled === nu.isDisabled &&
    pu.isHeatLocked === nu.isHeatLocked &&
    pu.isRedCardEjected === nu.isRedCardEjected &&
    pu.yellowCards === nu.yellowCards &&
    prevShooterOff === nextShooterOff &&
    (pu.invulnerableSeconds > 0) === (nu.invulnerableSeconds > 0) &&
    (pu.fireLockRemainingSeconds > 0.05) === (nu.fireLockRemainingSeconds > 0.05) &&
    prevRespawnSec === nextRespawnSec &&
    (pu.damageDealt > 0) === (nu.damageDealt > 0) &&
    (pu.kills > 0) === (nu.kills > 0) &&
    (pu.experience > 0) === (nu.experience > 0) &&
    (pu.buffs.length > 0) === (nu.buffs.length > 0) &&
    (pu.chassisPowerWatts < 0.5) === (nu.chassisPowerWatts < 0.5)
  );
}

/** Single red/blue robot roster card (`104×72` or `104×91` with official slanted ammo bar). */
export const OfficialRobotRosterCardItem = React.memo(function OfficialRobotRosterCardItem({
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

  const explicitParticipated = unit?.hasParticipated;
  const effectiveUnitOnline = Boolean(unit && unit.isOnline && (!member || member.isOnline));
  const memberCountsAsJoined = Boolean(
    member &&
      (member.isOnline || (matchStage !== MatchStage.NotStarted && explicitParticipated !== false)),
  );
  const hasEverJoined = Boolean(
    isLocalPlayer ||
      memberCountsAsJoined ||
      (unit &&
        (effectiveUnitOnline ||
          (explicitParticipated !== false &&
            (explicitParticipated === true ||
              unit.damageDealt > 0 ||
              unit.kills > 0 ||
              unit.experience > 0 ||
              unit.yellowCards > 0 ||
              unit.isRedCardEjected ||
              unit.buffs.length > 0 ||
              unit.hp < unit.maxHp)))),
  );

  const isStandbyPlaceholder = Boolean(
    unit &&
      !member &&
      !isSelected &&
      !isLocalPlayer &&
      !hasRosterMembership &&
      matchStage === MatchStage.NotStarted &&
      effectiveUnitOnline &&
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

  const hasJoined = hasEverJoined && !isStandbyPlaceholder;
  const isOccupied = Boolean(hasJoined && (isLocalPlayer || (unit ? effectiveUnitOnline : member?.isOnline)));
  const isAlive = Boolean(hasJoined && unit && unit.isAlive && !unit.isRedCardEjected && unit.hp > 0);
  const notJoined = !isOccupied && !hasJoined;
  const offlineMidMatch = !isOccupied && hasJoined && isAlive;
  const dead = !notJoined && !isAlive;

  const factionHex = meta.team === 'red' ? '#EE3026' : '#18A6E8';
  const hpRatio =
    isOccupied && unit && unit.maxHp > 0 ? Math.max(0, Math.min(1, unit.hp / unit.maxHp)) : 0;

  const showHpBar = canSeeTeamInfo;
  const isEngineer = meta.slotNumber === 2;
  const isHero = meta.slotNumber === 1;
  const showAmmo = Boolean(
    showHpBar && hasJoined && unit && !notJoined && !offlineMidMatch && !isEngineer,
  );
  const ammoNum = showAmmo && unit ? (matchStage === MatchStage.Settlement ? 0 : unit.ammoRemaining) : 0;
  const ammoText = showAmmo ? String(ammoNum) : '';

  const unitWithShooterPower = unit as (MatchRobotSnapshot & { shooterPowered?: boolean }) | undefined;
  const shooterUnpowered = Boolean(
    unitWithShooterPower &&
      (unitWithShooterPower.shooterPowered === false ||
        unitWithShooterPower.isDisabled ||
        unitWithShooterPower.isHeatLocked ||
        unitWithShooterPower.fireLockRemainingSeconds > 0.05 ||
        dead),
  );
  const showNoFire = showAmmo && (shooterUnpowered || ammoNum <= 0);

  const statusBadge = resolveStatusBadge(notJoined, offlineMidMatch, dead, unit);

  const vbH = showAmmo ? 84 : 66;
  const svgH = showAmmo ? 91 : 72;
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

  const slantPoly = (x0: number, x1: number, y0: number, y1: number, s = slant) =>
    !mirrorRight
      ? `${x0},${y0} ${x1},${y0} ${x1 + s},${y1} ${x0 + s},${y1}`
      : `${x0 + s},${y0} ${x1 + s},${y0} ${x1},${y1} ${x0},${y1}`;

  const borderCol = notJoined
    ? '#3B4554'
    : offlineMidMatch
      ? 'rgba(138,120,88,0.52)'
      : dead
        ? '#586372'
        : 'rgba(138,160,184,0.48)';

  const numCol = notJoined
    ? '#8E9BAA'
    : offlineMidMatch
      ? '#B4C0CE'
      : dead
        ? '#FF5964'
        : '#ECF3FB';

  const lblText = statusBadge || meta.roleLabel;
  const lblCol = notJoined
    ? '#9AA7B6'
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
  const barTrack = slantPoly(bodyX0 + 1.8, bodyX1 + 1.8, barY0, barY1);
  const barW = (bodyX1 - bodyX0) * hpRatio;
  const bx0 = mirrorRight ? bodyX0 + 1.8 : bodyX1 + 1.8 - barW;
  const bx1 = bx0 + barW;

  const iconW = Math.max(46, bodyX1 - bodyX0 + 6);
  const iconH = 29;
  const iconX = (bodyX0 + bodyX1 + slant) * 0.5 - iconW * 0.5;

  // Official `red_bullet_bg` / `blue_bullet_bg` slanted ammo bar geometry aligned to card body slope
  const ammoY0 = 63.0;
  const ammoY1 = 80.5;
  const ammoMidY = (ammoY0 + ammoY1) * 0.5;
  const ammoSlant = 4.3;
  const ammoX0 = !mirrorRight ? 21.0 : 4.2;
  const ammoX1 = !mirrorRight ? 87.5 : 70.7;
  const ammoInnerLeft = ammoX0 + ammoSlant * 0.5;
  const ammoMidX = (ammoX0 + ammoX1 + ammoSlant) * 0.5;
  const ammoFillGradId = `rc-ammo-fill-${meta.robotId}`;
  const ammoStrokeGradId = `rc-ammo-stroke-${meta.robotId}`;
  const ammoBracketPath = !mirrorRight
    ? `M ${ammoMidX} ${ammoY0} L ${ammoX1} ${ammoY0} L ${ammoX1 + ammoSlant} ${ammoY1} L ${ammoMidX} ${ammoY1}`
    : `M ${ammoMidX} ${ammoY0} L ${ammoX0 + ammoSlant} ${ammoY0} L ${ammoX0} ${ammoY1} L ${ammoMidX} ${ammoY1}`;
  const ammoAccentColor = meta.team === 'red' ? '#B83B40' : '#2596CC';
  const ammoFillTipColor = showNoFire ? '#10161E' : meta.team === 'red' ? '#1E1418' : '#101C26';
  const ammoStrokeMaxOpacity = showNoFire ? '0.36' : '0.62';
  const ammoStrokeMidOpacity = showNoFire ? '0.22' : '0.42';
  const ammoStrokeLowOpacity = showNoFire ? '0.08' : '0.12';
  const ammoColor = ammoNum < 0 ? '#FF6B70' : showNoFire ? '#C6CFD9' : '#F2F6FA';

  const cardOpacity =
    showSpectatorSelection || isLocalPlayer || notJoined ? 1 : hovered ? 1 : 0.88;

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
      style={{ width: 104, height: svgH, opacity: cardOpacity }}
      data-roster-card={meta.robotId}
      data-spectator-selected={showSpectatorSelection ? 'true' : undefined}
      aria-label={`${meta.fullLabel} ${lblText}`}
    >
      <svg
        width="104"
        height={svgH}
        viewBox={`0 0 96 ${vbH}`}
        className="block overflow-visible"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            {renderBodyGradientStops(notJoined, offlineMidMatch, dead)}
          </linearGradient>
          {showAmmo && (
            <>
              <linearGradient
                id={ammoFillGradId}
                x1={!mirrorRight ? '0' : '1'}
                y1="0"
                x2={!mirrorRight ? '1' : '0'}
                y2="0"
              >
                <stop offset="0%" stopColor="#10161E" stopOpacity="0" />
                <stop offset="30%" stopColor="#10161E" stopOpacity="0.30" />
                <stop offset="72%" stopColor="#10161E" stopOpacity="0.56" />
                <stop offset="100%" stopColor={ammoFillTipColor} stopOpacity="0.68" />
              </linearGradient>
              <linearGradient
                id={ammoStrokeGradId}
                x1={!mirrorRight ? '0' : '1'}
                y1="0"
                x2={!mirrorRight ? '1' : '0'}
                y2="0"
              >
                <stop offset="0%" stopColor={ammoAccentColor} stopOpacity="0" />
                <stop offset="35%" stopColor={ammoAccentColor} stopOpacity={ammoStrokeLowOpacity} />
                <stop offset="75%" stopColor={ammoAccentColor} stopOpacity={ammoStrokeMidOpacity} />
                <stop offset="100%" stopColor={ammoAccentColor} stopOpacity={ammoStrokeMaxOpacity} />
              </linearGradient>
            </>
          )}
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
            opacity={notJoined ? 1 : offlineMidMatch || dead ? 0.32 : 1}
            style={{
              filter: notJoined
                ? 'grayscale(1) brightness(0.58)'
                : offlineMidMatch || dead
                  ? 'grayscale(1)'
                  : undefined,
            }}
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
          fill={notJoined ? '#10141B' : 'rgba(16,21,30,0.90)'}
        />

        {/* Bottom slanted HP bar (Native 1:1: empty solid matte dark track when notJoined; colored fill ONLY when isOccupied && !dead) */}
        {showHpBar && (
          <>
            <polygon
              points={barTrack}
              fill={notJoined ? '#1A2029' : dead ? 'rgba(21,25,32,0.53)' : 'rgba(23,28,38,0.67)'}
            />
            {isOccupied && !dead && hpRatio > 0.01 && (
              <polygon
                points={slantPoly(bx0, bx1, barY0, barY1)}
                fill={factionHex}
                fillOpacity={offlineMidMatch ? 0.65 : 0.95}
              />
            )}
            {isOccupied && effectiveUnitOnline && isAlive && unit && unit.invulnerableSeconds > 0 && (
              <polygon
                data-roster-invulnerable={meta.robotId}
                points={barTrack}
                fill="none"
                stroke="#FFD866"
                strokeWidth="1.8"
                strokeLinejoin="round"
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

        {/* Official `red_bullet_bg` / `blue_bullet_bg` open-fade slanted ammo strip + single-side slanted fade bracket */}
        {showAmmo && (
          <g data-roster-ammo-bar={meta.robotId}>
            <polygon
              points={slantPoly(ammoX0, ammoX1, ammoY0, ammoY1, ammoSlant)}
              fill={`url(#${ammoFillGradId})`}
              stroke="none"
              data-ammo-bg-fill={meta.team}
            />
            <path
              d={ammoBracketPath}
              fill="none"
              stroke={`url(#${ammoStrokeGradId})`}
              strokeWidth="0.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              data-ammo-bracket={meta.team}
            />

            {showNoFire && (
              <g
                transform={`translate(${ammoInnerLeft + 8.5}, ${ammoMidY})`}
                data-ammo-nofire="true"
              >
                <circle cx="0" cy="0" r="4.6" fill="rgba(217,69,69,0.16)" stroke="#D94545" strokeWidth="1.35" />
                <line x1="-3.1" y1="-3.1" x2="3.1" y2="3.1" stroke="#D94545" strokeWidth="1.4" strokeLinecap="round" />
              </g>
            )}

            {isHero ? (
              <g
                transform={`translate(${ammoInnerLeft + (showNoFire ? 21.5 : 13.5)}, ${ammoMidY})`}
                data-ammo-icon="42mm"
              >
                <circle
                  cx="0"
                  cy="0"
                  r="5.3"
                  fill="rgba(230,211,163,0.15)"
                  stroke="#E6D3A3"
                  strokeWidth="1.2"
                />
                <text
                  x="0"
                  y="0.4"
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="#F3E2B8"
                  fontSize="7.4"
                  fontWeight="900"
                  fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
                >
                  R
                </text>
              </g>
            ) : (
              <g
                transform={`translate(${ammoInnerLeft + (showNoFire ? 15.8 : 7.8)}, ${ammoMidY - 5.5})`}
                data-ammo-icon="17mm"
              >
                {[0, 4, 8].map((dy) => (
                  <g key={dy} transform={`translate(0, ${dy})`}>
                    <rect x="0" y="0.4" width="2.2" height="2.4" rx="0.3" fill="#CBD4DE" />
                    <path d="M 3 0.4 H 8.8 L 11.6 1.6 L 8.8 2.8 H 3 Z" fill="#E8EDF2" />
                  </g>
                ))}
              </g>
            )}

            <text
              x={showNoFire ? ammoInnerLeft + 47 : ammoInnerLeft + 43.5}
              y={ammoMidY + 0.3}
              textAnchor="middle"
              dominantBaseline="central"
              fill={ammoColor}
              fontSize="11.4"
              fontWeight="700"
              fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {ammoText}
            </text>
          </g>
        )}

        {/* Top mini badge: standby status or level */}
        {notJoined ? (
          <g data-roster-unjoined-badge="true">
            <rect
              x={mirrorRight ? bodyX0 + 4 : bodyX1 - 32}
              y={padTop + 1}
              width="31"
              height="13"
              rx="2.5"
              fill="#151A22"
              stroke="#455162"
              strokeWidth="0.8"
            />
            <text
              x={mirrorRight ? bodyX0 + 19.5 : bodyX1 - 16.5}
              y={padTop + 7.6}
              textAnchor="middle"
              dominantBaseline="central"
              fill="#B5C1CE"
              fontSize="8.4"
              fontWeight="700"
              fontFamily='"Microsoft YaHei UI", sans-serif'
            >
              未参战
            </text>
          </g>
        ) : !offlineMidMatch && meta.supportsLevel && canSeeTeamInfo && unit && !unit.hasCustomPerformanceOverride ? (
          <g data-roster-level-badge={meta.robotId}>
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
}, areRosterCardPropsEqual);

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
        <stop offset="0%" stopColor="#1E232B" stopOpacity="1" />
        <stop offset="100%" stopColor="#13171E" stopOpacity="1" />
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
