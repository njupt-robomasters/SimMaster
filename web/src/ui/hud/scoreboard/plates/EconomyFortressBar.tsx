import React, { useId } from 'react';
import { useI18n } from '@/i18n';
import type { FortressState } from '../scoreboardHelpers';
import { goldRegion, plateMenuHandler } from './plateInput';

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

function FortressMedallion({
  side, state, visible,
}: {
  side: 'red' | 'blue';
  state: FortressState;
  visible: boolean;
}) {
  const cx = side === 'red' ? 23 : 305;
  const { ring, core } = resolveMedallionColor(side, state, visible);
  return (
    <>
      <circle cx={cx} cy="23" r="15.5" fill="rgba(18,23,30,0.80)" stroke={ring} strokeWidth="2.0" />
      <polygon
        points={buildHexPoints(cx, 23, 9.2)}
        fill={core}
        fillOpacity={state === 'occupied' ? 0.90 : 0.58}
        stroke={core}
        strokeWidth="1.4"
      />
      <circle cx={cx} cy="23" r="3.1" fill="#E8F2FC" />
    </>
  );
}

function GoldReadout({
  side, gold, visible, ownTeam,
}: {
  side: 'red' | 'blue';
  gold: number;
  visible: boolean;
  ownTeam: boolean;
}) {
  const x = side === 'red' ? 101 : 227;
  if (!visible) return <HiddenGoldEyeGlyph cx={x} cy={23} side={side} />;
  return (
    <text
      x={x}
      y="23.5"
      textAnchor="middle"
      dominantBaseline="central"
      fill={ownTeam ? '#FFFFFF' : '#D6DEE8'}
      fontSize="20.5"
      fontWeight="800"
      fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
      style={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {gold}
    </text>
  );
}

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
  const { t } = useI18n();
  const uid = useId();
  const capGradId = `${uid}-econ-cap-grad`;
  const coinGradId = `${uid}-econ-coin-grad`;
  const handleContextMenu = plateMenuHandler(canEdit, onRightClickHalf, goldRegion);
  const hiddenLabel = t('web.scoreboard.hidden');

  return (
    <svg
      width="328"
      height="46"
      viewBox="0 0 328 46"
      className={`pointer-events-auto block shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      data-economy-fortress-bar="true"
      aria-label={t('web.scoreboard.goldAria', showRed ? redGold : hiddenLabel, showBlue ? blueGold : hiddenLabel)}
    >
      <defs>
        <linearGradient id={capGradId} x1="0" y1="0.5" x2="1" y2="0.5">
          <stop offset="0%" stopColor="#66262C" stopOpacity="0.88" />
          <stop offset="44%" stopColor="#1A2029" stopOpacity="0.93" />
          <stop offset="56%" stopColor="#1A2029" stopOpacity="0.93" />
          <stop offset="100%" stopColor="#164E74" stopOpacity="0.88" />
        </linearGradient>
        <radialGradient id={coinGradId} cx="35%" cy="30%" r="70%">
          <stop offset="0%" stopColor="#FFF5B8" />
          <stop offset="68%" stopColor="#EAB33A" />
          <stop offset="100%" stopColor="#9B6816" />
        </radialGradient>
      </defs>

      <FortressMedallion side="red" state={redFortressState} visible={showRed} />
      <FortressMedallion side="blue" state={blueFortressState} visible={showBlue} />

      {/* Center dual economy capsule */}
      <polygon
        points="52,5 276,5 286,23 276,41 52,41 42,23"
        fill={`url(#${capGradId})`}
        stroke="rgba(158,182,206,0.60)"
        strokeWidth="1.35"
      />

      {/* Centered full-size golden R coin */}
      <circle cx="164" cy="23" r="14.5" fill={`url(#${coinGradId})`} stroke="#FFE699" strokeWidth="1.5" />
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

      <GoldReadout side="red" gold={redGold} visible={showRed} ownTeam={!isBlueViewer} />
      <GoldReadout side="blue" gold={blueGold} visible={showBlue} ownTeam={isBlueViewer} />
    </svg>
  );
});

function HiddenGoldEyeGlyph({ cx, cy, side }: { cx: number; cy: number; side: 'red' | 'blue' }) {
  const { t } = useI18n();
  return (
    <g transform={`translate(${cx}, ${cy}) scale(1.35)`} data-hidden-gold-eye={side} aria-label={t('web.scoreboard.enemyEconomyHidden')}>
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
