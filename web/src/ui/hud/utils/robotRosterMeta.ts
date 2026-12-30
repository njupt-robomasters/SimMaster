import {
  MatchStage,
  resolveRobotPowerRails,
  type ArenaId,
  type MatchRobotSnapshot,
  type MatchSnapshot,
} from '@/contracts';
import type {
  HudTelemetryLinks,
  ModuleStatusItem11,
  ModuleStatusState,
  ScoreboardEditTarget,
} from '../hudTypes';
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

const ROLE_BY_SLOT: Record<number, { label: string; iconKey: string; supportsLevel: boolean }> = {
  1: { label: '重装', iconKey: 'hero', supportsLevel: true },
  2: { label: '工程', iconKey: 'engineer', supportsLevel: false },
  3: { label: '步兵', iconKey: 'infantry', supportsLevel: true },
  4: { label: '步兵', iconKey: 'infantry', supportsLevel: true },
  5: { label: '步兵', iconKey: 'infantry', supportsLevel: true },
  6: { label: '空中', iconKey: 'drone', supportsLevel: false },
  7: { label: '哨兵', iconKey: 'sentry', supportsLevel: false },
};

export function getTeamFromRobotId(robotId: number): 'red' | 'blue' {
  return robotId < 100 ? 'red' : 'blue';
}

export function getRobotNumber(robotId: number): number {
  return robotId % 100;
}

export function getRobotShortCode(robotId: number): string {
  const prefix = robotId < 100 ? 'R' : 'B';
  return `${prefix}${robotId % 100}`;
}

export function getRobotRoleLabel(robotId: number): string {
  const slot = robotId % 100;
  return ROLE_BY_SLOT[slot]?.label ?? `单位${slot}`;
}

export function getRobotFullLabel(robotId: number): string {
  const side = robotId < 100 ? '红' : '蓝';
  return `${side} ${getRobotNumber(robotId)} ${getRobotRoleLabel(robotId)}`;
}

export function robotSupportsLevel(robotId: number): boolean {
  const slot = robotId % 100;
  return ROLE_BY_SLOT[slot]?.supportsLevel ?? false;
}

export function getRobotIconUrl(robotId: number): string {
  const team = robotId < 100 ? 'red' : 'blue';
  const slot = robotId % 100;
  const iconKey = ROLE_BY_SLOT[slot]?.iconKey ?? 'infantry';
  return `./assets/images/ui/icons/${team}_${iconKey}.png`;
}

