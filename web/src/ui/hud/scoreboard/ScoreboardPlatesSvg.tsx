import React, { useId } from 'react';
import { useI18n } from '@/i18n';
import { plateMenuHandler, scoreRegion } from './plates/plateInput';

export * from './plates/StructureBars';
export * from './plates/ControlProgressBar';
export * from './plates/EconomyFortressBar';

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

const CLOCK_POINTS = '70,16 226,16 211,68.5 85,68.5';

function ScoreWing({ side, value, bezelGradId }: { side: 'red' | 'blue'; value: number; bezelGradId: string }) {
  const red = side === 'red';
  return (
    <>
      <polygon
        points={red ? '10,16 64,16 79,64 25,64' : '232,16 286,16 271,64 217,64'}
        fill={`url(#${bezelGradId})`}
        stroke="#9AA8B8"
        strokeWidth="1.5"
        data-score-wing={side}
      />
      <text
        x={red ? 44.5 : 251.5}
        y="40.2"
        textAnchor="middle"
        dominantBaseline="central"
        fill="#F4F7FA"
        fontSize="23.5"
        fontWeight="900"
        fontStyle="italic"
        fontFamily='"Consolas", "Cascadia Mono", monospace'
      >
        {value}
      </text>
    </>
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
  const { t } = useI18n();
  const uid = useId();
  const topMetalId = `${uid}-sb-top-metal`;
  const darkBezelId = `${uid}-sb-dark-bezel`;
  const handleContextMenu = plateMenuHandler(canEdit, onRightClickRegion, scoreRegion);

  return (
    <svg
      width="296"
      height="70"
      viewBox="0 0 296 70"
      className={`pointer-events-auto relative z-10 block shrink-0 ${canEdit ? 'cursor-pointer' : ''}`}
      onContextMenu={handleContextMenu}
      data-scoreboard-plate="true"
      aria-label={t('web.scoreboard.scoreAria', redScore, blueScore, clockText)}
    >
      <defs>
        <linearGradient id={topMetalId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2C323B" stopOpacity="0.88" />
          <stop offset="100%" stopColor="#1C2027" stopOpacity="0.94" />
        </linearGradient>
        <linearGradient id={darkBezelId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#252A33" stopOpacity="0.94" />
          <stop offset="55%" stopColor="#171B22" stopOpacity="0.96" />
          <stop offset="100%" stopColor="#1E242D" stopOpacity="0.94" />
        </linearGradient>
      </defs>

      {/* Top round crown trapezoid (y = 0..16, centered cleanly over clock & inner wing shoulders — matches Official p03/p07, clears Emblems) */}
      <polygon
        points="48,0 248,0 236,16 60,16"
        fill={`url(#${topMetalId})`}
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

      <ScoreWing side="red" value={redScore} bezelGradId={darkBezelId} />
      <ScoreWing side="blue" value={blueScore} bezelGradId={darkBezelId} />

      {/* Center clock trapezoid (y = 16..68.5, sleek official 4.5px hero notch below wings) */}
      <polygon
        points={CLOCK_POINTS}
        fill={`url(#${darkBezelId})`}
        stroke={isUrgent ? 'rgba(255,88,83,0.40)' : 'rgba(207,250,244,0.34)'}
        strokeWidth="3.0"
        data-score-clock-plate="true"
      />
      <polygon
        points={CLOCK_POINTS}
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
