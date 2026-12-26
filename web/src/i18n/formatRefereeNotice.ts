import { MatchStage, type MatchSnapshot } from '@/contracts';
import type { ToastKind } from '@/store/types';
import { resolveLanguagePreference, type LanguagePreference, type SupportedLanguage } from './I18nProvider';

export interface RefereeNoticePayload {
  kind: ToastKind;
  message: string;
  dedupeKey: string;
  durationMs?: number;
}

export interface FormatRefereeNoticeContext {
  /** Post-execution authoritative snapshot (Solo / Host) for exact clamped values. */
  snapshot?: MatchSnapshot | null;
  /** Pre-execution snapshot (e.g. Guest Admin before Host reply) for relative deltas. */
  preSnapshot?: MatchSnapshot | null;
  /** Active UI language preference (`auto` | `zh-CN` | `en-US`). Defaults to `zh-CN`. */
  language?: LanguagePreference | SupportedLanguage;
  /** Fallback robot ID when a robot-scoped command omits `targetId`. */
  fallbackRobotId?: number;
}

const ROLE_ZH: Readonly<Record<number, string>> = {
  1: '重装',
  2: '工程',
  3: '步兵',
  4: '步兵',
  5: '步兵',
  6: '空中',
  7: '哨兵',
};

const ROLE_EN: Readonly<Record<number, string>> = {
  1: 'Hero',
  2: 'Engineer',
  3: 'Infantry',
  4: 'Infantry',
  5: 'Infantry',
  6: 'Aerial',
  7: 'Sentry',
};

function isEnglish(lang?: LanguagePreference | SupportedLanguage): boolean {
  if (!lang) return false;
  if (lang === 'en-US') return true;
  if (lang === 'zh-CN') return false;
  return resolveLanguagePreference(lang) === 'en-US';
}

export function formatRefereeRobotLabel(robotId: number, en = false): string {
  const safeId = Number.isFinite(robotId) && robotId > 0 ? Math.trunc(robotId) : 3;
  const isBlue = safeId >= 100;
  const slot = safeId % 100;
  if (en) {
    const side = isBlue ? 'Blue' : 'Red';
    const role = ROLE_EN[slot] ?? `Unit ${slot}`;
    return `${side} ${slot} ${role}`;
  }
  const side = isBlue ? '蓝' : '红';
  const role = ROLE_ZH[slot] ?? `单位${slot}`;
  return `${side} ${slot} ${role}`;
}

