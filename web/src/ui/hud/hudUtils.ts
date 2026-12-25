import type {
  ArenaId,
  MatchRobotSnapshot,
  MatchSnapshot,
  QuatTuple,
  RenderBackendId,
  SightGraphicPrimitive,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type {
  ControlZoneDisplayItem,
  HudTelemetryLinks,
  MinimapRobotPose,
  ModuleStatusItem11,
  ModuleStatusState,
  OfficialBuffDisplayItem,
  ScoreboardEditTarget,
} from './hudTypes';

export const HUD_VIRTUAL_WIDTH = 1920;
export const HUD_VIRTUAL_HEIGHT = 1080;

export const CHASSIS_BUFFER_CAPACITY_J = 60;
export const DEFAULT_SUPERCAP_CAPACITY_J = 2000;
export const SUPPLY_AMMO_STEP = 10;
export const REMOTE_AMMO_AMOUNT = 100;
export const REMOTE_AMMO_COST = 150;
export const RMUC_3V3_CONTROL_TARGET_SEC = 200;

export const LEVEL_EXPERIENCE_THRESHOLDS = [
  0, 550, 1100, 1650, 2200, 2750, 3300, 3850, 4400, 5000,
] as const;

export const TACTICAL_COLORS = {
  obsidian: '#070B12',
  surface: 'rgba(15, 22, 34, 0.80)',
  surfaceDeep: 'rgba(11, 16, 26, 0.92)',
  surfaceElevated: 'rgba(23, 34, 51, 0.88)',
  border: '#334964',
  borderSoft: '#24354B',
  red: '#E63946',
  redBright: '#FF5A63',
  redSoft: 'rgba(230, 57, 70, 0.25)',
  blue: '#00B4D8',
  blueBright: '#38BDF8',
  blueSoft: 'rgba(0, 180, 216, 0.25)',
  amber: '#F4A261',
  gold: '#F4C461',
  green: '#2ECC71',
  greenBright: '#36D97C',
  ice: '#89F3FF',
  textPrimary: '#F1F6FC',
  textSecondary: '#95ABC6',
  textDim: '#5F7591',
} as const;

/**
 * Matches `OfficialArenaHudView.UpdateOfficialCanvasScale()`:
 * continuous 1920x1080 uniform scale clamped to [0.5, 2.0].
 */
export function computeHudScale(viewportWidth: number, viewportHeight: number): number {
  if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight) || viewportWidth <= 0 || viewportHeight <= 0) {
    return 1;
  }
  return Math.max(0.5, Math.min(2.0, Math.min(viewportWidth / HUD_VIRTUAL_WIDTH, viewportHeight / HUD_VIRTUAL_HEIGHT)));
}

/**
 * Official 9-color RoboMaster 0x0301 Custom UI palette.
 * Color index 0 is faction primary (red `#FF4949` for Red, `#4398FF` for Blue).
 */
export const CUSTOM_UI_PALETTE: readonly string[] = [
  '#FF4949', // 0: Team primary (Red/Blue)
  '#FFEB36', // 1: Yellow
  '#AFF72B', // 2: Green
  '#FF932D', // 3: Orange
  '#BC54C4', // 4: Purple
  '#FF7BAA', // 5: Pink
  '#44ECF1', // 6: Cyan
  '#000000', // 7: Black
  '#FFFFFF', // 8: White
] as const;

export const CUSTOM_UI_BLUE_PRIMARY = '#4398FF';

export function getCustomUiColor(colorIndex: number, isBlueTeam: boolean): string {
  const safeIndex = Math.max(0, Math.min(CUSTOM_UI_PALETTE.length - 1, Math.trunc(colorIndex)));
  if (safeIndex === 0 && isBlueTeam) return CUSTOM_UI_BLUE_PRIMARY;
  return CUSTOM_UI_PALETTE[safeIndex];
}

