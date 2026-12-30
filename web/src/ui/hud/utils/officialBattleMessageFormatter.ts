import { MatchStage, type ArenaId, type MatchSnapshot, type TeamSide } from '@/contracts';
import { formatRefereeRobotLabel } from '@/i18n/formatRefereeNotice';
import {
  resolveLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
} from '@/i18n/I18nProvider';
import type { HudNoticeEntry, HudNoticeTone } from '../hudTypes';
import { getRobotFullLabel } from './robotRosterMeta';

/** Unified fixed-width clock prefix displayed in the bottom-left 「系统」 box outside active match time. */
export const NON_MATCH_LOG_CLOCK = '00:00';

/** Official Unity `SysBattleMessage` 3-color palette (Neutral / Favorable / Unfavorable). */
export const OFFICIAL_SYS_LOG_COLORS: Readonly<Record<HudNoticeTone, string>> = {
  info: '#D5FEF7',
  success: '#00EE8B',
  warning: '#FE393A',
  error: '#FE393A',
};

export interface RefereeNoticeCandidate {
  seq: number;
  timestampSec: number;
  code?: string;
  message: string;
  tone?: HudNoticeTone;
  targetTeam?: 0 | 1 | 2;
}

export interface RefereeNoticeFormatContext {
  stage: MatchStage;
  pausedFromStage?: MatchStage;
  arenaId?: ArenaId;
  matchRemainingSeconds?: number;
  resetSequence?: number;
  viewerTeam: TeamSide;
  localRobotId: number | null;
  language?: LanguagePreference | SupportedLanguage;
}

/** Standard official match duration in seconds per arena format (7V7=420, 3V3=300, 1V1=120). */
export function getOfficialMatchDurationSeconds(arenaId?: ArenaId): number {
  if (arenaId === 'rmul2027_3v3') return 300;
  if (arenaId === 'rmul2027_1v1') return 120;
  return 420;
}

function isEnglishLanguage(lang?: LanguagePreference | SupportedLanguage): boolean {
  if (!lang || lang === 'zh-CN') return false;
  if (lang === 'en-US') return true;
  return resolveLanguagePreference(lang) === 'en-US';
}

