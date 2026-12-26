import { MatchStage, type ArenaId, type MatchSnapshot, type TeamSide } from '@/contracts';
import type { HudNoticeEntry, HudNoticeTone } from '../hudTypes';
import { getRobotFullLabel } from './robotRosterMeta';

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
  matchRemainingSeconds?: number;
  resetSequence?: number;
  viewerTeam: TeamSide;
  localRobotId: number | null;
}

/** Standard official match duration in seconds per arena format (7V7=420, 3V3=300, 1V1=120). */
export function getOfficialMatchDurationSeconds(arenaId?: ArenaId): number {
  if (arenaId === 'rmul2027_3v3') return 300;
  if (arenaId === 'rmul2027_1v1') return 120;
  return 420;
}

/** Formats positive remaining seconds as official `M:SS` inline battle-log clock; returns `''` if `<= 0`. */
export function formatSecondsAsMatchClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const clamped = Math.max(0, Math.ceil(seconds));
  if (clamped <= 0) return '';
  return `${Math.floor(clamped / 60)}:${String(clamped % 60).padStart(2, '0')}`;
}

/** Official `BattleMessage` clock: `M:SS` ONLY in `MatchStage.InProgress` with `> 0` remaining; else `''`. */
export function formatMatchNoticeClock(
  snap?: Pick<MatchSnapshot, 'stage' | 'phaseRemainingSeconds'> | null,
): string {
  if (!snap || snap.stage !== MatchStage.InProgress) return '';
  return formatSecondsAsMatchClock(snap.phaseRemainingSeconds);
}

/** Official `BattleMessage.OnCurGameProgress`: auto-clear log on entering Prep / Countdown5s / InProgress. */
export function shouldClearNoticesOnStageTransition(
  prevStage: MatchStage | null | undefined,
  nextStage: MatchStage,
): boolean {
  if (prevStage === null || prevStage === undefined || prevStage === nextStage) return false;
  return (
    nextStage === MatchStage.Preparation ||
    nextStage === MatchStage.Countdown5s ||
    nextStage === MatchStage.InProgress
  );
}