function formatClock(seconds: number): string {
  const clamped = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function resolveRobotId(targetId?: number, ctx?: FormatRefereeNoticeContext): number {
  if (typeof targetId === 'number' && Number.isFinite(targetId) && targetId > 0) {
    return Math.trunc(targetId);
  }
  if (ctx?.fallbackRobotId && ctx.fallbackRobotId > 0) {
    return Math.trunc(ctx.fallbackRobotId);
  }
  return 3;
}

function findRobot(snapshot: MatchSnapshot | null | undefined, robotId: number) {
  return snapshot?.robots.find((r) => r.robotId === robotId);
}

function isBlueTeamTarget(targetId?: number): boolean {
  return targetId === 2 || (typeof targetId === 'number' && targetId >= 100);
}

function formatSignedDelta(delta: number): string {
  const rounded = Math.round(delta);
  return rounded >= 0 ? `+${rounded}` : `${rounded}`;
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
  const snap = ctx?.snapshot ?? null;
  const pre = ctx?.preSnapshot ?? null;
  const finiteVal = typeof value === 'number' && Number.isFinite(value) ? value : null;

  switch (norm) {
    // ── Robot HP ─────────────────────────────────────────────────────────────
    case 'set-hp':
    case 'set-robot-hp':
    case 'adjust-hp': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId);
      const preRobot = findRobot(pre, robotId);
      let resolvedHp: number | null = null;
      if (postRobot) {
        resolvedHp = Math.round(postRobot.hp);
      } else if (norm === 'adjust-hp') {
        if (preRobot && finiteVal !== null) {
          resolvedHp = Math.max(0, Math.min(preRobot.maxHp, Math.round(preRobot.hp + finiteVal)));
        }
      } else if (finiteVal !== null) {
        resolvedHp = Math.max(0, Math.round(finiteVal));
      }

      if (resolvedHp !== null) {
        return {
          kind: 'info',
          message: en ? `${label} HP set to ${resolvedHp}` : `${label} 血量已调至 ${resolvedHp}`,
          dedupeKey: `referee:hp:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        const deltaText = formatSignedDelta(finiteVal);
        return {
          kind: 'info',
          message: en ? `${label} HP adjusted ${deltaText}` : `${label} 血量已调整 ${deltaText}`,
          dedupeKey: `referee:hp:${robotId}`,
        };
      }
      return null;
    }

    case 'full-hp': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId) ?? findRobot(pre, robotId);
      const maxHp = postRobot ? Math.round(postRobot.maxHp) : null;
      return {
        kind: 'success',
        message:
          maxHp !== null
            ? en
              ? `${label} HP restored to ${maxHp}`
              : `${label} 血量已调至满血 (${maxHp})`
            : en
              ? `${label} HP restored to full`
              : `${label} 已恢复满血`,
        dedupeKey: `referee:hp:${robotId}`,
      };
    }

    // ── Robot Max HP ─────────────────────────────────────────────────────────
    case 'set-max-hp':
    case 'set-robot-max-hp':
    case 'adjust-max-hp': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId);
      const preRobot = findRobot(pre, robotId);
      let resolvedMaxHp: number | null = null;
      if (postRobot) {
        resolvedMaxHp = Math.round(postRobot.maxHp);
      } else if (norm === 'adjust-max-hp') {
        if (preRobot && finiteVal !== null) {
          resolvedMaxHp = Math.max(1, Math.min(5000, Math.round(preRobot.maxHp + finiteVal)));
        }
      } else if (finiteVal !== null) {
        resolvedMaxHp = Math.max(1, Math.round(finiteVal));
      }

      if (resolvedMaxHp !== null) {
        return {
          kind: 'info',
          message: en
            ? `${label} max HP set to ${resolvedMaxHp}`
            : `${label} 血量上限已调至 ${resolvedMaxHp}`,
          dedupeKey: `referee:max-hp:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        const deltaText = formatSignedDelta(finiteVal);
        return {
          kind: 'info',
          message: en
            ? `${label} max HP adjusted ${deltaText}`
            : `${label} 血量上限已调整 ${deltaText}`,
          dedupeKey: `referee:max-hp:${robotId}`,
        };
      }
      return null;
    }

    // ── Robot Chassis Power Limit ────────────────────────────────────────────
    case 'set-power-limit':
    case 'set-robot-power':
    case 'adjust-power-limit': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId);
      const preRobot = findRobot(pre, robotId);
      let resolvedWatts: number | null = null;
      if (postRobot) {
        resolvedWatts = Math.round(postRobot.chassisPowerLimitWatts);
      } else if (norm === 'adjust-power-limit') {
        if (preRobot && finiteVal !== null) {
          resolvedWatts = Math.max(
            10,
            Math.min(500, Math.round(preRobot.chassisPowerLimitWatts + finiteVal)),
          );
        }
      } else if (finiteVal !== null) {
        resolvedWatts = Math.max(10, Math.round(finiteVal));
      }

      if (resolvedWatts !== null) {
        return {
          kind: 'info',
          message: en
            ? `${label} chassis power set to ${resolvedWatts} W`
            : `${label} 底盘功率已调至 ${resolvedWatts} W`,
          dedupeKey: `referee:power:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        const deltaText = formatSignedDelta(finiteVal);
        return {
          kind: 'info',
          message: en
            ? `${label} chassis power adjusted ${deltaText} W`
            : `${label} 底盘功率已调整 ${deltaText} W`,
          dedupeKey: `referee:power:${robotId}`,
        };
      }
      return null;
    }

    // ── Robot Heat Limit ─────────────────────────────────────────────────────
    case 'set-heat-limit':
    case 'set-robot-heat-limit': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId);
      const resolvedHeatLimit = postRobot
        ? Math.round(postRobot.heatLimit)
        : finiteVal !== null
          ? Math.max(10, Math.min(5000, Math.round(finiteVal)))
          : null;
      if (resolvedHeatLimit === null) return null;
      return {
        kind: 'info',
        message: en
          ? `${label} heat limit set to ${resolvedHeatLimit}`
          : `${label} 热量上限已调至 ${resolvedHeatLimit}`,
        dedupeKey: `referee:heat-limit:${robotId}`,
      };
    }

    // ── Robot Cooling Rate ───────────────────────────────────────────────────
    case 'set-cooling-rate':
    case 'set-cooling':
    case 'set-robot-cooling': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId);
      const resolvedCooling = postRobot
        ? Math.round(postRobot.coolingRate)
        : finiteVal !== null
          ? Math.max(0, Math.min(2000, Math.round(finiteVal)))
          : null;
      if (resolvedCooling === null) return null;
      return {
        kind: 'info',
        message: en
          ? `${label} cooling rate set to ${resolvedCooling} /s`
          : `${label} 冷却速率已调至 ${resolvedCooling} /s`,
        dedupeKey: `referee:cooling-rate:${robotId}`,
      };
    }

    // ── Robot Level ──────────────────────────────────────────────────────────
    case 'set-level':
    case 'set-robot-level': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const postRobot = findRobot(snap, robotId);
      const resolvedLevel = postRobot
        ? Math.round(postRobot.level)
        : finiteVal !== null
          ? Math.max(1, Math.min(10, Math.round(finiteVal)))
          : null;
      if (resolvedLevel === null) return null;
      return {
        kind: 'info',
        message: en
          ? `${label} level set to Lv.${resolvedLevel}`
          : `${label} 等级已调至 Lv.${resolvedLevel}`,
        dedupeKey: `referee:level:${robotId}`,
      };
    }

    // ── Robot Cards / Revive / Reset / Online / Spawn ────────────────────────
    case 'yellow-card': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'warning',
        message: en ? `${label} issued yellow card` : `${label} 已判罚黄牌`,
        dedupeKey: `referee:card:${robotId}`,
      };
    }

    case 'red-card':
    case 'eject-robot': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'warning',
        message: en ? `${label} ejected by red card` : `${label} 已判罚红牌罚下`,
        dedupeKey: `referee:card:${robotId}`,
      };
    }

    case 'revive':
    case 'revive-robot': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'success',
        message: en ? `${label} revived` : `${label} 已复活`,
        dedupeKey: `referee:revive:${robotId}`,
      };
    }

    case 'reset-robot': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'info',
        message: en ? `${label} reset` : `${label} 已重置`,
        dedupeKey: `referee:reset:${robotId}`,
      };
    }

    case 'force-login-robot': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'success',
        message: en ? `${label} force-logged in` : `${label} 已强制上线`,
        dedupeKey: `referee:login:${robotId}`,
      };
    }

    case 'teleport-spawn':
    case 'return-spawn': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'info',
        message: en ? `${label} returned to spawn` : `${label} 已回出生点`,
        dedupeKey: `referee:spawn:${robotId}`,
      };
    }

    case 'overpower': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      return {
        kind: 'warning',
        message: en ? `${label} chassis overpower triggered` : `${label} 已触发底盘超功率`,
        dedupeKey: `referee:overpower:${robotId}`,
      };
    }

    case 'damage': {
      const robotId = resolveRobotId(targetId, ctx);
      const label = formatRefereeRobotLabel(robotId, en);
      const dmg = finiteVal !== null ? Math.max(0, Math.round(finiteVal)) : null;
      return {
        kind: 'warning',
        message:
          dmg !== null
            ? en
              ? `${label} dealt ${dmg} damage`
              : `${label} 已施加 ${dmg} 点伤害`
            : en
              ? `${label} dealt test damage`
              : `${label} 已施加测试伤害`,
        dedupeKey: `referee:hp:${robotId}`,
      };
    }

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
          ? `${isBlue ? 'Blue' : 'Red'} base HP set to ${hp}`
          : `${isBlue ? '蓝方' : '红方'}基地血量已调至 ${hp}`,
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
          ? `${isBlue ? 'Blue' : 'Red'} outpost HP set to ${hp}`
          : `${isBlue ? '蓝方' : '红方'}前哨站血量已调至 ${hp}`,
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
            ? `${isBlue ? 'Blue' : 'Red'} gold set to ${resolvedGold}`
            : `${isBlue ? '蓝方' : '红方'}金币已调至 ${resolvedGold}`,
          dedupeKey: `referee:gold:${isBlue ? 'blue' : 'red'}`,
        };
      }
      const delta = Math.round(finiteVal ?? 200);
      const deltaText = formatSignedDelta(delta);
      return {
        kind: 'info',
        message: en
          ? `${isBlue ? 'Blue' : 'Red'} gold adjusted ${deltaText}`
          : `${isBlue ? '蓝方' : '红方'}金币已调整 ${deltaText}`,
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
        message: en ? `Match time remaining set to ${clock}` : `比赛剩余时间已调至 ${clock}`,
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
          ? `${isBlue ? 'Blue' : 'Red'} control set to ${ctrl}`
          : `${isBlue ? '蓝方' : '红方'}控制度已调至 ${ctrl}`,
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
          ? `${isBlue ? 'Blue' : 'Red'} wins set to ${score}`
          : `${isBlue ? '蓝方' : '红方'}胜场已调至 ${score}`,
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
        message: en ? `Match round set to ${cur}/${tot}` : `比赛局数已调至 第 ${cur}/${tot} 局`,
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
        message: en ? `${teamEn}${runeEn} triggered` : `已触发${teamZh}${runeZh}`,
        dedupeKey: 'referee:power-rune',
      };
    }

    case 'set-base-shield': {
      const isBlue = isBlueTeamTarget(targetId);
      const enabled = (finiteVal ?? 1) > 0;
      return {
        kind: 'info',
        message: en
          ? `${isBlue ? 'Blue' : 'Red'} base shield ${enabled ? 'enabled' : 'disabled'}`
          : `${isBlue ? '蓝方' : '红方'}基地护盾已${enabled ? '开启' : '关闭'}`,
        dedupeKey: `referee:base-shield:${isBlue ? 'blue' : 'red'}`,
      };
    }

    case 'destroy-outpost': {
      const isBlue = isBlueTeamTarget(targetId);
      return {
        kind: 'warning',
        message: en
          ? `${isBlue ? 'Blue' : 'Red'} outpost destroyed`
          : `${isBlue ? '蓝方' : '红方'}前哨站已摧毁`,
        dedupeKey: `referee:outpost-hp:${isBlue ? 'blue' : 'red'}`,
      };
    }

    // ── Match Flow & Batch Actions ───────────────────────────────────────────
    case 'start':
    case 'start-match':
    case 'start-prep':
      return {
        kind: 'info',
        message: en ? 'Entered preparation phase' : '已进入准备阶段',
        dedupeKey: 'referee:match-stage',
      };

    case 'self-check':
      return {
        kind: 'info',
        message: en ? 'Entered 15s self-check' : '已进入 15 秒自检阶段',
        dedupeKey: 'referee:match-stage',
      };

    case 'countdown-5s':
      return {
        kind: 'info',
        message: en ? 'Entered 5s countdown' : '已进入 5 秒倒计时',
        dedupeKey: 'referee:match-stage',
      };

    case 'start-running':
    case 'skip-to-match':
      return {
        kind: 'success',
        message: en ? 'Match started' : '已直接开始比赛',
        dedupeKey: 'referee:match-stage',
      };

    case 'pause':
      return {
        kind: 'warning',
        message: en ? 'Match paused' : '比赛已暂停',
        dedupeKey: 'referee:match-stage',
      };

    case 'resume':
      return {
        kind: 'success',
        message: en ? 'Match resumed' : '比赛已恢复',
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
            message: en ? 'Match paused' : '比赛已暂停',
            dedupeKey: 'referee:match-stage',
          }
        : {
            kind: 'success',
            message: en ? 'Match resumed' : '比赛已恢复',
            dedupeKey: 'referee:match-stage',
          };
    }

    case 'reset':
    case 'reset-match':
      return {
        kind: 'info',
        message: en ? 'Match reset' : '比赛已重置',
        dedupeKey: 'referee:match-stage',
      };

    case 'abort':
    case 'verdict': {
      // Convention (RefereeEngine2027.abortMatch & HudConsole):
      // value === 1 -> Red wins (Blue loses), value === 2 -> Blue wins (Red loses), else -> Aborted.
      if (finiteVal === 2) {
        return {
          kind: 'warning',
          message: en ? 'Red ruled loss' : '已判定红方负',
          dedupeKey: 'referee:match-stage',
        };
      }
      if (finiteVal === 1) {
        return {
          kind: 'warning',
          message: en ? 'Blue ruled loss' : '已判定蓝方负',
          dedupeKey: 'referee:match-stage',
        };
      }
      return {
        kind: 'warning',
        message: en ? 'Match aborted' : '已中止比赛',
        dedupeKey: 'referee:match-stage',
      };
    }

    case 'yellow-both':
    case 'both-yellow':
      return {
        kind: 'warning',
        message: en ? 'Yellow card issued to both teams' : '已向双方判罚黄牌',
        dedupeKey: 'referee:batch-penalty',
      };

    case 'revive-all':
      return {
        kind: 'success',
        message: en ? 'All robots revived' : '已复活全部战车',
        dedupeKey: 'referee:batch-penalty',
      };

    case 'eject-all':
      return {
        kind: 'warning',
        message: en ? 'All robots ejected' : '已罚下全部战车',
        dedupeKey: 'referee:batch-penalty',
      };

    default:
      return null;
  }
}
