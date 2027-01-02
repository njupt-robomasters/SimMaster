import React from 'react';
import { canUseOperatorRune } from '@/app/runtime/PlayerEligibility';
import { useI18n, type SupportedLanguage } from '@/i18n';
import { useRuneHold } from './useRuneHold';
import type { MatchRobotSnapshot, MatchSnapshot, TeamSide } from '@/contracts';
import { MatchStage } from '@/contracts';
import type { LargeRuneScoreState } from '../hudTypes';
import { computeLargeRuneTableStats } from '../hudUtils';

export interface PowerRuneHudClusterProps {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  externalHoldProgress?: number;
  inputBlocked?: boolean;
  largeRuneDetails?: LargeRuneScoreState | null;
  onTrigger?: () => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  hudScale: number;
}

/**
 * Official left-edge borderless Power Rune HUD strip (`x=0, top=190px`):
 * - Visible strictly for an alive, online Infantry (never Hero/Aerial/Sentry/dead/spectator).
 * - Horizontal dark fade-out gradient bar, soft frosted `[F]` keycap with 1.0s drain overlay.
 * - Narrow flush-left (`280px`) Large Rune 5-group ring score table without `(总XX)` clutter.
 */
export function PowerRuneHudCluster({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  inputBlocked = false,
  largeRuneDetails,
  onTrigger,
  onSelectPracticeRune,
  hudScale,
}: PowerRuneHudClusterProps) {
  const { t, language } = useI18n();
  const isBlue = robot ? robot.team === 'blue' : viewerTeam === 'blue';
  const stage = isBlue ? snapshot.rune.blueStage : snapshot.rune.redStage;
  const remainingSec = isBlue ? snapshot.rune.blueRemainingSec : snapshot.rune.redRemainingSec;
  const snapshotTeamLarge = isBlue
    ? (snapshot.rune.blueLarge ?? snapshot.rune.isLarge)
    : (snapshot.rune.redLarge ?? snapshot.rune.isLarge);
  const isWaiting = snapshot.stage === MatchStage.NotStarted;
  const isVisible = robot?.team === viewerTeam && canUseOperatorRune(snapshot, robot);
  const isLarge = snapshotTeamLarge;
  const opportunities =
    largeRuneDetails?.opportunities ??
    (isBlue ? snapshot.rune.blueOpportunities : snapshot.rune.redOpportunities) ??
    1;

  const available = isVisible && !inputBlocked && stage === 0 && opportunities >= 1;
  const { progress, key, startPointerHold, stopPointerHold } = useRuneHold(
    available, robot?.robotId, externalHoldProgress, onTrigger,
  );

  if (!isVisible) return null;
  const open = stage !== 0;
  const explicitActivated = largeRuneDetails?.activatedCount;
  const activatedCount =
    explicitActivated !== undefined
      ? Math.max(0, Math.trunc(explicitActivated))
      : largeRuneDetails && largeRuneDetails.minimumRing > 1
        ? Math.max(0, Math.floor((largeRuneDetails.minimumRing - 1) / 3))
        : 0;

  const showLargeTable = isLarge && (
    stage === 1 || stage === 2 || (largeRuneDetails?.groups ?? 0) > 0 ||
    largeRuneDetails?.rings.some((ring, i) => i < 10 && ring > 0)
  );

  const remSecInt = Math.ceil(Math.max(0, remainingSec));
  const largeActivatedSuffix = isLarge ? t('web.rune.activatedSuffix', activatedCount) : '';
  const caption =
    stage === 0
      ? (isLarge
          ? t('web.rune.holdOpenLarge', opportunities, largeActivatedSuffix)
          : t('web.rune.holdOpenSmall', opportunities, largeActivatedSuffix))
      : largeRuneDetails?.noTimeout
        ? t('web.rune.openedNoTimeout', largeActivatedSuffix)
        : stage === 1
          ? t('web.rune.openedEndsIn', remSecInt, largeActivatedSuffix)
          : isLarge
            ? t('web.rune.activatedLargeEndsIn', Math.max(1, activatedCount), remSecInt)
            : t('web.rune.activatedSmallEndsIn', remSecInt);

  const pressing = progress > 0.01;
  const teamStroke = isBlue ? '#68BFFF' : '#FF7680';

  return (
    <div
      className="pointer-events-none fixed left-0 z-20 flex flex-col items-start gap-[4px] max-[960px]:mt-12"
      style={{
        left: 0,
        top: Math.round(194 * hudScale),
        transform: `scale(${hudScale})`,
        transformOrigin: 'top left',
      }}
      data-power-rune-panel
    >
      {/* Official left-edge borderless horizontal fade-out gradient bar */}
      <div
        className="pointer-events-auto flex h-[56px] min-w-[360px] items-center gap-[12px] pl-[24px] pr-[36px]"
        style={{
          background:
            'linear-gradient(90deg, rgba(15,22,32,0.86) 0%, rgba(15,22,32,0.58) 72%, rgba(15,22,32,0) 100%)',
        }}
        data-power-rune-fade-strip
      >
        {/* Soft frosted 40x40 [F] keycap with 1.0s vertical progress drain overlay */}
        <button
          type="button"
          disabled={!available}
          onPointerDown={(event) => { if (event.button === 0) startPointerHold(); }}
          onPointerUp={stopPointerHold}
          onPointerLeave={stopPointerHold}
          onPointerCancel={stopPointerHold}
          className="relative flex h-[40px] w-[40px] shrink-0 items-center justify-center overflow-hidden rounded-[4px] transition active:scale-95"
          style={{
            background: available
              ? 'linear-gradient(180deg, rgba(226,238,248,0.22) 0%, rgba(112,134,154,0.16) 100%)'
              : 'rgba(26, 33, 42, 0.72)',
            border: available
              ? '1px solid rgba(206, 224, 240, 0.42)'
              : '1px solid rgba(130, 144, 160, 0.28)',
            boxShadow: available
              ? 'inset 0 1px 0 rgba(255,255,255,0.22), 0 0 10px rgba(176,220,245,0.14)'
              : undefined,
            backdropFilter: 'blur(4px)',
          }}
          aria-label={t('web.rune.holdTriggerAria', key)}
        >
          {pressing && progress < 1 && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0"
              style={{
                height: `${((1 - progress) * 100).toFixed(1)}%`,
                background: 'linear-gradient(180deg, rgba(174, 236, 250, 0.48) 0%, rgba(92, 184, 212, 0.34) 100%)',
              }}
              data-rune-drain-overlay
            />
          )}
          <span
            className="relative z-10 text-[21px] font-bold leading-none"
            style={{
              color: available || pressing ? '#F4F8FC' : '#AFAFAF',
              fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
            }}
          >
            {key}
          </span>
        </button>

        <span
          className="whitespace-nowrap text-[15px] font-medium tracking-[0.01em]"
          style={{
            color: open || available ? '#F2F6FA' : '#AFAFAF',
            textShadow: '0 1px 2px rgba(0,0,0,0.75)',
          }}
        >
          {caption}
        </span>
      </div>

      {/* D4: Compact narrow left-aligned 小符 | 大符 practice toggle directly below F bar for all Infantry in standby */}
      {isWaiting && (
        <div
          className="pointer-events-auto flex h-[28px] items-center pl-[24px] pr-[20px]"
          style={{
            background:
              'linear-gradient(90deg, rgba(15,22,32,0.82) 0%, rgba(15,22,32,0.56) 76%, rgba(15,22,32,0) 100%)',
          }}
          data-rune-practice-toggle
        >
          <div className="inline-flex items-center overflow-hidden rounded-[3px] border border-[#5B6E82]/40 bg-[#0E1520]/70 p-[1.5px]">
            <button
              type="button"
              disabled={inputBlocked}
              onClick={() => {
                onSelectPracticeRune?.(false);
              }}
              className="h-[20px] min-w-[46px] rounded-[2px] px-2 text-[11.5px] font-semibold transition"
              style={{
                background: !isLarge ? 'rgba(84, 164, 198, 0.38)' : 'transparent',
                color: !isLarge ? '#F2F6FA' : '#8FA0B2',
              }}
            >
              {t('web.rune.smallShort')}
            </button>
            <button
              type="button"
              disabled={inputBlocked}
              onClick={() => {
                onSelectPracticeRune?.(true);
              }}
              className="h-[20px] min-w-[46px] rounded-[2px] px-2 text-[11.5px] font-semibold transition"
              style={{
                background: isLarge ? 'rgba(84, 164, 198, 0.38)' : 'transparent',
                color: isLarge ? '#F2F6FA' : '#8FA0B2',
              }}
            >
              {t('web.rune.largeShort')}
            </button>
          </div>
        </div>
      )}

      {showLargeTable && (
        <LargeRuneScoreTable
          teamStroke={teamStroke}
          language={language}
          rings={largeRuneDetails?.rings ?? []}
          groups={largeRuneDetails?.groups ?? 0}
          minimumRing={largeRuneDetails?.minimumRing ?? 1}
          blanking={largeRuneDetails?.blanking ?? false}
        />
      )}
    </div>
  );
}

