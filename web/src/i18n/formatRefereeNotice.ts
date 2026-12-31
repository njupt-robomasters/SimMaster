import { MatchStage } from '@/contracts';
import { formatRobotNotice } from './formatRobotNotice';
import {
  formatSignedDelta,
  isEnglish,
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
 * Returns `null` for unrecognized actions (never emits vague `"已执行裁判指令"` or raw slugs).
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
  const prefix = en ? 'Referee: ' : '裁判指令：';
  const snap = ctx?.snapshot ?? null;
  const pre = ctx?.preSnapshot ?? null;
  const finiteVal = typeof value === 'number' && Number.isFinite(value) ? value : null;

  switch (norm) {
    // ── Team & Field Inline Edits ────────────────────────────────────────────
    case 'set-red-base-hp':
    case 'edit-red-base-hp':
    case 'set-blue-base-hp':
    case 'edit-blue-base-hp': {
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
        message: en
          ? `${prefix}${isBlue ? 'Blue' : 'Red'} base HP set to ${hp}`
          : `${prefix}${isBlue ? '蓝方' : '红方'}基地血量已调至 ${hp}`,
        dedupeKey: `referee:base-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-red-outpost-hp':
    case 'edit-red-outpost-hp':
    case 'set-blue-outpost-hp':
    case 'edit-blue-outpost-hp': {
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
        message: en
          ? `${prefix}${isBlue ? 'Blue' : 'Red'} outpost HP set to ${hp}`
          : `${prefix}${isBlue ? '蓝方' : '红方'}前哨站血量已调至 ${hp}`,
        dedupeKey: `referee:outpost-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-red-gold':
    case 'edit-red-gold':
    case 'set-blue-gold':
    case 'edit-blue-gold':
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
          message: en
            ? `${prefix}${isBlue ? 'Blue' : 'Red'} gold set to ${resolvedGold}`
            : `${prefix}${isBlue ? '蓝方' : '红方'}金币已调至 ${resolvedGold}`,
          dedupeKey: `referee:gold:${isBlue ? 'blue' : 'red'}`,
        };
      }
      const delta = Math.round(finiteVal ?? 200);
      const deltaText = formatSignedDelta(delta);
      return {
        kind: 'info',
        message: en
          ? `${prefix}${isBlue ? 'Blue' : 'Red'} gold adjusted ${deltaText}`
          : `${prefix}${isBlue ? '蓝方' : '红方'}金币已调整 ${deltaText}`,
        dedupeKey: `referee:gold:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-match-time':
    case 'edit-match-time': {
      const resolvedSec =
        snap && snap.stage !== MatchStage.Settlement
          ? Math.max(0, Math.round(snap.phaseRemainingSeconds))
          : finiteVal !== null
            ? Math.max(0, Math.round(finiteVal))
            : null;
      if (resolvedSec === null) return null;
      const clock = formatClock(resolvedSec);
      return {
        kind: 'info',
        message: en
          ? `${prefix}Match time remaining set to ${clock}`
          : `${prefix}比赛剩余时间已调至 ${clock}`,
        dedupeKey: 'referee:match-time',
      };
    }

    case 'set-red-control':
    case 'edit-red-control':
    case 'set-blue-control':
    case 'edit-blue-control': {
      const isBlue = norm.includes('blue');
      const ctrl = snap
        ? Math.round(isBlue ? snap.blueControl : snap.redControl)
        : finiteVal !== null
          ? Math.max(0, Math.round(finiteVal))
          : null;
      if (ctrl === null) return null;
      return {
        kind: 'info',
        message: en
          ? `${prefix}${isBlue ? 'Blue' : 'Red'} control set to ${ctrl}`
          : `${prefix}${isBlue ? '蓝方' : '红方'}控制度已调至 ${ctrl}`,
        dedupeKey: `referee:control:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'set-red-score':
    case 'edit-red-score':
    case 'set-blue-score':
    case 'edit-blue-score': {
      const isBlue = norm.includes('blue');
      const score = snap
        ? Math.round(isBlue ? snap.blueScore : snap.redScore)
        : finiteVal !== null
          ? Math.max(0, Math.round(finiteVal))
          : null;
      if (score === null) return null;
      return {
        kind: 'info',
        message: en
          ? `${prefix}${isBlue ? 'Blue' : 'Red'} wins set to ${score}`
          : `${prefix}${isBlue ? '蓝方' : '红方'}胜场已调至 ${score}`,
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
        message: en
          ? `${prefix}Match round set to ${cur}/${tot}`
          : `${prefix}比赛局数已调至 第 ${cur}/${tot} 局`,
        dedupeKey: 'referee:rounds',
      };
    }

    case 'trigger-rune':
    case 'trigger-rune-small':
    case 'trigger-rune-large': {
      const hasTeam = typeof targetId === 'number' && Number.isFinite(targetId) && targetId > 0;
      const isBlue = hasTeam && isBlueTeamTarget(targetId);
      const teamZh = hasTeam ? (isBlue ? '蓝方' : '红方') : '';
      const teamEn = hasTeam ? (isBlue ? 'Blue ' : 'Red ') : '';
      const runeZh =
        norm === 'trigger-rune-large'
          ? '大能量机关'
          : norm === 'trigger-rune-small'
            ? '小能量机关'
            : '能量机关';
      const runeEn =
        norm === 'trigger-rune-large'
          ? 'Large Power Rune'
          : norm === 'trigger-rune-small'
            ? 'Small Power Rune'
            : 'Power Rune';
      return {
        kind: 'info',
        message: en ? `${prefix}Triggered ${teamEn}${runeEn}` : `${prefix}已触发${teamZh}${runeZh}`,
        dedupeKey: 'referee:power-rune',
      };
    }

    case 'set-base-shield': {
      const isBlue = isBlueTeamTarget(targetId);
      const enabled = (finiteVal ?? 1) > 0;
      return {
        kind: 'info',
        message: en
          ? `${prefix}${isBlue ? 'Blue' : 'Red'} base shield ${enabled ? 'enabled' : 'disabled'}`
          : `${prefix}${isBlue ? '蓝方' : '红方'}基地护盾已${enabled ? '开启' : '关闭'}`,
        dedupeKey: `referee:base-shield:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'destroy-outpost': {
      const isBlue = isBlueTeamTarget(targetId);
      return {
        kind: 'warning',
        message: en
          ? `${prefix}Destroyed ${isBlue ? 'Blue' : 'Red'} outpost`
          : `${prefix}已摧毁${isBlue ? '蓝方' : '红方'}前哨站`,
        dedupeKey: `referee:outpost-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    // ── Match Flow & Batch Actions ───────────────────────────────────────────
    case 'start':
    case 'start-match':
    case 'start-prep':
      return {
        kind: 'info',
        message: en ? `${prefix}Entered preparation phase` : `${prefix}已进入准备阶段`,
        dedupeKey: 'referee:match-stage',
      };

    case 'self-check':
      return {
        kind: 'info',
        message: en ? `${prefix}Entered 15s self-check` : `${prefix}已进入 15 秒自检阶段`,
        dedupeKey: 'referee:match-stage',
      };

    case 'countdown-5s':
      return {
        kind: 'info',
        message: en ? `${prefix}Entered 5s countdown` : `${prefix}已进入 5 秒倒计时`,
        dedupeKey: 'referee:match-stage',
      };

    case 'start-running':
    case 'skip-to-match':
      return {
        kind: 'success',
        message: en ? `${prefix}Match started` : `${prefix}已直接开始比赛`,
        dedupeKey: 'referee:match-stage',
      };

    case 'pause':
      return {
        kind: 'warning',
        message: en ? `${prefix}Match paused` : `${prefix}已暂停比赛`,
        dedupeKey: 'referee:match-stage',
      };

    case 'resume':
      return {
        kind: 'success',
        message: en ? `${prefix}Match resumed` : `${prefix}已恢复比赛`,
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
            message: en ? `${prefix}Match paused` : `${prefix}已暂停比赛`,
            dedupeKey: 'referee:match-stage',
          }
        : {
            kind: 'success',
            message: en ? `${prefix}Match resumed` : `${prefix}已恢复比赛`,
            dedupeKey: 'referee:match-stage',
          };
    }

    case 'reset':
    case 'reset-match':
      return {
        kind: 'info',
        message: en ? `${prefix}Match reset` : `${prefix}已重置比赛`,
        dedupeKey: 'referee:match-stage',
      };

    case 'abort':
    case 'verdict': {
      // Convention (RefereeEngine2027.abortMatch & HudConsole):
      // value === 1 -> Red wins (Blue loses), value === 2 -> Blue wins (Red loses), else -> Aborted.
      if (finiteVal === 2) {
        return {
          kind: 'warning',
          message: en ? `${prefix}Red ruled loss` : `${prefix}已判定红方负`,
          dedupeKey: 'referee:match-stage',
        };
      }
      if (finiteVal === 1) {
        return {
          kind: 'warning',
          message: en ? `${prefix}Blue ruled loss` : `${prefix}已判定蓝方负`,
          dedupeKey: 'referee:match-stage',
        };
      }
      return {
        kind: 'warning',
        message: en ? `${prefix}Match aborted` : `${prefix}已中止比赛`,
        dedupeKey: 'referee:match-stage',
      };
    }

    case 'yellow-both':
    case 'both-yellow':
      return {
        kind: 'warning',
        message: en ? `${prefix}Issued yellow card to both teams` : `${prefix}已向双方判罚黄牌`,
        dedupeKey: 'referee:batch-penalty',
      };

    case 'revive-all':
      return {
        kind: 'success',
        message: en ? `${prefix}Revived all robots` : `${prefix}已复活全部战车`,
        dedupeKey: 'referee:batch-penalty',
      };

    case 'eject-all':
      return {
        kind: 'warning',
        message: en ? `${prefix}Ejected all robots` : `${prefix}已罚下全部战车`,
        dedupeKey: 'referee:batch-penalty',
      };

    default:
      return formatRobotNotice(norm, targetId, finiteVal, ctx, en, prefix);
  }
}
