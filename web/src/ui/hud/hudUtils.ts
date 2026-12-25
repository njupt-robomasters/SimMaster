import type {
  ArenaId,
  MatchRobotSnapshot,
  QuatTuple,
  RenderBackendId,
  SightGraphicPrimitive,
  TeamSide,
} from '@/contracts';
import { MatchStage } from '@/contracts';
import type { MinimapRobotPose } from './hudTypes';

export const HUD_VIRTUAL_WIDTH = 1920;
export const HUD_VIRTUAL_HEIGHT = 1080;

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
      return 'RMUC 7V7';
    case 'rmul2027_3v3':
      return 'RMUL 3V3';
    case 'rmul2027_1v1':
      return 'RMUL 1V1';
    case 'lab_flat':
      return 'LAB FLAT';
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
  supportsLevel: boolean;
  iconUrl: string;
}

const ROLE_BY_SLOT: Record<number, { label: string; iconKey: string; supportsLevel: boolean }> = {
  1: { label: '英雄', iconKey: 'hero', supportsLevel: true },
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
  const slots =
    arenaId === 'rmul2027_1v1'
      ? [3]
      : arenaId === 'rmul2027_3v3'
        ? [1, 3, 7]
        : arenaId === 'lab_flat'
          ? [1, 3, 4, 7]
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
      return { labelZh: '待机', labelEn: 'STANDBY', color: '#9AA8B8' };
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
      return { labelZh: '比赛进行中', labelEn: 'LIVE', color: '#1CE08A' };
    case MatchStage.Settlement:
      return { labelZh: '已结算', labelEn: 'FINISHED', color: '#9AA8B8' };
    case MatchStage.Paused:
      return { labelZh: '官方暂停', labelEn: 'PAUSED', color: '#E64A4A' };
    default:
      return { labelZh: '待机', labelEn: 'STANDBY', color: '#9AA8B8' };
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
  0: { labelZh: '比赛结束', labelEn: 'Match Complete', isAborted: false, isDraw: false },
  1: { labelZh: '敌方基地被摧毁', labelEn: 'Enemy Base Destroyed', isAborted: false, isDraw: false },
  2: { labelZh: '敌方机器人全部阵亡', labelEn: 'All Enemy Robots Destroyed', isAborted: false, isDraw: false },
  3: { labelZh: '敌方胜利点归零', labelEn: 'Enemy Victory Points Depleted', isAborted: false, isDraw: false },
  4: { labelZh: '时间结束 · 胜利点更高', labelEn: 'Time Up · Higher Victory Points', isAborted: false, isDraw: false },
  5: { labelZh: '时间结束 · 基地血量更高', labelEn: 'Time Up · Higher Base HP', isAborted: false, isDraw: false },
  6: { labelZh: '时间结束 · 前哨站血量更高', labelEn: 'Time Up · Higher Outpost HP', isAborted: false, isDraw: false },
  7: { labelZh: '时间结束 · 总伤害更高', labelEn: 'Time Up · Higher Total Damage', isAborted: false, isDraw: false },
  8: { labelZh: '时间结束 · 存活总血量更高', labelEn: 'Time Up · Higher Remaining HP', isAborted: false, isDraw: false },
  9: { labelZh: '时间结束 · 首次受击更晚', labelEn: 'Time Up · Later First Damage Taken', isAborted: false, isDraw: false },
  10: { labelZh: '时间结束 · 总发弹量更高', labelEn: 'Time Up · More Shots Fired', isAborted: false, isDraw: false },
  11: { labelZh: '时间结束 · 首次发射更早', labelEn: 'Time Up · Earlier First Shot', isAborted: false, isDraw: false },
  12: { labelZh: '时间结束 · 平局', labelEn: 'Time Up · Draw', isAborted: false, isDraw: true },
  13: { labelZh: '裁判中止比赛', labelEn: 'Match Aborted by Referee', isAborted: true, isDraw: false },
  14: { labelZh: '裁判判定胜负', labelEn: 'Referee Decision', isAborted: false, isDraw: false },
  15: { labelZh: '时间结束 · 控制区得分更高', labelEn: 'Time Up · Higher Control Points', isAborted: false, isDraw: false },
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
): { text: string; color: string } {
  if (robot.isRedCardEjected) return { text: '红牌罚下', color: '#FF6B77' };
  if (!robot.isOnline) return { text: '离线', color: '#F4C461' };
  if (!robot.isAlive) return { text: '阵亡', color: '#FF6B77' };
  if (robot.weaknessRemainingSeconds > 0.05) {
    return {
      text: `虚弱 ${Math.ceil(robot.weaknessRemainingSeconds)}s`,
      color: '#F4C461',
    };
  }
  return { text: '正常', color: '#1CE08A' };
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