// Referee snapshots copy the ten ring scores on each display tick.
const LargeRuneScoreTable = React.memo(function LargeRuneScoreTable({
  teamStroke, language, rings, groups, minimumRing, blanking,
}: Pick<LargeRuneScoreState, 'rings' | 'groups' | 'minimumRing' | 'blanking'> & { teamStroke: string; language: SupportedLanguage }) {
  const { t } = useI18n();
  const stats = computeLargeRuneTableStats(rings, groups, minimumRing, blanking, language);
  return (
    <div
      className="pointer-events-none relative w-[280px] overflow-hidden"
      style={{
        background:
          'linear-gradient(90deg, rgba(15,22,32,0.86) 0%, rgba(15,22,32,0.74) 84%, rgba(15,22,32,0.42) 100%)',
      }}
      data-large-rune-table
    >
      {/* Compact official header: 5-blade windmill + 平均环数 / 总臂数 (no 总XX) */}
      <div className="flex items-center px-[14px] py-[10px]">
        <svg width="42" height="42" viewBox="-28 -28 56 56" className="shrink-0">
          {[0, 1, 2, 3, 4].map((i) => (
            <path
              key={i}
              d="M 0,-5 L -5,-17 -3,-26 3,-26 5,-17 Z M -4,-18 L 4,-18"
              fill="none"
              stroke={teamStroke}
              strokeWidth="1.8"
              transform={`rotate(${i * 72})`}
            />
          ))}
          <circle cx="0" cy="0" r="3" fill="#FFFFFF" stroke={teamStroke} strokeWidth="1.5" />
        </svg>
        <div className="ml-[12px] flex flex-1 flex-col gap-[3px]">
          <div className="flex items-baseline justify-between">
            <span className="text-[12.5px] font-medium text-[#C8D4E2]">{t('web.rune.avgRing')}</span>
            <span
              className="text-[15.5px] font-bold text-[#FFE07A]"
              style={{
                fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {stats.average.toFixed(1)}
            </span>
          </div>
          <div className="flex items-baseline justify-between">
            <span className="text-[12.5px] font-medium text-[#C8D4E2]">{t('web.rune.totalHits')}</span>
            <span
              className="text-[15.5px] font-bold text-[#F4F8FC]"
              style={{
                fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {stats.hits}
            </span>
          </div>
          {stats.excludedRingsText !== '—' && (
            <div className="flex items-baseline justify-between">
              <span className="text-[11.5px] font-medium text-[#93A8BA]">{t('web.rune.excludedRings')}</span>
              <span
                className="text-[12.5px] font-semibold text-[#E2EAF2]"
                style={{
                  fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {stats.excludedRingsText}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* 5 compact group rows flush left */}
      <div className="flex flex-col">
        {stats.rows.map((row) => {
          const rowCol =
            row.state === 'current'
              ? '#FFE07A'
              : row.state === 'completed'
                ? '#C6EBF5'
                : '#8E9EAD';

          const formatHit = (val: number) => {
            if (val === 0 && row.state !== 'completed') return '';
            if (val < 0) return t('web.rune.invalidHit');
            if (val > 0) return `+${val}`;
            return '—';
          };

          return (
            <div
              key={row.groupIndex}
              className="grid h-[28px] grid-cols-[30px_60px_1fr_1px_1fr] items-center border-t border-white/10 px-2"
              style={{
                background: row.state === 'current' ? 'rgba(255, 224, 122, 0.10)' : undefined,
              }}
            >
              <div className="flex items-center justify-center">
                <span
                  className="flex h-[14px] w-[14px] items-center justify-center rounded-full"
                  style={{
                    background:
                      row.state === 'current' ? 'rgba(255, 224, 122, 0.24)' : 'transparent',
                    border: row.state === 'current' ? '1.2px solid #FFE07A' : 'none',
                  }}
                >
                  <span
                    className="h-[6px] w-[6px] rounded-full"
                    style={{
                      background: row.state !== 'pending' ? rowCol : 'transparent',
                      border: `1.1px solid ${rowCol}`,
                    }}
                  />
                </span>
              </div>
              <span className="text-[13.5px] font-medium" style={{ color: rowCol }}>
                {row.label}
              </span>
              <span
                className="text-center text-[13.5px] font-bold"
                style={{
                  color: row.hit1 < 0 ? '#FF6B70' : rowCol,
                  fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {formatHit(row.hit1)}
              </span>
              <span className="h-[14px] bg-white/15" />
              <span
                className="text-center text-[13.5px] font-bold"
                style={{
                  color: row.hit2 < 0 ? '#FF6B70' : rowCol,
                  fontFamily: '"DIN Alternate", "Bahnschrift", "Segoe UI", sans-serif',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {formatHit(row.hit2)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}, (prev, next) =>
  prev.teamStroke === next.teamStroke && prev.language === next.language && prev.groups === next.groups &&
  prev.minimumRing === next.minimumRing && prev.blanking === next.blanking &&
  prev.rings.length === next.rings.length && prev.rings.every((ring, i) => ring === next.rings[i]),
);
