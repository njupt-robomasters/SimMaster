import { rosterIcons } from '@/assets/images/rosterIcons';
import {
  MatchStage,
  resolveRobotPowerRails,
  type ArenaId,
  type LanguagePreference,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import type {
  HudTelemetryLinks,
  ModuleStatusItem11,
  ModuleStatusState,
  ScoreboardEditTarget,
} from '../hudTypes';
import { getRosterForArena as getRefereeRoster } from '@/sim/referee/RuleSet2027';
import { TACTICAL_COLORS } from './customUiMath';

export interface RosterSlotMeta {
  robotId: number;
  team: 'red' | 'blue';
  slotNumber: number;
  shortCode: string;
  roleLabel: string;
  fullLabel: string;
  supportsLevel: boolean;
  iconUrl: string;
}

const ROLE_BY_SLOT: Record<number, { labelKey: string; iconKey: keyof typeof rosterIcons.red; supportsLevel: boolean }> = {
  1: { labelKey: 'web.robotRole.heavy', iconKey: 'heavy', supportsLevel: true },
  3: { labelKey: 'web.robotRole.infantry', iconKey: 'infantry', supportsLevel: true },
  4: { labelKey: 'web.robotRole.infantry', iconKey: 'infantry', supportsLevel: true },
  6: { labelKey: 'web.robotRole.aerial', iconKey: 'drone', supportsLevel: false },
  7: { labelKey: 'web.robotRole.sentry', iconKey: 'sentry', supportsLevel: false },
};

export function getRobotNumber(robotId: number): number {
  return robotId % 100;
}

export function getRobotShortCode(robotId: number): string {
  const prefix = robotId < 100 ? 'R' : 'B';
  return `${prefix}${robotId % 100}`;
}

export function getRobotRoleLabel(
  robotId: number,
  language: LanguagePreference = 'zh-CN',
): string {
  const t = createLanguageTranslator(language);
  const slot = robotId % 100;
  const entry = ROLE_BY_SLOT[slot];
  return entry ? t(entry.labelKey) : t('web.robotRole.unitN', slot);
}

export function getRobotFullLabel(
  robotId: number,
  language: LanguagePreference = 'zh-CN',
): string {
  const t = createLanguageTranslator(language);
  const side = robotId < 100 ? t('web.team.redShort') : t('web.team.blueShort');
  return `${side} ${getRobotNumber(robotId)} ${getRobotRoleLabel(robotId, language)}`;
}

export function robotSupportsLevel(robotId: number): boolean {
  const slot = robotId % 100;
  return ROLE_BY_SLOT[slot]?.supportsLevel ?? false;
}

export function getRobotIconUrl(robotId: number): string {
  const team = robotId < 100 ? 'red' : 'blue';
  const slot = robotId % 100;
  const iconKey = ROLE_BY_SLOT[slot]?.iconKey ?? 'infantry';
  return rosterIcons[team][iconKey];
}

export function getRosterForArena(
  arenaId: ArenaId,
  team: 'red' | 'blue',
  language: LanguagePreference = 'zh-CN',
): RosterSlotMeta[] {
  const roster = getRefereeRoster(arenaId).filter((entry) => entry.team === team);
  if (team === 'red') roster.reverse();
  return roster.map(({ robotId }) => {
    const slotNumber = getRobotNumber(robotId);
    return {
      robotId,
      team,
      slotNumber,
      shortCode: getRobotShortCode(robotId),
      roleLabel: getRobotRoleLabel(robotId, language),
      fullLabel: getRobotFullLabel(robotId, language),
      supportsLevel: robotSupportsLevel(robotId),
      iconUrl: getRobotIconUrl(robotId),
    };
  });
}

export function formatMatchClock(seconds: number, isFreeRoam = false, stage?: MatchStage): string {
  if (isFreeRoam) {
    const isPreMatch =
      stage === MatchStage.Preparation ||
      stage === MatchStage.SelfCheck ||
      stage === MatchStage.Countdown5s;
    if (!isPreMatch) return 'FREE';
  }
  const clamped = Math.max(0, Math.ceil(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function isUrgentCountdown(stage: MatchStage, remainingSeconds: number): boolean {
  if (stage === MatchStage.Countdown5s) return true;
  return stage === MatchStage.InProgress && remainingSeconds <= 10 && remainingSeconds >= 0;
}

export interface StageMeta {
  labelZh: string;
  labelEn: string;
  color: string;
  accentColor?: string;
}

export function getStageMeta(stage: MatchStage, arenaId?: ArenaId): StageMeta {
  switch (stage) {
    case MatchStage.NotStarted:
      return { labelZh: '赛外待命', labelEn: 'STANDBY', color: '#9AA8B8' };
    case MatchStage.Preparation:
      return {
        labelZh: arenaId === 'rmul2027_1v1' ? '2分钟准备' : '3分钟准备',
        labelEn: 'PREP',
        color: '#7CEEF0',
        accentColor: '#DBFEF8',
      };
    case MatchStage.SelfCheck:
      return {
        labelZh: '15秒自检',
        labelEn: 'SELF-CHECK',
        color: '#7CEEF0',
        accentColor: '#DBFEF8',
      };
    case MatchStage.Countdown5s:
      return { labelZh: '5秒倒计时', labelEn: 'COUNTDOWN', color: TACTICAL_COLORS.amber };
    case MatchStage.InProgress:
      return { labelZh: '比赛阶段', labelEn: 'LIVE', color: '#1CE08A' };
    case MatchStage.Settlement:
      return { labelZh: '比赛结束', labelEn: 'FINISHED', color: '#9AA8B8' };
    case MatchStage.Paused:
      return {
        labelZh: '官方暂停',
        labelEn: 'PAUSED',
        color: '#FEE6BA',
        accentColor: '#F6C84C',
      };
    default:
      return { labelZh: '赛外待命', labelEn: 'STANDBY', color: '#9AA8B8' };
  }
}

export interface WinReasonInfo {
  code: number;
  labelZh: string;
  labelEn: string;
  isAborted: boolean;
  isDraw: boolean;
}

const WIN_REASON_TABLE: Record<number, Omit<WinReasonInfo, 'code'>> = {
  0: { labelZh: '本局已结束', labelEn: 'Match Complete', isAborted: false, isDraw: false },
  1: { labelZh: '敌方基地被摧毁', labelEn: 'Enemy Base Destroyed', isAborted: false, isDraw: false },
  2: { labelZh: '败方机器人已被全部歼灭', labelEn: 'All Enemy Robots Destroyed', isAborted: false, isDraw: false },
  3: { labelZh: '败方胜利点归零', labelEn: 'Enemy Victory Points Depleted', isAborted: false, isDraw: false },
  4: { labelZh: '时间到，按胜利点判定', labelEn: 'Time Up · Higher Victory Points', isAborted: false, isDraw: false },
  5: { labelZh: '时间到，按基地剩余血量判定', labelEn: 'Time Up · Higher Base HP', isAborted: false, isDraw: false },
  6: { labelZh: '时间到，按前哨站剩余血量判定', labelEn: 'Time Up · Higher Outpost HP', isAborted: false, isDraw: false },
  7: { labelZh: '时间到，按总伤害血量判定', labelEn: 'Time Up · Higher Total Damage', isAborted: false, isDraw: false },
  8: { labelZh: '时间到，按剩余血量判定', labelEn: 'Time Up · Higher Remaining HP', isAborted: false, isDraw: false },
  9: { labelZh: '时间到，按首次被扣除血量时间判定', labelEn: 'Time Up · Later First Damage Taken', isAborted: false, isDraw: false },
  10: { labelZh: '时间到，按总发弹量判定', labelEn: 'Time Up · More Shots Fired', isAborted: false, isDraw: false },
  11: { labelZh: '时间到，按首次发弹时间判定', labelEn: 'Time Up · Earlier First Shot', isAborted: false, isDraw: false },
  12: { labelZh: '时间到，双方数据一致，判定平局', labelEn: 'Time Up · Draw', isAborted: false, isDraw: true },
  13: { labelZh: '主裁判终止比赛', labelEn: 'Match Aborted by Referee', isAborted: true, isDraw: false },
  14: { labelZh: '主裁判手动判定胜负', labelEn: 'Referee Decision', isAborted: false, isDraw: false },
  15: { labelZh: '时间到，按控制度判定', labelEn: 'Time Up · Higher Control Points', isAborted: false, isDraw: false },
};

export function getWinReasonInfo(code: number): WinReasonInfo {
  const safeCode = Number.isFinite(code) ? Math.trunc(code) : 0;
  const entry = WIN_REASON_TABLE[safeCode] ?? WIN_REASON_TABLE[0];
  return { code: safeCode, ...entry };
}

export interface ModuleStatusOverrides extends Partial<HudTelemetryLinks> {
  /** Video transmission link bitrate in Mbps (`2..10 Mbps` emits official yellow `'warning'`; `< 2` offline). */
  videoRateMbps?: number;
  /** Explicit degraded VTM warning flag (`'warning'`). */
  videoWarning?: boolean;
  /** Speed-monitor / module installation warning flag (`'warning'`). */
  modulesWarning?: boolean;
  /** Alias for module fault warning (`'warning'`). */
  moduleFault?: boolean;
}

/**
 * Official 2-row dynamic Module Status Strip (`Signallamp` spec):
 * Row 1 (5): 机器人 / 遥控器 / 自定义客户端 (user-locked) / 图传 / RFID识别 (激光检测模块 for Aerial)
 * Row 2 (up to 6): 模块 / [UWB / Marker hidden in 3V3] / 底盘 / 云台 / [17mm电源 or 42mm电源, hidden for Engineer]
 * RFID strictly emits `'online'` | `'offline'` (never `'active'`); degraded VTM (2..10 Mbps) & module fault emit `'warning'`.
 */
export function computeModuleStatus11(
  robot: MatchRobotSnapshot | undefined,
  snapshot: Pick<MatchSnapshot, 'customUiGraphics'> &
    Partial<Pick<MatchSnapshot, 'arenaId' | 'stage' | 'pausedFromStage'>>,
  overrides?: ModuleStatusOverrides,
  language: LanguagePreference = 'zh-CN',
): ModuleStatusItem11[] {
  const t = createLanguageTranslator(language);
  const slot = robot ? robot.robotId % 100 : 0;
  const isHero = slot === 1;
  const isEngineer = slot === 2;
  const isAerial = slot === 6;
  const is3v3 = snapshot.arenaId === 'rmul2027_3v3';
  const launcherLabel = isHero ? t('web.hud.module.power42mm') : t('web.hud.module.power17mm');
  const rfidLabel = isAerial ? t('web.hud.module.laserDetector') : t('web.hud.module.rfid');

  const robotOnline = overrides?.robot ?? Boolean(robot?.isOnline);
  const radioOnline = overrides?.radio ?? Boolean(robot?.isOnline);
  const customClientOnline = overrides?.customClient ?? snapshot.customUiGraphics.length > 0;

  const rateMbps = overrides?.videoRateMbps;
  const hasFiniteRate = rateMbps !== undefined && Number.isFinite(rateMbps);
  const videoOnline =
    overrides?.video ?? (hasFiniteRate ? rateMbps >= 2 : Boolean(robot?.isOnline));
  const videoDegraded = Boolean(
    videoOnline &&
      (overrides?.videoWarning || (hasFiniteRate && rateMbps >= 2 && rateMbps <= 10)),
  );

  const rfidDetected =
    overrides?.rfid ?? Boolean(robot && (robot.rfidMask1 !== 0 || robot.rfidMask2 !== 0));

  const modulesOnline = overrides?.modules ?? robotOnline;
  const modulesDegraded = Boolean(
    modulesOnline && (overrides?.modulesWarning || overrides?.moduleFault || robot?.shooterOffline),
  );
  const uwbOnline = overrides?.uwb ?? robotOnline;
  const markerOnline = overrides?.marker ?? false;

  const rails = resolveRobotPowerRails(robot, snapshot);
  const chassisOnline = overrides?.chassis ?? rails.chassisPowerOn;
  const chassisFault = Boolean(
    !chassisOnline &&
      robot &&
      robot.isAlive &&
      !robot.isRedCardEjected &&
      (robot.chassisCutSeconds > 0 || robot.overpowerRemainingSeconds > 0),
  );

  const gimbalOnline = overrides?.gimbal ?? rails.gimbalPowerOn;

  const shooterOnline = overrides?.shooter ?? rails.shooterPowerOn;
  const shooterFault = Boolean(
    !shooterOnline &&
      robot &&
      robot.isAlive &&
      !robot.isRedCardEjected &&
      (robot.isHeatLocked || robot.fireLockRemainingSeconds > 0 || robot.shooterOffline),
  );

  const toItem = (
    key: string,
    label: string,
    row: 0 | 1,
    online: boolean,
    opts?: { warning?: boolean; fault?: boolean },
  ): ModuleStatusItem11 => {
    let state: ModuleStatusState = online ? 'online' : 'offline';
    if (opts?.fault) state = 'fault';
    else if (opts?.warning && online) state = 'warning';
    return { key, label, row, state, online: state === 'online' || state === 'warning' };
  };

  const items: ModuleStatusItem11[] = [
    toItem('robot', t('web.hud.module.robot'), 0, robotOnline),
    toItem('radio', t('web.hud.module.radio'), 0, radioOnline),
    toItem('customClient', t('web.hud.module.customClient'), 0, customClientOnline),
    toItem('video', t('web.hud.module.video'), 0, videoOnline, { warning: videoDegraded }),
    toItem('rfid', rfidLabel, 0, rfidDetected),
    toItem('modules', t('web.hud.module.modules'), 1, modulesOnline, { warning: modulesDegraded }),
  ];

  if (!is3v3) {
    items.push(toItem('uwb', 'UWB', 1, uwbOnline));
    items.push(toItem('marker', 'Marker', 1, markerOnline));
  }

  items.push(toItem('chassis', t('web.hud.module.chassis'), 1, chassisOnline, { fault: chassisFault }));
  items.push(toItem('gimbal', t('web.hud.module.gimbal'), 1, gimbalOnline));

  if (!isEngineer) {
    items.push(toItem('shooter', launcherLabel, 1, shooterOnline, { fault: shooterFault }));
  }

  return items;
}

export function computeRobotUnitStatus(
  robot: Pick<
    MatchRobotSnapshot,
    'isRedCardEjected' | 'isAlive' | 'isOnline' | 'weaknessRemainingSeconds' | 'readBarRespawn'
  >,
  outOfCombatRemainingSeconds = 0,
  language: LanguagePreference = 'zh-CN',
): { text: string; color: string } {
  const t = createLanguageTranslator(language);
  if (robot.isRedCardEjected) return { text: t('web.hud.unitStatus.ejected'), color: '#FF6B77' };
  if (!robot.isOnline) return { text: t('web.hud.unitStatus.offline'), color: '#F4C461' };
  if (!robot.isAlive) return { text: t('web.hud.unitStatus.destroyed'), color: '#FF6B77' };
  if (robot.weaknessRemainingSeconds > 0) {
    return {
      text: robot.readBarRespawn
        ? t('web.hud.unitStatus.weak')
        : t('web.hud.unitStatus.weakSeconds', Math.ceil(robot.weaknessRemainingSeconds)),
      color: '#F4C461',
    };
  }
  if (outOfCombatRemainingSeconds > 0) {
    return {
      text: t('web.hud.unitStatus.outOfCombatIn', Math.ceil(outOfCombatRemainingSeconds)),
      color: '#F4C461',
    };
  }
  return { text: t('web.hud.unitStatus.outOfCombat'), color: '#1CE08A' };
}

/** Finds the highest-impact MVP robotId for settlement display. */
export function resolveSettlementMvpRobotId(
  robots: readonly MatchRobotSnapshot[],
  winnerTeam: 0 | 1 | 2,
): number | null {
  if (robots.length === 0) return null;
  const preferredTeam = winnerTeam === 1 ? 'red' : winnerTeam === 2 ? 'blue' : null;
  const pool =
    preferredTeam && robots.some((r) => r.team === preferredTeam && (r.damageDealt > 0 || r.kills > 0))
      ? robots.filter((r) => r.team === preferredTeam)
      : robots;
  let best: MatchRobotSnapshot | null = null;
  let bestScore = -1;
  for (const r of pool) {
    const score = r.damageDealt + r.kills * 150;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best && bestScore > 0 ? best.robotId : null;
}

export interface ScoreboardEditBounds {
  title: string;
  min: number;
  max: number;
  step: number;
  current: number;
}

export function computeScoreboardEditBounds(
  target: ScoreboardEditTarget,
  snapshot: MatchSnapshot,
  language: LanguagePreference = 'zh-CN',
): ScoreboardEditBounds {
  const t = createLanguageTranslator(language);
  const arenaId = snapshot.arenaId;
  switch (target) {
    case 'red-gold':
      return { title: t('web.scoreboard.editRedGold'), min: 0, max: 99999, step: 100, current: snapshot.redGold };
    case 'blue-gold':
      return { title: t('web.scoreboard.editBlueGold'), min: 0, max: 99999, step: 100, current: snapshot.blueGold };
    case 'red-base-hp':
      if (arenaId === 'rmul2027_1v1') {
        const u = snapshot.robots.find((r) => r.robotId === 3);
        return { title: t('web.scoreboard.editRed3Hp'), min: 0, max: u?.maxHp ?? 200, step: 20, current: u?.hp ?? 200 };
      }
      if (arenaId === 'rmul2027_3v3') {
        return computeScoreboardEditBounds('red-control', snapshot, language);
      }
      return { title: t('web.scoreboard.editRedBaseHp'), min: 0, max: 10000, step: 200, current: snapshot.redBaseHp };
    case 'blue-base-hp':
      if (arenaId === 'rmul2027_1v1') {
        const u = snapshot.robots.find((r) => r.robotId === 103);
        return { title: t('web.scoreboard.editBlue3Hp'), min: 0, max: u?.maxHp ?? 200, step: 20, current: u?.hp ?? 200 };
      }
      if (arenaId === 'rmul2027_3v3') {
        return computeScoreboardEditBounds('blue-control', snapshot, language);
      }
      return { title: t('web.scoreboard.editBlueBaseHp'), min: 0, max: 10000, step: 200, current: snapshot.blueBaseHp };
    case 'red-outpost-hp':
      return { title: t('web.scoreboard.editRedOutpostHp'), min: 0, max: 1000, step: 200, current: snapshot.redOutpostHp };
    case 'blue-outpost-hp':
      return { title: t('web.scoreboard.editBlueOutpostHp'), min: 0, max: 1000, step: 200, current: snapshot.blueOutpostHp };
    case 'red-score':
      return { title: t('web.scoreboard.editRedScore'), min: 0, max: 99, step: 1, current: snapshot.redScore };
    case 'blue-score':
      return { title: t('web.scoreboard.editBlueScore'), min: 0, max: 99, step: 1, current: snapshot.blueScore };
    case 'red-control':
      return { title: t('web.scoreboard.editRedControl'), min: 0, max: arenaId === 'rmul2027_3v3' ? 600 : Infinity, step: 0, current: snapshot.redControl };
    case 'blue-control':
      return { title: t('web.scoreboard.editBlueControl'), min: 0, max: arenaId === 'rmul2027_3v3' ? 600 : Infinity, step: 0, current: snapshot.blueControl };
    case 'rounds':
    default:
      return { title: t('web.scoreboard.editRounds'), min: 1, max: 99, step: 1, current: Math.max(1, snapshot.currentRound) };
  }
}
