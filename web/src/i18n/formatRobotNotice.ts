import type { MatchSnapshot } from '@/contracts';
import {
  formatRefereeRobotLabel,
  formatSignedDelta,
  isRedCardDeferred,
  type FormatRefereeNoticeContext,
  type RefereeNoticePayload,
} from './refereeNoticeLabels';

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

export function formatRobotNotice(
  norm: string,
  targetId: number | undefined,
  finiteVal: number | null,
  ctx: FormatRefereeNoticeContext | undefined,
  en: boolean,
  prefix: string,
): RefereeNoticePayload | null {
  const robotId = resolveRobotId(targetId, ctx);
  const label = formatRefereeRobotLabel(robotId, en);
  const snap = ctx?.snapshot;
  const pre = ctx?.preSnapshot;
  switch (norm) {
    // ── Robot HP ─────────────────────────────────────────────────────────────
    case 'set-hp':
    case 'set-robot-hp':
    case 'adjust-hp': {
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
          message: en
            ? `${prefix}${label} HP set to ${resolvedHp}`
            : `${prefix}${label} 血量已调至 ${resolvedHp}`,
          dedupeKey: `referee:hp:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        const deltaText = formatSignedDelta(finiteVal);
        return {
          kind: 'info',
          message: en
            ? `${prefix}${label} HP adjusted ${deltaText}`
            : `${prefix}${label} 血量已调整 ${deltaText}`,
          dedupeKey: `referee:hp:${robotId}`,
        };
      }
      return null;
    }

    case 'full-hp': {
      const postRobot = findRobot(snap, robotId) ?? findRobot(pre, robotId);
      const maxHp = postRobot ? Math.round(postRobot.maxHp) : null;
      return {
        kind: 'success',
        message:
          maxHp !== null
            ? en
              ? `${prefix}${label} HP restored to full (${maxHp})`
              : `${prefix}${label} 血量已回满（${maxHp}）`
            : en
              ? `${prefix}${label} HP restored to full`
              : `${prefix}${label} 血量已回满`,
        dedupeKey: `referee:hp:${robotId}`,
      };
    }

    // ── Robot Max HP ─────────────────────────────────────────────────────────
    case 'set-max-hp':
    case 'set-robot-max-hp':
    case 'adjust-max-hp': {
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
            ? `${prefix}${label} max HP set to ${resolvedMaxHp}`
            : `${prefix}${label} 血量上限已调至 ${resolvedMaxHp}`,
          dedupeKey: `referee:max-hp:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        const deltaText = formatSignedDelta(finiteVal);
        return {
          kind: 'info',
          message: en
            ? `${prefix}${label} max HP adjusted ${deltaText}`
            : `${prefix}${label} 血量上限已调整 ${deltaText}`,
          dedupeKey: `referee:max-hp:${robotId}`,
        };
      }
      return null;
    }

    // ── Robot Chassis Power Limit ────────────────────────────────────────────
    case 'set-power-limit':
    case 'set-robot-power':
    case 'adjust-power-limit': {
      const postRobot = findRobot(snap, robotId);
      const preRobot = findRobot(pre, robotId);
      let resolvedWatts: number | null = null;
      if (postRobot) {
        resolvedWatts = Math.round(postRobot.chassisPowerLimitWatts);
      } else if (norm === 'adjust-power-limit') {
        if (preRobot && finiteVal !== null) {
          resolvedWatts = Math.max(
            10,
            Math.min(65535, Math.round(preRobot.chassisPowerLimitWatts + finiteVal)),
          );
        }
      } else if (finiteVal !== null) {
        resolvedWatts = Math.max(10, Math.min(65535, Math.round(finiteVal)));
      }

      if (resolvedWatts !== null) {
        return {
          kind: 'info',
          message: en
            ? `${prefix}${label} chassis power set to ${resolvedWatts} W`
            : `${prefix}${label} 底盘功率已调至 ${resolvedWatts} W`,
          dedupeKey: `referee:power:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        const deltaText = formatSignedDelta(finiteVal);
        return {
          kind: 'info',
          message: en
            ? `${prefix}${label} chassis power adjusted ${deltaText} W`
            : `${prefix}${label} 底盘功率已调整 ${deltaText} W`,
          dedupeKey: `referee:power:${robotId}`,
        };
      }
      return null;
    }

    // ── Robot Heat Limit ─────────────────────────────────────────────────────
    case 'set-heat-limit':
    case 'set-robot-heat-limit': {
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
          ? `${prefix}${label} heat limit set to ${resolvedHeatLimit}`
          : `${prefix}${label} 热量上限已调至 ${resolvedHeatLimit}`,
        dedupeKey: `referee:heat-limit:${robotId}`,
      };
    }

    // ── Robot Cooling Rate ───────────────────────────────────────────────────
    case 'set-cooling-rate':
    case 'set-cooling':
    case 'set-robot-cooling': {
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
          ? `${prefix}${label} cooling rate set to ${resolvedCooling} /s`
          : `${prefix}${label} 冷却速率已调至 ${resolvedCooling} /s`,
        dedupeKey: `referee:cooling-rate:${robotId}`,
      };
    }

    // ── Robot Level ──────────────────────────────────────────────────────────
    case 'set-level':
    case 'set-robot-level': {
      const postRobot = findRobot(snap, robotId);
      const preRobot = findRobot(pre, robotId);
      const resolvedLevel = postRobot
        ? Math.round(postRobot.level)
        : finiteVal !== null
          ? Math.max(1, Math.min(10, Math.round(finiteVal)))
          : null;
      if (resolvedLevel === null) return null;
      const wasDown = Boolean(preRobot && (!preRobot.isAlive || preRobot.isRedCardEjected));
      const fullHp = postRobot ? Math.round(postRobot.maxHp) : null;
      const hpSuffixZh =
        fullHp !== null
          ? wasDown
            ? `（已复活并回满血量至 ${fullHp}）`
            : `（血量回满至 ${fullHp}）`
          : wasDown
            ? '（已复活并回满血量）'
            : '（血量回满）';
      const hpSuffixEn =
        fullHp !== null
          ? wasDown
            ? ` (revived at full HP ${fullHp})`
            : ` (HP restored to ${fullHp})`
          : wasDown
            ? ' (revived at full HP)'
            : ' (HP restored to full)';
      return {
        kind: 'info',
        message: en
          ? `${prefix}${label} level set to Lv.${resolvedLevel}${hpSuffixEn}`
          : `${prefix}${label} 等级已调至 Lv.${resolvedLevel}${hpSuffixZh}`,
        dedupeKey: `referee:level:${robotId}`,
      };
    }

    // ── Robot Cards / Revive / Reset / Online / Spawn ────────────────────────
    case 'yellow-card': {
      const postRobot = findRobot(snap, robotId);
      const preRobot = findRobot(pre, robotId);
      const escalatedToRed = Boolean(
        postRobot?.isRedCardEjected ||
          (postRobot && postRobot.yellowCards >= 3) ||
          (!postRobot && preRobot && !preRobot.isRedCardEjected && preRobot.yellowCards >= 2),
      );
      if (escalatedToRed) {
        const deferred = isRedCardDeferred(snap ?? pre, robotId);
        return {
          kind: 'warning',
          message: deferred
            ? en
              ? `${prefix}${label} reached 3 yellow cards and will be ejected at match start`
              : `${prefix}${label} 累计 3 次黄牌，开赛时罚下`
            : en
              ? `${prefix}${label} reached 3 yellow cards and was ejected by red card`
              : `${prefix}${label} 累计 3 次黄牌，已红牌罚下`,
          dedupeKey: `referee:card:${robotId}`,
        };
      }
      const cardCount =
        postRobot && postRobot.yellowCards > 0
          ? postRobot.yellowCards
          : preRobot && !preRobot.isRedCardEjected
            ? preRobot.yellowCards + 1
            : null;
      return {
        kind: 'warning',
        message:
          cardCount !== null
            ? en
              ? `${prefix}${label} issued yellow card (#${cardCount})`
              : `${prefix}${label} 已判罚黄牌（第 ${cardCount} 次）`
            : en
              ? `${prefix}${label} issued yellow card`
              : `${prefix}${label} 已判罚黄牌`,
        dedupeKey: `referee:card:${robotId}`,
      };
    }

    case 'red-card': {
      const deferred = isRedCardDeferred(snap ?? pre, robotId);
      return {
        kind: 'warning',
        message: deferred
          ? en
            ? `${prefix}${label} received a red card and will be ejected at match start`
            : `${prefix}${label} 已判红牌，开赛时罚下`
          : en ? `${prefix}${label} ejected by red card` : `${prefix}${label} 已红牌罚下`,
        dedupeKey: `referee:card:${robotId}`,
      };
    }

    case 'revive': {
      return {
        kind: 'success',
        message: en ? `${prefix}Revived ${label}` : `${prefix}已复活 ${label}`,
        dedupeKey: `referee:revive:${robotId}`,
      };
    }

    case 'reset-robot': {
      return {
        kind: 'info',
        message: en ? `${prefix}Reset ${label}` : `${prefix}已重置 ${label}`,
        dedupeKey: `referee:reset:${robotId}`,
      };
    }

    case 'force-login-robot': {
      return {
        kind: 'success',
        message: en ? `${prefix}Force-logged in ${label}` : `${prefix}已强制上线 ${label}`,
        dedupeKey: `referee:login:${robotId}`,
      };
    }

    case 'teleport-spawn': {
      return {
        kind: 'info',
        message: en ? `${prefix}Returned ${label} to spawn` : `${prefix}${label} 已回出生点`,
        dedupeKey: `referee:spawn:${robotId}`,
      };
    }

    case 'overpower': {
      return {
        kind: 'warning',
        message: en
          ? `${prefix}Triggered chassis overpower on ${label}`
          : `${prefix}${label} 已触发底盘超功率`,
        dedupeKey: `referee:overpower:${robotId}`,
      };
    }

    case 'damage': {
      const dmg = finiteVal !== null ? Math.max(0, Math.round(finiteVal)) : null;
      return {
        kind: 'warning',
        message:
          dmg !== null
            ? en
              ? `${prefix}Dealt ${dmg} damage to ${label}`
              : `${prefix}已对 ${label} 施加 ${dmg} 点伤害`
            : en
              ? `${prefix}Dealt test damage to ${label}`
              : `${prefix}已对 ${label} 施加测试伤害`,
        dedupeKey: `referee:hp:${robotId}`,
      };
    }
    default:
      return null;
  }
}
