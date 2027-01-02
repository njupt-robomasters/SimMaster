import React, { useId } from 'react';
import { useI18n } from '@/i18n';
import { CONTROL_TRACK as track, controlTrackGeometry } from '../scoreboardGeometry';
import { controlRegion, plateMenuHandler } from './plateInput';

export interface OfficialControlProgressBarSvgProps {
  redControl: number;
  blueControl: number;
  canEdit: boolean;
  onRightClickHalf?: (side: 'red-control' | 'blue-control', rect: DOMRect) => void;
}

function ControlReadout({ x, value, leading }: { x: number; value: number; leading: boolean }) {
  return (
    <text
      x={x}
      y="12.2"
      textAnchor="middle"
      dominantBaseline="central"
      fill={leading ? '#FFFFFF' : '#E2EAF4'}
      fontSize="16.5"
      fontWeight="900"
      fontFamily='"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif'
      style={{ fontVariantNumeric: 'tabular-nums' }}
    >
      {value}
    </text>
  );
}

function ControlFill({ side, x, width, fillId }: { side: 'red' | 'blue'; x: number; width: number; fillId: string }) {
  if (width <= 0) return null;
  return (
    <rect
      x={x}
      y={track.y}
      width={width}
      height={track.height}
      fill={`url(#${fillId})`}
      data-control-fill={side}
    />
  );
}

/** Prominent 2027 Control (`控制度`) tug-of-war bar (`340×34`) placed directly under the Center Clock. */
export const OfficialControlProgressBarSvg = React.memo(function OfficialControlProgressBarSvg({
  redControl,
  blueControl,
  canEdit,
  onRightClickHalf,
}: OfficialControlProgressBarSvgProps) {
  const { t } = useI18n();
  const uid = useId();
  const plateGradId = `${uid}-ctrl-plate-grad`;
  const redFillId = `${uid}-ctrl-red-fill`;
  const blueFillId = `${uid}-ctrl-blue-fill`;
  const trackClipId = `${uid}-ctrl-track-clip`;
  const { red, blue, total, redW, blueW, splitX, leader } =
    controlTrackGeometry(redControl, blueControl);
  const pillStroke =
    leader === 'red'
      ? 'rgba(255, 92, 104, 0.72)'
      : leader === 'blue'
        ? 'rgba(56, 182, 255, 0.72)'
        : 'rgba(156, 178, 200, 0.44)';
  const handleContextMenu = plateMenuHandler(canEdit, onRightClickHalf, controlRegion);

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
      aria-label={t('web.scoreboard.controlAria', red, blue)}
    >
      <defs>
        <linearGradient id={plateGradId} x1="0" y1="0.5" x2="1" y2="0.5">
          <stop offset="0%" stopColor="#531A22" stopOpacity="0.90" />
          <stop offset="28%" stopColor="#181F29" stopOpacity="0.94" />
          <stop offset="72%" stopColor="#181F29" stopOpacity="0.94" />
          <stop offset="100%" stopColor="#103B5B" stopOpacity="0.90" />
        </linearGradient>
        <linearGradient id={redFillId} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#D6303C" />
          <stop offset="100%" stopColor="#FF616C" />
        </linearGradient>
        <linearGradient id={blueFillId} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#4ED3FF" />
          <stop offset="100%" stopColor="#1294D8" />
        </linearGradient>
        <clipPath id={trackClipId}>
          <rect {...track} />
        </clipPath>
      </defs>

      {/* Outer chamfered dark-metal housing */}
      <polygon
        points="11,1 329,1 339,17 329,33 11,33 1,17"
        fill={`url(#${plateGradId})`}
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
        {t('web.scoreboard.controlShort')}
      </text>

      <ControlReadout x={76} value={red} leading={leader === 'red'} />
      <ControlReadout x={264} value={blue} leading={leader === 'blue'} />

      {/* Tug-of-war control progress track */}
      <rect
        {...track}
        fill="rgba(12, 18, 26, 0.92)"
        stroke="rgba(124, 144, 166, 0.34)"
        strokeWidth="0.7"
      />
      <g clipPath={`url(#${trackClipId})`}>
        {total === 0 ? (
          <>
            <rect x={track.x} y={track.y} width="18" height={track.height} fill="#E64A4A" fillOpacity="0.42" />
            <rect
              x={track.x + track.width - 18}
              y={track.y}
              width="18"
              height={track.height}
              fill="#38B6FF"
              fillOpacity="0.42"
            />
          </>
        ) : (
          <>
            <ControlFill side="red" x={track.x} width={redW} fillId={redFillId} />
            <ControlFill side="blue" x={splitX} width={blueW} fillId={blueFillId} />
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
