import { useId } from 'react';
import type { MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import { useI18n } from '@/i18n';

export interface MatchStartOverlayProps {
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
}

// Exact vector paths from `SimMaster.Shell.Controls.MatchStartOverlay.Digits` (1..5)
const DIGIT_PATHS: readonly string[] = [
  'M-24,-28 L-7,-46 H13 V46 H-7 V-24 H-24 Z',
  'M-34,-46 H24 L34,-36 V1 L23,10 H-14 V27 H34 V46 H-34 V1 L-23,-9 H14 V-27 H-34 Z',
  'M-34,-46 H23 L34,-35 V-7 L27,0 L34,7 V35 L23,46 H-34 V27 H14 V9 H-18 V-9 H14 V-27 H-34 Z',
  'M-33,-46 H-13 V1 H10 V-26 H30 V1 H39 V20 H30 V46 H10 V20 H-33 Z',
  'M-34,-46 H34 V-27 H-14 V-10 H23 L34,1 V35 L23,46 H-34 V27 H14 V9 H-34 Z',
];

interface OverlayPalette {
  ring: string;
  fill: string;
  glowHex: string;
  id: string;
}

const PALETTES: Record<TeamSide, OverlayPalette> = {
  red: { ring: '#FF554B', fill: '#FF933E', glowHex: '#FF2414', id: 'ms-glow-red' },
  blue: { ring: '#529CFF', fill: '#26CAFF', glowHex: '#006AFF', id: 'ms-glow-blue' },
  spectator: { ring: '#86F7FF', fill: '#68E9F9', glowHex: '#00C3DA', id: 'ms-glow-neu' },
};

/**
 * 1:1 port of `SimMaster.Shell.Controls.MatchStartOverlay`:
 * - `MatchStage.SelfCheck` (15s): Centered dark plaque "裁判系统自检" + bold countdown + glowing comet progress bar.
 * - `MatchStage.Countdown5s` (5..1): Team-tinted glowing burst + expanding double rings + bold pulsing chamfered digits.
 * - `MatchStage.InProgress` (`elapsedSeconds < 1.05s`): Dramatic "比赛开始" burst!
 */
export function MatchStartOverlay({ snapshot, viewerTeam }: MatchStartOverlayProps) {
  const { t } = useI18n();
  const gradPrefix = useId();
  const isSelfCheck = snapshot.stage === MatchStage.SelfCheck;
  const isCountdown = snapshot.stage === MatchStage.Countdown5s;
  const isJustStarted =
    snapshot.stage === MatchStage.InProgress &&
    snapshot.arenaId !== 'lab_flat' &&
    snapshot.elapsedSeconds >= 0 &&
    snapshot.elapsedSeconds < 1.05;

  if (!isSelfCheck && !isCountdown && !isJustStarted) return null;

  const palette = PALETTES[viewerTeam] ?? PALETTES.spectator;

  if (isSelfCheck) {
    const remaining = Math.max(0, Math.min(15, snapshot.phaseRemainingSeconds));
    const displaySec = Math.max(1, Math.min(15, Math.ceil(remaining)));
    const progress = Math.max(0, Math.min(1, 1 - remaining / 15));
    const barW = 432 * progress;
    const edgeX = -216 + barW;

    const scGradId = `${gradPrefix}-${palette.id}-sc`;
    return (
      <div
        className="pointer-events-none fixed inset-0 z-[35] flex items-start justify-center"
        data-match-start-overlay="self-check"
      >
        <svg
          width="100%"
          height="100%"
          viewBox="-800 -280 1600 900"
          className="h-full w-full"
          preserveAspectRatio="xMidYMid meet"
        >
          <defs>
            <radialGradient id={scGradId}>
              <stop offset="0%" stopColor={palette.glowHex} stopOpacity="1" />
              <stop offset="45%" stopColor={palette.glowHex} stopOpacity="0.56" />
              <stop offset="100%" stopColor={palette.glowHex} stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Outer Plaque: 504x134 centered at (0, 0) */}
          <rect
            x={-252}
            y={-67}
            width={504}
            height={134}
            rx={8}
            ry={8}
            fill="rgba(11, 24, 42, 0.86)"
            stroke="rgba(139, 163, 177, 0.56)"
            strokeWidth={1.2}
          />
          <text
            x={0}
            y={-43}
            textAnchor="middle"
            dominantBaseline="central"
            fill="#FFFFFF"
            fontSize={17}
            fontWeight={700}
            fontFamily='"Microsoft YaHei UI", "PingFang SC", sans-serif'
          >
            {t('web.matchStart.selfCheck')}
          </text>
          <text
            x={0}
            y={-5}
            textAnchor="middle"
            dominantBaseline="central"
            fill={palette.fill}
            fontSize={38}
            fontWeight={800}
            fontFamily='"Consolas", "Cascadia Mono", monospace'
          >
            {`${String(displaySec).padStart(2, '0')} s`}
          </text>

          {/* Progress track */}
          <rect
            x={-218}
            y={25}
            width={436}
            height={20}
            rx={5}
            ry={5}
            fill="rgba(11, 24, 42, 0.90)"
            stroke="rgba(139, 163, 177, 0.56)"
            strokeWidth={1}
          />
          {barW > 0.5 && (
            <>
              <ellipse
                cx={-216 + barW * 0.5}
                cy={35}
                rx={barW * 0.65}
                ry={29}
                fill={`url(#${scGradId})`}
                opacity={0.45}
              />
              <rect
                x={-216}
                y={27}
                width={barW}
                height={16}
                rx={3}
                ry={3}
                fill={palette.fill}
              />
              <ellipse
                cx={edgeX}
                cy={35}
                rx={35}
                ry={18}
                fill={`url(#${scGradId})`}
              />
              <ellipse cx={edgeX} cy={35} rx={1.5} ry={7} fill="#FFFFFF" />
            </>
          )}
        </svg>
      </div>
    );
  }

  // Countdown 5..1 or Match Start burst
  const started = isJustStarted;
  const seconds = started ? snapshot.elapsedSeconds : snapshot.phaseRemainingSeconds;
  const digit = Math.max(1, Math.min(5, Math.ceil(seconds)));
  const animT = Math.max(0, started ? seconds : digit - seconds);
  const zoom = 1 + 0.42 * Math.exp(-animT * 10);
  const fadeOpacity = Math.max(0, Math.min(1, (1.05 - animT) * 4));
  const ringOpacity = Math.max(0, Math.min(1, 1 - animT));
  const ringR = 65 + 60 * animT;

  const pulseGradId = `${gradPrefix}-${palette.id}-pulse`;
  return (
    <div
      className="pointer-events-none fixed inset-0 z-[35] flex items-start justify-center"
      data-match-start-overlay={started ? 'start' : `countdown-${digit}`}
    >
      <svg
        width="100%"
        height="100%"
        viewBox="-800 -280 1600 900"
        className="h-full w-full"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <radialGradient id={pulseGradId}>
            <stop offset="0%" stopColor={palette.glowHex} stopOpacity="1" />
            <stop offset="45%" stopColor={palette.glowHex} stopOpacity="0.56" />
            <stop offset="100%" stopColor={palette.glowHex} stopOpacity="0" />
          </radialGradient>
        </defs>

        <g opacity={fadeOpacity}>
          <ellipse
            cx={0}
            cy={0}
            rx={started ? 320 : 188}
            ry={137}
            fill={`url(#${pulseGradId})`}
          />
          <ellipse cx={0} cy={0} rx={360} ry={5} fill={`url(#${pulseGradId})`} />

          {/* Expanding double shockwave rings */}
          <g opacity={ringOpacity}>
            <circle cx={0} cy={0} r={ringR} fill="none" stroke={palette.ring} strokeWidth={2} />
            <circle cx={0} cy={0} r={ringR + 6} fill="none" stroke={palette.ring} strokeWidth={1} />
          </g>

          {/* Pulsing skewed numeral or "比赛开始" */}
          <g transform={`matrix(${zoom.toFixed(4)} 0 -0.16 ${zoom.toFixed(4)} 0 0)`}>
            {started ? (
              <>
                <text
                  x={2}
                  y={4}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="rgba(11, 24, 42, 0.86)"
                  fontSize={68}
                  fontWeight={900}
                  fontFamily='"Microsoft YaHei UI", "PingFang SC", sans-serif'
                >
                  {t('web.matchStart.battleStart')}
                </text>
                <text
                  x={0}
                  y={0}
                  textAnchor="middle"
                  dominantBaseline="central"
                  fill="#FFFFFF"
                  fontSize={68}
                  fontWeight={900}
                  fontFamily='"Microsoft YaHei UI", "PingFang SC", sans-serif'
                >
                  {t('web.matchStart.battleStart')}
                </text>
              </>
            ) : (
              <>
                <g transform="translate(1, 5)">
                  <path
                    d={DIGIT_PATHS[digit - 1]}
                    fill="rgba(11, 24, 42, 0.86)"
                    stroke="rgba(11, 24, 42, 0.86)"
                    strokeWidth={3}
                  />
                </g>
                <path
                  d={DIGIT_PATHS[digit - 1]}
                  fill="#FFFFFF"
                  stroke={palette.ring}
                  strokeWidth={1.2}
                />
              </>
            )}
          </g>
        </g>
      </svg>
    </div>
  );
}
