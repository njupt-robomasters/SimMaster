import React from 'react';
import type { MatchTerritorySnapshot } from '@/contracts';
import { computeSlantedPolygon } from '../hudUtils';
import { resolveOutpostRingState, type FortressState } from './scoreboardHelpers';

export interface SlantedGlossBarProps {
  ratio: number;
  barColor: string;
  trackColor?: string;
  fillFromRight?: boolean;
  slantOffset?: number;
  height?: number;
  widthPx?: number;
  invincible?: boolean;
  lowHpPulse?: boolean;
  children?: React.ReactNode;
}

export interface OfficialOutpostRingProps {
  team: 'red' | 'blue';
  territory?: MatchTerritorySnapshot;
  hp: number;
}

export interface OfficialScoreboardPlateSvgProps {
  redScore: number;
  blueScore: number;
  clockText: string;
  roundText: string;
  phaseSubText: string;
  phaseSubColor: string;
  isUrgent: boolean;
  canEdit: boolean;
  onRightClickRegion?: (region: 'red-score' | 'rounds' | 'blue-score', rect: DOMRect) => void;
}

export interface OfficialControlProgressBarSvgProps {
  redControl: number;
  blueControl: number;
  canEdit: boolean;
  onRightClickHalf?: (side: 'red-control' | 'blue-control', rect: DOMRect) => void;
}

export interface OfficialEconomyFortressBarSvgProps {
  redGold: number;
  blueGold: number;
  showRed: boolean;
  showBlue: boolean;
  isBlueViewer: boolean;
  redFortressState: FortressState;
  blueFortressState: FortressState;
  canEdit: boolean;
  onRightClickHalf?: (side: 'red-gold' | 'blue-gold', rect: DOMRect) => void;
}

