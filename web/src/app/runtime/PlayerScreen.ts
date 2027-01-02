import { MatchStage, type MatchRobotSnapshot } from '@/contracts';
import { formatRefereeRobotLabel, getActiveRuntimeLanguage, resolveLanguagePreference, type LanguagePreference } from '@/i18n';

export type ExtendedPenaltyRobotSnapshot = MatchRobotSnapshot & {
  isEjected?: boolean;
};

export interface ViewportPenaltyScreenState {
  kind: 'yellow' | 'red';
  offenderLabel: string;
  robotName: string;
  penaltyPercent: number;
  remainingSeconds: number;
  yellowCards?: number;
  isDual?: boolean;
  offenderRobotId?: number;
  isOffender?: boolean;
  isTeammateOffender?: boolean;
}

export function derivePenaltyScreenState(
  robot: ExtendedPenaltyRobotSnapshot | undefined,
  language?: LanguagePreference,
): ViewportPenaltyScreenState | null {
  if (!robot) return null;
  const en = (language !== undefined ? resolveLanguagePreference(language) : getActiveRuntimeLanguage('zh-CN')) === 'en-US';

  // Official Red Card (`ServerKillMask`): grayscale-only FPV + compact ejected plaque (ZERO opaque blackout).
  // A third yellow in self-check schedules an ejection for match start.
  if (robot.isRedCardEjected || robot.isEjected) {
    const slot = robot.robotId % 100;
    const offenderLabel = `${robot.robotId < 100 ? 'R' : 'B'}${slot}`;
    const robotName = formatRefereeRobotLabel(robot.robotId, en);
    return {
      kind: 'red',
      offenderLabel,
      robotName,
      penaltyPercent: 100,
      remainingSeconds: 0,
      yellowCards: robot.yellowCards,
      offenderRobotId: robot.robotId,
      isOffender: true,
    };
  }

  const blockSec =
    typeof robot.screenBlockSeconds === 'number' && Number.isFinite(robot.screenBlockSeconds)
      ? robot.screenBlockSeconds
      : 0;
  if (blockSec <= 0) return null;

  const isDual = robot.penaltyOffenderId === 0;
  const offenderId =
    typeof robot.penaltyOffenderId === 'number' && robot.penaltyOffenderId > 0
      ? Math.trunc(robot.penaltyOffenderId)
      : robot.robotId;
  const slot = offenderId % 100;
  const offenderLabel = isDual ? '' : `${offenderId < 100 ? 'R' : 'B'}${slot}`;
  const robotName = formatRefereeRobotLabel(offenderId, en);
  const rawPct =
    typeof robot.penaltyPercent === 'number' && Number.isFinite(robot.penaltyPercent) && robot.penaltyPercent > 0
      ? Math.round(robot.penaltyPercent)
      : 15;

  const isOffender = !isDual && offenderId === robot.robotId;

  return {
    kind: 'yellow',
    offenderLabel,
    robotName,
    penaltyPercent: rawPct,
    remainingSeconds: blockSec,
    yellowCards: robot.yellowCards,
    isDual,
    offenderRobotId: isDual ? 0 : offenderId,
    isOffender,
    isTeammateOffender: !isDual && !isOffender,
  };
}

/** The active seated player's competition screen. Spectator targets never supply this robot. */
export function playerScreenMask(
  stage: MatchStage,
  robot: MatchRobotSnapshot | undefined,
  penalty = derivePenaltyScreenState(robot),
): 'red' | 'yellow' | 'respawn' | null {
  if (stage === MatchStage.Settlement) return null;
  if (penalty?.kind === 'red') return 'red';
  if (penalty?.kind === 'yellow' && penalty.remainingSeconds > 0) return 'yellow';
  return robot?.isOnline && !robot.isAlive && !robot.isRedCardEjected ? 'respawn' : null;
}
