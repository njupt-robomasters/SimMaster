import { formatRefereeRobotLabel } from '@/i18n/formatRefereeNotice';
import type { LanguagePreference, SupportedLanguage } from '@/i18n/I18nProvider';
import type { HudNoticeEntry, HudNoticeTone } from '../hudTypes';
import { getRobotFullLabel } from './robotRosterMeta';
import { formatObjectiveNotice } from './battleMessages/objectiveNotices';
import {
  createNoticeWriter,
  isEnglishLanguage,
  type RefereeNoticeCandidate,
  type RefereeNoticeFormatContext,
} from './battleMessages/noticeWriter';

export type { RefereeNoticeCandidate, RefereeNoticeFormatContext } from './battleMessages/noticeWriter';
export {
  NON_MATCH_LOG_CLOCK,
  getOfficialMatchDurationSeconds,
  formatSecondsAsMatchClock,
  formatMatchNoticeClock,
  shouldClearNoticesOnStageTransition,
} from './battleMessages/noticeClock';

/** Official Unity `SysBattleMessage` 3-color palette (Neutral / Favorable / Unfavorable). */
export const OFFICIAL_SYS_LOG_COLORS: Readonly<Record<HudNoticeTone, string>> = {
  info: '#D5FEF7',
  success: '#00EE8B',
  warning: '#FE393A',
  error: '#FE393A',
};

/** Bilingual seat login/logout notice for the bottom-left 「系统」 log box. */
export function formatSeatLoginNotice(params: {
  isSpectator: boolean;
  displayName?: string;
  robotId: number;
  language?: LanguagePreference | SupportedLanguage;
}): string {
  const en = isEnglishLanguage(params.language);
  if (params.isSpectator) {
    return en ? 'Logged out · Returned to Spectator' : '已登出战车 · 返回观战席';
  }
  const pilot = params.displayName?.trim() || (en ? 'Pilot' : '选手');
  return en
    ? `${pilot} logged into ${formatRefereeRobotLabel(params.robotId, true)}`
    : `${pilot} 已登录 ${getRobotFullLabel(params.robotId)}`;
}

