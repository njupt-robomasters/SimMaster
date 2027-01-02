/**
 * Single authoritative world coordinate frame contract for all SimMaster arenas.
 *
 * Mirror of `backend/common/arena_coordinate_frame.hpp` — keep both in sync.
 *
 * World Z-up (Physics / Logic / Referee / Network):
 * - Finite competition arenas (`rmuc2027_7v7`, `rmul2027_3v3`, `rmul2027_1v1`):
 *   - `originMode = 'red-bottom-left'`: `(0, 0, 0)` at Red bottom-left corner,
 *     `+X` Red -> Blue (`x in [0, widthX]`), `+Y` North (`y in [0, depthY]`), `+Z` Up.
 *   - 100% identical to the official 2027 RoboMaster referee coordinate system (`0x0203` / `0x020B`).
 * - Infinite lab arena (`lab_flat`):
 *   - `originMode = 'center'`: spawn-centered at `(0, 0, 0)`, `+X` Red -> Blue, `+Y` North, `+Z` Up.
 *
 * glTF / Three.js Y-up (`x_gl = x_w`, `y_gl = z_w`, `z_gl = -y_w`):
 * - Finite competition arenas span `x_gl in [0, widthX]`, `z_gl in [-depthY, 0]`,
 *   centered at `(widthX / 2, 0, -depthY / 2)`.
 */

import type { QuatTuple, Vec3Tuple } from './IRenderBackend';

export type ArenaOriginMode = 'red-bottom-left' | 'center';

