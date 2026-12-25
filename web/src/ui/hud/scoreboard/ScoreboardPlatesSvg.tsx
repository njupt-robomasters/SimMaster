import React from 'react';
import { computeSlantedPolygon } from '../hudUtils';
import type { FortressState } from './scoreboardHelpers';

export interface SlantedGlossBarProps {
  ratio: number;
  barColor: string;
  trackColor?: string;
  fillFromRight?: boolean;
  slantOffset?: number;
  height?: number;
  children?: React.ReactNode;
}

export interface OfficialOutpostRingProps {
  rebuildCount: number;
  factionColor: string;
  temporaryColor?: string | null;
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
  children,
}: SlantedGlossBarProps) {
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

/** Outpost rebuild indicator ring (`56×54`). */
export function OfficialOutpostRing({
  rebuildCount,
  factionColor,
  temporaryColor,
  hp,
}: OfficialOutpostRingProps) {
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

/** Three-compartment brushed-metal scoreboard plate (`280×68`). */
export function OfficialScoreboardPlateSvg({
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

      {/* Top round trapezoid */}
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

      {/* Left wing (red score) */}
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

      {/* Right wing (blue score) */}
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

      {/* Center clock trapezoid */}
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

/** Dual-team economy & hexagonal fortress status bar (`244×38`). */
export function OfficialEconomyFortressBarSvg({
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

      {/* Red hexagonal fortress medallion */}
      <circle cx="14.5" cy="15" r="10" fill="rgba(20,24,31,0.72)" stroke={redMed.ring} strokeWidth="1.4" />
      <polygon
        points={buildHexPoints(14.5, 15, 5.8)}
        fill={redMed.core}
        fillOpacity={redFortressState === 'occupied' ? 0.88 : 0.56}
        stroke={redMed.core}
        strokeWidth="1"
      />
      <circle cx="14.5" cy="15" r="2" fill="#E8F2FC" />

      {/* Blue hexagonal fortress medallion */}
      <circle cx="209.5" cy="15" r="10" fill="rgba(20,24,31,0.72)" stroke={blueMed.ring} strokeWidth="1.4" />
      <polygon
        points={buildHexPoints(209.5, 15, 5.8)}
        fill={blueMed.core}
        fillOpacity={blueFortressState === 'occupied' ? 0.88 : 0.56}
        stroke={blueMed.core}
        strokeWidth="1"
      />
      <circle cx="209.5" cy="15" r="2" fill="#E8F2FC" />

      {/* Center dual economy capsule */}
      <polygon
        points="35,4 189,4 195,15 189,26 35,26 29,15"
        fill="url(#econ-cap-grad)"
        stroke="rgba(152,174,196,0.54)"
        strokeWidth="1"
      />

      {/* Centered golden R coin */}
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

      {/* Red & blue economy readouts */}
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