export function SlantedGlossBar({
  ratio,
  barColor,
  trackColor = 'rgba(25, 30, 38, 0.72)',
  fillFromRight = false,
  slantOffset = 11,
  height = 30,
  widthPx = 340,
  invincible = false,
  lowHpPulse = false,
  children,
}: SlantedGlossBarProps) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const pct = `${(clamped * 100).toFixed(2)}%`;
  const clip = computeSlantedPolygon(slantOffset);
  const s = Math.abs(slantOffset);
  const w = Math.max(s * 2 + 10, widthPx);
  const h = Math.max(8, height);
  const borderPts =
    slantOffset >= 0
      ? `${s + 1},1 ${w - 1},1 ${w - s - 1},${h - 1} 1,${h - 1}`
      : `1,1 ${w - s - 1},1 ${w - 1},${h - 1} ${s + 1},${h - 1}`;

  const outerFilter = invincible
    ? 'drop-shadow(0 0 7px rgba(255, 214, 88, 0.78)) drop-shadow(0 0 2px rgba(255, 240, 178, 0.85))'
    : lowHpPulse
      ? 'drop-shadow(0 0 7px rgba(255, 52, 62, 0.68))'
      : undefined;

  return (
    <div
      className="relative w-full"
      style={{ height, filter: outerFilter }}
      data-bar-invincible={invincible ? 'true' : undefined}
      data-bar-low-hp={lowHpPulse && !invincible ? 'true' : undefined}
    >
      <div
        className={`relative h-full w-full overflow-hidden ${lowHpPulse && !invincible ? 'animate-pulse' : ''}`}
        style={{
          background: trackColor,
          clipPath: clip,
          boxShadow: invincible
            ? 'inset 0 0 12px rgba(255, 214, 92, 0.36)'
            : 'inset 0 0 0 1px rgba(74, 86, 102, 0.65)',
        }}
      >
        <div
          className="absolute top-0 bottom-0 transition-[width] duration-150"
          data-bar-fill="true"
          data-bar-ratio={clamped.toFixed(4)}
          style={{
            width: pct,
            [fillFromRight ? 'right' : 'left']: 0,
            background: `linear-gradient(180deg, color-mix(in srgb, ${barColor} 78%, white) 0%, ${barColor} 45%, color-mix(in srgb, ${barColor} 74%, black) 100%)`,
          }}
        />
        {invincible && (
          <div
            className="pointer-events-none absolute inset-0 z-10 animate-pulse"
            style={{
              background:
                'linear-gradient(112deg, rgba(255,232,140,0.06) 0%, rgba(255,238,168,0.26) 48%, rgba(255,232,140,0.06) 100%)',
            }}
          />
        )}
        <div className="relative z-10 flex h-full w-full items-center">{children}</div>
      </div>

      {(invincible || lowHpPulse) && (
        <svg
          className={`pointer-events-none absolute inset-0 z-20 h-full w-full overflow-visible ${invincible ? 'animate-pulse' : ''}`}
          viewBox={`0 0 ${w} ${h}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <polygon
            points={borderPts}
            fill="none"
            stroke={invincible ? '#FFD866' : '#FF525A'}
            strokeWidth={invincible ? 2.6 : 1.8}
            vectorEffect="non-scaling-stroke"
          />
          {invincible && (
            <polygon
              points={borderPts}
              fill="none"
              stroke="#FFF4C2"
              strokeWidth={1.0}
              strokeOpacity="0.88"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      )}
    </div>
  );
}

/** 2027 Outpost 5-second capture / full-control progress ring (`46×46`, flush to Row 1 baseline). */
export function OfficialOutpostRing({
  team,
  territory,
  hp,
}: OfficialOutpostRingProps) {
  const ringState = resolveOutpostRingState(team, territory);
  const radius = 17.5;
  const circumference = 2 * Math.PI * radius;
  const clampedProgress = Math.max(0, Math.min(1, ringState.progress));
  const dashOffset = circumference * (1 - clampedProgress);
  const isTempState = ringState.mode === 'temporary' || ringState.mode === 'consolidating';
  const showProgressArc = clampedProgress > 0.001;
  const trackOpacity = ringState.mode === 'full' ? 0.22 : 0.36;
  const outerRimStroke = ringState.contested
    ? '#FFD376'
    : 'rgba(130, 148, 168, 0.36)';

  return (
    <svg
      width="46"
      height="46"
      viewBox="0 0 46 46"
      className="block shrink-0"
      data-outpost-ring={team}
      data-outpost-ring-state={ringState.mode}
      data-outpost-ring-progress={clampedProgress.toFixed(3)}
      data-outpost-ring-team={ringState.activeTeam}
      aria-label={`前哨站 ${ringState.ariaStatus} HP ${hp}`}
    >
      <circle
        cx="23"
        cy="23"
        r="21"
        fill="rgba(18, 23, 31, 0.84)"
        stroke={outerRimStroke}
        strokeWidth={ringState.contested ? '1.6' : '1.15'}
      />
      <circle
        cx="23"
        cy="23"
        r={radius}
        fill="none"
        stroke={ringState.trackColor}
        strokeOpacity={trackOpacity}
        strokeWidth="3.2"
      />
      {showProgressArc && (
        <circle
          cx="23"
          cy="23"
          r={radius}
          fill="none"
          stroke={ringState.activeColor}
          strokeWidth="3.4"
          strokeLinecap={clampedProgress >= 0.999 ? 'butt' : 'round'}
          strokeDasharray={circumference.toFixed(2)}
          strokeDashoffset={dashOffset.toFixed(2)}
          transform="rotate(-90 23 23)"
          data-outpost-ring-arc="true"
        />
      )}
      <circle
        cx="23"
        cy="23"
        r="12.4"
        fill="none"
        stroke={ringState.activeColor}
        strokeOpacity={isTempState ? '0.68' : '0.42'}
        strokeWidth="1.2"
        strokeDasharray={isTempState ? '3.4 2.4' : undefined}
      />
      <text
        x="23"
        y="23.4"
        textAnchor="middle"
        dominantBaseline="central"
        fill={isTempState ? '#FFF7DF' : '#EAF1F8'}
        fontSize={ringState.glyph === '临' ? '13.5' : '15.5'}
        fontWeight="900"
        fontFamily='"Microsoft YaHei UI", "DIN Alternate", sans-serif'
      >
        {ringState.glyph}
      </text>
    </svg>
  );
}

/** Three-compartment brushed-metal scoreboard plate (`296×70`, wings centered at y=40, clock bottom at y=68.5). */
export const OfficialScoreboardPlateSvg = React.memo(function OfficialScoreboardPlateSvg({
  redScore,
  blueScore,
  clockText,
  roundText,
  phaseSubText,
  phaseSubColor,
  isUrgent,
  canEdit,
  onRightClickRegion,
}: OfficialScoreboardPlateSvgProps) {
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
      width="296"
      height="70"
      viewBox="0 0 296 70"
      className={`pointer-events-auto relative z-10 block shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      data-scoreboard-plate="true"
      aria-label={`比分 ${redScore} 比 ${blueScore} · ${clockText}`}
    >
      <defs>
        <linearGradient id="sb-top-metal" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2C323B" stopOpacity="0.88" />
          <stop offset="100%" stopColor="#1C2027" stopOpacity="0.94" />
        </linearGradient>
        <linearGradient id="sb-dark-bezel" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#252A33" stopOpacity="0.94" />
          <stop offset="55%" stopColor="#171B22" stopOpacity="0.96" />
          <stop offset="100%" stopColor="#1E242D" stopOpacity="0.94" />
        </linearGradient>
      </defs>

      {/* Top round crown trapezoid (y = 0..16, centered cleanly over clock & inner wing shoulders — matches Official p03/p07, clears Emblems) */}
      <polygon
        points="48,0 248,0 236,16 60,16"
        fill="url(#sb-top-metal)"
        stroke="rgba(139,151,166,0.38)"
        strokeWidth="1.0"
      />
      <text
        x="148"
        y="8.4"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#C8D2DE"
        fontSize="11.2"
        fontWeight="600"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        {roundText}
      </text>

      {/* Left wing (red score, y = 16..64, centerY = 40 aligned with Emblems/Base/Outpost) */}
      <polygon
        points="10,16 64,16 79,64 25,64"
        fill="url(#sb-dark-bezel)"
        stroke="#9AA8B8"
        strokeWidth="1.5"
        data-score-wing="red"
      />
      <text
        x="44.5"
        y="40.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#F4F7FA"
        fontSize="23.5"
        fontWeight="900"
        fontStyle="italic"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {redScore}
      </text>

      {/* Right wing (blue score, y = 16..64, centerY = 40 aligned with Emblems/Base/Outpost) */}
      <polygon
        points="232,16 286,16 271,64 217,64"
        fill="url(#sb-dark-bezel)"
        stroke="#9AA8B8"
        strokeWidth="1.5"
        data-score-wing="blue"
      />
      <text
        x="251.5"
        y="40.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#F4F7FA"
        fontSize="23.5"
        fontWeight="900"
        fontStyle="italic"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {blueScore}
      </text>

      {/* Center clock trapezoid (y = 16..68.5, sleek official 4.5px hero notch below wings) */}
      <polygon
        points="70,16 226,16 211,68.5 85,68.5"
        fill="url(#sb-dark-bezel)"
        stroke={isUrgent ? 'rgba(255,88,83,0.40)' : 'rgba(207,250,244,0.34)'}
        strokeWidth="3.0"
        data-score-clock-plate="true"
      />
      <polygon
        points="70,16 226,16 211,68.5 85,68.5"
        fill="none"
        stroke={isUrgent ? '#FF5853' : '#B9D6E2'}
        strokeWidth="1.5"
      />
      <text
        x="148"
        y="36.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill={isUrgent ? '#FF5853' : '#CFFAF4'}
        className={isUrgent ? 'animate-pulse' : undefined}
        fontSize="25.5"
        fontWeight="800"
        fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
        style={{ fontVariantNumeric: 'tabular-nums' }}
      >
        {clockText}
      </text>
      <text
        x="148"
        y="57.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill={phaseSubColor}
        fontSize="11"
        fontWeight="600"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        {phaseSubText}
      </text>
    </svg>
  );
});

/** Prominent 2027 Control (`控制度`) tug-of-war bar (`340×34`) placed directly under the Center Clock. */
export const OfficialControlProgressBarSvg = React.memo(function OfficialControlProgressBarSvg({
  redControl,
  blueControl,
  canEdit,
  onRightClickHalf,
}: OfficialControlProgressBarSvgProps) {
  const red = Math.max(0, Number.isFinite(redControl) ? redControl : 0);
  const blue = Math.max(0, Number.isFinite(blueControl) ? blueControl : 0);
  const total = red + blue;
  const trackX = 22;
  const trackW = 296;
  const redRatio = total > 0 ? red / total : 0;
  const redW = trackW * redRatio;
  const blueW = total > 0 ? trackW - redW : 0;
  const splitX = trackX + redW;
  const leader: 'red' | 'blue' | 'tie' = red > blue ? 'red' : blue > red ? 'blue' : 'tie';
  const pillStroke =
    leader === 'red'
      ? 'rgba(255, 92, 104, 0.72)'
      : leader === 'blue'
        ? 'rgba(56, 182, 255, 0.72)'
        : 'rgba(156, 178, 200, 0.44)';

  const handleContextMenu = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!canEdit || !onRightClickHalf) return;
    e.preventDefault();
    const bounds = e.currentTarget.getBoundingClientRect();
    const isBlueHalf = e.clientX - bounds.left >= bounds.width * 0.5;
    onRightClickHalf(isBlueHalf ? 'blue-control' : 'red-control', bounds);
  };

  return (
    <svg
      width="340"
      height="34"
      viewBox="0 0 340 34"
      className={`pointer-events-auto block shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      data-control-progress-bar="true"
      data-red-control={String(red)}
      data-blue-control={String(blue)}
      data-control-leader={leader}
      aria-label={`红方控制度 ${red} · 蓝方控制度 ${blue}`}
    >
      <defs>
        <linearGradient id="ctrl-plate-grad" x1="0" y1="0.5" x2="1" y2="0.5">
          <stop offset="0%" stopColor="#531A22" stopOpacity="0.90" />
          <stop offset="28%" stopColor="#181F29" stopOpacity="0.94" />
          <stop offset="72%" stopColor="#181F29" stopOpacity="0.94" />
          <stop offset="100%" stopColor="#103B5B" stopOpacity="0.90" />
        </linearGradient>
        <linearGradient id="ctrl-red-fill" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#D6303C" />
          <stop offset="100%" stopColor="#FF616C" />
        </linearGradient>
        <linearGradient id="ctrl-blue-fill" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#4ED3FF" />
          <stop offset="100%" stopColor="#1294D8" />
        </linearGradient>
        <clipPath id="ctrl-track-clip">
          <rect x={trackX} y="23.5" width={trackW} height="5.5" rx="2.75" />
        </clipPath>
      </defs>

      {/* Outer chamfered dark-metal housing */}
      <polygon
        points="11,1 329,1 339,17 329,33 11,33 1,17"
        fill="url(#ctrl-plate-grad)"
        stroke="rgba(154, 178, 200, 0.56)"
        strokeWidth="1.1"
      />
      {/* Left red & right blue chamfer accents */}
      <polygon points="11,3 15,3 6,17 15,31 11,31 2,17" fill="#FF4B56" fillOpacity="0.88" />
      <polygon points="329,3 325,3 334,17 325,31 329,31 338,17" fill="#2CB8FF" fillOpacity="0.88" />

      {/* Center 控制度 pill */}
      <polygon
        points="141,3.5 199,3.5 204,11.5 199,19.5 141,19.5 136,11.5"
        fill="rgba(22, 30, 42, 0.94)"
        stroke={pillStroke}
        strokeWidth="1"
      />
      <text
        x="170"
        y="11.8"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#DCE8F5"
        fontSize="11"
        fontWeight="700"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        控制度
      </text>

      {/* Red & blue numeric readouts */}
      <text
        x="76"
        y="12.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill={leader === 'red' ? '#FFFFFF' : '#E2EAF4'}
        fontSize="16.5"
        fontWeight="900"
        fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
        style={{ fontVariantNumeric: 'tabular-nums' }}
      >
        {red}
      </text>
      <text
        x="264"
        y="12.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill={leader === 'blue' ? '#FFFFFF' : '#E2EAF4'}
        fontSize="16.5"
        fontWeight="900"
        fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
        style={{ fontVariantNumeric: 'tabular-nums' }}
      >
        {blue}
      </text>

      {/* Tug-of-war control progress track */}
      <rect
        x={trackX}
        y="23.5"
        width={trackW}
        height="5.5"
        rx="2.75"
        fill="rgba(12, 18, 26, 0.92)"
        stroke="rgba(124, 144, 166, 0.34)"
        strokeWidth="0.7"
      />
      <g clipPath="url(#ctrl-track-clip)">
        {total === 0 ? (
          <>
            <rect x={trackX} y="23.5" width="18" height="5.5" fill="#E64A4A" fillOpacity="0.42" />
            <rect
              x={trackX + trackW - 18}
              y="23.5"
              width="18"
              height="5.5"
              fill="#38B6FF"
              fillOpacity="0.42"
            />
          </>
        ) : (
          <>
            {redW > 0 && (
              <rect
                x={trackX}
                y="23.5"
                width={redW}
                height="5.5"
                fill="url(#ctrl-red-fill)"
                data-control-fill="red"
              />
            )}
            {blueW > 0 && (
              <rect
                x={splitX}
                y="23.5"
                width={blueW}
                height="5.5"
                fill="url(#ctrl-blue-fill)"
                data-control-fill="blue"
              />
            )}
          </>
        )}
      </g>
      {/* 50% midpoint reference tick */}
      <line
        x1="170"
        y1="22.4"
        x2="170"
        y2="30.1"
        stroke="rgba(226, 238, 250, 0.52)"
        strokeWidth="1"
      />
      {/* Active battlefront spark when both sides hold control points */}
      {red > 0 && blue > 0 && (
        <rect
          x={splitX - 1.2}
          y="22.2"
          width="2.4"
          height="8.1"
          rx="1"
          fill="#FFF7D6"
          data-control-split-marker="true"
        />
      )}
    </svg>
  );
});

/** Full-size dual-team economy & hexagonal fortress status bar (`328×46`). */
export const OfficialEconomyFortressBarSvg = React.memo(function OfficialEconomyFortressBarSvg({
  redGold,
  blueGold,
  showRed,
  showBlue,
  isBlueViewer,
  redFortressState,
  blueFortressState,
  canEdit,
  onRightClickHalf,
}: OfficialEconomyFortressBarSvgProps) {
  const redMed = resolveMedallionColor('red', redFortressState, showRed);
  const blueMed = resolveMedallionColor('blue', blueFortressState, showBlue);

  const handleContextMenu = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!canEdit || !onRightClickHalf) return;
    e.preventDefault();
    const bounds = e.currentTarget.getBoundingClientRect();
    const isBlueHalf = e.clientX - bounds.left >= bounds.width * 0.5;
    onRightClickHalf(isBlueHalf ? 'blue-gold' : 'red-gold', bounds);
  };

  return (
    <svg
      width="328"
      height="46"
      viewBox="0 0 328 46"
      className={`pointer-events-auto block shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      data-economy-fortress-bar="true"
      aria-label={`红方金币 ${showRed ? redGold : '隐藏'} · 蓝方金币 ${showBlue ? blueGold : '隐藏'}`}
    >
      <defs>
        <linearGradient id="econ-cap-grad" x1="0" y1="0.5" x2="1" y2="0.5">
          <stop offset="0%" stopColor="#66262C" stopOpacity="0.88" />
          <stop offset="44%" stopColor="#1A2029" stopOpacity="0.93" />
          <stop offset="56%" stopColor="#1A2029" stopOpacity="0.93" />
          <stop offset="100%" stopColor="#164E74" stopOpacity="0.88" />
        </linearGradient>
        <radialGradient id="econ-coin-grad" cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#FFF5B8" />
          <stop offset="68%" stopColor="#EAB33A" />
          <stop offset="100%" stopColor="#9B6816" />
        </radialGradient>
      </defs>

      {/* Red hexagonal fortress medallion */}
      <circle cx="23" cy="23" r="15.5" fill="rgba(18,23,30,0.80)" stroke={redMed.ring} strokeWidth="2.0" />
      <polygon
        points={buildHexPoints(23, 23, 9.2)}
        fill={redMed.core}
        fillOpacity={redFortressState === 'occupied' ? 0.90 : 0.58}
        stroke={redMed.core}
        strokeWidth="1.4"
      />
      <circle cx="23" cy="23" r="3.1" fill="#E8F2FC" />

      {/* Blue hexagonal fortress medallion */}
      <circle cx="305" cy="23" r="15.5" fill="rgba(18,23,30,0.80)" stroke={blueMed.ring} strokeWidth="2.0" />
      <polygon
        points={buildHexPoints(305, 23, 9.2)}
        fill={blueMed.core}
        fillOpacity={blueFortressState === 'occupied' ? 0.90 : 0.58}
        stroke={blueMed.core}
        strokeWidth="1.4"
      />
      <circle cx="305" cy="23" r="3.1" fill="#E8F2FC" />

      {/* Center dual economy capsule */}
      <polygon
        points="52,5 276,5 286,23 276,41 52,41 42,23"
        fill="url(#econ-cap-grad)"
        stroke="rgba(158,182,206,0.60)"
        strokeWidth="1.35"
      />

      {/* Centered full-size golden R coin */}
      <circle cx="164" cy="23" r="14.5" fill="url(#econ-coin-grad)" stroke="#FFE699" strokeWidth="1.5" />
      <circle cx="164" cy="23" r="11.6" fill="none" stroke="rgba(128,76,12,0.45)" strokeWidth="0.9" />
      <text
        x="164"
        y="23.5"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#442703"
        fontSize="16.5"
        fontWeight="900"
        fontFamily='"Microsoft YaHei UI", sans-serif'
      >
        R
      </text>

      {/* Red & blue economy readouts (sleek blue crossed-eye glyph when hidden) */}
      {showRed ? (
        <text
          x="101"
          y="23.5"
          textAnchor="middle"
          dominantBaseline="central"
          fill={isBlueViewer ? '#D6DEE8' : '#FFFFFF'}
          fontSize="20.5"
          fontWeight="800"
          fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
          style={{ fontVariantNumeric: 'tabular-nums' }}
        >
          {redGold}
        </text>
      ) : (
        <HiddenGoldEyeGlyph cx={101} cy={23} side="red" />
      )}
      {showBlue ? (
        <text
          x="227"
          y="23.5"
          textAnchor="middle"
          dominantBaseline="central"
          fill={isBlueViewer ? '#FFFFFF' : '#D6DEE8'}
          fontSize="20.5"
          fontWeight="800"
          fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
          style={{ fontVariantNumeric: 'tabular-nums' }}
        >
          {blueGold}
        </text>
      ) : (
        <HiddenGoldEyeGlyph cx={227} cy={23} side="blue" />
      )}
    </svg>
  );
});