export function sortCustomUiGraphics(
  graphics: readonly SightGraphicPrimitive[],
): SightGraphicPrimitive[] {
  return graphics
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      if (a.item.layer !== b.item.layer) return a.item.layer - b.item.layer;
      if (a.item.name !== b.item.name) return a.item.name - b.item.name;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

/** Converts 0x0301 wire coords (1920x1080 bottom-left origin) to top-left Canvas2D coords. */
export function customUiToCanvasPoint(x: number, y: number): { x: number; y: number } {
  return { x, y: HUD_VIRTUAL_HEIGHT - y };
}

/** Computes arc endpoint in 1920x1080 Canvas2D space (0 deg = 12 o'clock, clockwise). */
export function customUiArcPoint(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  degrees: number,
): { x: number; y: number } {
  const rad = (degrees * Math.PI) / 180;
  return {
    x: cx + rx * Math.sin(rad),
    y: cy - ry * Math.cos(rad),
  };
}

export interface VirtualViewportTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export function computeVirtualViewportTransform(
  width: number,
  height: number,
): VirtualViewportTransform {
  if (width <= 0 || height <= 0) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }
  const scale = Math.min(width / HUD_VIRTUAL_WIDTH, height / HUD_VIRTUAL_HEIGHT);
  return {
    scale,
    offsetX: (width - HUD_VIRTUAL_WIDTH * scale) * 0.5,
    offsetY: (height - HUD_VIRTUAL_HEIGHT * scale) * 0.5,
  };
}

export interface ArenaDimensions {
  widthM: number; // X axis (Red +X left, Blue -X right on broadcast minimap)
  depthM: number; // Y axis (Z-up arena width)
}

export function getArenaDimensions(arenaId: ArenaId): ArenaDimensions {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return { widthM: 28, depthM: 16 };
    case 'rmul2027_3v3':
      return { widthM: 12, depthM: 8 };
    case 'rmul2027_1v1':
      return { widthM: 5, depthM: 5 };
    case 'lab_flat':
      return { widthM: 32, depthM: 32 };
  }
}

export function getArenaShortName(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return '7V7';
    case 'rmul2027_3v3':
      return '3V3';
    case 'rmul2027_1v1':
      return '1V1';
    case 'lab_flat':
      return '平地';
  }
}

export function getArenaFormatCode(arenaId: ArenaId): '7V7' | '3V3' | '1V1' | 'LAB' {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return '7V7';
    case 'rmul2027_3v3':
      return '3V3';
    case 'rmul2027_1v1':
      return '1V1';
    case 'lab_flat':
      return 'LAB';
  }
}

export function hasOfficial7v7Props(arenaId: ArenaId): boolean {
  return arenaId === 'rmuc2027_7v7';
}

export function getMinimapImageUrl(arenaId: ArenaId): string {
  return `./assets/arenas/${arenaId}/minimap.png`;
}

