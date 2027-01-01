import type { ArenaId, RenderCameraPose, RenderFrameState, RenderQualityConfig, VenueId } from '@/contracts';
import { computeMenuOrbitPose } from '@/sim';

export type ViewportVideoOrientation = 'normal' | 'reversed';

function invertCameraPoseUp(pose: RenderCameraPose): RenderCameraPose {
  const ux = Number.isFinite(pose.up?.x) ? pose.up.x : 0;
  const uy = Number.isFinite(pose.up?.y) ? pose.up.y : 0;
  const uz = Number.isFinite(pose.up?.z) ? pose.up.z : 1;
  const lenSq = ux * ux + uy * uy + uz * uz;
  const up = lenSq > 1e-8 ? { x: -ux, y: -uy, z: -uz } : { x: 0, y: 0, z: -1 };
  return { ...pose, up };
}

/**
 * Applies operator VTX `videoOrientation` (`'normal' | 'reversed'`) via a true 180° camera roll
 * (negating camera `up` in Z-up space) when viewing through the robot's onboard FPV (`cameraMode === 1`)
 * or industrial aimbot preview camera, leaving HUD overlays and external spectator cameras upright.
 */
export function applyVideoOrientationToFrame(
  frame: RenderFrameState,
  videoOrientation: ViewportVideoOrientation,
): RenderFrameState {
  if (videoOrientation !== 'reversed') return frame;
  const isFpv = frame.cameraMode === 1;
  const isAimbotPreview = Boolean(frame.quality?.previewAimbotCamera);
  if (!isFpv && !isAimbotPreview) return frame;

  return {
    ...frame,
    mainCamera: isFpv ? invertCameraPoseUp(frame.mainCamera) : frame.mainCamera,
    ...(isAimbotPreview && frame.industrialCamera
      ? { industrialCamera: invertCameraPoseUp(frame.industrialCamera) }
      : {}),
  };
}

/**
 * VSync-aware phase-accumulator FPS pacer.
 * - `maxFps <= 0` (unlimited): renders every rAF tick.
 * - When `maxFps` matches or exceeds the live display refresh cadence (within 6% tolerance),
 *   renders every VSync without double-throttling.
 * - When `maxFps < displayHz` (e.g. 60 FPS on 75/120/144/165 Hz or 30 FPS on 75 Hz),
 *   preserves remainder budget across ticks (`budgetMs -= minIntervalMs`) so average FPS
 *   converges cleanly to `maxFps` instead of dropping a full VSync notch (60→38 / 30→25).
 */
export class FpsCapPacer {
  private lastTickMs = 0;
  private smoothedDisplayIntervalMs = 0;
  private budgetMs = 0;
  private lastCap = -1;
  private hasRendered = false;

  reset(): void {
    this.lastTickMs = 0;
    this.smoothedDisplayIntervalMs = 0;
    this.budgetMs = 0;
    this.lastCap = -1;
    this.hasRendered = false;
  }

  shouldRender(nowMs: number, maxFps: number): boolean {
    const dtMs = this.lastTickMs > 0 ? Math.max(0, nowMs - this.lastTickMs) : 0;
    this.lastTickMs = nowMs;

    if (dtMs >= 2.5 && dtMs <= 45) {
      this.smoothedDisplayIntervalMs =
        this.smoothedDisplayIntervalMs > 0
          ? this.smoothedDisplayIntervalMs * 0.85 + dtMs * 0.15
          : dtMs;
    }

    if (maxFps <= 0) {
      this.lastCap = 0;
      this.hasRendered = true;
      return true;
    }

    const minIntervalMs = 1000 / maxFps;
    if (!this.hasRendered || this.lastCap !== maxFps) {
      this.lastCap = maxFps;
      this.budgetMs = 0;
      this.hasRendered = true;
      return true;
    }

    if (this.smoothedDisplayIntervalMs > 0 && minIntervalMs <= this.smoothedDisplayIntervalMs * 1.06) {
      this.budgetMs = 0;
      return true;
    }

    const clampedDt = Math.min(minIntervalMs * 2, dtMs);
    this.budgetMs = Math.min(minIntervalMs * 2, this.budgetMs + clampedDt);
    if (this.budgetMs >= minIntervalMs - 0.05) {
      this.budgetMs -= minIntervalMs;
      return true;
    }
    return false;
  }
}

/** Builds native menu-background elliptical `OrbitMenu` frame (`powerRuneLitMask: 0`, zero robots). */
export function buildMenuOrbitFrame(
  arenaId: ArenaId, venueId: VenueId, orbitSec: number, nowMs: number, quality: RenderQualityConfig,
): RenderFrameState {
  return {
    timestampMs: Math.round(nowMs), arenaId, venueId, cameraMode: 3, menuOrbit: true,
    mainCamera: computeMenuOrbitPose(arenaId, orbitSec, { fovDeg: quality.cameraFovDeg }), robots: [], projectiles: [], quality,
    props: {
      redBaseOpening: 0, blueBaseOpening: 0, redBaseHp: 10000, blueBaseHp: 10000,
      redOutpostAngleRad: orbitSec * 0.8 * Math.PI, blueOutpostAngleRad: orbitSec * 0.8 * Math.PI,
      redOutpostAngularSpeedRadS: 0.8 * Math.PI, blueOutpostAngularSpeedRadS: 0.8 * Math.PI,
      redOutpostSpinning: true, blueOutpostSpinning: true, powerRuneDirection: 1,
      redOutpostHp: 1000, blueOutpostHp: 1000, redOutpostOwner: 'red', blueOutpostOwner: 'blue',
      powerRuneAngleRad: (orbitSec * (Math.PI / 3)) % (Math.PI * 2), powerRuneLitMask: 0, powerRuneLockedMask: 0, powerRuneTeam: 'none',
      stationDoorOpenRed: 0, stationDoorOpenBlue: 0,
    },
  };
}