function extractRobotId(msg: string, targetTeam?: 0 | 1 | 2): number | null {
  const m =
    msg.match(/\[#(\d+)\]/) ??
    msg.match(/\b(?:Robot|robot|Sentry)\s+(\d+)\b/);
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

  const clockText =
    ctx.stage === MatchStage.InProgress
      ? formatSecondsAsMatchClock(
          evt.timestampSec > 0 ? evt.timestampSec : (ctx.matchRemainingSeconds ?? 0),
        )
      : '';
  const baseId = `ref-${ctx.resetSequence ?? 0}-${evt.seq}`;
  const clean = evt.message.replace(/^\[#\d+\]\s*/, '');
  const robotId = extractRobotId(evt.message, evt.targetTeam);
  const slot = robotId ? robotId % 100 : Number(clean.match(/(\d+)号机器人/)?.[1] ?? 3);
  const team = extractTeam(evt.message, evt.targetTeam, robotId);
  const teamZh = team === 'blue' ? '蓝方' : '红方';
  const cal = /42mm/i.test(clean) || slot === 1 ? '42mm' : '17mm';
  const make = (message: string, tone: HudNoticeTone, suffix = ''): HudNoticeEntry => ({
    id: suffix ? `${baseId}-${suffix}` : baseId,
    timestamp24h: clockText,
    message,
    tone,
  });
  const ownTone = (t: 'red' | 'blue' | null): HudNoticeTone =>
    t && ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === t ? 'success' : 'error') : 'info';

  switch (evt.code) {
    case 'periodic_gold': {
      const m = clean.match(/获得\s*(\d+)\s*金币|\+(\d+)/);
      return [make(`获得 ${m?.[1] ?? m?.[2] ?? '100'} 金币`, 'info')];
    }
    case 'comeback_bonus': {
      const deficit = clean.match(/落后\s*(\d+)/)?.[1] ?? '200';
      const amt = clean.match(/获得\s*(\d+)\s*金币|\+(\d+)/);
      const prefix = team && ctx.viewerTeam === team ? '我方' : teamZh;
      return [make(`${prefix}胜利点落后 ${deficit} ，获得 ${amt?.[1] ?? amt?.[2] ?? '200'} 金币`, 'info')];
    }
    case 'robot_level_up': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const m = clean.match(/升到\s*(\d+)\s*级|level\s*(\d+)/i);
      return [make(`当前机器人已升到${m?.[1] ?? m?.[2] ?? '2'}级`, 'success')];
    }
    case 'exchange_bullet': {
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '0';
      return [make(`${slot}号机器人兑换${cal}弹丸, 消耗${cost}金币`, 'info')];
    }
    case 'remote_ammo_start': {
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '150';
      return [make(`${slot}号机器人远程兑换 ${cal} 弹丸，消耗${cost}金币`, 'info')];
    }
    case 'remote_ammo_effective':
      return [make(`${slot}号机器人远程兑换 ${cal} 弹丸已生效`, 'success')];
    case 'remote_heal_start': {
      const cost = clean.match(/消耗\s*(\d+)\s*金币/)?.[1] ?? '50';
      return [make(`${slot}号机器人远程兑换 60% 血量，消耗${cost}金币`, 'info')];
    }
    case 'remote_heal_effective':
      return [make(`${slot}号机器人远程兑换 60% 血量已生效`, 'success')];
    case 'remote_heal_invalid':
      return [make(`${slot}号机器人远程兑换 60% 血量无效`, 'error')];
    case 'buy_respawn': {
      const m = clean.match(/消耗\s*(\d+)\s*金币|paid\s+(\d+)\s+gold/i);
      return [make(`${slot}号机器人兑换立即复活，消耗${m?.[1] ?? m?.[2] ?? '0'}金币`, 'info')];
    }
    case 'respawned': {
      if (team && ctx.viewerTeam !== 'spectator') {
        const own = ctx.viewerTeam === team;
        return [make(`${own ? '我方' : '敌方'}${slot}号机器人已复活`, own ? 'success' : 'error')];
      }
      return [make(`${teamZh}${slot}号机器人已复活`, 'info')];
    }
    case 'chassis_overpower':
      return isOtherRobot(robotId, ctx.localRobotId) ? [] : [make('当前机器人功率已超限', 'error')];
    case 'yellow_card': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const cm = clean.match(/累计(\d+)张|\((\d+)\/\d+\)/);
      const count = Number(cm?.[1] ?? cm?.[2] ?? 1);
      const lm = clean.match(/累计达(\d+)张/);
      const limit = Number(lm?.[1] ?? 3);
      return [
        make(
          clean.includes('再次收到将罚下机器人') || count >= limit - 1
            ? `黄牌已累计${count}张，再次收到将罚下机器人`
            : `黄牌已累计${count}张，累计达${limit}张将罚下机器人`,
          'error',
        ),
      ];
    }
    case 'red_card':
      return [make(`${teamZh}${slot}号机器人违规罚下`, 'error')];
    case 'launcher_overspeed': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const severe = /严重超限|permanent/i.test(clean);
      return [make(severe ? '当前机器人射击初速度严重超限！发射机构锁定且不再解锁' : '当前机器人射击初速度已超限', 'error')];
    }
    case 'launcher_overheat': {
      if (isOtherRobot(robotId, ctx.localRobotId)) return [];
      const severe = /严重超限|permanent/i.test(clean);
      return [make(severe ? '当前机器人热量严重超限！发射机构锁定且不再解锁' : '当前机器人射击热量已超限', 'error')];
    }
    case 'sentry_ammo': {
      const m = clean.match(/补给\s*(\d+)\s*发|\+(\d+)/);
      return [make(`7号机器人已获得 17mm 弹丸补给 ${m?.[1] ?? m?.[2] ?? '100'} 发`, 'info')];
    }
    case 'base_destroyed': {
      if (team && ctx.viewerTeam !== 'spectator') {
        const own = ctx.viewerTeam === team;
        return [make(own ? '我方基地已被摧毁' : '摧毁敌方基地', own ? 'error' : 'success')];
      }
      return [make(`${teamZh}基地已被摧毁`, 'error')];
    }
    case 'outpost_rebuilt':
      return [make(`${teamZh}前哨站重建成功`, ownTone(team))];
    case 'power_rune_active': {
      const isLarge = /大能量机关|large/i.test(clean);
      if (team && ctx.viewerTeam !== 'spectator') {
        if (ctx.viewerTeam === team) return [make(isLarge ? '大能量机关已激活！' : '小能量机关已激活！', 'success')];
        return [make(isLarge ? '敌方激活大能量机关' : '敌方激活小能量机关！', 'error')];
      }
      return [make(`${team ? teamZh : ''}${isLarge ? '大能量机关' : '小能量机关'}已激活！`, 'success')];
    }
    case 'fortress_captured': {
      const m = clean.match(/(红方|蓝方)堡垒区已被(红方|蓝方)占领/);
      const defender: 'red' | 'blue' = m ? (m[1] === '蓝方' ? 'blue' : 'red') : 'blue';
      const defZh = defender === 'red' ? '红方' : '蓝方';
      const capZh = defender === 'red' ? '蓝方' : '红方';
      const tone: HudNoticeTone = ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === defender ? 'error' : 'success') : 'error';
      return [
        make(`${defZh}堡垒区已被${capZh}占领完成`, tone, 'fort'),
        make('基地护甲展开', tone, 'armor'),
      ];
    }
    case 'robot_destroyed': {
      const label = robotId ? getRobotFullLabel(robotId) : '机器人';
      const tone: HudNoticeTone = team && ctx.viewerTeam !== 'spectator' ? (ctx.viewerTeam === team ? 'error' : 'success') : 'error';
      return [make(`${label} 战亡`, tone)];
    }
    case 'reset_robot':
      return [make(`${robotId ? getRobotFullLabel(robotId) : '机器人'} 状态已重置`, 'info')];
    case 'force_login_robot':
      return [make(`${robotId ? getRobotFullLabel(robotId) : '机器人'} 已强制上线`, 'info')];
    case 'teleport_spawn':
      return [make(`${robotId ? getRobotFullLabel(robotId) : '机器人'} 已回到出生点`, 'info')];
    default:
      return [make(clean, evt.tone ?? 'info')];
  }
}
