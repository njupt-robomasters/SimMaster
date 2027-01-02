import { BASE_ZONE_BOUNDARIES } from '@/contracts/RmucField';
import {
  getArenaCoordinateFrame,
  normalizedArenaUVToWorld,
  worldToNormalizedArenaUV,
  worldYawToScreenRad,
  type ArenaId,
  type MatchSnapshot,
  type QuatTuple,
  type TeamSide,
} from '@/contracts';
import { createLanguageTranslator, type LanguagePreference } from '@/i18n';
import { RefereeBuffKind, RefereeBuffSource } from '@/sim/referee/RuleSet2027';
import type { MinimapRobotPose } from '../hudTypes';

export interface ArenaDimensions {
  widthM: number; // X axis (Red left -> Blue right, +X)
  depthM: number; // Y axis (South bottom -> North top, +Y)
}

export function getArenaDimensions(arenaId: ArenaId): ArenaDimensions {
  const frame = getArenaCoordinateFrame(arenaId);
  return { widthM: frame.widthX, depthM: frame.depthY };
}

export function getArenaShortName(
  arenaId: ArenaId,
  language: LanguagePreference = 'zh-CN',
): string {
  switch (arenaId) {
    case 'rmuc2027_7v7':
      return '7V7';
    case 'rmul2027_3v3':
      return '3V3';
    case 'rmul2027_1v1':
      return '1V1';
    case 'lab_flat':
      return createLanguageTranslator(language)('web.arenaShort.flat');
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
 * Broadcast minimap projection from World Z-up meters `(x, y)` via `ArenaCoordinateFrame`:
 * Red side (minX) maps left, Blue side (maxX) maps right, North (maxY) maps top, South (minY) maps bottom.
 */
export function worldToMinimapPixel(
  worldX: number,
  worldY: number,
  arenaId: ArenaId,
  rect: MinimapFieldRect,
): { x: number; y: number } {
  const { u, v } = worldToNormalizedArenaUV(worldX, worldY, arenaId);
  const clampedU = Math.max(-0.02, Math.min(1.02, u));
  const clampedV = Math.max(-0.02, Math.min(1.02, v));
  return {
    x: rect.x + clampedU * rect.width,
    y: rect.y + clampedV * rect.height,
  };
}

/** Inverse projection from canvas pixel to World Z-up arena meters `(x, y)`. */
export function minimapPixelToWorld(
  pixelX: number,
  pixelY: number,
  arenaId: ArenaId,
  rect: MinimapFieldRect,
): { x: number; y: number } {
  const u = Math.max(0, Math.min(1, (pixelX - rect.x) / rect.width));
  const v = Math.max(0, Math.min(1, (pixelY - rect.y) / rect.height));
  return normalizedArenaUVToWorld(u, v, arenaId);
}

/** Extracts Z-up yaw angle (rad) from MuJoCo quaternion `(x, y, z, w)`. */
export function yawFromQuatZUp(q: QuatTuple): number {
  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(sinyCosp, cosyCosp);
}

/**
 * Converts World Z-up heading yaw (0 = +X Red->Blue, CCW toward +Y North) into minimap
 * screen angle where screen +X = world +X and screen +Y (down) = world -Y.
 */
export function worldYawToMinimapAngleRad(yawRad: number): number {
  return worldYawToScreenRad(yawRad);
}

export type ResolvedMinimapMode = 'team' | 'both';

export const MINIMAP_LABELS: Readonly<Record<ResolvedMinimapMode, string>> = {
  team: 'web.room.minimapTeam',
  both: 'web.room.minimapAll',
};

/** Spectators always see both teams; seated players (including host/admin) strictly obey `assistInfoEnhanced`. */
export function resolveMapVisibility(viewerTeam: TeamSide, assistInfoEnhanced: boolean): ResolvedMinimapMode {
  if (viewerTeam === 'spectator' || assistInfoEnhanced) return 'both';
  return 'team';
}

export function filterVisibleRobotsForMinimap(
  robots: readonly MinimapRobotPose[],
  viewerTeam: TeamSide,
  assistInfoEnhanced: boolean,
): MinimapRobotPose[] {
  const mode = resolveMapVisibility(viewerTeam, assistInfoEnhanced);
  const visible = mode === 'both' ? robots.slice() : robots.filter(r => r.team === viewerTeam);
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
  return BASE_ZONE_BOUNDARIES[team].map(([x, y]) =>
    worldToMinimapPixel(x, y, 'rmuc2027_7v7', rect),
  );
}
