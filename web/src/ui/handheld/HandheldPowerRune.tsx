import { Orbit } from 'lucide-react';
import { canUseOperatorRune } from '@/app/runtime/PlayerEligibility';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot, type TeamSide } from '@/contracts';
import { useI18n } from '@/i18n';
import { HandheldFrame } from '@/ui/common/HandheldFrame';
import type { LargeRuneScoreState } from '@/ui/hud/hudTypes';
import { computeLargeRuneTableStats } from '@/ui/hud/hudUtils';
import { useRuneHold } from '@/ui/hud/overlays/useRuneHold';

export interface HandheldPowerRuneProps {
  snapshot: MatchSnapshot;
  robot: MatchRobotSnapshot | undefined;
  viewerTeam: TeamSide;
  externalHoldProgress?: number;
  inputBlocked?: boolean;
  largeRuneDetails?: LargeRuneScoreState | null;
  onTrigger?: () => void;
  onSelectPracticeRune?: (isLarge: boolean) => void;
  onClose: () => void;
}

export function HandheldPowerRune({
  snapshot,
  robot,
  viewerTeam,
  externalHoldProgress,
  inputBlocked = false,
  largeRuneDetails,
  onTrigger,
  onSelectPracticeRune,
  onClose,
}: HandheldPowerRuneProps) {
  const { language } = useI18n();
  const en = language === 'en-US';
  const isBlue = robot ? robot.team === 'blue' : viewerTeam === 'blue';
  const stage = isBlue ? snapshot.rune.blueStage : snapshot.rune.redStage;
  const remainingSec = isBlue ? snapshot.rune.blueRemainingSec : snapshot.rune.redRemainingSec;
  const isLarge = isBlue
    ? (snapshot.rune.blueLarge ?? snapshot.rune.isLarge)
    : (snapshot.rune.redLarge ?? snapshot.rune.isLarge);
  const isWaiting = snapshot.stage === MatchStage.NotStarted;
  const isVisible = robot?.team === viewerTeam && canUseOperatorRune(snapshot, robot);
  const opportunities =
    largeRuneDetails?.opportunities ??
    (isBlue ? snapshot.rune.blueOpportunities : snapshot.rune.redOpportunities) ??
    1;

  const available = isVisible && !inputBlocked && stage === 0 && opportunities >= 1;
  const { progress, startPointerHold, stopPointerHold } = useRuneHold(
    available,
    robot?.robotId,
    externalHoldProgress,
    () => {
      onTrigger?.();
      onClose();
    },
    true,
  );

  if (!isVisible) return null;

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
  const largeSuffix = isLarge
    ? (en ? ` · Activated (${activatedCount})` : ` 已激活(${activatedCount})`)
    : '';
  const caption = stage === 0
    ? (en
      ? `Hold 1s to open ${isLarge ? 'Large' : 'Small'} Rune (${opportunities})${largeSuffix}`
      : `长按开启${isLarge ? '大' : '小'}能量机关(${opportunities})${largeSuffix}`)
    : largeRuneDetails?.noTimeout
      ? (en ? `Active (no timeout)${largeSuffix}` : `已开启(无超时)${largeSuffix}`)
      : stage === 1
        ? (en ? `Active · ${remSecInt}s left${largeSuffix}` : `已开启，${remSecInt}s后结束${largeSuffix}`)
        : isLarge
          ? (en ? `Activated (${Math.max(1, activatedCount)}) · ${remSecInt}s left` : `已激活(${Math.max(1, activatedCount)})，${remSecInt}s后结束`)
          : (en ? `Activated · ${remSecInt}s left` : `已激活，${remSecInt}s后结束`);

  const pressing = progress > 0.01;
  const teamStroke = isBlue ? '#68BFFF' : '#FF7680';
  const stats = showLargeTable
    ? computeLargeRuneTableStats(
      largeRuneDetails?.rings ?? [],
      largeRuneDetails?.groups ?? 0,
      largeRuneDetails?.minimumRing ?? 1,
      largeRuneDetails?.blanking ?? false,
      language,
    )
    : null;

  return (
    <HandheldFrame panel="rune" icon={Orbit} title={en ? 'Power Rune' : '能量机关'} onClose={onClose}>
      <div className="sm-handheld-scroll flex flex-col gap-3" data-power-rune-panel data-handheld-sheet="rune">
        <div className={`mx-auto grid w-full max-w-[780px] gap-3 ${stats ? 'grid-cols-1 sm:grid-cols-2 items-start' : 'max-w-[460px]'}`}>
          <div className="hh-surface flex flex-col items-center gap-3 py-4">
            <p className="text-center text-[14px] font-semibold text-[#F2F6FA]">{caption}</p>

            {isWaiting && (
              <div
                className="inline-flex items-center overflow-hidden rounded-md border border-[#5B6E82]/55 bg-[#0A1522] p-0.5"
                data-rune-practice-toggle
              >
                <button
                  type="button"
                  disabled={inputBlocked}
                  onClick={() => onSelectPracticeRune?.(false)}
                  className="min-w-[84px] rounded px-3 text-[13px] font-semibold"
                  style={{
                    background: !isLarge ? 'rgba(84, 164, 198, 0.42)' : 'transparent',
                    color: !isLarge ? '#F2F6FA' : '#8FA0B2',
                  }}
                >
                  {en ? 'Small' : '小符'}
                </button>
                <button
                  type="button"
                  disabled={inputBlocked}
                  onClick={() => onSelectPracticeRune?.(true)}
                  className="min-w-[84px] rounded px-3 text-[13px] font-semibold"
                  style={{
                    background: isLarge ? 'rgba(84, 164, 198, 0.42)' : 'transparent',
                    color: isLarge ? '#F2F6FA' : '#8FA0B2',
                  }}
                >
                  {en ? 'Large' : '大符'}
                </button>
              </div>
            )}

            <button
              type="button"
              disabled={!available}
              data-handheld-rune-hold
              aria-label={en ? 'Hold to activate Power Rune' : '长按开启能量机关'}
              onPointerDown={(event) => {
                if (event.button === 0) startPointerHold();
              }}
              onPointerUp={stopPointerHold}
              onPointerLeave={stopPointerHold}
              onPointerCancel={stopPointerHold}
              className="relative flex size-[112px] flex-col items-center justify-center rounded-full border transition active:scale-95 disabled:opacity-45"
              style={{
                background: available
                  ? 'radial-gradient(circle at 45% 22%, rgba(124,230,252,0.22), rgba(14,34,54,0.92))'
                  : 'rgba(20, 29, 40, 0.78)',
                borderColor: available ? 'rgba(124, 230, 252, 0.7)' : 'rgba(120, 138, 156, 0.3)',
                touchAction: 'none',
              }}
            >
              {pressing && progress < 1 && (
                <span
                  data-rune-hold-ring
                  className="pointer-events-none absolute -inset-[3px] rounded-full"
                  style={{
                    background: `conic-gradient(#7CE6FC ${(progress * 360).toFixed(1)}deg, transparent 0deg)`,
                    WebkitMask: 'radial-gradient(farthest-side, transparent calc(100% - 5px), #000 0)',
                    mask: 'radial-gradient(farthest-side, transparent calc(100% - 5px), #000 0)',
                  }}
                />
              )}
              <span className="font-mono text-[28px] font-black leading-none text-[#F4F8FC]">F</span>
              <span className="mt-1 text-[11px] font-semibold text-[#B8D7EE]">
                {pressing
                  ? `${Math.round(progress * 100)}%`
                  : available
                    ? (en ? 'Hold 1s' : '长按 1s')
                    : (en ? 'Unavailable' : '不可开启')}
              </span>
            </button>
          </div>

          {stats && (
            <div className="hh-surface space-y-2" data-large-rune-table>
              <div className="flex items-center gap-3 pb-1">
                <svg width="38" height="38" viewBox="-28 -28 56 56" className="shrink-0" aria-hidden="true">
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
                <div className="grid flex-1 grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <div className="flex items-baseline justify-between">
                    <span className="text-[#B8CCE0]">{en ? 'Avg ring' : '平均环数'}</span>
                    <b className="font-mono text-[15px] text-[#FFE07A]">{stats.average.toFixed(1)}</b>
                  </div>
                  <div className="flex items-baseline justify-between">
                    <span className="text-[#B8CCE0]">{en ? 'Hits' : '总臂数'}</span>
                    <b className="font-mono text-[15px] text-[#F4F8FC]">{stats.hits}</b>
                  </div>
                  {stats.excludedRingsText !== '—' && (
                    <div className="col-span-2 flex items-baseline justify-between">
                      <span className="text-[#93A8BA]">{en ? 'Excluded' : '不可命中环数'}</span>
                      <b className="font-mono text-[12.5px] text-[#E2EAF2]">{stats.excludedRingsText}</b>
                    </div>
                  )}
                </div>
              </div>

              <div className="divide-y divide-white/10 rounded border border-white/10 bg-[#0A1522]/75">
                {stats.rows.map((row) => {
                  const rowCol = row.state === 'current' ? '#FFE07A' : row.state === 'completed' ? '#C6EBF5' : '#8E9EAD';
                  const formatHit = (val: number) => {
                    if (val === 0 && row.state !== 'completed') return '';
                    if (val < 0) return en ? 'Miss' : '无效';
                    if (val > 0) return `+${val}`;
                    return '—';
                  };
                  return (
                    <div
                      key={row.groupIndex}
                      className="grid h-8 grid-cols-[64px_1fr_1px_1fr] items-center px-3 text-[13px]"
                      style={{ background: row.state === 'current' ? 'rgba(255, 224, 122, 0.10)' : undefined }}
                    >
                      <span className="font-medium" style={{ color: rowCol }}>{row.label}</span>
                      <span className="text-center font-mono font-bold" style={{ color: row.hit1 < 0 ? '#FF6B70' : rowCol }}>
                        {formatHit(row.hit1)}
                      </span>
                      <span className="h-3.5 bg-white/15" />
                      <span className="text-center font-mono font-bold" style={{ color: row.hit2 < 0 ? '#FF6B70' : rowCol }}>
                        {formatHit(row.hit2)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </HandheldFrame>
  );
}
