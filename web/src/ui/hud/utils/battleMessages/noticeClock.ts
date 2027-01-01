import { MatchStage, type ArenaId, type MatchSnapshot } from '@/contracts';

/** Unified fixed-width clock prefix displayed in the bottom-left 「系统」 box outside active match time. */
export const NON_MATCH_LOG_CLOCK = '00:00';

/** Standard official match duration in seconds per arena format (7V7=420, 3V3=300, 1V1=120). */
export function getOfficialMatchDurationSeconds(arenaId?: ArenaId): number {
  if (arenaId === 'rmul2027_3v3') return 300;
  if (arenaId === 'rmul2027_1v1') return 120;
  return 420;
}

export function isActiveMatchClockStage(
  stage: MatchStage,
  pausedFromStage?: MatchStage,
  arenaId?: ArenaId,
): boolean {
  if (arenaId === 'lab_flat') return false;
  return (
    stage === MatchStage.InProgress ||
    (stage === MatchStage.Paused && pausedFromStage === MatchStage.InProgress)
  );
}

/** Formats remaining seconds as fixed-width `MM:SS` (`00:00` when `<= 0` or non-finite). */
export function formatSecondsAsMatchClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return NON_MATCH_LOG_CLOCK;
  const clamped = Math.ceil(seconds);
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

/**
 * Unified bottom-left 「系统」 log clock:
 * - Active match (`InProgress`, or `Paused` paused from `InProgress`, excluding `lab_flat`): `MM:SS`.
 * - All non-match stages (`NotStarted`, `Preparation`, `SelfCheck`, `Countdown5s`, non-match `Paused`,
 *   `Settlement`, `lab_flat`, or absent snapshot): unified `00:00`.
 */
export function formatMatchNoticeClock(
  snap?: (Pick<MatchSnapshot, 'stage' | 'phaseRemainingSeconds'> &
    Partial<Pick<MatchSnapshot, 'arenaId' | 'pausedFromStage'>>) | null,
): string {
  if (!snap || !isActiveMatchClockStage(snap.stage, snap.pausedFromStage, snap.arenaId)) {
    return NON_MATCH_LOG_CLOCK;
  }
  return formatSecondsAsMatchClock(snap.phaseRemainingSeconds);
}

/** Official `BattleMessage.OnCurGameProgress`: auto-clear log on entering Prep / Countdown5s / InProgress. */
export function shouldClearNoticesOnStageTransition(
  prevStage: MatchStage | null | undefined,
  nextStage: MatchStage,
  pausedFromStage?: MatchStage,
): boolean {
  if (prevStage === MatchStage.Paused && pausedFromStage === nextStage) return false;
  if (prevStage === null || prevStage === undefined || prevStage === nextStage) return false;
  return (
    nextStage === MatchStage.Preparation ||
    nextStage === MatchStage.Countdown5s ||
    nextStage === MatchStage.InProgress
  );
}
