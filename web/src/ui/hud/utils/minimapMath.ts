import { BASE_ZONE_BOUNDARIES } from '@/contracts/RmucField';
import { MinimapVisibilityMode, type ArenaId, type QuatTuple, type TeamSide } from '@/contracts';
import type { MinimapRobotPose } from '../hudTypes';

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
  if (mode === MinimapVisibilityMode.Both) return robots.slice();
  if (mode === MinimapVisibilityMode.TeamOnly) return robots.filter((r) => r.team === viewerTeam);
  return [];
}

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

export { RMUC_7V7_STRUCTURES } from '@/contracts/RmucField';

/** Match the white boundary and the referee zone on both map sizes. */
export function baseZonePixels(team: 'red' | 'blue', rect: MinimapFieldRect) {
  const sign = team === 'red' ? 1 : -1;
  return BASE_ZONE_BOUNDARIES[team].map(([x, y]) =>
    worldToMinimapPixel(sign * x, sign * y, 'rmuc2027_7v7', rect),
  );
}