function extractRobotId(msg: string, targetTeam?: 0 | 1 | 2): number | null {
  const m = msg.match(/\[#(\d+)\]/) ?? msg.match(/\b(?:Robot|robot|Sentry)\s+(\d+)\b/);
  if (m) return Number(m[1]);
  const zhTeam = msg.match(/(红方|蓝方)(\d+)号机器人/);
  if (zhTeam) return (zhTeam[1] === '蓝方' ? 100 : 0) + Number(zhTeam[2]);
  const zhSlot = msg.match(/(\d+)号机器人/);
  if (zhSlot && (targetTeam === 1 || targetTeam === 2)) {
    return (targetTeam === 2 ? 100 : 0) + Number(zhSlot[1]);
  }
  return null;
}

function extractTeam(
  msg: string,
  targetTeam?: 0 | 1 | 2,
  robotId?: number | null,
): 'red' | 'blue' | null {
  if (robotId && robotId > 0) return robotId >= 100 ? 'blue' : 'red';
  if (/红方|\bRED\b/i.test(msg)) return 'red';
  if (/蓝方|\bBLUE\b/i.test(msg)) return 'blue';
  return targetTeam === 1 ? 'red' : targetTeam === 2 ? 'blue' : null;
}

function isOtherRobot(robotId: number | null, localRobotId: number | null): boolean {
  return robotId !== null && localRobotId !== null && localRobotId > 0 && robotId !== localRobotId;
}

const MATCH_END_REASON_EN: Readonly<Record<string, string>> = {
  敌方基地被摧毁: 'Enemy Base Destroyed',
  对方战车全部战亡: 'All Enemy Robots Destroyed',
  对方控制度归零: 'Enemy Control Depleted',
  按控制度判定: 'Higher Control Points',
  按累计控制度判定: 'Higher Control Points',
  按基地剩余血量判定: 'Higher Base HP',
  按前哨站剩余血量判定: 'Higher Outpost HP',
  按总攻击伤害判定: 'Higher Total Damage',
  按存活总血量判定: 'Higher Living HP',
  按首次扣血时间判定: 'Later First Damage Taken',
  按总发弹量判定: 'More Shots Fired',
  按首次发弹时间判定: 'Earlier First Shot',
};

/** Formats an authoritative referee event into 0..N official RoboMaster `SysBattleMessage` entries. */
export function formatOfficialRefereeEvent(
  evt: RefereeNoticeCandidate,
  ctx: RefereeNoticeFormatContext,
): HudNoticeEntry[] {
  if (
    evt.targetTeam &&
    ctx.viewerTeam !== 'spectator' &&
    ((evt.targetTeam === 1 && ctx.viewerTeam !== 'red') ||
      (evt.targetTeam === 2 && ctx.viewerTeam !== 'blue'))
  ) {
    return [];
  }

  const writer = createNoticeWriter(evt, ctx);
  const { pick, sideLabel, make, teamTone, persp, robotLabel } = writer;
  const clean = evt.message.replace(/^\[#\d+\]\s*/, '');
  const robotId = extractRobotId(evt.message, evt.targetTeam);
  const slot = robotId ? robotId % 100 : Number(clean.match(/(\d+)号机器人/)?.[1] ?? 3);
  const team = extractTeam(evt.message, evt.targetTeam, robotId);
  const teamName = sideLabel(team ?? 'red');
  const cal = /42mm/i.test(clean) || slot === 1 ? '42mm' : '17mm';
  const otherRobot = isOtherRobot(robotId, ctx.localRobotId);

  switch (evt.code) {
    // ── Match Lifecycle & 2027 Rule Milestones ──────────────────────────────
    case 'match_prep':
      return [make(pick('进入准备阶段', 'Entered preparation stage'), 'info')];
    case 'match_self_check':
      return [make(pick('进入 15 秒裁判系统自检阶段', 'Entered 15s referee self-check'), 'info')];
    case 'match_countdown':
      return [make(pick('比赛即将开始，进入 5 秒倒计时', 'Match starting soon: 5s countdown'), 'info')];
    case 'match_start':
      return [make(pick('比赛开始！', 'Match started!'), 'success')];
    case 'match_paused':
      return [make(pick('官方暂停，比赛计时已冻结', 'Official pause: match clock frozen'), 'info')];
    case 'match_resumed':
      return [make(pick('比赛已恢复', 'Match resumed'), 'success')];
    case 'match_milestone_3min':
      return [make(pick('比赛满 3 分钟，前哨站停止旋转，大能量机关与敌方堡垒已开放', '3-min mark: Outposts stopped, Large Power Rune & Enemy Fortress unlocked'), 'info')];
    case 'match_milestone_4min':
      return [make(pick('比赛满 4 分钟，补给区脱战回血速率提升至 25%/s', '4-min mark: Out-of-combat Supply Zone healing upgraded to 25%/s'), 'info')];
    case 'match_forfeit_red':
    case 'match_forfeit_blue': {
      const loser = evt.code === 'match_forfeit_red' ? 'red' : 'blue';
      const winner = loser === 'red' ? 'blue' : 'red';
      return [make(pick(
        `比赛结束，${sideLabel(loser)}判负，${sideLabel(winner)}获胜`,
        `Match over: ${sideLabel(loser)} forfeits, ${sideLabel(winner)} wins`,
      ), teamTone(winner))];
    }
    case 'match_end': {
      if (/中止|aborted/i.test(clean)) return [make(pick('比赛已中止', 'Match aborted'), 'info')];
      if (/平局|draw/i.test(clean)) return [make(pick('比赛结束，双方平局', 'Match over: Draw'), 'info')];
      const winner = extractTeam(clean);
      const winName = sideLabel(winner ?? 'red');
      if (/裁判判定|referee/i.test(clean)) {
        return [make(pick(`比赛结束，主裁判判定${winName}获胜`, `Match over: ${winName} wins (Referee Decision)`), teamTone(winner))];
      }
      const reasonZh = clean.match(/（([^）]+)）/)?.[1];
      const reasonEn = reasonZh ? (MATCH_END_REASON_EN[reasonZh] ?? reasonZh) : '';
      return [make(
        reasonZh
          ? pick(`比赛结束，${winName}获胜（${reasonZh}）`, `Match over: ${winName} wins (${reasonEn})`)
          : pick(`比赛结束，${winName}获胜`, `Match over: ${winName} wins`),
        teamTone(winner),
      )];
    }

    // ── Economy, Experience & 2027 Terrain Leap Bonuses ─────────────────────
    case 'periodic_gold': {
      const m = clean.match(/获得\s*(\d+)\s*金币|\+(\d+)/);
      const amt = m?.[1] ?? m?.[2] ?? '100';
      return [make(pick(`获得 ${amt} 金币`, `Received ${amt} Gold`), 'info')];
    }
    case 'comeback_bonus': {
      const deficit = clean.match(/落后\s*(\d+)/)?.[1] ?? '200';
      const amt = clean.match(/获得\s*(\d+)\s*金币|\+(\d+)/);
      const val = amt?.[1] ?? amt?.[2] ?? '200';
      const isOwn = Boolean(team && ctx.viewerTeam === team);
      return [make(pick(`${isOwn ? '我方' : teamName}胜利点落后 ${deficit} ，获得 ${val} 金币`, `${isOwn ? 'Our team' : teamName} trails by ${deficit} VP, received ${val} Gold`), 'info')];
    }
    case 'robot_level_up': {
      if (otherRobot) return [];
      const m = clean.match(/升到\s*(\d+)\s*级|level\s*(\d+)/i);
      const lv = m?.[1] ?? m?.[2] ?? '2';
      return [make(pick(`当前机器人已升到${lv}级`, `Current robot reached Lv.${lv}`), 'success')];
    }
    case 'terrain_leap_first': {
      if (otherRobot) return [];
      if (/跨越公路|road/i.test(clean)) return [make(pick('首次跨越公路成功，获得 300 经验', 'First Road Leap bonus: +300 XP'), 'success')];
      if (/跨越高地|high\s*ground/i.test(clean)) return [make(pick('首次跨越高地成功，获得 300 经验', 'First High Ground Leap bonus: +300 XP'), 'success')];
      if (/穿越隧道|tunnel\s*passage/i.test(clean)) return [make(pick('首次穿越隧道成功，获得 300 经验', 'First Tunnel Passage bonus: +300 XP'), 'success')];
      if (/跨越隧道|tunnel/i.test(clean)) return [make(pick('首次跨越隧道成功，获得 300 经验', 'First Tunnel Leap bonus: +300 XP'), 'success')];
      return [make(pick('首次占领制高点，获得 300 经验', 'First Sniper Peak bonus: +300 XP'), 'success')];
    }

    // ── Resupply & Respawn ──────────────────────────────────────────────────
    case 'exchange_bullet': {
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '0';
      return [make(pick(`${slot}号机器人兑换${cal}弹丸, 消耗${cost}金币`, `Unit ${slot} exchanged ${cal} ammo (${cost} Gold)`), 'info')];
    }
    case 'remote_ammo_start': {
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '150';
      return [make(pick(`${slot}号机器人远程兑换 ${cal} 弹丸，消耗${cost}金币`, `Unit ${slot} started remote ${cal} ammo exchange (${cost} Gold)`), 'info')];
    }
    case 'remote_ammo_effective':
      return [make(pick(`${slot}号机器人远程兑换 ${cal} 弹丸已生效`, `Unit ${slot} remote ${cal} ammo delivery complete`), 'success')];
    case 'remote_heal_start': {
      const pct = clean.match(/(\d+(?:\.\d+)?)%/)?.[1] ?? '60';
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '50';
      return [make(pick(`${slot}号机器人远程兑换 ${pct}% 血量，消耗${cost}金币`, `Unit ${slot} started remote ${pct}% HP heal (${cost} Gold)`), 'info')];
    }
    case 'remote_heal_effective': {
      const pct = clean.match(/(\d+(?:\.\d+)?)%/)?.[1] ?? '60';
      return [make(pick(`${slot}号机器人远程兑换 ${pct}% 血量已生效`, `Unit ${slot} remote ${pct}% HP heal complete`), 'success')];
    }
    case 'remote_heal_invalid': {
      const pct = clean.match(/(\d+(?:\.\d+)?)%/)?.[1] ?? '60';
      return [make(pick(`${slot}号机器人远程兑换 ${pct}% 血量无效`, `Unit ${slot} remote ${pct}% HP heal cancelled`), 'error')];
    }
    case 'buy_respawn': {
      const m = clean.match(/消耗\s*(\d+)\s*金币|paid\s+(\d+)\s+gold/i);
      const cost = m?.[1] ?? m?.[2] ?? '0';
      return [make(pick(`${slot}号机器人兑换立即复活，消耗${cost}金币`, `Unit ${slot} purchased immediate respawn (${cost} Gold)`), 'info')];
    }
    case 'respawned':
      return persp(
        team,
        pick(`我方${slot}号机器人已复活`, `Our Unit ${slot} respawned`),
        pick(`敌方${slot}号机器人已复活`, `Enemy Unit ${slot} respawned`),
        pick(`${teamName}${slot}号机器人已复活`, `${teamName} Unit ${slot} respawned`),
      );
    case 'sentry_ammo': {
      const m = clean.match(/补给\s*(\d+)\s*发|\+(\d+)/);
      const amt = m?.[1] ?? m?.[2] ?? '100';
      return [make(pick(`7号机器人已获得 17mm 弹丸补给 ${amt} 发`, `Unit 7 received ${amt} 17mm ammo resupply`), 'info')];
    }

    // ── Power, Launcher & Card Penalties ────────────────────────────────────
    case 'chassis_overpower':
      return otherRobot
        ? []
        : [make(pick('当前机器人功率已超限', 'Chassis power limit exceeded'), 'error')];
    case 'yellow_card': {
      if (otherRobot) return [];
      const cm = clean.match(/累计(\d+)张|\((\d+)\/\d+\)/);
      const count = Number(cm?.[1] ?? cm?.[2] ?? 1);
      const lm = clean.match(/累计达(\d+)张/);
      const limit = Number(lm?.[1] ?? 3);
      const finalWarn = clean.includes('再次收到将罚下机器人') || count >= limit - 1;
      return [make(
        finalWarn
          ? pick(`黄牌已累计${count}张，再次收到将罚下机器人`, `Yellow cards: ${count} (next warning triggers ejection)`)
          : pick(`黄牌已累计${count}张，累计达${limit}张将罚下机器人`, `Yellow cards: ${count}/${limit}`),
        'error',
      )];
    }
    case 'yellow_both':
      return [make(pick('双方黄牌警告', 'Both teams issued a yellow card warning'), 'error')];
    case 'red_card':
      return [make(pick(`${teamName}${slot}号机器人违规罚下`, `${teamName} Unit ${slot} ejected by red card`), 'error')];
    case 'launcher_overspeed': {
      if (otherRobot) return [];
      const severe = /严重超限|permanent/i.test(clean);
      return [make(severe
        ? pick('当前机器人射击初速度严重超限！发射机构锁定且不再解锁', 'Severe muzzle overspeed! Launcher permanently locked')
        : pick('当前机器人射击初速度已超限', 'Muzzle velocity limit exceeded'), 'error')];
    }
    case 'launcher_overheat': {
      if (otherRobot) return [];
      const severe = /严重超限|permanent/i.test(clean);
      return [make(severe
        ? pick('当前机器人热量严重超限！发射机构锁定且不再解锁', 'Severe barrel overheat! Launcher permanently locked')
        : pick('当前机器人射击热量已超限', 'Barrel heat limit exceeded'), 'error')];
    }

    // ── Robot Combat Destruction & Referee Utility Events ───────────────────
    case 'robot_destroyed': {
      const killMatch = evt.message.match(/\[#(\d+)\]\s*击毁\s*\[#(\d+)\]/);
      const isFirstBlood = /第一滴血|首杀|first\s*blood/i.test(evt.message);
      if (killMatch) {
        const attackerId = Number(killMatch[1]);
        const victimId = Number(killMatch[2]);
        const victimTeam: 'red' | 'blue' = victimId >= 100 ? 'blue' : 'red';
        const tone = teamTone(victimTeam, false, 'error');
        return [make(
          pick(
            `${robotLabel(attackerId)} 击毁 ${robotLabel(victimId)}${isFirstBlood ? '（第一滴血）' : ''}`,
            `${robotLabel(attackerId)} destroyed ${robotLabel(victimId)}${isFirstBlood ? ' (First Blood)' : ''}`,
          ),
          tone,
        )];
      }
      const tone = teamTone(team, false, 'error');
      return [make(pick(`${robotLabel(robotId)} 战亡`, `${robotLabel(robotId)} destroyed`), tone)];
    }
    case 'reset_robot':
      return [make(pick(`${robotLabel(robotId)} 状态已重置`, `${robotLabel(robotId)} reset to defaults`), 'info')];
    case 'force_login_robot':
      return [make(pick(`${robotLabel(robotId)} 已强制上线`, `${robotLabel(robotId)} force-logged in`), 'info')];
    case 'teleport_spawn':
      return [make(pick(`${robotLabel(robotId)} 已回到出生点`, `${robotLabel(robotId)} returned to spawn`), 'info')];
    default:
      return formatObjectiveNotice(evt.code, clean, team, writer) ?? [make(clean, evt.tone ?? 'info')];
  }
}
