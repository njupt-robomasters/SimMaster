import { BASE_ZONE_BOUNDARIES } from '@/contracts/RmucField';
import { MinimapVisibilityMode, type ArenaId, type MatchSnapshot, type QuatTuple, type TeamSide } from '@/contracts';
import { RefereeBuffKind, RefereeBuffSource } from '@/sim/referee/RuleSet2027';
import type { MinimapRobotPose } from '../hudTypes';

export interface ArenaDimensions {
  widthM: number; // X axis (Red +X left, Blue -X right on broadcast minimap)
  depthM: number; // Y axis (Z-up arena width)
}

export function getArenaDimensions(arenaId: ArenaId): ArenaDimensions {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return { widthM: 28, depthM: 15 };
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
  paddingPx = 0,
): MinimapFieldRect {
  const { widthM, depthM } = getArenaDimensions(arenaId);
  const availW = Math.max(1, canvasWidth - paddingPx * 2);
  const availH = Math.max(1, canvasHeight - paddingPx * 2);
  const scale = Math.min(availW / widthM, availH / depthM);
  // Both official HUD frames show the entire 7v7 field, including the slightly wider tactical map.
  const fill = hasOfficial7v7Props(arenaId) && paddingPx === 0;
  const width = fill ? availW : widthM * scale;
  const height = fill ? availH : depthM * scale;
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
    x: rect.x + (0.5 - clampedX / widthM) * rect.width,
    y: rect.y + (0.5 + clampedY / depthM) * rect.height,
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
  const rawX = (0.5 - (pixelX - rect.x) / rect.width) * widthM;
  const rawY = ((pixelY - rect.y) / rect.height - 0.5) * depthM;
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

export const MINIMAP_LABELS = {
  [MinimapVisibilityMode.Off]: 'web.room.minimapOff',
  [MinimapVisibilityMode.TeamOnly]: 'web.room.minimapTeam',
  [MinimapVisibilityMode.Both]: 'web.room.minimapAll',
} as const;

export function minimapOptions(t: (key: string) => string, disabled = false) {
  return [MinimapVisibilityMode.Off, MinimapVisibilityMode.TeamOnly, MinimapVisibilityMode.Both]
    .map(value => ({ value, label: t(MINIMAP_LABELS[value]), disabled }));
}

/** Host and administrator privileges do not confer spectator map access. */
export function resolveMapVisibility(viewerTeam: TeamSide, mode: MinimapVisibilityMode): MinimapVisibilityMode {
  if (viewerTeam === 'spectator' || mode === MinimapVisibilityMode.Both) return MinimapVisibilityMode.Both;
  return mode === MinimapVisibilityMode.TeamOnly ? mode : MinimapVisibilityMode.Off;
}

export function filterVisibleRobotsForMinimap(
  robots: readonly MinimapRobotPose[],
  viewerTeam: TeamSide,
  minimapVisibility: MinimapVisibilityMode,
): MinimapRobotPose[] {
  const mode = resolveMapVisibility(viewerTeam, minimapVisibility);
  if (mode === MinimapVisibilityMode.Off) return [];
  const visible = mode === MinimapVisibilityMode.Both ? robots.slice() : robots.filter(r => r.team === viewerTeam);
  const layer = (r: MinimapRobotPose) => r.isLocalPlayer ? 2 : Number(r.isAlive);
  return visible.sort((a, b) => layer(a) - layer(b));
}

export function fortressStatus(snapshot: MatchSnapshot, side: 'red' | 'blue') {
  const bit = side === 'red' ? 1 : 2;
  const open = Boolean((snapshot.openBaseMask ?? 0) & bit);
  let defended = false;
  let seconds = 0;
  let holding = false;
  for (const robot of snapshot.robots) {
    if (robot.team === side) {
      defended ||= robot.isAlive && robot.buffs.some(buff => buff.sourceCode === RefereeBuffSource.Fortress
        && buff.kind === RefereeBuffKind.Defense && (buff.isSustainedActive || buff.remainingSeconds > 0));
    } else if ((robot.captureSeconds ?? 0) > seconds) {
      seconds = robot.captureSeconds!;
      holding = !robot.isAlive || ((robot.activeZoneMask ?? 0) & (bit << 4)) === 0;
    }
  }
  return { open, defended, holding, progress: open ? 1 : Math.min(1, seconds / 10) };
}

export { RMUC_7V7_STRUCTURES } from '@/contracts/RmucField';

/** Match the white boundary and the referee zone on both map sizes. */
export function baseZonePixels(team: 'red' | 'blue', rect: MinimapFieldRect) {
  const sign = team === 'red' ? 1 : -1;
  return BASE_ZONE_BOUNDARIES[team].map(([x, y]) =>
    worldToMinimapPixel(sign * x, sign * y, 'rmuc2027_7v7', rect),
  );
}
