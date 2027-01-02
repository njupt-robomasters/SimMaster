import React, { useState } from 'react';
import { useI18n } from '@/i18n';
import { getRobotFullLabel, getRobotRoleLabel } from '../utils/robotRosterMeta';
import { AmmoGradients, RosterAmmoStrip } from './roster/RosterAmmoStrip';
import { rosterCardGeometry } from './roster/rosterGeometry';
import {
  areRosterCardPropsEqual,
  resolveRosterDisplay,
  type OfficialRobotRosterCardItemProps,
} from './roster/rosterState';

export { sameRosterDisplay, type OfficialRobotRosterCardItemProps } from './roster/rosterState';

const CARD_COLORS = {
  standby: {
    border: '#3B4554', number: '#8E9BAA', label: '#9AA7B6',
    top: '#1E232B', topOpacity: '1', bottom: '#13171E', bottomOpacity: '1',
  },
  offline: {
    border: 'rgba(138,120,88,0.52)', number: '#B4C0CE', label: '#FFD474',
    top: '#222832', topOpacity: '0.77', bottom: '#12161E', bottomOpacity: '0.87',
  },
  dead: {
    border: '#586372', number: '#FF5964', label: '#FF5E69',
    top: '#1C2028', topOpacity: '0.75', bottom: '#101319', bottomOpacity: '0.86',
  },
  active: {
    border: 'rgba(138,160,184,0.48)', number: '#ECF3FB', label: '#F2F7FC',
    top: '#28323F', topOpacity: '0.85', bottom: '#141922', bottomOpacity: '0.93',
  },
};

function SelectionRing({ selected, height }: { selected: boolean; height: number }) {
  const bounds = { x: 1.8, y: 1.8, width: 92.4, height: height - 3.6, rx: 5 };
  return (
    <>
      <rect
        {...bounds}
        fill={selected ? 'rgba(0,229,255,0.11)' : 'rgba(200,232,255,0.08)'}
        stroke={selected ? 'rgba(0,229,255,0.34)' : 'rgba(200,232,255,0.24)'}
        strokeWidth={selected ? '3.4' : '2.6'}
      />
      <rect
        {...bounds}
        fill="none"
        stroke={selected ? '#36EEFF' : 'rgba(230,245,255,0.85)'}
        strokeWidth={selected ? '1.6' : '1.35'}
      />
    </>
  );
}