export interface ArenaBounds2D {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface ArenaManifestFrameMetadata {
  readonly id: string;
  readonly originMode?: ArenaOriginMode;
  readonly sizeM?: readonly [number, number];
  readonly wallMarginM?: number;
  readonly infinite?: boolean;
  readonly bounds?: ArenaBounds2D;
}

export interface ArenaCoordinateFrame {
  readonly arenaId: string;
  readonly originMode: ArenaOriginMode;
  readonly widthX: number;
  readonly depthY: number;
  readonly halfWidthX: number;
  readonly halfDepthY: number;
  readonly wallMarginM: number;
  readonly infinite: boolean;
  readonly bounds: ArenaBounds2D;
  readonly playableBounds: ArenaBounds2D;
  /** Arena center in World Z-up meters: `(W/2, D/2, 0)` for finite arenas, `(0, 0, 0)` for center-origin. */
  readonly centerZUp: Vec3Tuple;
  /** Arena center in glTF/Three.js Y-up meters: `(W/2, 0, -D/2)` for finite arenas, `(0, 0, 0)` for center-origin. */
  readonly centerYUp: Vec3Tuple;
}

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export function buildArenaCoordinateFrame(spec: {
  arenaId: string;
  originMode: ArenaOriginMode;
  widthX: number;
  depthY: number;
  wallMarginM?: number;
  infinite?: boolean;
  bounds?: ArenaBounds2D;
}): ArenaCoordinateFrame {
  const halfWidthX = spec.widthX * 0.5;
  const halfDepthY = spec.depthY * 0.5;
  const infinite = spec.infinite ?? spec.originMode === 'center';
  const wallMarginM = spec.wallMarginM ?? (infinite ? 0.5 : 0.06);
  const bounds: ArenaBounds2D = spec.bounds ?? (
    spec.originMode === 'red-bottom-left'
      ? { minX: 0, maxX: spec.widthX, minY: 0, maxY: spec.depthY }
      : { minX: -halfWidthX, maxX: halfWidthX, minY: -halfDepthY, maxY: halfDepthY }
  );
  const playableBounds: ArenaBounds2D = {
    minX: bounds.minX + wallMarginM,
    maxX: bounds.maxX - wallMarginM,
    minY: bounds.minY + wallMarginM,
    maxY: bounds.maxY - wallMarginM,
  };
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cy = (bounds.minY + bounds.maxY) * 0.5;
  return {
    arenaId: spec.arenaId,
    originMode: spec.originMode,
    widthX: spec.widthX,
    depthY: spec.depthY,
    halfWidthX,
    halfDepthY,
    wallMarginM,
    infinite,
    bounds,
    playableBounds,
    centerZUp: { x: cx, y: cy, z: 0 },
    centerYUp: zUpToYUp({ x: cx, y: cy, z: 0 }),
  };
}

export const BUILTIN_ARENA_COORDINATE_FRAMES: Readonly<Record<string, ArenaCoordinateFrame>> = {
  rmuc2027_7v7: buildArenaCoordinateFrame({
    arenaId: 'rmuc2027_7v7',
    originMode: 'red-bottom-left',
    widthX: 28,
    depthY: 15,
    wallMarginM: 0.06,
    infinite: false,
  }),
  rmul2027_3v3: buildArenaCoordinateFrame({
    arenaId: 'rmul2027_3v3',
    originMode: 'red-bottom-left',
    widthX: 12,
    depthY: 8,
    wallMarginM: 0.06,
    infinite: false,
  }),
  rmul2027_1v1: buildArenaCoordinateFrame({
    arenaId: 'rmul2027_1v1',
    originMode: 'red-bottom-left',
    widthX: 5,
    depthY: 5,
    wallMarginM: 0.06,
    infinite: false,
  }),
  lab_flat: buildArenaCoordinateFrame({
    arenaId: 'lab_flat',
    originMode: 'center',
    widthX: 32,
    depthY: 32,
    wallMarginM: 0.5,
    infinite: true,
  }),
};

const manifestArenaFrames = new Map<string, ArenaCoordinateFrame>();

/**
 * Register arena coordinate frames declared in `assets/manifest.json`.
 * Keeps Web manifest-driven while retaining built-in defaults before manifest load.
 */
export function registerArenaFramesFromManifest(
  arenas: readonly ArenaManifestFrameMetadata[] | undefined,
): void {
  if (!arenas) return;
  for (const arena of arenas) {
    if (!arena?.id) continue;
    const fallback = BUILTIN_ARENA_COORDINATE_FRAMES[arena.id];
    const originMode = arena.originMode ?? fallback?.originMode;
    const widthX = arena.sizeM?.[0] ?? fallback?.widthX;
    const depthY = arena.sizeM?.[1] ?? fallback?.depthY;
    if (!originMode || !widthX || !depthY || widthX <= 0 || depthY <= 0) continue;
    manifestArenaFrames.set(
      arena.id,
      buildArenaCoordinateFrame({
        arenaId: arena.id,
        originMode,
        widthX,
        depthY,
        wallMarginM: arena.wallMarginM ?? fallback?.wallMarginM,
        infinite: arena.infinite ?? fallback?.infinite,
        bounds: arena.bounds,
      }),
    );
  }
}

export function getArenaCoordinateFrame(arenaId: string): ArenaCoordinateFrame {
  return (
    manifestArenaFrames.get(arenaId) ??
    BUILTIN_ARENA_COORDINATE_FRAMES[arenaId] ??
    BUILTIN_ARENA_COORDINATE_FRAMES.lab_flat
  );
}

/** Single-source Z-up (MuJoCo/World) -> Y-up (glTF/Three.js): `(x, y, z) -> (x, z, -y)`. */
export function zUpToYUp(v: Vec3Tuple): Vec3Tuple {
  return { x: v.x, y: v.z, z: v.y === 0 ? 0 : -v.y };
}

/** Single-source Y-up (glTF/Three.js) -> Z-up (MuJoCo/World): `(x, y, z) -> (x, -z, y)`. */
export function yUpToZUp(v: Vec3Tuple): Vec3Tuple {
  return { x: v.x, y: v.z === 0 ? 0 : -v.z, z: v.y };
}

/** Convert quaternion `(x, y, z, w)` from World Z-up to glTF/Three.js Y-up. */
export function quatZUpToYUp(q: QuatTuple): QuatTuple {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (len <= 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / len;
  return {
    x: q.x * inv,
    y: q.z * inv,
    z: q.y === 0 ? 0 : -q.y * inv,
    w: q.w * inv,
  };
}

/** Convert quaternion `(x, y, z, w)` from glTF/Three.js Y-up to World Z-up. */
export function quatYUpToZUp(q: QuatTuple): QuatTuple {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (len <= 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / len;
  return {
    x: q.x * inv,
    y: q.z === 0 ? 0 : -q.z * inv,
    z: q.y * inv,
    w: q.w * inv,
  };
}

/** Normalize an angle in radians to `(-PI, PI]`. */
export function normalizeYawRad(rad: number): number {
  let a = ((rad + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  if (a <= -Math.PI) a += 2 * Math.PI;
  return a === 0 ? 0 : a;
}

/**
 * Official 2027 RoboMaster referee `0x0203` / `0x020B` position in meters.
 * Finite competition arenas already use Red bottom-left `(0, 0)` with `+X` Red -> Blue,
 * so world coordinates pass straight through with zero mirror flip or center offset.
 */
export function worldPosToReferee0x0203(x: number, y: number): { x: number; y: number } {
  return { x, y };
}

/**
 * Unified official 2027 RoboMaster `0x0203` muzzle heading angle in `[0, 360)` degrees.
 *
 * Official convention: clockwise bearing from North (`+Y`):
 * - North (`+Y`, `yaw = +pi/2`) -> `0 deg`
 * - East / Red -> Blue (`+X`, `yaw = 0`) -> `90 deg`
 * - South (`-Y`, `yaw = -pi/2`) -> `180 deg`
 * - West / Blue -> Red (`-X`, `yaw = pi`) -> `270 deg`
 */
export function worldYawRadToRefereeHeadingDeg(yawRad: number): number {
  const raw = ((90 - yawRad * RAD_TO_DEG) % 360 + 360) % 360;
  return raw >= 360 || raw === 0 ? 0 : raw;
}

/** Inverse of `worldYawRadToRefereeHeadingDeg`, returning World Z-up yaw in `(-PI, PI]`. */
export function refereeHeadingDegToWorldYawRad(angleDeg: number): number {
  return normalizeYawRad((90 - angleDeg) * DEG_TO_RAD);
}

/**
 * Normalized 2D map coordinates `(u, v)` from World Z-up `(x, y)`:
 * - `u in [0, 1]` from `minX` (left / Red) to `maxX` (right / Blue)
 * - `v in [0, 1]` from `maxY` (top / North) to `minY` (bottom / South)
 */
export function worldToNormalizedArenaUV(
  x: number,
  y: number,
  arenaIdOrFrame: string | ArenaCoordinateFrame,
): { u: number; v: number } {
  const frame = typeof arenaIdOrFrame === 'string' ? getArenaCoordinateFrame(arenaIdOrFrame) : arenaIdOrFrame;
  return {
    u: (x - frame.bounds.minX) / frame.widthX,
    v: (frame.bounds.maxY - y) / frame.depthY,
  };
}

/** Inverse of `worldToNormalizedArenaUV`. */
export function normalizedArenaUVToWorld(
  u: number,
  v: number,
  arenaIdOrFrame: string | ArenaCoordinateFrame,
): { x: number; y: number } {
  const frame = typeof arenaIdOrFrame === 'string' ? getArenaCoordinateFrame(arenaIdOrFrame) : arenaIdOrFrame;
  return {
    x: frame.bounds.minX + u * frame.widthX,
    y: frame.bounds.maxY - v * frame.depthY,
  };
}

/**
 * Convert World Z-up yaw (CCW from `+X`) to 2D canvas/SVG screen angle (CW from `+X` right).
 * Because screen `+X = world +X` and screen `+Y (down) = world -Y`, `screenAngle = -yawRad`.
 */
export function worldYawToScreenRad(yawRad: number): number {
  return yawRad === 0 ? 0 : -yawRad;
}

/** Signed offset from arena center in World Z-up meters. */
export function worldOffsetFromArenaCenter(
  x: number,
  y: number,
  arenaIdOrFrame: string | ArenaCoordinateFrame,
): { dx: number; dy: number } {
  const frame = typeof arenaIdOrFrame === 'string' ? getArenaCoordinateFrame(arenaIdOrFrame) : arenaIdOrFrame;
  return {
    dx: x - frame.centerZUp.x,
    dy: y - frame.centerZUp.y,
  };
}