export function getRosterForArena(arenaId: ArenaId, team: 'red' | 'blue'): RosterSlotMeta[] {
  const base = team === 'red' ? 0 : 100;
  // Matches RobotRoster2027.GetRosterForMap: LabFlat & 7v7 display [1,3,4,6,7]
  const slots =
    arenaId === 'rmul2027_1v1'
      ? [3]
      : arenaId === 'rmul2027_3v3'
        ? [1, 3, 7]
        : [1, 3, 4, 6, 7];

  const ordered = team === 'red' ? [...slots].reverse() : slots;
  return ordered.map((slotNumber) => {
    const robotId = base + slotNumber;
    return {
      robotId,
      team,
      slotNumber,
      shortCode: getRobotShortCode(robotId),
      roleLabel: getRobotRoleLabel(robotId),
      fullLabel: getRobotFullLabel(robotId),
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
): ModuleStatusItem11[] {
  const slot = robot ? robot.robotId % 100 : 0;
  const isHero = slot === 1;
  const isEngineer = slot === 2;
  const isAerial = slot === 6;
  const is3v3 = snapshot.arenaId === 'rmul2027_3v3';
  const launcherLabel = isHero ? '42mm电源' : '17mm电源';
  const rfidLabel = isAerial ? '激光检测模块' : 'RFID识别';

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
    modulesOnline && (overrides?.modulesWarning || overrides?.moduleFault),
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
      (robot.isHeatLocked || robot.fireLockRemainingSeconds > 0),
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
    else if (opts?.warning && online) state = 'warning' as ModuleStatusState;
    const isWarn = (state as string) === 'warning';
    return { key, label, row, state, online: state === 'online' || isWarn };
  };

  const items: ModuleStatusItem11[] = [
    toItem('robot', '机器人', 0, robotOnline),
    toItem('radio', '遥控器', 0, radioOnline),
    toItem('customClient', '自定义客户端', 0, customClientOnline),
    toItem('video', '图传', 0, videoOnline, { warning: videoDegraded }),
    toItem('rfid', rfidLabel, 0, rfidDetected),
    toItem('modules', '模块', 1, modulesOnline, { warning: modulesDegraded }),
  ];

  if (!is3v3) {
    items.push(toItem('uwb', 'UWB', 1, uwbOnline));
    items.push(toItem('marker', 'Marker', 1, markerOnline));
  }

  items.push(toItem('chassis', '底盘', 1, chassisOnline, { fault: chassisFault }));
  items.push(toItem('gimbal', '云台', 1, gimbalOnline));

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
): { text: string; color: string } {
  if (robot.isRedCardEjected) return { text: '罚下', color: '#FF6B77' };
  if (!robot.isOnline) return { text: '离线', color: '#F4C461' };
  if (!robot.isAlive) return { text: '阵亡', color: '#FF6B77' };
  if (robot.weaknessRemainingSeconds > 0) {
    return {
      text: robot.readBarRespawn ? '虚弱' : `虚弱 ${Math.ceil(robot.weaknessRemainingSeconds)}s`,
      color: '#F4C461',
    };
  }
  if (outOfCombatRemainingSeconds > 0.05) {
    return {
      text: `${Math.ceil(outOfCombatRemainingSeconds)}s 后脱战`,
      color: '#F4C461',
    };
  }
  return { text: '已脱战', color: '#1CE08A' };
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
): ScoreboardEditBounds {
  const arenaId = snapshot.arenaId;
  switch (target) {
    case 'red-gold':
      return { title: '编辑 红方金币', min: 0, max: 99999, step: 100, current: snapshot.redGold };
    case 'blue-gold':
      return { title: '编辑 蓝方金币', min: 0, max: 99999, step: 100, current: snapshot.blueGold };
    case 'red-base-hp':
      if (arenaId === 'rmul2027_1v1') {
        const u = snapshot.robots.find((r) => r.robotId === 3);
        return { title: '编辑 红 3 步兵血量', min: 0, max: u?.maxHp ?? 200, step: 20, current: u?.hp ?? 200 };
      }
      if (arenaId === 'rmul2027_3v3') {
        return { title: '编辑 红方控制度', min: 0, max: 600, step: 50, current: snapshot.redControl };
      }
      return { title: '编辑 红方基地血量', min: 0, max: 10000, step: 100, current: snapshot.redBaseHp };
    case 'blue-base-hp':
      if (arenaId === 'rmul2027_1v1') {
        const u = snapshot.robots.find((r) => r.robotId === 103);
        return { title: '编辑 蓝 3 步兵血量', min: 0, max: u?.maxHp ?? 200, step: 20, current: u?.hp ?? 200 };
      }
      if (arenaId === 'rmul2027_3v3') {
        return { title: '编辑 蓝方控制度', min: 0, max: 600, step: 50, current: snapshot.blueControl };
      }
      return { title: '编辑 蓝方基地血量', min: 0, max: 10000, step: 100, current: snapshot.blueBaseHp };
    case 'red-outpost-hp':
      return { title: '编辑 红方前哨站血量', min: 0, max: 1000, step: 100, current: snapshot.redOutpostHp };
    case 'blue-outpost-hp':
      return { title: '编辑 蓝方前哨站血量', min: 0, max: 1000, step: 100, current: snapshot.blueOutpostHp };
    case 'red-score':
      return { title: '编辑 红方胜场数', min: 0, max: 99, step: 1, current: snapshot.redScore };
    case 'blue-score':
      return { title: '编辑 蓝方胜场数', min: 0, max: 99, step: 1, current: snapshot.blueScore };
    case 'red-control':
      return { title: '编辑 红方控制度', min: 0, max: 600, step: 50, current: snapshot.redControl };
    case 'blue-control':
      return { title: '编辑 蓝方控制度', min: 0, max: 600, step: 50, current: snapshot.blueControl };
    case 'rounds':
    default:
      return { title: '编辑比赛局数', min: 1, max: 99, step: 1, current: Math.max(1, snapshot.currentRound) };
  }
}