/** Single red/blue robot roster card (`104×72` or `104×91` with official slanted ammo bar). */
export const OfficialRobotRosterCardItem = React.memo(function OfficialRobotRosterCardItem(
  props: OfficialRobotRosterCardItemProps,
) {
  const {
    meta, mirrorRight, isSelected, isLocalPlayer = false, canSeeTeamInfo,
    onClick, onHoverStart, onHoverEnd, onRightClick,
  } = props;
  const { t, language } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  const showSpectatorSelection = isSelected && !isLocalPlayer;
  const { status, statusBadge, hpRatio, invulnerable, ammo, level } = resolveRosterDisplay(props, language);
  const notJoined = status === 'standby';
  const offlineMidMatch = status === 'offline';
  const dead = status === 'dead';
  const colors = CARD_COLORS[status];
  const roleLabel = getRobotRoleLabel(meta.robotId, language);
  const fullLabel = getRobotFullLabel(meta.robotId, language);
  const lblText = statusBadge || roleLabel;
  const lblCol = status === 'active' && statusBadge ? '#F4C461' : colors.label;
  const notJoinedLabel = t('web.roster.notJoined');
  const factionHex = meta.team === 'red' ? '#EE3026' : '#18A6E8';
  const gradId = `rc-body-${meta.robotId}`;
  const cardOpacity = showSpectatorSelection || isLocalPlayer || notJoined || hovered ? 1 : 0.88;
  const vbH = ammo ? 84 : 66;
  const svgH = ammo ? 91 : 72;
  const { body, icon, plate, numberX, standbyX, levelX, hp, padTop } =
    rosterCardGeometry(mirrorRight, canSeeTeamInfo, hpRatio);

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
      aria-label={`${fullLabel} ${lblText}`}
    >
      <svg
        width="104"
        height={svgH}
        viewBox={`0 0 96 ${vbH}`}
        className="block overflow-visible"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={colors.top} stopOpacity={colors.topOpacity} />
            <stop offset="100%" stopColor={colors.bottom} stopOpacity={colors.bottomOpacity} />
          </linearGradient>
          {ammo && <AmmoGradients meta={meta} mirrorRight={mirrorRight} ammo={ammo} />}
        </defs>

        {(showSpectatorSelection || hovered) && (
          <SelectionRing selected={showSpectatorSelection} height={vbH} />
        )}

        {/* Slanted parallelogram body */}
        <polygon
          points={body.points}
          fill={`url(#${gradId})`}
          stroke={colors.border}
          strokeWidth="1"
        />

        {/* Robot silhouette icon */}
        {!imgFailed && (
          <image
            href={meta.iconUrl}
            x={icon.x}
            y={padTop + 1}
            width={icon.width}
            height={icon.height}
            preserveAspectRatio="xMidYMid meet"
            opacity={offlineMidMatch || dead ? 0.32 : 1}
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
            x1={body.centerX - 15}
            y1={padTop + 5.5}
            x2={body.centerX + 15}
            y2={padTop + 26}
            stroke="rgba(232, 59, 72, 0.88)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        )}

        {/* Dark nameplate strip */}
        <polygon
          points={plate.points}
          fill={notJoined ? '#10141B' : 'rgba(16,21,30,0.90)'}
        />

        {/* Bottom slanted HP bar (Native 1:1: empty solid matte dark track when notJoined; colored fill ONLY when isOccupied && !dead) */}
        {canSeeTeamInfo && (
          <>
            <polygon
              points={hp.track}
              fill={notJoined ? '#1A2029' : dead ? 'rgba(21,25,32,0.53)' : 'rgba(23,28,38,0.67)'}
            />
            {hp.fill && (
              <polygon
                points={hp.fill}
                fill={factionHex}
                fillOpacity={0.95}
              />
            )}
            {invulnerable && (
              <polygon
                data-roster-invulnerable={meta.robotId}
                points={hp.track}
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
          x={numberX}
          y={body.bottom - 7}
          textAnchor="middle"
          dominantBaseline="central"
          fill={colors.number}
          fontSize="19"
          fontWeight="900"
          fontStyle="italic"
          fontFamily='"Consolas", "Cascadia Mono", monospace'
        >
          {meta.slotNumber}
        </text>

        {/* Centered role or status label */}
        <text
          x={body.centerX}
          y={plate.labelY}
          textAnchor="middle"
          dominantBaseline="central"
          fill={lblCol}
          fontSize={lblText.length > 7 ? '8.4' : lblText.length > 4 ? '9.8' : '12.6'}
          fontWeight="700"
          fontFamily='"Microsoft YaHei UI", sans-serif'
        >
          {lblText}
        </text>

        {ammo && <RosterAmmoStrip meta={meta} mirrorRight={mirrorRight} ammo={ammo} />}

        {/* Top mini badge: standby status or level */}
        {notJoined ? (
          <g data-roster-unjoined-badge="true">
            <rect
              x={standbyX}
              y={padTop + 1}
              width="31"
              height="13"
              rx="2.5"
              fill="#151A22"
              stroke="#455162"
              strokeWidth="0.8"
            />
            <text
              x={standbyX + 15.5}
              y={padTop + 7.6}
              textAnchor="middle"
              dominantBaseline="central"
              fill="#B5C1CE"
              fontSize={notJoinedLabel.length > 4 ? '7.6' : '8.4'}
              fontWeight="700"
              fontFamily='"Microsoft YaHei UI", sans-serif'
            >
              {notJoinedLabel}
            </text>
          </g>
        ) : level !== null ? (
          <g data-roster-level-badge={meta.robotId}>
            <rect
              x={levelX}
              y={padTop + 1}
              width="21"
              height="13.5"
              rx="2.5"
              fill="rgba(16,22,32,0.88)"
              stroke={dead ? 'rgba(196,84,94,0.55)' : 'rgba(244,196,97,0.62)'}
              strokeWidth="0.9"
            />
            <text
              x={levelX + 10.5}
              y={padTop + 7.9}
              textAnchor="middle"
              dominantBaseline="central"
              fill={dead ? '#E66E76' : '#F4C461'}
              fontSize="9.8"
              fontWeight="700"
              fontFamily='"Consolas", "Cascadia Mono", monospace'
            >
              L{level}
            </text>
          </g>
        ) : null}
      </svg>
    </button>
  );
}, areRosterCardPropsEqual);
