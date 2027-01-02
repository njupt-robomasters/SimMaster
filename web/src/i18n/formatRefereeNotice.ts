import { MatchStage } from '@/contracts';
import { createLanguageTranslator } from './I18nProvider';
import { formatRobotNotice } from './formatRobotNotice';
import {
  formatSignedDelta,
  isEnglish,
  isRedCardDeferred,
  type FormatRefereeNoticeContext,
  type RefereeNoticePayload,
} from './refereeNoticeLabels';

export {
  formatParticipantNotice,
  formatRefereeRobotLabel,
  type FormatRefereeNoticeContext,
  type RefereeNoticePayload,
} from './refereeNoticeLabels';

function formatClock(seconds: number): string {
  const clamped = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function isBlueTeamTarget(targetId?: number): boolean {
  return targetId === 2 || (typeof targetId === 'number' && targetId >= 100);
}

/**
 * Formats any referee command into a crisp, concrete user-facing under-gold-bar notice
 * showing the exact target and exact adjusted value, plus a `dedupeKey` so rapid stepper
 * clicks coalesce cleanly in place.
 *
 * Semantic severity policy (strict 4-level — NEVER tints red for Red team):
 * - `info` (Blue): general operational/parameter/phase adjustments (including Red team targets)
 * - `success` (Green): positive/restorative actions (revive, force-login, match start/resume)
 * - `warning` (Yellow/Amber): penalties, pauses, verdicts, destructive/negative actions
 * - `error` (Red): reserved strictly for critical system errors & room disconnects (unused here)
 *
 * Returns `null` for unrecognized actions (never emits vague fallbacks or raw slugs).
 */
export function formatRefereeNotice(
  action: string,
  targetId?: number,
  value?: number,
  ctx?: FormatRefereeNoticeContext,
): RefereeNoticePayload | null {
  const norm = typeof action === 'string' ? action.trim().toLowerCase().replace(/_/g, '-') : '';
  if (!norm) return null;

  const en = isEnglish(ctx?.language);
  const t = createLanguageTranslator(en ? 'en-US' : 'zh-CN');
  const prefix = t('web.refNotice.prefix');
  const teamLabel = (isBlue: boolean) => t(isBlue ? 'web.team.blue' : 'web.team.red');
  const snap = ctx?.snapshot ?? null;
  const pre = ctx?.preSnapshot ?? null;
  const finiteVal = typeof value === 'number' && Number.isFinite(value) ? value : null;

  switch (norm) {
    // ── Team & Field Inline Edits ────────────────────────────────────────────
    case 'set-red-base-hp':
    case 'set-blue-base-hp': {
      const isBlue = norm.includes('blue');
      const hp =
        snap && snap.arenaId === 'rmuc2027_7v7'
          ? Math.round(isBlue ? snap.blueBaseHp : snap.redBaseHp)
          : finiteVal !== null
            ? Math.max(0, Math.round(finiteVal))
            : null;
      if (hp === null) return null;
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.baseHpSet', teamLabel(isBlue), hp)}`,
        dedupeKey: `referee:base-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-red-outpost-hp':
    case 'set-blue-outpost-hp': {
      const isBlue = norm.includes('blue');
      const hp =
        snap && snap.arenaId === 'rmuc2027_7v7'
          ? Math.round(isBlue ? snap.blueOutpostHp : snap.redOutpostHp)
          : finiteVal !== null
            ? Math.max(0, Math.round(finiteVal))
            : null;
      if (hp === null) return null;
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.outpostHpSet', teamLabel(isBlue), hp)}`,
        dedupeKey: `referee:outpost-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-red-gold':
    case 'set-blue-gold':
    case 'add-gold': {
      const isBlue = norm === 'add-gold' ? isBlueTeamTarget(targetId) : norm.includes('blue');
      let resolvedGold: number | null = null;
      if (snap) {
        resolvedGold = Math.round(isBlue ? snap.blueGold : snap.redGold);
      } else if (norm === 'add-gold') {
        if (pre) {
          const base = isBlue ? pre.blueGold : pre.redGold;
          resolvedGold = Math.max(0, Math.round(base + (finiteVal ?? 200)));
        }
      } else if (finiteVal !== null) {
        resolvedGold = Math.max(0, Math.round(finiteVal));
      }

      if (resolvedGold !== null) {
        return {
          kind: 'info',
          message: `${prefix}${t('web.refNotice.goldSet', teamLabel(isBlue), resolvedGold)}`,
          dedupeKey: `referee:gold:${isBlue ? 'blue' : 'red'}`,
        };
      }
      const delta = Math.round(finiteVal ?? 200);
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.goldAdjusted', teamLabel(isBlue), formatSignedDelta(delta))}`,
        dedupeKey: `referee:gold:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-match-time': {
      const resolvedSec =
        snap && snap.stage !== MatchStage.Settlement
          ? Math.max(0, Math.round(snap.phaseRemainingSeconds))
          : finiteVal !== null
            ? Math.max(0, Math.round(finiteVal))
            : null;
      if (resolvedSec === null) return null;
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.matchTimeSet', formatClock(resolvedSec))}`,
        dedupeKey: 'referee:match-time',
      };
    }

    case 'set-red-control':
    case 'set-blue-control': {
      const isBlue = norm.includes('blue');
      const ctrl = snap
        ? Math.round(isBlue ? snap.blueControl : snap.redControl)
        : finiteVal !== null
          ? Math.max(0, Math.round(finiteVal))
          : null;
      if (ctrl === null) return null;
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.controlSet', teamLabel(isBlue), ctrl)}`,
        dedupeKey: `referee:control:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-red-score':
    case 'set-blue-score': {
      const isBlue = norm.includes('blue');
      const score = snap
        ? Math.round(isBlue ? snap.blueScore : snap.redScore)
        : finiteVal !== null
          ? Math.max(0, Math.round(finiteVal))
          : null;
      if (score === null) return null;
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.scoreSet', teamLabel(isBlue), score)}`,
        dedupeKey: `referee:score:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-rounds': {
      const cur = snap
        ? Math.max(1, Math.round(snap.currentRound))
        : typeof targetId === 'number' && Number.isFinite(targetId)
          ? Math.max(1, Math.round(targetId))
          : 1;
      const tot = snap
        ? Math.max(cur, Math.round(snap.totalRounds))
        : finiteVal !== null
          ? Math.max(cur, Math.round(finiteVal))
          : Math.max(cur, 3);
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.roundsSet', cur, tot)}`,
        dedupeKey: 'referee:rounds',
      };
    }

    case 'trigger-rune':
    case 'trigger-rune-small':
    case 'trigger-rune-large': {
      const hasTeam = typeof targetId === 'number' && Number.isFinite(targetId) && targetId > 0;
      const isBlue = hasTeam && isBlueTeamTarget(targetId);
      const runeKey =
        norm === 'trigger-rune-large'
          ? 'web.refNotice.runeLarge'
          : norm === 'trigger-rune-small'
            ? 'web.refNotice.runeSmall'
            : 'web.refNotice.runeGeneric';
      const runeLabel = t(runeKey);
      const body = hasTeam
        ? t('web.refNotice.runeTriggeredTeam', teamLabel(isBlue), runeLabel)
        : t('web.refNotice.runeTriggered', runeLabel);
      return {
        kind: 'info',
        message: `${prefix}${body}`,
        dedupeKey: 'referee:power-rune',
      };
    }

    case 'set-base-shield': {
      const isBlue = isBlueTeamTarget(targetId);
      const enabled = (finiteVal ?? 1) > 0;
      return {
        kind: 'info',
        message: `${prefix}${t(
          enabled ? 'web.refNotice.baseShieldEnabled' : 'web.refNotice.baseShieldDisabled',
          teamLabel(isBlue),
        )}`,
        dedupeKey: `referee:base-shield:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'destroy-outpost': {
      const isBlue = isBlueTeamTarget(targetId);
      return {
        kind: 'warning',
        message: `${prefix}${t('web.refNotice.outpostDestroyed', teamLabel(isBlue))}`,
        dedupeKey: `referee:outpost-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    // ── Match Flow & Batch Actions ───────────────────────────────────────────
    case 'start':
    case 'start-match':
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.enteredPrep')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'self-check':
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.enteredSelfCheck')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'countdown-5s':
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.enteredCountdown')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'start-running':
    case 'skip-to-match':
      return {
        kind: 'success',
        message: `${prefix}${t('web.refNotice.matchStarted')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'pause':
      if (snap && snap.stage !== MatchStage.Paused) return null;
      return {
        kind: 'warning',
        message: `${prefix}${t('web.refNotice.matchPaused')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'resume':
      if (snap && pre && pre.stage !== MatchStage.Paused) return null;
      return {
        kind: 'success',
        message: `${prefix}${t('web.refNotice.matchResumed')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'pause-toggle': {
      const isNowPaused = snap
        ? snap.stage === MatchStage.Paused
        : pre
          ? pre.stage !== MatchStage.Paused
          : true;
      return isNowPaused
        ? {
            kind: 'warning',
            message: `${prefix}${t('web.refNotice.matchPaused')}`,
            dedupeKey: 'referee:match-stage',
          }
        : {
            kind: 'success',
            message: `${prefix}${t('web.refNotice.matchResumed')}`,
            dedupeKey: 'referee:match-stage',
          };
    }

    case 'reset':
    case 'reset-match':
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.matchReset')}`,
        dedupeKey: 'referee:match-stage',
      };

    case 'abort': {
      // Convention (RefereeEngine2027.abortMatch & HudConsole):
      // value === 1 -> Red wins (Blue loses), value === 2 -> Blue wins (Red loses), else -> Aborted.
      if (finiteVal === 2) {
        return {
          kind: 'warning',
          message: `${prefix}${t('web.refNotice.redRuledLoss')}`,
          dedupeKey: 'referee:match-stage',
        };
      }
      if (finiteVal === 1) {
        return {
          kind: 'warning',
          message: `${prefix}${t('web.refNotice.blueRuledLoss')}`,
          dedupeKey: 'referee:match-stage',
        };
      }
      return {
        kind: 'warning',
        message: `${prefix}${t('web.refNotice.matchAborted')}`,
        dedupeKey: 'referee:match-stage',
      };
    }

    case 'yellow-both':
      return {
        kind: 'warning',
        message: `${prefix}${t('web.refNotice.yellowBoth')}`,
        dedupeKey: 'referee:batch-penalty',
      };

    case 'revive-all':
      return {
        kind: 'success',
        message: `${prefix}${t('web.refNotice.revivedAll')}`,
        dedupeKey: 'referee:batch-penalty',
      };

    case 'eject-all': {
      const deferred = isRedCardDeferred(snap ?? pre);
      return {
        kind: 'warning',
        message: `${prefix}${t(deferred ? 'web.refNotice.ejectAllDeferred' : 'web.refNotice.ejectedAll')}`,
        dedupeKey: 'referee:batch-penalty',
      };
    }

    default:
      return formatRobotNotice(norm, targetId, finiteVal, ctx, en, prefix);
  }
}