function HiddenGoldEyeGlyph({ cx, cy, side }: { cx: number; cy: number; side: 'red' | 'blue' }) {
  return (
    <g transform={`translate(${cx}, ${cy}) scale(1.35)`} data-hidden-gold-eye={side} aria-label="敌方经济隐藏">
      <path
        d="M -8.4 0 C -5.7 -4.3 -2.5 -5.3 0 -5.3 C 2.5 -5.3 5.7 -4.3 8.4 0 C 5.7 4.3 2.5 5.3 0 5.3 C -2.5 5.3 -5.7 4.3 -8.4 0 Z"
        fill="rgba(24, 166, 232, 0.14)"
        stroke="#3AB8F5"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <circle cx="0" cy="0" r="2.2" fill="none" stroke="#62CEFF" strokeWidth="1.25" />
      <line x1="-6.7" y1="-5.1" x2="6.7" y2="5.1" stroke="#18202A" strokeWidth="2.8" strokeLinecap="round" />
      <line x1="-6.4" y1="-4.9" x2="6.4" y2="4.9" stroke="#3AB8F5" strokeWidth="1.45" strokeLinecap="round" />
    </g>
  );
}

function buildHexPoints(cx: number, cy: number, r: number): string {
  return Array.from({ length: 6 }, (_, i) => {
    const a = (i * Math.PI) / 3 - Math.PI / 6;
    return `${(cx + Math.cos(a) * r).toFixed(2)},${(cy + Math.sin(a) * r).toFixed(2)}`;
  }).join(' ');
}

function resolveMedallionColor(
  team: 'red' | 'blue',
  state: FortressState,
  visible: boolean,
): { core: string; ring: string } {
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
}
