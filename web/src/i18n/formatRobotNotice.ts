import type { MatchSnapshot } from '@/contracts';
import { createLanguageTranslator } from './I18nProvider';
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
  const t = createLanguageTranslator(en ? 'en-US' : 'zh-CN');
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
          message: `${prefix}${t('web.refNotice.robotHpSet', label, resolvedHp)}`,
          dedupeKey: `referee:hp:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        return {
          kind: 'info',
          message: `${prefix}${t('web.refNotice.robotHpAdjusted', label, formatSignedDelta(finiteVal))}`,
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
        message: `${prefix}${
          maxHp !== null
            ? t('web.refNotice.robotFullHpWithVal', label, maxHp)
            : t('web.refNotice.robotFullHp', label)
        }`,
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
          message: `${prefix}${t('web.refNotice.robotMaxHpSet', label, resolvedMaxHp)}`,
          dedupeKey: `referee:max-hp:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        return {
          kind: 'info',
          message: `${prefix}${t('web.refNotice.robotMaxHpAdjusted', label, formatSignedDelta(finiteVal))}`,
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
          message: `${prefix}${t('web.refNotice.robotPowerSet', label, resolvedWatts)}`,
          dedupeKey: `referee:power:${robotId}`,
        };
      }
      if (finiteVal !== null) {
        return {
          kind: 'info',
          message: `${prefix}${t('web.refNotice.robotPowerAdjusted', label, formatSignedDelta(finiteVal))}`,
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
        message: `${prefix}${t('web.refNotice.robotHeatLimitSet', label, resolvedHeatLimit)}`,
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
        message: `${prefix}${t('web.refNotice.robotCoolingSet', label, resolvedCooling)}`,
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
      const suffix =
        fullHp !== null
          ? t(wasDown ? 'web.refNotice.levelRevivedHp' : 'web.refNotice.levelRestoredHp', fullHp)
          : t(wasDown ? 'web.refNotice.levelRevived' : 'web.refNotice.levelRestored');
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.robotLevelSet', label, resolvedLevel, suffix)}`,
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
          message: `${prefix}${t(
            deferred ? 'web.refNotice.yellowEscalatedDeferred' : 'web.refNotice.yellowEscalatedEjected',
            label,
          )}`,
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
        message: `${prefix}${
          cardCount !== null
            ? t('web.refNotice.yellowCardCount', label, cardCount)
            : t('web.refNotice.yellowCard', label)
        }`,
        dedupeKey: `referee:card:${robotId}`,
      };
    }

    case 'red-card': {
      const deferred = isRedCardDeferred(snap ?? pre, robotId);
      return {
        kind: 'warning',
        message: `${prefix}${t(
          deferred ? 'web.refNotice.redCardDeferred' : 'web.refNotice.redCardEjected',
          label,
        )}`,
        dedupeKey: `referee:card:${robotId}`,
      };
    }

    case 'revive': {
      return {
        kind: 'success',
        message: `${prefix}${t('web.refNotice.revived', label)}`,
        dedupeKey: `referee:revive:${robotId}`,
      };
    }

    case 'reset-robot': {
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.resetRobot', label)}`,
        dedupeKey: `referee:reset:${robotId}`,
      };
    }

    case 'force-login-robot': {
      return {
        kind: 'success',
        message: `${prefix}${t('web.refNotice.forceLogin', label)}`,
        dedupeKey: `referee:login:${robotId}`,
      };
    }

    case 'teleport-spawn': {
      return {
        kind: 'info',
        message: `${prefix}${t('web.refNotice.teleportSpawn', label)}`,
        dedupeKey: `referee:spawn:${robotId}`,
      };
    }

    case 'overpower': {
      return {
        kind: 'warning',
        message: `${prefix}${t('web.refNotice.overpower', label)}`,
        dedupeKey: `referee:overpower:${robotId}`,
      };
    }

    case 'damage': {
      const dmg = finiteVal !== null ? Math.max(0, Math.round(finiteVal)) : null;
      return {
        kind: 'warning',
        message: `${prefix}${
          dmg !== null
            ? t('web.refNotice.damageVal', label, dmg)
            : t('web.refNotice.damageTest', label)
        }`,
        dedupeKey: `referee:hp:${robotId}`,
      };
    }
    default:
      return null;
  }
}