function isActiveMatchClockStage(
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
  const clamped = Math.max(0, Math.ceil(seconds));
  if (clamped <= 0) return NON_MATCH_LOG_CLOCK;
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

function parseTeamToken(token?: string): 'red' | 'blue' | null {
  if (!token) return null;
  if (token === '红方' || /^red$/i.test(token)) return 'red';
  if (token === '蓝方' || /^blue$/i.test(token)) return 'blue';
  return null;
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

  const en = isEnglishLanguage(ctx.language);
  const pick = (zh: string, enText: string) => (en ? enText : zh);
  const sideLabel = (t: 'red' | 'blue') => (en ? (t === 'blue' ? 'Blue' : 'Red') : t === 'blue' ? '蓝方' : '红方');
  const clockText = isActiveMatchClockStage(ctx.stage, ctx.pausedFromStage, ctx.arenaId)
    ? formatSecondsAsMatchClock(
        evt.timestampSec > 0 ? evt.timestampSec : (ctx.matchRemainingSeconds ?? 0),
      )
    : NON_MATCH_LOG_CLOCK;
  const baseId = `ref-${ctx.resetSequence ?? 0}-${evt.seq}`;
  const clean = evt.message.replace(/^\[#\d+\]\s*/, '');
  const robotId = extractRobotId(evt.message, evt.targetTeam);
  const slot = robotId ? robotId % 100 : Number(clean.match(/(\d+)号机器人/)?.[1] ?? 3);
  const team = extractTeam(evt.message, evt.targetTeam, robotId);
  const teamName = sideLabel(team ?? 'red');
  const cal = /42mm/i.test(clean) || slot === 1 ? '42mm' : '17mm';
  const make = (message: string, tone: HudNoticeTone, suffix = ''): HudNoticeEntry => ({
    id: suffix ? `${baseId}-${suffix}` : baseId,
    timestamp24h: clockText,
    message,
    tone,
  });
  const ownTone = (t: 'red' | 'blue' | null): HudNoticeTone =>
    t && ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === t ? 'success' : 'error') : 'info';
  const persp = (
    subject: 'red' | 'blue' | null,
    ownMsg: string,
    enemyMsg: string,
    specMsg: string,
    ownIsGood = true,
    specTone: HudNoticeTone = 'info',
  ): HudNoticeEntry[] => {
    if (subject && ctx.viewerTeam !== 'spectator') {
      const isOwn = ctx.viewerTeam === subject;
      return [make(isOwn ? ownMsg : enemyMsg, isOwn === ownIsGood ? 'success' : 'error')];
    }
    return [make(specMsg, specTone)];
  };
  const robotLabel = (id: number | null) =>
    id ? (en ? formatRefereeRobotLabel(id, true) : getRobotFullLabel(id)) : pick('机器人', 'Robot');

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
    case 'match_end': {
      if (/中止|aborted/i.test(clean)) return [make(pick('比赛已中止', 'Match aborted'), 'info')];
      if (/平局|draw/i.test(clean)) return [make(pick('比赛结束，双方平局', 'Match over: Draw'), 'info')];
      const winner = extractTeam(clean);
      const winName = sideLabel(winner ?? 'red');
      if (/裁判判定|referee/i.test(clean)) {
        return [make(pick(`比赛结束，主裁判判定${winName}获胜`, `Match over: ${winName} wins (Referee Decision)`), ownTone(winner))];
      }
      const reasonZh = clean.match(/（([^）]+)）/)?.[1];
      const reasonEn = reasonZh ? (MATCH_END_REASON_EN[reasonZh] ?? reasonZh) : '';
      return [make(
        reasonZh
          ? pick(`比赛结束，${winName}获胜（${reasonZh}）`, `Match over: ${winName} wins (${reasonEn})`)
          : pick(`比赛结束，${winName}获胜`, `Match over: ${winName} wins`),
        ownTone(winner),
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
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const m = clean.match(/升到\s*(\d+)\s*级|level\s*(\d+)/i);
      const lv = m?.[1] ?? m?.[2] ?? '2';
      return [make(pick(`当前机器人已升到${lv}级`, `Current robot reached Lv.${lv}`), 'success')];
    }
    case 'terrain_leap_first': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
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
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '50';
      return [make(pick(`${slot}号机器人远程兑换 60% 血量，消耗${cost}金币`, `Unit ${slot} started remote 60% HP heal (${cost} Gold)`), 'info')];
    }
    case 'remote_heal_effective':
      return [make(pick(`${slot}号机器人远程兑换 60% 血量已生效`, `Unit ${slot} remote 60% HP heal complete`), 'success')];
    case 'remote_heal_invalid':
      return [make(pick(`${slot}号机器人远程兑换 60% 血量无效`, `Unit ${slot} remote 60% HP heal cancelled`), 'error')];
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
      return isOtherRobot(robotId, ctx.localRobotId)
        ? []
        : [make(pick('当前机器人功率已超限', 'Chassis power limit exceeded'), 'error')];
    case 'yellow_card': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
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
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const severe = /严重超限|permanent/i.test(clean);
      return [make(severe
        ? pick('当前机器人射击初速度严重超限！发射机构锁定且不再解锁', 'Severe muzzle overspeed! Launcher permanently locked')
        : pick('当前机器人射击初速度已超限', 'Muzzle velocity limit exceeded'), 'error')];
    }
    case 'launcher_overheat': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const severe = /严重超限|permanent/i.test(clean);
      return [make(severe
        ? pick('当前机器人热量严重超限！发射机构锁定且不再解锁', 'Severe barrel overheat! Launcher permanently locked')
        : pick('当前机器人射击热量已超限', 'Barrel heat limit exceeded'), 'error')];
    }

    // ── 2027 Buildings, Territories, Fortress, Control Zones & Dart ─────────
    case 'base_destroyed':
      return persp(
        team,
        pick('我方基地已被摧毁', 'Our Base has been destroyed'),
        pick('摧毁敌方基地', 'Enemy Base destroyed'),
        pick(`${teamName}基地已被摧毁`, `${teamName} Base destroyed`),
        false,
        'error',
      );
    case 'base_low_hp_accel':
      return persp(
        team,
        pick('我方基地血量低于 4000，复活读条加速至 4 倍', 'Our Base HP below 4000: respawn accelerated to 4×'),
        pick('敌方基地血量低于 4000，敌方复活读条加速至 4 倍', 'Enemy Base HP below 4000: enemy respawn accelerated to 4×'),
        pick(`${teamName}基地血量低于 4000，复活读条加速至 4 倍`, `${teamName} Base HP below 4000: respawn accelerated to 4×`),
        false,
      );
    case 'base_shield_changed': {
      const enabled = /开启|enabled/i.test(clean);
      const tone: HudNoticeTone =
        team && ctx.viewerTeam !== 'spectator' ? ((ctx.viewerTeam === team) === enabled ? 'success' : 'error') : 'info';
      return [make(pick(`${teamName}基地无敌护盾已${enabled ? '开启' : '关闭'}`, `${teamName} Base shield ${enabled ? 'enabled' : 'disabled'}`), tone)];
    }
    case 'outpost_destroyed_temporary': {
      const m = clean.match(/(红方|蓝方)前哨站被击毁[，,]\s*(红方|蓝方)/);
      const half = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const holder = parseTeamToken(m?.[2]) ?? half;
      return persp(
        half,
        pick('我方前哨站被击毁，前哨阵地转为临时控制，基地失去无敌保护', 'Our Outpost destroyed; territory under temporary control (Base shield lifted)'),
        pick('敌方前哨站被击毁，敌方前哨阵地转为临时控制', 'Enemy Outpost destroyed; enemy territory under temporary control'),
        pick(`${sideLabel(half)}前哨站被击毁，${sideLabel(holder)}暂获前哨阵地临时控制`, `${sideLabel(half)} Outpost destroyed; ${sideLabel(holder)} holds temporary control`),
        false,
      );
    }
    case 'outpost_captured': {
      const m = clean.match(/(红方|蓝方)占领(红方|蓝方)前哨/);
      const capturer = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const half = parseTeamToken(m?.[2]) ?? (capturer === 'red' ? 'blue' : 'red');
      return persp(
        capturer,
        pick('我方已临时控制敌方前哨阵地', 'Temporarily captured enemy Outpost territory'),
        pick('我方前哨阵地已被敌方临时控制，基地失去无敌保护', 'Our Outpost territory temporarily captured by enemy (Base shield lifted)'),
        pick(`${sideLabel(capturer)}已临时控制${sideLabel(half)}前哨阵地`, `${sideLabel(capturer)} temporarily captured ${sideLabel(half)} Outpost territory`),
      );
    }
    case 'outpost_restored': {
      const m = clean.match(/(红方|蓝方)恢复(红方|蓝方)前哨/);
      const owner = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const half = parseTeamToken(m?.[2]) ?? owner;
      return persp(
        owner,
        pick('我方已恢复前哨阵地完全控制', 'Restored full control of our Outpost territory'),
        pick('敌方已恢复前哨阵地完全控制', 'Enemy restored full control of their Outpost territory'),
        pick(`${sideLabel(owner)}已恢复${sideLabel(half)}前哨阵地完全控制`, `${sideLabel(owner)} restored full control of ${sideLabel(half)} Outpost territory`),
      );
    }
    case 'outpost_rebuilt':
      return [make(pick(`${teamName}前哨站重建成功`, `${teamName} Outpost rebuilt (500 HP)`), ownTone(team))];
    case 'power_rune_ready': {
      const isLarge = /大能量机关|large/i.test(clean);
      return [make(pick(`${isLarge ? '大能量机关' : '小能量机关'}已刷新可激活次数`, `${isLarge ? 'Large' : 'Small'} Power Rune activation opportunity refreshed`), 'info')];
    }
    case 'power_rune_activating': {
      const isLarge = /大能量机关|large/i.test(clean);
      const runeZh = isLarge ? '大能量机关' : '小能量机关';
      const runeEn = isLarge ? 'Large Power Rune' : 'Small Power Rune';
      return persp(
        team,
        pick(`我方正在激活${runeZh}`, `Our team is activating the ${runeEn}`),
        pick(`敌方正在激活${runeZh}`, `Enemy is activating the ${runeEn}`),
        pick(`${teamName}正在激活${runeZh}`, `${teamName} is activating the ${runeEn}`),
      );
    }
    case 'power_rune_active': {
      const isLarge = /大能量机关|large/i.test(clean);
      const runeZh = isLarge ? '大能量机关' : '小能量机关';
      const runeEn = isLarge ? 'Large Power Rune' : 'Small Power Rune';
      return persp(
        team,
        pick(`${runeZh}已激活！`, `${runeEn} activated!`),
        pick(isLarge ? '敌方激活大能量机关' : '敌方激活小能量机关！', `Enemy activated ${runeEn}!`),
        pick(`${team ? teamName : ''}${runeZh}已激活！`, `${team ? `${teamName} ` : ''}${runeEn} activated!`),
        true,
        'success',
      );
    }
    case 'fortress_captured': {
      const m = clean.match(/(红方|蓝方)堡垒区已被(红方|蓝方)占领/);
      const defender: 'red' | 'blue' = m ? (m[1] === '蓝方' ? 'blue' : 'red') : 'blue';
      const capturer: 'red' | 'blue' = defender === 'red' ? 'blue' : 'red';
      const tone: HudNoticeTone =
        ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === defender ? 'error' : 'success') : 'error';
      return [
        make(pick(`${sideLabel(defender)}堡垒区已被${sideLabel(capturer)}占领完成`, `${sideLabel(defender)} Fortress captured by ${sideLabel(capturer)}`), tone, 'fort'),
        make(pick('基地护甲展开', 'Base armor unfolded'), tone, 'armor'),
      ];
    }
    case 'control_zone_captured': {
      const m = clean.match(/(红方|蓝方)已占领(.+)/);
      const owner = parseTeamToken(m?.[1]) ?? team ?? 'red';
      const zoneZh = m?.[2]?.trim() || '控制区';
      const zoneEn = zoneZh.includes('红方高地')
        ? 'Red High Ground'
        : zoneZh.includes('蓝方高地')
          ? 'Blue High Ground'
          : zoneZh.includes('中央')
            ? 'Center Control Zone'
            : 'Control Zone';
      return persp(
        owner,
        pick(`我方已占领${zoneZh}`, `Captured ${zoneEn}`),
        pick(`敌方已占领${zoneZh}`, `Enemy captured ${zoneEn}`),
        pick(`${sideLabel(owner)}已占领${zoneZh}`, `${sideLabel(owner)} captured ${zoneEn}`),
      );
    }
    case 'dart_gate_opened':
      return persp(
        team,
        pick('我方飞镖发射站闸门已开启（30 秒窗口）', 'Our Dart Launch Gate opened (30s window)'),
        pick('敌方飞镖发射站闸门已开启，请注意隐蔽', 'Enemy Dart Launch Gate opened! Take cover'),
        pick(`${teamName}飞镖发射站闸门已开启`, `${teamName} Dart Launch Gate opened`),
      );
    case 'dart_hit': {
      const isOutpost = /前哨站|outpost/i.test(clean);
      const isBase = /基地|base/i.test(clean);
      const targetZh = isOutpost ? '前哨站' : isBase ? '基地' : '目标';
      const targetEn = isOutpost ? 'Outpost' : isBase ? 'Base' : 'target';
      return persp(
        team,
        pick(`我方飞镖命中敌方${targetZh}`, `Our Dart struck enemy ${targetEn}`),
        pick(`敌方飞镖命中我方${targetZh}`, `Enemy Dart struck our ${targetEn}`),
        pick(`${teamName}飞镖命中${targetZh}`, `${teamName} Dart struck ${targetEn}`),
      );
    }

    // ── Robot Combat Destruction & Referee Utility Events ───────────────────
    case 'robot_destroyed': {
      const killMatch = evt.message.match(/\[#(\d+)\]\s*击毁\s*\[#(\d+)\]/);
      const isFirstBlood = /第一滴血|首杀|first\s*blood/i.test(evt.message);
      if (killMatch) {
        const attackerId = Number(killMatch[1]);
        const victimId = Number(killMatch[2]);
        const victimTeam: 'red' | 'blue' = victimId >= 100 ? 'blue' : 'red';
        const tone: HudNoticeTone =
          ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === victimTeam ? 'error' : 'success') : 'error';
        return [make(
          pick(
            `${robotLabel(attackerId)} 击毁 ${robotLabel(victimId)}${isFirstBlood ? '（第一滴血）' : ''}`,
            `${robotLabel(attackerId)} destroyed ${robotLabel(victimId)}${isFirstBlood ? ' (First Blood)' : ''}`,
          ),
          tone,
        )];
      }
      const tone: HudNoticeTone =
        team && ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === team ? 'error' : 'success') : 'error';
      return [make(pick(`${robotLabel(robotId)} 战亡`, `${robotLabel(robotId)} destroyed`), tone)];
    }
    case 'reset_robot':
      return [make(pick(`${robotLabel(robotId)} 状态已重置`, `${robotLabel(robotId)} reset to defaults`), 'info')];
    case 'force_login_robot':
      return [make(pick(`${robotLabel(robotId)} 已强制上线`, `${robotLabel(robotId)} force-logged in`), 'info')];
    case 'teleport_spawn':
      return [make(pick(`${robotLabel(robotId)} 已回到出生点`, `${robotLabel(robotId)} returned to spawn`), 'info')];
    default:
      return [make(clean, evt.tone ?? 'info')];
  }
}
