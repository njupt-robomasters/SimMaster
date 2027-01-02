import type { ReactNode } from 'react';
import type { MatchTerritorySnapshot } from '@/contracts';
import { useI18n } from '@/i18n';
import { computeSlantedPolygon } from '../../hudUtils';
import { structureBarGeometry } from '../scoreboardGeometry';
import { resolveOutpostRingState } from '../scoreboardHelpers';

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
  children?: ReactNode;
}

export interface OfficialOutpostRingProps {
  team: 'red' | 'blue';
  territory?: MatchTerritorySnapshot;
  hp: number;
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
  const { w, h, borderPts } = structureBarGeometry(widthPx, height, slantOffset);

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
  const { t, language } = useI18n();
  const ringState = resolveOutpostRingState(team, territory, language);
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
      aria-label={`${t('web.props.outpost')} ${ringState.ariaStatus} HP ${hp}`}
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
