import { getArenaCoordinateFrame, type ArenaId, type RenderCameraPose, type Vec3Tuple } from '@/contracts';
import { clamp, DEG_TO_RAD, TWO_PI, vec3 } from '../math3d';

export interface MenuOrbitOptions {
  radiusScale?: number;
  heightScale?: number;
  fovDeg?: number;
}

export type ArenaPropLocateTarget = 'outpost' | 'base' | 'energy' | 'core' | 'station';

/**
 * Exact 1:1 native `backend/render/pipeline/scene.cpp` (`kCameraPresets`, indices 3..7,
 * corresponding to presets 4..8 = Base, Station, Energy, Outpost, Tech Core).
 * Each tuple is `[eyeX, eyeY, eyeZ, targetX, targetY, targetZ, presetFocal]` in render/glTF Y-up meters
 * (`x in [0, 28], z in [-15, 0]`, centered at `(14, 0, -7.5)`).
 */
export const PROP_CAMERA_PRESETS_7V7: Readonly<
  Record<ArenaPropLocateTarget, readonly [number, number, number, number, number, number, number]>
> = {
  base: [5.92, 0.92, -7.5, 2.45, 0.57, -7.5, 3.05], // preset 4 (idx 3) — authored at Red Base
  station: [4.7, 2.5, -11.8, 1.4, 1.1, -14.2, 2.04], // preset 5 (idx 4) — authored at Red Station
  energy: [10.7, 2.24, -10.85, 13.95, 2.18, -7.5, 2.04], // preset 6 (idx 5) — authored at Red Energy face
  outpost: [16.005, 1.36, -13.222, 17.08, 1.02, -11.36, 1.75], // preset 7 (idx 6) — authored at Blue Outpost
  core: [12.2, 1.0, -8.7, 13.65, 0.7, -7.6, 1.75], // preset 8 (idx 7) — authored at Red Tech Core
};

/**
 * Resolves the exact 1:1 Native SimMaster FreeFly camera locate pose (in World Z-up meters)
 * for any of the 5 RMUC 7V7 arena props × red/blue team, matching `scene.cpp::presetWithFov`
 * and `hosted_session.cpp` (`team != (pIdx == 7)` 180° Y-axis mirroring around arena center),
 * plus overview fallback poses from `session_common.cpp::applyArenaOverviewCamera` for non-7V7 arenas.
 */
export function computePropLocateCameraPose(
  arenaId: ArenaId,
  prop: ArenaPropLocateTarget,
  team: 'red' | 'blue',
  fovDeg = 68.0,
): { eye: Vec3Tuple; target: Vec3Tuple; fovDeg: number } {
  const clampedFov = clamp(fovDeg, 35.0, 110.0);
  const frame = getArenaCoordinateFrame(arenaId);

  if (arenaId !== 'rmuc2027_7v7') {
    const { x: cx, y: cy } = frame.centerZUp;
    if (arenaId === 'rmul2027_3v3') {
      return { eye: vec3(cx - 9.4, cy - 8.2, 5.4), target: vec3(cx, cy, 0.35), fovDeg: clampedFov };
    }
    if (arenaId === 'rmul2027_1v1') {
      return { eye: vec3(cx - 4.8, cy - 4.6, 3.6), target: vec3(cx, cy, 0.25), fovDeg: clampedFov };
    }
    return { eye: vec3(cx - 7.5, cy - 7.5, 4.2), target: vec3(cx, cy, 0.3), fovDeg: clampedFov };
  }

  const p = PROP_CAMERA_PRESETS_7V7[prop];
  const focal = 1.0 / Math.tan(clampedFov * 0.5 * DEG_TO_RAD);
  const presetFocal = Math.max(0.25, p[6]);
  const scale = clamp(focal / presetFocal, 0.45, 1.35);

  let eyeGlX = p[3] + (p[0] - p[3]) * scale;
  const eyeGlY = Math.max(0.45, p[4] + (p[1] - p[4]) * scale);
  let eyeGlZ = p[5] + (p[2] - p[5]) * scale;

  let tgtGlX = p[3];
  const tgtGlY = p[4];
  let tgtGlZ = p[5];

  // Exact Native `hosted_session.cpp`: 180° Y-axis mirror around arena glTF center (14, 0, -7.5)
  const teamIdx = team === 'blue' ? 1 : 0;
  const isOutpostPreset = prop === 'outpost' ? 1 : 0;
  if (teamIdx !== isOutpostPreset) {
    const twoCx = frame.centerYUp.x * 2;
    const twoCz = frame.centerYUp.z * 2;
    eyeGlX = twoCx - eyeGlX;
    eyeGlZ = twoCz - eyeGlZ;
    tgtGlX = twoCx - tgtGlX;
    tgtGlZ = twoCz - tgtGlZ;
  }

  // Convert glTF/render Y-up -> World Z-up: (X_mj = X_gl, Y_mj = -Z_gl, Z_mj = Y_gl)
  return {
    eye: vec3(eyeGlX, -eyeGlZ, eyeGlY),
    target: vec3(tgtGlX, -tgtGlZ, tgtGlY),
    fovDeg: clampedFov,
  };
}

/**
 * Computes the live elliptical `OrbitMenu` background camera pose centered on `frame.centerZUp`.
 */
export function computeMenuOrbitPose(
  arenaId: ArenaId,
  timeSec: number,
  options: MenuOrbitOptions = {},
): RenderCameraPose {
  const frame = getArenaCoordinateFrame(arenaId);
  const { widthX, depthY, centerZUp } = frame;
  const span = arenaId === 'lab_flat' ? 14.0 : Math.max(widthX, depthY);
  const radiusScale = clamp(options.radiusScale ?? 1.0, 0.55, 1.45);
  const heightScale = clamp(options.heightScale ?? 1.0, 0.55, 1.55);
  const radius = clamp(span * 0.72 * radiusScale, 4.2, 24.0);
  const height = clamp(span * 0.34 * heightScale, 2.8, 12.5);
  const safeTime = Number.isFinite(timeSec) ? timeSec : 0;
  const angle = (Math.PI - 0.64 + safeTime * 0.08) % TWO_PI;

  return {
    position: vec3(
      centerZUp.x + Math.cos(angle) * radius,
      centerZUp.y - Math.sin(angle) * radius * 0.78,
      height,
    ),
    target: vec3(centerZUp.x + (arenaId === 'rmuc2027_7v7' ? -0.5 : 0.0), centerZUp.y, 0.35),
    up: vec3(0, 0, 1),
    fovDeg: options.fovDeg ?? 68.0,
    nearM: 0.08,
    farM: 220.0,
  };
}