export interface MinimapFieldRect {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export function computeMinimapFieldRect(
  canvasWidth: number,
  canvasHeight: number,
  arenaId: ArenaId,
  paddingPx = 6,
): MinimapFieldRect {
  const { widthM, depthM } = getArenaDimensions(arenaId);
  const availW = Math.max(1, canvasWidth - paddingPx * 2);
  const availH = Math.max(1, canvasHeight - paddingPx * 2);
  const scale = Math.min(availW / widthM, availH / depthM);
  const width = widthM * scale;
  const height = depthM * scale;
  return {
    x: (canvasWidth - width) * 0.5,
    y: (canvasHeight - height) * 0.5,
    width,
    height,
    scale,
  };
}

/**
 * Broadcast minimap projection from MuJoCo right-handed Z-up meters `(x, y)`:
 * Red side (+X) maps left, Blue side (-X) maps right, +Y maps downward.
 * Matches `OfficialMinimapControl` and generated `minimap.png` landmark positions.
 */
export function worldToMinimapPixel(
  worldX: number,
  worldY: number,
  arenaId: ArenaId,
  rect: MinimapFieldRect,
): { x: number; y: number } {
  const { widthM, depthM } = getArenaDimensions(arenaId);
  const clampedX = Math.max(-widthM * 0.52, Math.min(widthM * 0.52, worldX));
  const clampedY = Math.max(-depthM * 0.52, Math.min(depthM * 0.52, worldY));
  return {
    x: rect.x + (widthM * 0.5 - clampedX) * rect.scale,
    y: rect.y + (depthM * 0.5 + clampedY) * rect.scale,
  };
}

/** Inverse projection from canvas pixel to MuJoCo Z-up arena meters `(x, y)`. */
export function minimapPixelToWorld(
  pixelX: number,
  pixelY: number,
  arenaId: ArenaId,
  rect: MinimapFieldRect,
): { x: number; y: number } {
  const { widthM, depthM } = getArenaDimensions(arenaId);
  const safeScale = rect.scale > 1e-6 ? rect.scale : 1;
  const rawX = widthM * 0.5 - (pixelX - rect.x) / safeScale;
  const rawY = (pixelY - rect.y) / safeScale - depthM * 0.5;
  return {
    x: Math.max(-widthM * 0.5, Math.min(widthM * 0.5, rawX)),
    y: Math.max(-depthM * 0.5, Math.min(depthM * 0.5, rawY)),
  };
}

/** Extracts Z-up yaw angle (rad) from MuJoCo quaternion `(x, y, z, w)`. */
export function yawFromQuatZUp(q: QuatTuple): number {
  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(sinyCosp, cosyCosp);
}

/**
 * Converts Z-up heading yaw (0 = +X, CCW toward +Y) into minimap screen angle
 * where screen +X corresponds to world -X and screen +Y corresponds to world +Y.
 */
export function worldYawToMinimapAngleRad(yawRad: number): number {
  return Math.atan2(Math.sin(yawRad), -Math.cos(yawRad));
}

/**
 * Enforces official minimap visibility fairness filter:
 * - `0` (official): spectators see all; players see allies + optional radar-spotted enemies.
 * - `1` (team): spectators see all; players see only own team.
 * - `2` (all): everyone sees both teams.
 */
export function filterVisibleRobotsForMinimap(
  robots: readonly MinimapRobotPose[],
  viewerTeam: TeamSide,
  minimapVisibility: number,
  spottedRobotIds?: ReadonlySet<number>,
): MinimapRobotPose[] {
  const mode = Math.max(0, Math.min(2, Math.trunc(minimapVisibility)));
  if (viewerTeam === 'spectator' || mode === 2) {
    return robots.slice();
  }
  if (mode === 1) {
    return robots.filter((r) => r.team === viewerTeam);
  }
  // mode === 0 (official fairness)
  return robots.filter(
    (r) =>
      r.team === viewerTeam ||
      (spottedRobotIds ? spottedRobotIds.has(r.robotId) : false),
  );
}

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
  return `./assets/images/icons/${team}_${iconKey}.png`;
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
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function isUrgentCountdown(stage: MatchStage, remainingSeconds: number): boolean {
  if (stage === MatchStage.Countdown5s) return true;
  return stage === MatchStage.InProgress && remainingSeconds <= 30 && remainingSeconds >= 0;
}

export interface StageMeta {
  labelZh: string;
  labelEn: string;
  color: string;
}

export function getStageMeta(stage: MatchStage, arenaId?: ArenaId): StageMeta {
  switch (stage) {
    case MatchStage.NotStarted:
      return { labelZh: '赛外待命', labelEn: 'STANDBY', color: '#9AA8B8' };
    case MatchStage.Preparation:
      return {
        labelZh: arenaId === 'rmul2027_1v1' ? '2分钟准备' : '3分钟准备',
        labelEn: 'PREP',
        color: TACTICAL_COLORS.gold,
      };
    case MatchStage.SelfCheck:
      return { labelZh: '15秒自检', labelEn: 'SELF-CHECK', color: TACTICAL_COLORS.gold };
    case MatchStage.Countdown5s:
      return { labelZh: '5秒倒计时', labelEn: 'COUNTDOWN', color: TACTICAL_COLORS.amber };
    case MatchStage.InProgress:
      return { labelZh: '比赛阶段', labelEn: 'LIVE', color: '#1CE08A' };
    case MatchStage.Settlement:
      return { labelZh: '比赛结束', labelEn: 'FINISHED', color: '#9AA8B8' };
    case MatchStage.Paused:
      return { labelZh: '官方暂停', labelEn: 'PAUSED', color: '#E64A4A' };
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

/** Matches `RefereeTeamSnapshot.ImmediateRespawnCost`: ceil(elapsed/60)*80 + level*20. */
export function computeImmediateRespawnCost(elapsedSeconds: number, level: number): number {
  const minutesCeil = Math.ceil(Math.max(0, elapsedSeconds) / 60);
  const safeLevel = Math.max(1, Math.min(10, Math.trunc(level)));
  return minutesCeil * 80 + safeLevel * 20;
}

/** Matches `RuleSet2027.RemoteHealthCost`: 50 + ceil((elapsed/60)*20). */
export function computeRemoteHealthCost(elapsedSeconds: number): number {
  return 50 + Math.ceil((Math.max(0, elapsedSeconds) / 60) * 20);
}

/**
 * Exact 2027 O-Key Supply Stepper clamping:
 * aligns to 10-round increments, clamped to [10, max(10, available)] (or 0 when explicitly cleared).
 */
export function computeSupplyStepper(
  currentAmount: number,
  deltaOrAction: number | 'max' | 'clear',
  available: number,
): number {
  const safeAvail = Math.max(0, Math.floor(available / SUPPLY_AMMO_STEP) * SUPPLY_AMMO_STEP);
  const upper = Math.max(SUPPLY_AMMO_STEP, safeAvail);
  if (deltaOrAction === 'max') return upper;
  if (deltaOrAction === 'clear') return SUPPLY_AMMO_STEP;
  const raw = currentAmount + deltaOrAction;
  const aligned = Math.trunc(raw / SUPPLY_AMMO_STEP) * SUPPLY_AMMO_STEP;
  return Math.max(SUPPLY_AMMO_STEP, Math.min(upper, aligned));
}

export interface ExpProgressInfo {
  level: number;
  experience: number;
  currentThreshold: number;
  nextThreshold: number;
  ratio: number;
  label: string;
}

/** Matches OfficialArenaHudView.Refresh.cs & RuleSet2027 experience progression. */
export function computeExpProgress(
  level: number,
  experience: number,
): ExpProgressInfo {
  const safeLv = Math.max(1, Math.min(10, Math.trunc(level)));
  const safeExp = Math.max(0, Number.isFinite(experience) ? experience : 0);
  const currentThreshold = LEVEL_EXPERIENCE_THRESHOLDS[safeLv - 1] ?? 0;
  const nextThreshold = safeLv < 10 ? LEVEL_EXPERIENCE_THRESHOLDS[safeLv] : currentThreshold;
  const span = nextThreshold - currentThreshold;
  const ratio =
    safeLv >= 10 || span <= 0
      ? 1
      : Math.max(0, Math.min(1, (safeExp - currentThreshold) / span));
  const expText = Number.isInteger(safeExp) ? String(safeExp) : safeExp.toFixed(1);
  const label =
    safeLv < 10 && nextThreshold > currentThreshold
      ? `Lv.${safeLv} 经验 ${expText}/${nextThreshold}`
      : `Lv.${safeLv} 经验 ${expText}`;
  return {
    level: safeLv,
    experience: safeExp,
    currentThreshold,
    nextThreshold,
    ratio,
    label,
  };
}

/**
 * Generates an SVG path for OfficialMyRobotBadge's left-side golden EXP arc:
 * spans 128° -> 128° + 112° * clamp(ratio, 0, 1) in standard SVG coordinates (0° = +X, CW).
 */
export function computeExpArcPath(
  cx: number,
  cy: number,
  radius: number,
  ratio: number,
  startDeg = 128,
  maxSweepDeg = 112,
): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  if (clamped <= 1e-4) return '';
  const sweep = maxSweepDeg * clamped;
  const endDeg = startDeg + sweep;
  const sRad = (startDeg * Math.PI) / 180;
  const eRad = (endDeg * Math.PI) / 180;
  const x0 = cx + Math.cos(sRad) * radius;
  const y0 = cy + Math.sin(sRad) * radius;
  const x1 = cx + Math.cos(eRad) * radius;
  const y1 = cy + Math.sin(eRad) * radius;
  const largeArc = sweep > 180 ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

/**
 * Exact 2-row 11-item OfficialModuleStatusStrip matching OfficialModuleStatusStrip.cs & 04b screenshot 1:1.
 * ZERO items added, removed, or reordered!
 * Row 1 (5): 机器人 / 遥控器 / 自定义客户端 / 图传 / RFID识别
 * Row 2 (6): 模块 / UWB / Marker / 底盘 / 云台 / 17mm电源 (or 42mm电源 for hero)
 */
export function computeModuleStatus11(
  robot: MatchRobotSnapshot | undefined,
  snapshot: Pick<MatchSnapshot, 'customUiGraphics'>,
  overrides?: Partial<HudTelemetryLinks>,
): ModuleStatusItem11[] {
  const isHero = robot ? robot.robotId % 100 === 1 : false;
  const launcherLabel = isHero ? '42mm电源' : '17mm电源';

  const robotOnline = overrides?.robot ?? Boolean(robot?.isOnline);
  const radioOnline = overrides?.radio ?? Boolean(robot?.isOnline);
  const customClientOnline = overrides?.customClient ?? snapshot.customUiGraphics.length > 0;
  const videoOnline = overrides?.video ?? Boolean(robot?.isOnline);
  const rfidActive =
    overrides?.rfid ?? Boolean(robot && (robot.rfidMask1 !== 0 || robot.rfidMask2 !== 0));

  const modulesOnline = overrides?.modules ?? robotOnline;
  const uwbOnline = overrides?.uwb ?? robotOnline;
  const markerOnline = overrides?.marker ?? false;

  const chassisFault = Boolean(
    robot && (robot.chassisCutSeconds > 0 || robot.overpowerRemainingSeconds > 0),
  );
  const chassisOnline =
    overrides?.chassis ?? Boolean(robot && robot.isOnline && robot.isAlive && !robot.isDisabled && !chassisFault);

  const gimbalOnline =
    overrides?.gimbal ?? Boolean(robot && robot.isOnline && robot.isAlive && !robot.isDisabled);

  const shooterFault = Boolean(
    robot && (robot.isHeatLocked || robot.fireLockRemainingSeconds > 0),
  );
  const shooterOnline =
    overrides?.shooter ??
    Boolean(robot && robot.isOnline && robot.isAlive && !robot.isDisabled && !shooterFault);

  const toItem = (
    key: string,
    label: string,
    row: 0 | 1,
    online: boolean,
    opts?: { active?: boolean; fault?: boolean },
  ): ModuleStatusItem11 => {
    let state: ModuleStatusState = online ? 'online' : 'offline';
    if (opts?.fault) state = 'fault';
    else if (opts?.active && online) state = 'active';
    return { key, label, row, state, online: state === 'online' || state === 'active' };
  };

  return [
    toItem('robot', '机器人', 0, robotOnline),
    toItem('radio', '遥控器', 0, radioOnline),
    toItem('customClient', '自定义客户端', 0, customClientOnline),
    toItem('video', '图传', 0, videoOnline),
    toItem('rfid', 'RFID识别', 0, rfidActive, { active: rfidActive }),
    toItem('modules', '模块', 1, modulesOnline),
    toItem('uwb', 'UWB', 1, uwbOnline),
    toItem('marker', 'Marker', 1, markerOnline),
    toItem('chassis', '底盘', 1, chassisOnline, { fault: chassisFault }),
    toItem('gimbal', '云台', 1, gimbalOnline),
    toItem('shooter', launcherLabel, 1, shooterOnline, { fault: shooterFault }),
  ];
}

export interface LargeRuneGroupRow {
  groupIndex: number; // 0..4
  label: string; // 第1组..第5组
  hit1: number; // 0=pending, -1=miss, 1..10=ring
  hit2: number;
  state: 'completed' | 'current' | 'pending';
}

export interface LargeRuneTableStats {
  rows: LargeRuneGroupRow[];
  hits: number;
  totalScore: number;
  average: number;
  excludedRingsText: string;
}

/** Computes exact 5-group Large Power Rune hit ring table metrics matching PowerRunePanel.cs. */
export function computeLargeRuneTableStats(
  rings: readonly number[],
  completedGroups: number,
  minimumRing: number,
  blanking = false,
): LargeRuneTableStats {
  const safeGroups = Math.max(0, Math.min(5, Math.trunc(completedGroups)));
  const safeMinRing = Math.max(1, Math.min(10, Math.trunc(minimumRing)));
  let hits = 0;
  let totalScore = 0;
  for (let i = 0; i < 10; i++) {
    const val = rings[i] ?? 0;
    if (val > 0) {
      hits++;
      totalScore += val;
    }
  }
  const average = hits > 0 ? totalScore / hits : 0;
  const excludedRingsText =
    safeMinRing <= 1
      ? '—'
      : Array.from({ length: safeMinRing - 1 }, (_, i) => String(i + 1)).join(' ');

  const rows: LargeRuneGroupRow[] = [];
  for (let g = 0; g < 5; g++) {
    const state: LargeRuneGroupRow['state'] =
      g === safeGroups && !blanking
        ? 'current'
        : g < safeGroups
          ? 'completed'
          : 'pending';
    rows.push({
      groupIndex: g,
      label: `第${g + 1}组`,
      hit1: rings[g * 2] ?? 0,
      hit2: rings[g * 2 + 1] ?? 0,
      state,
    });
  }
  return { rows, hits, totalScore, average, excludedRingsText };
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

/**
 * Formats active buffs matching OfficialArenaHudView.Refresh.cs & RuleSet2027.ts (`RefereeBuffKind`):
 * 0=Defense, 1=Healing, 2=CoolingMultiplier, 3=CoolingBonus, 4=Attack, 5=Vulnerability.
 */
export function formatOfficialBuffItems(
  robot: MatchRobotSnapshot | undefined,
): OfficialBuffDisplayItem[] {
  if (!robot || !robot.isAlive) return [];
  const items: OfficialBuffDisplayItem[] = [];

  if (robot.invulnerableSeconds > 0.05) {
    const total = Math.max(3, robot.invulnerableSeconds);
    items.push({
      id: 'invincible',
      icon: 'invincible',
      valueText: `${Math.ceil(robot.invulnerableSeconds)}s`,
      remainingSeconds: robot.invulnerableSeconds,
      durationSeconds: total,
      detail: `无敌状态 · 剩余 ${Math.ceil(robot.invulnerableSeconds)}s`,
    });
  }

  if (robot.ammoReserve > 0) {
    items.push({
      id: 'reserve',
      icon: 'reserve',
      valueText: String(robot.ammoReserve),
      remainingSeconds: 2,
      durationSeconds: 2,
      detail: `堡垒储备发弹量 +${robot.ammoReserve}`,
      sustained: true,
    });
  }

  // Group buffs by display category (Defense/Vulnerability net offset, strongest Cooling, Attack, Healing)
  let bestDef = 0;
  let defRem = 0;
  let defTot = 1;
  let bestVuln = 0;
  let vulnRem = 0;
  let vulnTot = 1;
  let bestHeal: { val: number; rem: number; tot: number } | null = null;
  let bestCool: { text: string; strength: number; rem: number; tot: number } | null = null;
  let bestAtk: { val: number; rem: number; tot: number } | null = null;

  for (const b of robot.buffs) {
    if (b.remainingSeconds <= 0.01) continue;
    const tot = Math.max(b.totalSeconds || b.remainingSeconds, b.remainingSeconds, 0.1);
    switch (b.kind) {
      case 0: // Defense
        if (b.value > bestDef) {
          bestDef = b.value;
          defRem = b.remainingSeconds;
          defTot = tot;
        }
        break;
      case 1: // Healing
        if (!bestHeal || b.value > bestHeal.val) {
          bestHeal = { val: b.value, rem: b.remainingSeconds, tot };
        }
        break;
      case 2: { // CoolingMultiplier
        const strength = (b.value - 1) * Math.max(1, robot.coolingRate);
        if (!bestCool || strength > bestCool.strength) {
          bestCool = {
            text: `×${Number(b.value.toFixed(1))}`,
            strength,
            rem: b.remainingSeconds,
            tot,
          };
        }
        break;
      }
      case 3: { // CoolingBonus
        const strength = b.value;
        if (!bestCool || strength > bestCool.strength) {
          bestCool = {
            text: `+${Math.round(b.value)}/s`,
            strength,
            rem: b.remainingSeconds,
            tot,
          };
        }
        break;
      }
      case 4: // Attack
        if (!bestAtk || b.value > bestAtk.val) {
          bestAtk = { val: b.value, rem: b.remainingSeconds, tot };
        }
        break;
      case 5: // Vulnerability
        if (b.value > bestVuln) {
          bestVuln = b.value;
          vulnRem = b.remainingSeconds;
          vulnTot = tot;
        }
        break;
      default:
        break;
    }
  }

  const netDef = bestDef - bestVuln;
  if (netDef > 1e-4) {
    const pct = `${Math.round(netDef * 100)}%`;
    items.push({
      id: 'defense',
      icon: 'defense',
      valueText: pct,
      remainingSeconds: defRem,
      durationSeconds: defTot,
      detail: `防御增益 · ${pct} · ${Math.ceil(defRem)}s`,
    });
  } else if (netDef < -1e-4) {
    const pct = `${Math.round(-netDef * 100)}%`;
    items.push({
      id: 'vulnerability',
      icon: 'vulnerability',
      valueText: pct,
      remainingSeconds: vulnRem,
      durationSeconds: vulnTot,
      detail: `易伤减益 · ${pct} · ${Math.ceil(vulnRem)}s`,
    });
  }

  if (bestHeal && bestHeal.val > 0) {
    const pctVal = bestHeal.val <= 1 ? bestHeal.val * 100 : (bestHeal.val / Math.max(1, robot.maxHp)) * 100;
    const txt = `${Math.max(1, Math.round(pctVal))}%`;
    items.push({
      id: 'healing',
      icon: 'healing',
      valueText: txt,
      remainingSeconds: bestHeal.rem,
      durationSeconds: bestHeal.tot,
      detail: `回血增益 · ${txt}/s · ${Math.ceil(bestHeal.rem)}s`,
    });
  }

  if (bestCool) {
    items.push({
      id: 'cooling',
      icon: 'cooling',
      valueText: bestCool.text,
      remainingSeconds: bestCool.rem,
      durationSeconds: bestCool.tot,
      detail: `冷却增益 · ${bestCool.text} · ${Math.ceil(bestCool.rem)}s`,
    });
  }

  if (bestAtk && bestAtk.val > 0) {
    const txt = `×${Number(bestAtk.val.toFixed(1))}`;
    items.push({
      id: 'attack',
      icon: 'attack',
      valueText: txt,
      remainingSeconds: bestAtk.rem,
      durationSeconds: bestAtk.tot,
      detail: `攻击增益 · ${txt} · ${Math.ceil(bestAtk.rem)}s`,
    });
  }

  // RFID zone active indicator if robot has active RFID bits without a listed zone buff
  if ((robot.rfidMask1 !== 0 || robot.rfidMask2 !== 0) && items.length === 0) {
    items.push({
      id: 'rfid',
      icon: 'rfid',
      valueText: 'RFID',
      remainingSeconds: 2,
      durationSeconds: 2,
      detail: 'RFID 增益区识别中',
      sustained: true,
    });
  }

  return items;
}

/** Derives 3-card RMUL 3V3 ControlZoneStrip items when not explicitly provided. */
export function derive3v3ControlZones(
  snapshot: MatchSnapshot,
  overrideZones?: readonly ControlZoneDisplayItem[],
): ControlZoneDisplayItem[] {
  if (overrideZones && overrideZones.length > 0) return overrideZones.slice();
  if (snapshot.arenaId !== 'rmul2027_3v3') return [];

  const defs: Array<{ id: number; title: string }> = [
    { id: 0, title: '红方高地' },
    { id: 2, title: '中央控制区' },
    { id: 1, title: '蓝方高地' },
  ];

  return defs.map((def) => {
    const matched = snapshot.territories.find((t) => t.kind === def.id);
    const owner: 'red' | 'blue' | null =
      matched && matched.temporaryOwner !== 'none'
        ? matched.temporaryOwner
        : matched && matched.captureProgressSeconds >= 4.99
          ? matched.fullOwner
          : null;
    const progress = matched ? Math.max(0, Math.min(5, matched.captureProgressSeconds)) : 0;
    const redP = owner === 'red' || matched?.fullOwner === 'red' ? progress : 0;
    const blueP = owner === 'blue' || matched?.fullOwner === 'blue' ? progress : 0;
    const contested = false;
    const teamLabel = owner === 'red' ? '红方' : owner === 'blue' ? '蓝方' : '';
    const statusText = owner
      ? `${teamLabel}已占领`
      : progress > 0.05
        ? `${matched?.fullOwner === 'blue' ? '蓝方' : '红方'}占领中`
        : '中立';

    return {
      id: def.id,
      title: def.title,
      owner,
      redProgressSec: redP,
      blueProgressSec: blueP,
      redActive: owner === 'red',
      blueActive: owner === 'blue',
      contested,
      statusText,
      progressSec: Math.max(redP, blueP),
      maxProgressSec: 5,
    };
  });
}

export function formatRenderBackendBadge(
  backendId: RenderBackendId,
  customBadge?: string,
): string {
  if (customBadge && customBadge.includes('·')) return customBadge;
  switch (backendId) {
    case 'three-webgpu':
      return 'Three.js · WebGPU';
    case 'three-webgl2':
      return 'Three.js · WebGL2';
    case 'simrender-shm':
      return customBadge ? `SimRender · ${customBadge}` : 'SimRender · D3D12';
    case 'wgpu-native':
      return 'wgpu · Native';
  }
}

export function formatRttMs(rttMs: number | undefined): string {
  if (rttMs === undefined || !Number.isFinite(rttMs) || rttMs < 0) return '-- ms';
  if (rttMs < 1) return '<1 ms';
  return `${Math.round(rttMs)} ms`;
}

export function computeAmmoQuotaStatus(
  teamRobots: readonly MatchRobotSnapshot[],
  quotaTotal = 1000,
  explicitUsed?: number,
): { used: number; remaining: number; total: number; ratio: number } {
  const derivedUsed = teamRobots.reduce(
    (sum, r) => sum + Math.max(0, r.ammoReserve) + Math.max(0, r.ammoRemaining),
    0,
  );
  const used = Math.max(0, Math.trunc(explicitUsed ?? derivedUsed));
  const total = Math.max(1, Math.trunc(quotaTotal));
  const remaining = Math.max(0, total - used);
  return {
    used,
    remaining,
    total,
    ratio: Math.max(0, Math.min(1, remaining / total)),
  };
}

export function isKeyActive(
  activeKeys: ReadonlySet<string> | Readonly<Record<string, boolean>> | undefined,
  code: string,
): boolean {
  if (!activeKeys) return false;
  if (activeKeys instanceof Set) return activeKeys.has(code);
  return Boolean((activeKeys as Readonly<Record<string, boolean>>)[code]);
}

export function computeSlantedPolygon(slantPx: number): string {
  const s = Math.abs(slantPx);
  if (slantPx >= 0) {
    return `polygon(${s}px 0, 100% 0, calc(100% - ${s}px) 100%, 0 100%)`;
  }
  return `polygon(0 0, calc(100% - ${s}px) 0, 100% 100%, ${s}px 100%)`;
}

export function computeRobotUnitStatus(
  robot: Pick<
    MatchRobotSnapshot,
    'isRedCardEjected' | 'isAlive' | 'isOnline' | 'weaknessRemainingSeconds'
  >,
  outOfCombatRemainingSeconds = 0,
): { text: string; color: string } {
  if (robot.isRedCardEjected) return { text: '罚下', color: '#FF6B77' };
  if (!robot.isOnline) return { text: '离线', color: '#F4C461' };
  if (!robot.isAlive) return { text: '阵亡', color: '#FF6B77' };
  if (robot.weaknessRemainingSeconds > 0.05) {
    return {
      text: `虚弱 ${Math.ceil(robot.weaknessRemainingSeconds)}s`,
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

export const RM_17MM_SPEED_LIMIT_MPS = 25.0;

/** Control-zone geometry in MuJoCo Z-up meters for RMUL 3v3 minimap overlay. */
export const RMUL_3V3_CONTROL_ZONES: readonly {
  id: number;
  x: number;
  y: number;
  halfW: number;
  halfD: number;
  label: string;
}[] = [
  { id: 0, x: 2.5, y: -0.8, halfW: 0.65, halfD: 0.65, label: '红高' },
  { id: 1, x: -2.5, y: 0.8, halfW: 0.65, halfD: 0.65, label: '蓝高' },
  { id: 2, x: 0, y: 0, halfW: 1.5, halfD: 1.5, label: '中心' },
];

/** Canonical RMUC 7v7 base and outpost Z-up coordinates for minimap rings. */
export const RMUC_7V7_STRUCTURES = {
  redBase: { x: 11.56, y: 0 },
  blueBase: { x: -11.56, y: 0 },
  redOutpost: { x: 3.1, y: 3.864 },
  blueOutpost: { x: -3.1, y: -3.864 },
  redFortress: { x: 7.45, y: 0 },
  blueFortress: { x: -7.45, y: 0 },
} as const;
