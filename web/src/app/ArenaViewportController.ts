import {
  MatchStage,
  type ArenaId, type CameraMode, type ControlSource, type DirectControlInput, type HostMigrationSnapshot, type IRenderBackend, type MatchRobotSnapshot,
  type MatchSnapshot, type QuatTuple, type RenderBackendId, type RenderCameraPose, type RenderFrameState, type RenderQualityConfig, type RoomDirectoryEntry, type RoomMemberView,
  type SimPerformanceStats, type TeamSide, type Vec3Tuple, type VenueId,
} from '@/contracts';
import { GameplaySfxController } from '@/audio';
import type { InputAdapter, RobotInputCapabilities } from '@/input';
import { offlineLogger } from '@/logging';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { McuHilPosePayload, Mid360FrameBatch, Mid360FramePoint } from '@/net';
import {
  createRenderBackendAsync,
  type RenderBackendFactoryOptions,
} from '@/render/RenderBackendRegistry';
import { packSmicFrameInto } from '@/render/SmicPacker';
import {
  computeMenuOrbitPose, getArenaPlayableBounds, RobotManifestRegistry, sampleArenaFloorZ,
  yawFromQuat as yawFromQuatZUp,
  type AutoAimMode, type ChassisPriority, type PhysicsRobotState, type WeaponPriority,
} from '@/sim';
import { Mid360ReflectivityModel } from '@/sim/sensors/Mid360ReflectivityModel';
import { useAppStore, type RobotCatalogEntry } from '@/store';
import { getArenaDisplayLabel, waitOneAnimationFrame } from './runtime/bundleCatalogResolver';
import { computeVt13MouseCounts } from './runtime/LocalEngineBridge';
import { simMasterRuntime, type SimMasterRuntime } from './SimMasterRuntime';

interface RenderBackendExtended extends IRenderBackend {
  captureFreezeFrameDataUrl?: (mimeType?: 'image/jpeg' | 'image/png', quality?: number) => string | null;
  drawLastFrameToCanvas?: (target: HTMLCanvasElement) => boolean;
  prewarmSceneAsync?: (options?: {
    cameraPose?: RenderFrameState['mainCamera'];
    robots?: RenderFrameState['robots'];
    onStage?: (fraction01: number, stageLabel: string, currentFile?: string) => void;
  }) => Promise<void>;
}

// Persisted across React controller recreations when `activeRenderBackendId` changes so failed
// mid-session backend switches always roll back cleanly to the last known working backend.
let lastConfirmedWorkingBackendId: RenderBackendId | null = null;
const failedBackendsSinceSuccess = new Set<RenderBackendId>();

export const CAMERA_MODE_NAMES: Record<CameraMode, string> = {
  1: '第一人称 (FPV)', 2: '第三人称 (TPV)', 3: '导播视角', 4: '俯视视角', 5: '自由视角',
};

const RENDER_BACKEND_LABELS: Record<RenderBackendId, string> = {
  'three-webgpu': 'WebGPU',
  'three-webgl2': 'WebGL2',
  'render-shm': '光追渲染器',
  'wgpu-native': 'WebGPU 原生',
};

const PENALTY_ROLE_LABELS: Record<number, string> = {
  1: '重装', 2: '工程', 3: '步兵', 4: '步兵', 5: '步兵', 6: '空中', 7: '哨兵',
};

export type ExtendedPenaltyRobotSnapshot = MatchRobotSnapshot & {
  screenBlockSeconds?: number;
  penaltyPercent?: number;
  penaltyOffenderId?: number;
  isEjected?: boolean;
};

export interface ViewportPenaltyScreenState {
  kind: 'yellow' | 'red';
  offenderLabel: string;
  robotName: string;
  penaltyPercent: number;
  remainingSeconds: number;
  yellowCards?: number;
  isDual?: boolean;
  offenderRobotId?: number;
  isOffender?: boolean;
  isTeammateOffender?: boolean;
}

export interface ViewportMinimapRobotPose {
  robotId: number;
  team: 'red' | 'blue';
  x: number;
  y: number;
  yawRad: number;
  gimbalYawRad?: number;
  isAlive: boolean;
  isLocalPlayer?: boolean;
}

export interface ViewportHitMarker {
  timestampMs: number;
  isKill?: boolean;
  /** True when locally possessed robot received an incoming hit; false for outgoing shooter hits */
  incoming?: boolean;
  /** Incoming hit source kind */
  hitKind?: '17mm' | '42mm' | 'collision';
  relativeAngleRad?: number;
}

export interface ViewportPlayerVehicleApplyConfig {
  team: TeamSide;
  robotId: number;
  profileId: string;
  controlSource: ControlSource;
  autoAimMode: AutoAimMode;
  sensitivity: number;
  chassisPriority: ChassisPriority;
  weaponPriority: WeaponPriority;
  muzzleSpeedMps: number;
}

export interface ArenaViewportControllerCallbacks {
  onVisualReadyKeyChange?: (key: string | null) => void;
  onHudFrameSync?: (sync: { minimapRobots: ViewportMinimapRobotPose[]; observerPose?: { x: number; y: number; yawRad: number } }) => void;
  onArmorHit?: (hit: ViewportHitMarker) => void;
}

export type RenderBackendFactoryLike = (
  id: RenderBackendId,
  options?: RenderBackendFactoryOptions,
) => IRenderBackend | Promise<IRenderBackend>;

export interface ArenaViewportControllerDeps {
  runtime?: SimMasterRuntime;
  backendFactory?: RenderBackendFactoryLike;
  now?: () => number;
}

export function resolveRobotInputCapabilities(catalog: readonly RobotCatalogEntry[], profileId: string): RobotInputCapabilities {
  const entry = catalog.find((r) => r.profileId === profileId);
  return { canJump: Boolean(entry?.canJump), hasFold: Boolean(entry?.hasFold), hasLegs: Boolean(entry?.hasLegs) };
}

export function derivePenaltyScreenState(robot: ExtendedPenaltyRobotSnapshot | undefined): ViewportPenaltyScreenState | null {
  if (!robot) return null;

  // Official Red Card (`ServerKillMask`): grayscale-only FPV + compact `罚下` plaque (ZERO opaque blackout).
  if (robot.isRedCardEjected || robot.isEjected || (robot.yellowCards ?? 0) >= 3) {
    const slot = robot.robotId % 100;
    const offenderLabel = `${robot.robotId < 100 ? 'R' : 'B'}${slot}`;
    const robotName = `${robot.robotId < 100 ? '红' : '蓝'} ${slot} ${PENALTY_ROLE_LABELS[slot] ?? `单位${slot}`}`;
    return {
      kind: 'red',
      offenderLabel,
      robotName,
      penaltyPercent: 100,
      remainingSeconds: 0,
      yellowCards: robot.yellowCards,
      offenderRobotId: robot.robotId,
      isOffender: true,
    };
  }

  const blockSec =
    typeof robot.screenBlockSeconds === 'number' && Number.isFinite(robot.screenBlockSeconds)
      ? robot.screenBlockSeconds
      : 0;
  if (blockSec <= 0) return null;

  const isDual = robot.penaltyOffenderId === 0;
  const offenderId =
    typeof robot.penaltyOffenderId === 'number' && robot.penaltyOffenderId > 0
      ? Math.trunc(robot.penaltyOffenderId)
      : robot.robotId;
  const slot = offenderId % 100;
  const offenderLabel = isDual ? '' : `${offenderId < 100 ? 'R' : 'B'}${slot}`;
  const robotName = `${offenderId < 100 ? '红' : '蓝'} ${slot} ${PENALTY_ROLE_LABELS[slot] ?? `单位${slot}`}`;
  const rawPct =
    typeof robot.penaltyPercent === 'number' && Number.isFinite(robot.penaltyPercent) && robot.penaltyPercent > 0
      ? Math.round(robot.penaltyPercent)
      : 15;

  const isOffender = !isDual && offenderId === robot.robotId;

  return {
    kind: 'yellow',
    offenderLabel,
    robotName,
    penaltyPercent: rawPct,
    remainingSeconds: blockSec,
    yellowCards: robot.yellowCards,
    isDual,
    offenderRobotId: isDual ? 0 : offenderId,
    isOffender,
    isTeammateOffender: !isDual && !isOffender,
  };
}

export function deriveCanManageRoom(params: {
  currentRoom: RoomDirectoryEntry | null;
  roomMembers: readonly RoomMemberView[];
  hostMigration: HostMigrationSnapshot | null;
  localPublicPlayerId: string | null | undefined;
}): boolean {
  if (!params.currentRoom) return true;
  const selfId = params.localPublicPlayerId?.trim();
  if (!selfId) return false;
  const selfMember = params.roomMembers.find((m) => m.publicPlayerId === selfId);
  if (selfMember?.isAdmin) return true;
  if (params.hostMigration?.actingHostPublicId && params.hostMigration.authorityEpoch > 0) {
    return params.hostMigration.actingHostPublicId === selfId;
  }
  return Boolean(selfMember?.isActingHost || selfMember?.isOwner);
}

export type ViewportVideoOrientation = 'normal' | 'reversed';

export interface ViewportIndustrialCameraConfig {
  enabled: boolean;
  width: number;
  height: number;
  targetFps: number;
  exposureEv: number;
  cameraMode?: 'uvc-mjpeg' | 'hikvision-u3v';
}

/**
 * Clamps industrial camera capture dimensions to even `64..1920` and FPS to `10..120`
 * for Three.js offscreen capture parity with GenICam / UVC negotiated settings.
 */
export function normalizeIndustrialCameraConfig(
  cfg: ViewportIndustrialCameraConfig,
): ViewportIndustrialCameraConfig {
  const rawW = Number.isFinite(cfg.width) && cfg.width > 0 ? Math.round(cfg.width) : 640;
  const rawH = Number.isFinite(cfg.height) && cfg.height > 0 ? Math.round(cfg.height) : 480;
  const width = Math.max(64, Math.min(1920, rawW)) & ~1;
  const height = Math.max(64, Math.min(1920, rawH)) & ~1;
  const rawFps = Number.isFinite(cfg.targetFps) && cfg.targetFps > 0 ? cfg.targetFps : 30;
  const targetFps = Math.max(10, Math.min(120, Math.round(rawFps)));
  const exposureEv = Number.isFinite(cfg.exposureEv) ? cfg.exposureEv : -3.0;
  return {
    enabled: Boolean(cfg.enabled),
    width,
    height,
    targetFps,
    exposureEv,
    ...(cfg.cameraMode ? { cameraMode: cfg.cameraMode } : {}),
  };
}

/**
 * Resolves live industrial camera capture settings from store state, preferring authoritative
 * device-driven `sensorsStatus.cameraLiveSettings` (GenICam/UVC) when present.
 */
export function resolveIndustrialCameraConfigFromState(
  st: Pick<
    ReturnType<typeof useAppStore.getState>,
    'capabilities' | 'sensorsStatus' | 'renderQuality'
  >,
): ViewportIndustrialCameraConfig {
  const live = st.sensorsStatus.cameraLiveSettings;
  const width =
    live && Number.isFinite(live.width) && live.width > 0
      ? live.width
      : st.sensorsStatus.cameraWidth || 640;
  const height =
    live && Number.isFinite(live.height) && live.height > 0
      ? live.height
      : st.sensorsStatus.cameraHeight || 480;
  const targetFps =
    live && Number.isFinite(live.frameRate) && live.frameRate > 0
      ? live.frameRate
      : st.sensorsStatus.cameraFps || 30;
  return normalizeIndustrialCameraConfig({
    enabled: Boolean(st.capabilities.localEngineConnected && st.sensorsStatus.enabled),
    width,
    height,
    targetFps,
    exposureEv: st.renderQuality.aimbotImaging.exposureEv,
    cameraMode: st.sensorsStatus.cameraMode,
  });
}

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
    timestampMs: Math.round(nowMs), arenaId, venueId, cameraMode: 3,
    mainCamera: computeMenuOrbitPose(arenaId, orbitSec), robots: [], projectiles: [], quality,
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

const MID360_SCAN_INTERVAL_MS = 100; // 10 Hz lightweight scan+IMU feed
const MID360_RAYS_PER_SCAN = 96; // Exact Livox single-UDP-packet point batch
const MID360_MOUNT_HEIGHT_M = 0.28;

function rotateVecByQuat(v: Vec3Tuple, q: QuatTuple): Vec3Tuple {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

function invertUnitQuat(q: QuatTuple): QuatTuple {
  const normSq = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w;
  if (!Number.isFinite(normSq) || normSq < 1e-8) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / normSq;
  return { x: -q.x * inv, y: -q.y * inv, z: -q.z * inv, w: q.w * inv };
}

/**
 * Computes incoming hit azimuth relative to the local robot's gimbal heading in
 * `OfficialHitFeedbackOverlay` convention (`0 = front/top`, `+pi/2 = right`, `pi = back`, `-pi/2 = left`),
 * using MuJoCo right-handed Z-up world coordinates (`yaw = 0` faces `+X`, CCW toward `+Y`).
 */
export function computeIncomingHitRelativeAngleRad(params: {
  selfPosition: Vec3Tuple;
  selfGimbalWorldYawRad: number;
  attackerPosition?: Vec3Tuple | null;
  hitWorldPosition?: Vec3Tuple | null;
}): number {
  const { selfPosition, selfGimbalWorldYawRad, attackerPosition, hitWorldPosition } = params;
  const sourcePos = attackerPosition ?? hitWorldPosition;
  if (!sourcePos) return 0;
  let dx = sourcePos.x - selfPosition.x;
  let dy = sourcePos.y - selfPosition.y;
  if (Math.hypot(dx, dy) <= 1e-4 && attackerPosition && hitWorldPosition) {
    dx = hitWorldPosition.x - selfPosition.x;
    dy = hitWorldPosition.y - selfPosition.y;
  }
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) <= 1e-4) {
    return 0;
  }
  const yaw = Number.isFinite(selfGimbalWorldYawRad) ? selfGimbalWorldYawRad : 0;
  const forwardDot = dx * Math.cos(yaw) + dy * Math.sin(yaw);
  const rightDot = dx * Math.sin(yaw) - dy * Math.cos(yaw);
  return Math.atan2(rightDot, forwardDot);
}

/**
 * Generates a lightweight Livox MID-360 96-ray sensor-local point cloud + IMU batch
 * using `Mid360ReflectivityModel` (905 nm reflectivity + Livox tag bits).
 */
export function generateMid360ScanBatch(params: {
  arenaId: ArenaId;
  robotId: number;
  sensorOriginWorld: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  prevLinearVelocity: Vec3Tuple | null;
  dtSec: number;
  otherRobots: ReadonlyArray<{ robotId: number; position: Vec3Tuple }>;
  seq: number;
  timestampNs: bigint;
  model: Mid360ReflectivityModel;
}): Mid360FrameBatch {
  const { arenaId, sensorOriginWorld: o, orientation, otherRobots, seq, timestampNs, model } = params;
  const bounds = getArenaPlayableBounds(arenaId);
  const floorZ = sampleArenaFloorZ(arenaId, o.x, o.y);
  const qInv = invertUnitQuat(orientation);
  const points: Mid360FramePoint[] = [];

  const azOffset = (seq * 0.37) % (Math.PI * 2);
  const minElevRad = (-7 * Math.PI) / 180;
  const maxElevRad = (52 * Math.PI) / 180;

  for (let i = 0; i < MID360_RAYS_PER_SCAN; i++) {
    const frac = i / MID360_RAYS_PER_SCAN;
    const az = azOffset + frac * Math.PI * 2;
    // Non-repetitive rose-like elevation modulation across -7°..+52° MID-360 vertical FoV
    const elevT = 0.5 + 0.5 * Math.sin(frac * Math.PI * 6 + seq * 0.53);
    const elev = minElevRad + elevT * (maxElevRad - minElevRad);
    const cosE = Math.cos(elev);
    const dx = cosE * Math.cos(az);
    const dy = cosE * Math.sin(az);
    const dz = Math.sin(elev);

    let bestDist = Infinity;
    let bestNormal: Vec3Tuple = { x: 0, y: 0, z: 1 };
    let bestMaterial: 'arena_pvc_floor' | 'concrete_wall' | 'acrylic_fence' | 'anodized_black_aluminum' = 'concrete_wall';

    // 1. Arena floor plane
    if (dz < -1e-4) {
      const t = (floorZ - o.z) / dz;
      if (t >= 0.15 && t < bestDist) {
        const hx = o.x + dx * t;
        const hy = o.y + dy * t;
        if (
          bounds.isInfinite ||
          (hx >= bounds.minX - 0.05 &&
            hx <= bounds.maxX + 0.05 &&
            hy >= bounds.minY - 0.05 &&
            hy <= bounds.maxY + 0.05)
        ) {
          bestDist = t;
          bestNormal = { x: 0, y: 0, z: 1 };
          bestMaterial = 'arena_pvc_floor';
        }
      }
    }

    // 2. Arena perimeter walls (minX/maxX, minY/maxY up to 1.8m wall/fence height on bounded arenas)
    if (!bounds.isInfinite && Math.abs(dx) > 1e-4) {
      const targetX = dx > 0 ? bounds.maxX : bounds.minX;
      const t = (targetX - o.x) / dx;
      if (t >= 0.15 && t < bestDist) {
        const hy = o.y + dy * t;
        const hz = o.z + dz * t;
        if (hy >= bounds.minY - 0.05 && hy <= bounds.maxY + 0.05 && hz >= floorZ - 0.05 && hz <= floorZ + 1.8) {
          bestDist = t;
          bestNormal = { x: dx > 0 ? -1 : 1, y: 0, z: 0 };
          bestMaterial = hz > floorZ + 0.8 ? 'acrylic_fence' : 'concrete_wall';
        }
      }
    }
    if (!bounds.isInfinite && Math.abs(dy) > 1e-4) {
      const targetY = dy > 0 ? bounds.maxY : bounds.minY;
      const t = (targetY - o.y) / dy;
      if (t >= 0.15 && t < bestDist) {
        const hx = o.x + dx * t;
        const hz = o.z + dz * t;
        if (hx >= bounds.minX - 0.05 && hx <= bounds.maxX + 0.05 && hz >= floorZ - 0.05 && hz <= floorZ + 1.8) {
          bestDist = t;
          bestNormal = { x: 0, y: dy > 0 ? -1 : 1, z: 0 };
          bestMaterial = hz > floorZ + 0.8 ? 'acrylic_fence' : 'concrete_wall';
        }
      }
    }

    // 3. Other robots as bounding spheres (radius 0.36m)
    for (const other of otherRobots) {
      if (other.robotId === params.robotId) continue;
      const cx = other.position.x - o.x;
      const cy = other.position.y - o.y;
      const cz = other.position.z + 0.22 - o.z;
      const proj = cx * dx + cy * dy + cz * dz;
      if (proj <= 0.1) continue;
      const perpSq = cx * cx + cy * cy + cz * cz - proj * proj;
      const rSq = 0.36 * 0.36;
      if (perpSq >= rSq) continue;
      const t = proj - Math.sqrt(rSq - perpSq);
      if (t >= 0.15 && t < bestDist) {
        bestDist = t;
        const nx = o.x + dx * t - other.position.x;
        const ny = o.y + dy * t - other.position.y;
        const nz = o.z + dz * t - (other.position.z + 0.22);
        const nLen = Math.hypot(nx, ny, nz) || 1;
        bestNormal = { x: nx / nLen, y: ny / nLen, z: nz / nLen };
        bestMaterial = 'anodized_black_aluminum';
      }
    }

    if (!Number.isFinite(bestDist) || bestDist > 45) continue;

    const cosTheta = Math.max(0, -(dx * bestNormal.x + dy * bestNormal.y + dz * bestNormal.z));
    const evalRes = model.evaluate({
      material: bestMaterial,
      rangeM: bestDist,
      cosTheta,
    });
    if (!evalRes.hit) continue;

    const localPt = rotateVecByQuat({ x: dx * bestDist, y: dy * bestDist, z: dz * bestDist }, qInv);
    points.push({
      x: localPt.x,
      y: localPt.y,
      z: localPt.z,
      reflectivity: evalRes.intensity,
      tag: evalRes.tag,
    });
  }

  const dt = params.dtSec > 0.005 ? params.dtSec : 0;
  const accelWorld: Vec3Tuple =
    dt > 0 && params.prevLinearVelocity
      ? {
          x: (params.linearVelocity.x - params.prevLinearVelocity.x) / dt,
          y: (params.linearVelocity.y - params.prevLinearVelocity.y) / dt,
          z: (params.linearVelocity.z - params.prevLinearVelocity.z) / dt,
        }
      : { x: 0, y: 0, z: 0 };

  const specificForceLocal = rotateVecByQuat(
    { x: accelWorld.x, y: accelWorld.y, z: accelWorld.z + 9.81 },
    qInv,
  );
  const angularVelocityLocal = rotateVecByQuat(params.angularVelocity, qInv);

  // Emit 20 timestamped 5ms-spaced IMU samples per 100ms scan (authentic Livox MID-360 200 Hz IMU rate).
  const baseTsNs = Number(timestampNs);
  const imuBatch = Array.from({ length: 20 }, (_, idx) => ({
    timestampNs: baseTsNs + idx * 5_000_000,
    angularVelocity: angularVelocityLocal,
    specificForce: specificForceLocal,
  }));

  return {
    sensorIndex: 0,
    timestampNs,
    seq,
    points,
    imu: imuBatch,
  };
}

/**
 * Headless, non-React controller owning Layer 0 `IRenderBackend` lifecycle,
 * 60-120 FPS simulation/render stepping with real `maxFps` pacing,
 * arena hot-switch mounting, and secondary industrial camera streaming.
 */
export class ArenaViewportController {
  private readonly runtime: SimMasterRuntime;
  private readonly backendFactory: RenderBackendFactoryLike;
  private readonly nowFn: () => number;
  private readonly callbacks: ArenaViewportControllerCallbacks;

  private backend: IRenderBackend | null = null;
  private mountedCanvas: HTMLCanvasElement | null = null;
  private inputAdapter: InputAdapter | null = null;
  private backendReady = false;
  private disposed = false;
  private mountToken = 0;
  private arenaLoadEpoch = 0;
  private arenaSwitchInFlight = false;
  private loadedArenaKey: string | null = null;
  private queuedArenaCommit: { arenaId: ArenaId; venueId: VenueId } | null = null;
  private renderedArena: { arenaId: ArenaId; venueId: VenueId };
  private pendingVisualNotify: { arenaId: ArenaId; venueId: VenueId; framesRemaining: number } | null = null;
  private lastWorkingBackendId: RenderBackendId | null = lastConfirmedWorkingBackendId;
  private orbitElapsedSec = 0;
  private rafId = 0;
  private lastTickMs = 0;
  private readonly fpsPacer = new FpsCapPacer();
  private lastUiSyncMs = 0;
  private inputSeq = 0;
  private resizeObserver: ResizeObserver | null = null;
  private unsubIndustrial: (() => void) | null = null;
  private unsubArenaReady: (() => void) | null = null;
  private unsubViewportDriver: (() => void) | null = null;
  private unsubMcuHilPose: (() => void) | null = null;
  private unsubMcuHilStatus: (() => void) | null = null;
  private unsubMcuCaptureGuard: (() => void) | null = null;
  private unsubIndustrialSync: (() => void) | null = null;
  private unsubHandoffPause: (() => void) | null = null;
  private renderLoopFn: ((nowMs: number) => void) | null = null;
  private unsubShotFiredSfx: (() => void) | null = null;
  private unsubMatchSnapshotSfx: (() => void) | null = null;
  private boundArmorHitHandler: NonNullable<SimMasterRuntime['session']['onArmorHit']> | null = null;
  private lastSfxSnapshotRef: MatchSnapshot | null = null;
  private readonly gameplaySfx = new GameplaySfxController();
  private onVisibilityChange: (() => void) | null = null;
  private lastIndustrialCameraCfg: ViewportIndustrialCameraConfig | null = null;
  private lastAppliedIndustrialBackend: IRenderBackend | null = null;
  private lastAppliedIndustrialKey = '';
  private smicPackBuffer: Uint8Array | null = null;
  private videoOrientation: ViewportVideoOrientation = 'normal';
  private latestMcuHilPose: McuHilPosePayload | null = null;
  private ignoreSeededLocalEnginePose = false;
  private robotPrewarmScheduled = false;
  private robotPrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly manifestRegistry = new RobotManifestRegistry();
  private readonly mid360Model = new Mid360ReflectivityModel({ seed: 0x360905 });
  private lastMid360PushMs = 0;
  private mid360Seq = 0;
  private prevMid360LinVel: Vec3Tuple | null = null;
  private prevMid360TimeSec = 0;
  private lastVt13SendMs = 0;
  private lastVt13Signature = '';
  private mcuCaptureOverrideActive = false;
  private lastMcuCutActive = false;

  constructor(callbacks: ArenaViewportControllerCallbacks = {}, deps: ArenaViewportControllerDeps = {}) {
    this.callbacks = callbacks;
    this.runtime = deps.runtime ?? simMasterRuntime;
    this.backendFactory = deps.backendFactory ?? createRenderBackendAsync;
    this.nowFn = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const { arenaId, venueId } = useAppStore.getState();
    this.renderedArena = { arenaId, venueId };
  }

  mount(canvas: HTMLCanvasElement, backendId: RenderBackendId, inputAdapter: InputAdapter): void {
    this.dispose();
    this.disposed = false;
    const token = ++this.mountToken;
    this.mountedCanvas = canvas;
    this.inputAdapter = inputAdapter;
    this.backendReady = false;
    this.arenaSwitchInFlight = false;
    this.loadedArenaKey = null;
    this.queuedArenaCommit = null;
    this.pendingVisualNotify = null;
    this.ignoreSeededLocalEnginePose = false;
    this.robotPrewarmScheduled = false;
    this.callbacks.onVisualReadyKeyChange?.(null);

    this.unsubViewportDriver = this.runtime.attachViewportBootDriver();
    this.unsubArenaReady = this.runtime.subscribeArenaAssetsReady((a, v) => { void this.loadAndCommitArena(a, v); });
    this.unsubMcuHilPose = this.runtime.localEngine?.onMcuHilPose?.((pose) => this.handleMcuHilPose(pose)) ?? null;
    this.unsubMcuHilStatus =
      this.runtime.localEngine?.onMcuHilStatus?.((status) => {
        if (!status.running) this.clearLatestMcuHilPose();
      }) ?? null;
    const existingPose = this.runtime.localEngine?.getLatestMcuHilPose?.();
    if (existingPose?.running && useAppStore.getState().controlSource === 'mcu') {
      this.latestMcuHilPose = existingPose;
    }
    this.unsubMcuCaptureGuard = useAppStore.subscribe(() => this.syncMcuInputCapturePolicy());
    this.unsubIndustrialSync = useAppStore.subscribe((state, prevState) => {
      if (this.disposed) return;
      const aimbotChanged = state.renderQuality.aimbotImaging !== prevState.renderQuality.aimbotImaging;
      const sensorsChanged =
        state.sensorsStatus !== prevState.sensorsStatus ||
        state.capabilities.localEngineConnected !== prevState.capabilities.localEngineConnected;
      if (aimbotChanged) {
        this.applyRenderQuality({
          ...state.renderQuality,
          showOverheadHealthBars:
            state.renderQuality.showOverheadHealthBars && state.lobbyRules.allowOverheadHealthBars,
        });
      }
      if (sensorsChanged || aimbotChanged) {
        this.configureIndustrialCamera(resolveIndustrialCameraConfigFromState(state));
      }
    });
    this.unsubHandoffPause = useAppStore.subscribe((state, prevState) => {
      const parked = state.desktopHandoffState.status === 'parked-in-desktop';
      const wasParked = prevState.desktopHandoffState.status === 'parked-in-desktop';
      if (parked && !wasParked) {
        if (this.rafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.rafId);
        }
        this.rafId = 0;
        this.inputAdapter?.clearTransientInputs?.();
        this.inputAdapter?.exitPointerLock?.();
      } else if (!parked && wasParked && !this.disposed && this.backend && this.renderLoopFn) {
        this.lastTickMs = this.nowFn();
        this.fpsPacer.reset();
        if (!this.rafId && typeof requestAnimationFrame === 'function') {
          this.rafId = requestAnimationFrame(this.renderLoopFn);
        }
      }
    });
    this.syncMcuInputCapturePolicy();
    this.bindGameplaySfx();
    if (typeof document !== 'undefined') {
      this.onVisibilityChange = () => {
        if (!document.hidden && !this.disposed) {
          this.lastTickMs = this.nowFn();
          this.fpsPacer.reset();
        }
      };
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !this.backend) return;
        const { width, height } = entry.contentRect;
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        this.backend.resize(Math.max(1, width), Math.max(1, height), dpr);
      });
      this.resizeObserver.observe(canvas);
    }
    void this.bootBackend(canvas, backendId, token);
  }

  dispose(): void {
    this.disposed = true;
    this.mountToken += 1;
    this.backendReady = false;
    this.arenaSwitchInFlight = false;
    this.queuedArenaCommit = null;
    if (this.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    this.unsubIndustrial?.(); this.unsubIndustrial = null;
    this.unsubArenaReady?.(); this.unsubArenaReady = null;
    this.unsubViewportDriver?.(); this.unsubViewportDriver = null;
    this.unsubMcuHilPose?.(); this.unsubMcuHilPose = null;
    this.unsubMcuHilStatus?.(); this.unsubMcuHilStatus = null;
    this.unsubMcuCaptureGuard?.(); this.unsubMcuCaptureGuard = null;
    this.unsubIndustrialSync?.(); this.unsubIndustrialSync = null;
    this.unsubHandoffPause?.(); this.unsubHandoffPause = null;
    this.lastAppliedIndustrialBackend = null;
    this.lastAppliedIndustrialKey = '';
    this.smicPackBuffer = null;
    this.renderLoopFn = null;
    this.unsubShotFiredSfx?.(); this.unsubShotFiredSfx = null;
    this.unsubMatchSnapshotSfx?.(); this.unsubMatchSnapshotSfx = null;
    if (
      this.boundArmorHitHandler &&
      this.runtime.session?.onArmorHit === this.boundArmorHitHandler
    ) {
      this.runtime.session.onArmorHit = undefined;
    }
    this.boundArmorHitHandler = null;
    this.lastSfxSnapshotRef = null;
    this.gameplaySfx.dispose();
    if (this.robotPrewarmTimer !== null) {
      clearTimeout(this.robotPrewarmTimer);
      this.robotPrewarmTimer = null;
    }
    this.robotPrewarmScheduled = false;
    this.latestMcuHilPose = null;
    this.ignoreSeededLocalEnginePose = false;
    this.prevMid360LinVel = null;
    this.lastVt13Signature = '';
    this.mcuCaptureOverrideActive = false;
    if (this.onVisibilityChange && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.onVisibilityChange = null;
    this.backend?.dispose(); this.backend = null;
    this.mountedCanvas = null;
  }

  getLastWorkingBackendId(): RenderBackendId | null {
    return this.lastWorkingBackendId ?? lastConfirmedWorkingBackendId;
  }

  /**
   * Copies the last rendered 3D frame into an overlay `<canvas>` so backend/arena transitions
   * pin the outgoing frame smoothly until 2 new frames render (zero black flash).
   */
  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    const ext = this.backend as RenderBackendExtended | null;
    if (ext?.drawLastFrameToCanvas) {
      return ext.drawLastFrameToCanvas(target);
    }
    const src = this.mountedCanvas;
    if (!src || src.width <= 0 || src.height <= 0) return false;
    try {
      if (target.width !== src.width || target.height !== src.height) {
        target.width = src.width;
        target.height = src.height;
      }
      const ctx = target.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(src, 0, 0, target.width, target.height);
      return true;
    } catch {
      return false;
    }
  }

  /** Captures the last rendered 3D frame as a data URL for freeze-frame transition overlays. */
  captureFreezeFrameDataUrl(
    mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg',
    quality = 0.92,
  ): string | null {
    const ext = this.backend as RenderBackendExtended | null;
    if (ext?.captureFreezeFrameDataUrl) {
      return ext.captureFreezeFrameDataUrl(mimeType, quality);
    }
    const src = this.mountedCanvas;
    if (!src || src.width <= 0 || src.height <= 0) return null;
    try {
      return src.toDataURL(mimeType, quality);
    } catch {
      return null;
    }
  }

  requestArenaSwitch(arenaId: ArenaId, venueId: VenueId): void {
    if (this.backendReady && this.loadedArenaKey !== `${arenaId}|${venueId}`) {
      void this.runtime.switchArenaPreview(arenaId, venueId);
    }
  }

  ensureRobotModelIfInArena(isArenaScreen: boolean, profileId: string): void {
    if (this.backend && this.backendReady && isArenaScreen) {
      void this.backend.ensureRobotModel(profileId).catch((err) => {
        offlineLogger.warn(
          'RENDER',
          `ensureRobotModel(${profileId}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  applyRenderQuality(quality: RenderQualityConfig): void {
    this.runtime.session.setRenderQuality(quality);
    this.backend?.setQuality(quality);
  }

  configureIndustrialCamera(cfg: ViewportIndustrialCameraConfig): void {
    const normalized = normalizeIndustrialCameraConfig(cfg);
    this.lastIndustrialCameraCfg = normalized;
    const backend = this.backend;
    const src = backend?.getIndustrialCameraSource?.();
    if (!src || !backend) return;
    // Hikvision U3V streams native 8-bit BayerRG8 (1 B/px -> 4x smaller GPU readback & WS payload than RGBA8).
    const codec =
      normalized.cameraMode === 'hikvision-u3v' &&
      (normalized.width & 3) === 0 &&
      (normalized.height & 1) === 0
        ? 'bayer_rg8'
        : 'rgba';
    const key = `${normalized.enabled ? 1 : 0}|${normalized.width}x${normalized.height}@${normalized.targetFps}|${normalized.exposureEv}|${codec}`;
    if (this.lastAppliedIndustrialBackend === backend && this.lastAppliedIndustrialKey === key) {
      return;
    }
    this.lastAppliedIndustrialBackend = backend;
    this.lastAppliedIndustrialKey = key;
    src.configure({
      enabled: normalized.enabled,
      width: normalized.width,
      height: normalized.height,
      targetFps: normalized.targetFps,
      codec,
      jpegQuality: 0.78,
      exposureEv: normalized.exposureEv,
      reusePayloadBuffer: true,
    });
  }

  setVideoOrientation(orientation: ViewportVideoOrientation): void {
    this.videoOrientation = orientation === 'reversed' ? 'reversed' : 'normal';
  }

  getVideoOrientation(): ViewportVideoOrientation {
    return this.videoOrientation;
  }

  private resolveCurrentIndustrialCameraConfig(): ViewportIndustrialCameraConfig {
    if (this.lastIndustrialCameraCfg) return this.lastIndustrialCameraCfg;
    return resolveIndustrialCameraConfigFromState(useAppStore.getState());
  }

  syncOrbitMenuMode(isArenaScreen: boolean): void {
    this.runtime.session.setOrbitMenuActive(!isArenaScreen, false);
    if (!isArenaScreen && typeof document !== 'undefined' && document.pointerLockElement) document.exitPointerLock?.();
  }

  bindArmorHitFeedback(selectedRobotId: number): () => void {
    const handler: NonNullable<SimMasterRuntime['session']['onArmorHit']> = (hit) => {
      const isIncomingRobotArmorHit =
        hit.targetId === selectedRobotId &&
        (hit.surfaceKind === undefined || hit.surfaceKind === 'robot-armor');

      if (isIncomingRobotArmorHit) {
        const physics = this.runtime.session.getPhysicsBridge?.();
        const frame = this.runtime.session.getLatestRenderFrame?.();
        const selfPhys = physics?.getRobotState(selectedRobotId);
        const selfFrame = frame?.robots.find((r) => r.robotId === selectedRobotId);
        const selfPosition = selfPhys?.position ?? selfFrame?.position;
        const selfGimbalWorldYawRad =
          selfPhys?.gimbalWorldYawRad ?? selfFrame?.gimbalYawRad ?? 0;

        const attackerPhys =
          hit.shooterId > 0 ? physics?.getRobotState(hit.shooterId) : null;
        const attackerFrame =
          hit.shooterId > 0
            ? frame?.robots.find((r) => r.robotId === hit.shooterId)
            : undefined;
        const attackerPosition = attackerPhys?.position ?? attackerFrame?.position ?? null;

        const relativeAngleRad = selfPosition
          ? computeIncomingHitRelativeAngleRad({
              selfPosition,
              selfGimbalWorldYawRad,
              attackerPosition,
              hitWorldPosition: hit.worldPosition,
            })
          : undefined;

        this.callbacks.onArmorHit?.({
          timestampMs: this.nowFn(),
          isKill: false,
          incoming: true,
          hitKind: hit.ammoType === '42mm' ? '42mm' : '17mm',
          relativeAngleRad,
        });
        this.gameplaySfx.handleArmorHit(hit, selectedRobotId);

        // Forward real armor impacts on our MCU-controlled robot into 0x0206 hurt_data + immediate refereeSync!
        const st = useAppStore.getState();
        if (
          st.controlSource === 'mcu' &&
          hit.surfaceKind === 'robot-armor' &&
          this.runtime.engineBridge.isMcuHilActive()
        ) {
          this.runtime.engineBridge.sendMcuTriggerHit({
            armorId: hit.armorId,
            reason: 0,
            hitPosXMm: Math.round(hit.hitPosXMm),
            hitPosYMm: Math.round(hit.hitPosYMm),
          });
          this.runtime.engineBridge.syncRefereeSnapshot(
            this.runtime.session.getLatestMatchSnapshot(),
            true,
          );
        }
      } else if (hit.shooterId === selectedRobotId) {
        // Outgoing shooter hit: explicitly flagged incoming=false so OfficialHitFeedbackOverlay NEVER triggers self-hit flash.
        this.callbacks.onArmorHit?.({
          timestampMs: this.nowFn(),
          isKill: false,
          incoming: false,
        });
      }
    };
    this.boundArmorHitHandler = handler;
    this.runtime.session.onArmorHit = handler;
    return () => {
      if (this.runtime.session.onArmorHit === handler) {
        this.runtime.session.onArmorHit = undefined;
      }
      if (this.boundArmorHitHandler === handler) {
        this.boundArmorHitHandler = null;
      }
    };
  }

  private bindGameplaySfx(): void {
    this.unsubShotFiredSfx?.();
    this.unsubShotFiredSfx = null;
    this.unsubMatchSnapshotSfx?.();
    this.unsubMatchSnapshotSfx = null;
    this.gameplaySfx.dispose();
    this.lastSfxSnapshotRef = null;

    const getSfxContext = () => {
      const st = useAppStore.getState();
      const localRobotId = st.selectedTeam === 'spectator' ? 0 : st.selectedRobotId;
      const openBaseBitmask = this.runtime.session?.getRefereeEngine?.()?.openBaseBitmask;
      return { localRobotId, viewerTeam: st.selectedTeam, openBaseBitmask };
    };

    const initialSnap =
      useAppStore.getState().matchSnapshot ?? this.runtime.session?.getLatestMatchSnapshot?.() ?? null;
    if (initialSnap) {
      this.lastSfxSnapshotRef = initialSnap;
      this.gameplaySfx.handleMatchSnapshot(initialSnap, getSfxContext());
    }

    this.unsubShotFiredSfx =
      this.runtime.session?.subscribeShotFired?.((shot) => {
        const st = useAppStore.getState();
        if (st.screen !== 'arena') return;
        const localRobotId = st.selectedTeam === 'spectator' ? 0 : st.selectedRobotId;
        this.gameplaySfx.handleShotFired(shot, localRobotId);
      }) ?? null;

    this.unsubMatchSnapshotSfx = useAppStore.subscribe((st) => {
      if (st.screen !== 'arena' || !st.matchSnapshot) return;
      if (st.matchSnapshot === this.lastSfxSnapshotRef) return;
      this.lastSfxSnapshotRef = st.matchSnapshot;
      this.gameplaySfx.handleMatchSnapshot(st.matchSnapshot, getSfxContext());
    });
  }

  applyRobotPerformance(
    robotId: number,
    chassisPriority: ChassisPriority,
    weaponPriority: WeaponPriority,
  ): boolean {
    if (robotId <= 0) return false;
    const cmd = useAppStore.getState().commands.setRobotPerformance;
    if (cmd) {
      return cmd(robotId, chassisPriority, weaponPriority);
    }
    const ok = this.runtime.session.getRefereeEngine().setPerformance(robotId, chassisPriority, weaponPriority);
    useAppStore.getState().setMatchSnapshot(this.runtime.session.getLatestMatchSnapshot());
    return ok;
  }

  /** Clears any cached MCU HIL pose so stale RTF/pose never leaks across mode/robot switches. */
  clearLatestMcuHilPose(): void {
    this.latestMcuHilPose = null;
    this.ignoreSeededLocalEnginePose = true;
    this.lastMcuCutActive = false;
    this.runtime.session?.setExternalChassisEnergy?.(null);
    this.runtime.session?.clearMcuCustomUiGraphics?.();
  }

  private syncMultiplayerSeatIfConnected(
    robotId: number,
    role: 0 | 1,
    profileId: string,
  ): { ok: boolean; reason?: string } {
    const mp = this.runtime.multiplayer as
      | {
          isConnected?: () => boolean;
          getSnapshot?: () => { roomId: string | null; status: string };
          selectSeat?: (robotId: number, role: number, profileId?: string) => unknown;
        }
      | undefined;
    if (!mp || typeof mp.selectSeat !== 'function') return { ok: true };
    const connected =
      typeof mp.isConnected === 'function'
        ? Boolean(mp.isConnected())
        : (() => {
            const snap = mp.getSnapshot?.();
            return Boolean(snap && snap.roomId && snap.status !== 'idle');
          })();
    if (!connected) return { ok: true };
    const res = mp.selectSeat(robotId, role, profileId) as { ok?: boolean; reason?: string } | undefined;
    if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
      return { ok: false, reason: res.reason };
    }
    return { ok: true };
  }

  async applyPlayerVehicleConfig(cfg: ViewportPlayerVehicleApplyConfig, inputAdapter: InputAdapter | null): Promise<void> {
    inputAdapter?.setOfficialMouseSensitivity(cfg.sensitivity);
    const st = useAppStore.getState();
    const session = this.runtime.session;
    const referee = session.getRefereeEngine();
    const isSpec = cfg.team === 'spectator' || cfg.robotId <= 0;
    const prevRobotId = st.selectedTeam !== 'spectator' && st.selectedRobotId > 0 ? st.selectedRobotId : 0;
    const sessionExt = session as unknown as {
      localRobotId?: number;
      localProfileId?: string;
      setLocalPlayerSeat?: (robotId: number, profileId?: string, cameraMode?: CameraMode) => Promise<void> | void;
    };
    const isSameArena = referee.arenaId === st.arenaId;
    const isMatchActive = referee.currentStage !== MatchStage.NotStarted;
    const needsFullPhysicsReload =
      !isSpec &&
      !isMatchActive &&
      (!isSameArena ||
        (sessionExt.localProfileId !== undefined && sessionExt.localProfileId !== cfg.profileId));

    if (isSpec) {
      this.clearLatestMcuHilPose();
      if (typeof sessionExt.setLocalPlayerSeat === 'function') {
        await Promise.resolve(sessionExt.setLocalPlayerSeat(0, cfg.profileId, 3));
      } else {
        if (prevRobotId > 0) {
          session.setRemotePlayerOnline(prevRobotId, false);
        }
        sessionExt.localRobotId = 0;
        session.setSpectatorMode(true);
        session.setCameraMode(3);
      }
      st.setSelectedTeam('spectator');
      st.setSelectedRobotId(0);
      st.setCameraMode(3);
      this.syncMultiplayerSeatIfConnected(0, 1, cfg.profileId);
      st.setMatchSnapshot(session.getLatestMatchSnapshot());
      return;
    }

    if (
      cfg.controlSource !== st.controlSource ||
      cfg.robotId !== st.selectedRobotId ||
      cfg.profileId !== st.selectedProfileId
    ) {
      this.clearLatestMcuHilPose();
    }

    const modelFile = `robots/${cfg.profileId}/model/robot.glb`;
    const progressToken = this.runtime.beginTransientTaskProgress?.('正在部署战车…', modelFile);
    try {
      // Yield 1 animation frame so PlayerSettingsPanelView closes and the non-blocking progress bar paints (< 16ms).
      await waitOneAnimationFrame();
      if (this.disposed) return;

      this.runtime.updateTransientTaskProgress?.(45, '正在加载战车模型与物理…', modelFile);
      const modelPromise =
        this.backend && this.backendReady
          ? Promise.resolve(this.backend.ensureRobotModel(cfg.profileId)).catch((err) => {
              offlineLogger.warn(
                'RENDER',
                `ensureRobotModel(${cfg.profileId}) failed during vehicle switch: ${err instanceof Error ? err.message : String(err)}`,
              );
            })
          : Promise.resolve();

      if (needsFullPhysicsReload && st.commands.switchPlayerRobot) {
        await Promise.all([
          modelPromise,
          Promise.resolve(
            st.commands.switchPlayerRobot({
              team: cfg.team,
              robotId: cfg.robotId,
              profileId: cfg.profileId,
              controlSource: cfg.controlSource,
            }),
          ),
        ]);
        if (useAppStore.getState().selectedRobotId !== cfg.robotId) {
          return;
        }
      } else {
        const seatRes = this.syncMultiplayerSeatIfConnected(cfg.robotId, 0, cfg.profileId);
        if (!seatRes.ok) {
          useAppStore
            .getState()
            .pushToast('warning', seatRes.reason && /[\u4e00-\u9fff]/.test(seatRes.reason) ? seatRes.reason : '无法切换至该席位');
          return;
        }
        if (typeof sessionExt.setLocalPlayerSeat === 'function') {
          await Promise.all([
            modelPromise,
            Promise.resolve(sessionExt.setLocalPlayerSeat(cfg.robotId, cfg.profileId, 1)),
          ]);
          st.setSelectedTeam(cfg.team);
          st.setSelectedRobotId(cfg.robotId);
          st.setSelectedProfileId(cfg.profileId);
          st.setControlSource(cfg.controlSource);
          st.setCameraMode(1);
        } else {
          await modelPromise;
          if (prevRobotId > 0 && prevRobotId !== cfg.robotId) {
            session.setRemotePlayerOnline(prevRobotId, false);
          }
          sessionExt.localRobotId = cfg.robotId;
          sessionExt.localProfileId = cfg.profileId;
          session.setRemotePlayerOnline(cfg.robotId, true, cfg.profileId);
          session.setSpectatorMode(false);
          session.setObservedRobotId(cfg.robotId);
          session.setCameraMode(1);
          st.setSelectedTeam(cfg.team);
          st.setSelectedRobotId(cfg.robotId);
          st.setSelectedProfileId(cfg.profileId);
          st.setControlSource(cfg.controlSource);
          st.setCameraMode(1);
        }
      }

      this.applyRobotPerformance(cfg.robotId, cfg.chassisPriority, cfg.weaponPriority);
      useAppStore.getState().setMatchSnapshot(this.runtime.session.getLatestMatchSnapshot());
      this.runtime.updateTransientTaskProgress?.(100, '战车已就绪', modelFile);
    } finally {
      if (progressToken !== undefined) {
        this.runtime.endTransientTaskProgress?.(progressToken);
      }
    }
  }

  /** Executes one simulation + render stepping tick (public for headless unit testing). */
  stepFrameTick(nowMs: number): void {
    const backend = this.backend;
    if (this.disposed || !backend) return;

    const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - this.lastTickMs) / 1000));
    this.lastTickMs = nowMs;
    const st = useAppStore.getState();
    // Pause 3D WebGPU/WebGL2 render loop while parked in Desktop so Web uses 0% GPU/VRAM.
    if (st.desktopHandoffState.status === 'parked-in-desktop') return;
    const shouldRender = this.fpsPacer.shouldRender(nowMs, st.renderQuality.maxFps);

    if (st.screen !== 'arena') {
      this.orbitElapsedSec += dtSec;
      if (shouldRender && !this.arenaSwitchInFlight) {
        const { arenaId, venueId } = this.renderedArena;
        backend.render(buildMenuOrbitFrame(arenaId, venueId, this.orbitElapsedSec, nowMs, st.renderQuality));
        const p = this.pendingVisualNotify;
        if (p && p.arenaId === arenaId && p.venueId === venueId) {
          p.framesRemaining -= 1;
          if (p.framesRemaining <= 0) this.commitVisualReady(p.arenaId, p.venueId);
        }
      }
      if (nowMs - this.lastUiSyncMs >= 250) {
        this.lastUiSyncMs = nowMs;
        st.setRenderStats(backend.getStats());
      }
      return;
    }

    const isMcuControl =
      st.controlSource === 'mcu' &&
      st.selectedTeam !== 'spectator' &&
      st.selectedRobotId > 0;
    if (isMcuControl) {
      this.syncMcuInputCapturePolicy();
    }

    const input = this.inputAdapter?.poll(dtSec, nowMs);
    if (input) {
      if (isMcuControl) {
        const isDrivingCam = input.cameraMode === 1 || input.cameraMode === 2;
        const isolatedInput: DirectControlInput = isDrivingCam
          ? {
              moveForward: 0,
              moveRight: 0,
              gimbalYawDeltaRad: 0,
              gimbalPitchDeltaRad: 0,
              firePrimary: false,
              fireSecondary: false,
              spinTop: false,
              jump: false,
              crouchOrFold: false,
              boostCap: false,
              cameraMode: input.cameraMode,
              freeFlyUp: 0,
              freeFlyFast: false,
            }
          : input;
        this.runtime.session.pushInput(isolatedInput);
        this.forwardMcuVt13Frame(nowMs, input, isDrivingCam);
      } else {
        this.runtime.session.pushInput(input);
        if (this.runtime.localEngine.isConnected() && st.lease.isSelfActiveController) {
          this.runtime.localEngine.sendSimInput(input, ++this.inputSeq);
        }
      }
    }

    const activeHilPose = this.getActiveMcuHilPose(st);
    if (activeHilPose) {
      this.applyHilPoseToFallbackWorld(activeHilPose);
    }

    this.runtime.session.stepFrame(dtSec, this.runtime.isTestSlowdownEnabled() ? { measuredStepMs: 55 } : undefined);

    let frame = this.runtime.session.getLatestRenderFrame();
    if (activeHilPose) {
      this.applyHilPoseToFallbackWorld(activeHilPose);
      frame = this.applyAuthoritativeHilPoseToFrame(frame, activeHilPose, input?.cameraMode ?? frame.cameraMode);
    }

    if (isMcuControl && this.runtime.engineBridge.isMcuHilActive()) {
      this.runtime.engineBridge.syncPropState(frame.props);
      const physBridge = this.runtime.session.getPhysicsBridge();
      const remoteRobots = frame.robots
        .filter((r) => r.robotId !== st.selectedRobotId && r.isAlive)
        .map((r) => {
          const obs = physBridge.buildRobotObstacle(r.robotId);
          return {
            robotId: r.robotId,
            position: obs?.position ?? r.position,
            orientation: obs?.orientation ?? r.orientation,
            ...(obs ? { radiusM: obs.radiusM, halfHeightM: obs.halfHeightM } : {}),
          };
        });
      this.runtime.engineBridge.syncRemotePoses(remoteRobots);
    }

    if (
      st.capabilities.localEngineConnected &&
      st.lease.isSelfActiveController &&
      (st.sensorsStatus.enabled || st.sensorsStatus.mid360UdpEnabled)
    ) {
      this.maybePushMid360Frame(nowMs, frame, activeHilPose);
    }

    if (shouldRender && !this.arenaSwitchInFlight) {
      const frameToRender = applyVideoOrientationToFrame(
        {
          ...frame,
          ...(this.loadedArenaKey
            ? { arenaId: this.renderedArena.arenaId, venueId: this.renderedArena.venueId }
            : {}),
          quality: {
            ...st.renderQuality,
            showOverheadHealthBars:
              st.renderQuality.showOverheadHealthBars && st.lobbyRules.allowOverheadHealthBars,
          },
        },
        this.videoOrientation,
      );
      backend.render(frameToRender);
      const p = this.pendingVisualNotify;
      if (p && this.loadedArenaKey === `${p.arenaId}|${p.venueId}`) {
        p.framesRemaining -= 1;
        if (p.framesRemaining <= 0) this.commitVisualReady(p.arenaId, p.venueId);
      }
    }

    if (nowMs - this.lastUiSyncMs >= 40) {
      this.lastUiSyncMs = nowMs;
      this.syncArenaHudAndScope(nowMs, frame, backend);
    }
  }

  private syncMcuInputCapturePolicy(): void {
    const st = useAppStore.getState();
    if (st.controlSource !== 'mcu') {
      this.clearLatestMcuHilPose();
    }
    if (!this.inputAdapter) return;
    const isMcuDriver =
      st.screen === 'arena' &&
      st.controlSource === 'mcu' &&
      st.selectedTeam !== 'spectator' &&
      st.selectedRobotId > 0;
    if (isMcuDriver) {
      this.mcuCaptureOverrideActive = true;
      this.inputAdapter.setDriverContext({ allowDirectDrive: true, isMcuMode: true });
    } else if (this.mcuCaptureOverrideActive) {
      this.mcuCaptureOverrideActive = false;
      this.inputAdapter.setDriverContext({
        allowDirectDrive: st.lobbyRules.allowDirectControl,
        isMcuMode: false,
      });
    }
  }

  private handleMcuHilPose(pose: McuHilPosePayload): void {
    if (!pose.running) {
      this.latestMcuHilPose = null;
      this.lastMcuCutActive = false;
      this.runtime.session.setExternalChassisEnergy?.(null);
      this.runtime.session.clearMcuCustomUiGraphics?.();
      return;
    }
    this.ignoreSeededLocalEnginePose = false;
    this.latestMcuHilPose = pose;

    this.applyHilPoseToFallbackWorld(pose);

    let refereeStateMutated = false;

    if (pose.energy && typeof this.runtime.session.setExternalChassisEnergy === 'function') {
      const capacityJ = Number.isFinite(pose.energy.capacityJ) && pose.energy.capacityJ > 0
        ? pose.energy.capacityJ
        : 2000;
      const capacitorJ = Number.isFinite(pose.energy.capacitorJ) ? Math.max(0, pose.energy.capacitorJ) : 0;
      const capRatio = capacityJ > 0 ? Math.max(0, Math.min(1, capacitorJ / capacityJ)) : 0;
      const cutSeconds = Number.isFinite(pose.energy.cutSeconds) ? Math.max(0, pose.energy.cutSeconds) : 0;
      this.runtime.session.setExternalChassisEnergy({
        robotId: pose.robotId,
        powerW: Number.isFinite(pose.energy.powerW) ? Math.max(0, pose.energy.powerW) : 0,
        bufferJ: Number.isFinite(pose.energy.bufferJ) ? Math.max(0, pose.energy.bufferJ) : 60,
        capacitorJ,
        capacityJ,
        capacitorRatio: capRatio,
        cutSeconds,
        capacitorEnabled: Boolean(pose.energy.capacitorEnabled),
        limitEnabled: Boolean(pose.energy.limitEnabled),
        limitW: Number.isFinite(pose.energy.limitW) ? Math.max(0, pose.energy.limitW) : 60,
      });
      const cutActive = cutSeconds > 0.05;
      if (cutActive && !this.lastMcuCutActive) {
        this.runtime.session.getRefereeEngine().applyChassisOverpower(pose.robotId);
        refereeStateMutated = true;
      }
      this.lastMcuCutActive = cutActive;
    }

    if (Array.isArray(pose.customUiGraphics) && typeof this.runtime.session.setMcuCustomUiGraphics === 'function') {
      this.runtime.session.setMcuCustomUiGraphics(pose.customUiGraphics);
    }

    if (Array.isArray(pose.shots) && pose.shots.length > 0) {
      for (const shot of pose.shots) {
        if (typeof this.runtime.session.applyMcuDischargedShot === 'function') {
          if (this.runtime.session.applyMcuDischargedShot(pose.robotId, shot.origin, shot.velocity)) {
            refereeStateMutated = true;
          }
        } else {
          const ballistics = this.runtime.session.getBallisticsEngine();
          const ammoType = pose.robotId % 100 === 1 ? '42mm' : '17mm';
          const vx = shot.velocity?.x ?? 0;
          const vy = shot.velocity?.y ?? 0;
          const vz = shot.velocity?.z ?? 0;
          const speed = Math.hypot(vx, vy, vz);
          if (!Number.isFinite(speed) || speed <= 0.1) continue;
          ballistics.spawnProjectile(
            pose.robotId,
            { x: shot.origin.x, y: shot.origin.y, z: shot.origin.z },
            { x: vx / speed, y: vy / speed, z: vz / speed },
            speed,
            ammoType,
          );
        }
      }
    }

    if (refereeStateMutated) {
      const latestSnap = this.runtime.session.getLatestMatchSnapshot();
      useAppStore.getState().setMatchSnapshot(latestSnap);
      this.runtime.engineBridge.syncRefereeSnapshot(latestSnap, true);
    }
  }

  private getActiveMcuHilPose(st: ReturnType<typeof useAppStore.getState>): McuHilPosePayload | null {
    if (st.controlSource !== 'mcu' || st.selectedTeam === 'spectator' || st.selectedRobotId <= 0) {
      return null;
    }
    const pose =
      this.latestMcuHilPose ??
      (this.ignoreSeededLocalEnginePose ? null : this.runtime.localEngine?.getLatestMcuHilPose?.());
    if (!pose || !pose.running) return null;
    if (pose.robotId > 0 && pose.robotId !== st.selectedRobotId) return null;
    if (pose.profileId && st.selectedProfileId && pose.profileId !== st.selectedProfileId) return null;
    if (pose.arenaId && st.arenaId && pose.arenaId !== st.arenaId) return null;
    return pose;
  }

  private applyHilPoseToFallbackWorld(pose: McuHilPosePayload): void {
    const fallback = this.runtime.session.getPhysicsBridge().getFallbackWorld();
    if (!fallback.hasRobot(pose.robotId)) return;
    // Apply gimbal angles first, then overwrite with authoritative HIL joints so MCU joint states are preserved 1:1.
    fallback.setGimbalAngles(pose.robotId, pose.gimbalYawRad, pose.gimbalPitchRad);
    fallback.setRobotPoseDirect(
      pose.robotId,
      pose.position,
      pose.orientation,
      pose.joints,
      pose.linearVelocity,
      pose.angularVelocity,
      { isGrounded: pose.isGrounded },
    );
  }

  private applyAuthoritativeHilPoseToFrame(
    frame: RenderFrameState,
    pose: McuHilPosePayload,
    cameraMode: CameraMode,
  ): RenderFrameState {
    const robots = frame.robots.map((r) =>
      r.robotId === pose.robotId
        ? {
            ...r,
            position: { ...pose.position },
            orientation: { ...pose.orientation },
            joints: { ...r.joints, ...pose.joints },
            gimbalYawRad: pose.gimbalYawRad,
            gimbalPitchRad: pose.gimbalPitchRad,
          }
        : r,
    );

    const posMap = new Map<number, Vec3Tuple>();
    for (const r of robots) {
      posMap.set(r.robotId, r.position);
    }
    this.runtime.session.getRefereeEngine().updateField(posMap);

    let mainCamera = frame.mainCamera;
    let industrialCamera = frame.industrialCamera;
    if (cameraMode === 1 || cameraMode === 2) {
      const physState: PhysicsRobotState =
        this.runtime.session.getPhysicsBridge().getRobotState(pose.robotId) ?? {
          robotId: pose.robotId,
          team: pose.robotId < 100 ? 'red' : 'blue',
          profileId: pose.profileId,
          position: { ...pose.position },
          orientation: { ...pose.orientation },
          linearVelocity: { ...pose.linearVelocity },
          angularVelocity: { ...pose.angularVelocity },
          gimbalWorldYawRad: pose.gimbalYawRad,
          gimbalPitchRad: pose.gimbalPitchRad,
          joints: { ...pose.joints },
          isGrounded: pose.isGrounded,
          isFolded: false,
          legHeightM: 0.14,
          chassisPowerWatts: 0,
          superCapEnergyRatio: 1,
          bufferEnergyJ: 60,
          chassisCutSeconds: 0,
        };
      const manifest = this.manifestRegistry.getSync(pose.profileId);
      const neutralCamInput: DirectControlInput = {
        moveForward: 0, moveRight: 0, gimbalYawDeltaRad: 0, gimbalPitchDeltaRad: 0,
        firePrimary: false, fireSecondary: false, spinTop: false, jump: false,
        crouchOrFold: false, boostCap: false, cameraMode, freeFlyUp: 0, freeFlyFast: false,
      };
      const camOut = this.runtime.session
        .getCameraStateMachine()
        .update(0, neutralCamInput, physState, manifest, { isSpectator: false });
      mainCamera = camOut.mainCamera;
      industrialCamera = camOut.industrialCamera ?? industrialCamera;
    }

    return {
      ...frame,
      robots,
      mainCamera,
      ...(industrialCamera ? { industrialCamera } : {}),
    };
  }

  private forwardMcuVt13Frame(
    nowMs: number,
    input: ReturnType<InputAdapter['poll']>,
    isDrivingCam: boolean,
  ): void {
    const st = useAppStore.getState();
    if (!this.runtime.localEngine.isConnected() || !st.lease.isSelfActiveController) return;
    const adapter = this.inputAdapter;
    const effRadPerPx = adapter ? Math.max(1e-6, adapter.getEffectiveMouseSensitivityRadPerPx()) : 0.00377;
    const sensitivitySlider = adapter ? adapter.getOfficialSensitivitySlider() : 36;
    const rawDxPx =
      typeof input.mouseDxPx === 'number' && Number.isFinite(input.mouseDxPx)
        ? input.mouseDxPx
        : input.gimbalYawDeltaRad / effRadPerPx;
    // Note: PointerCaptureController negates dyPx into gimbalPitchDeltaRad (mouse-up -> +pitch),
    // so fallback conversion back to screen dyPx (+down) negates gimbalPitchDeltaRad once.
    const rawDyPx =
      typeof input.mouseDyPx === 'number' && Number.isFinite(input.mouseDyPx)
        ? input.mouseDyPx
        : -input.gimbalPitchDeltaRad / effRadPerPx;
    const { mouseX, mouseY, mouseZ } = isDrivingCam
      ? computeVt13MouseCounts(rawDxPx, rawDyPx, input.wheelDelta ?? 0, sensitivitySlider)
      : { mouseX: 0, mouseY: 0, mouseZ: 0 };

    const buttons = adapter ? adapter.getMouseButtons() : { left: false, middle: false, right: false };
    const leftSuppressed = Boolean(adapter?.getPointerButtonState().isLeftSuppressedUntilRelease);
    const rightSuppressed = Boolean(adapter?.getPointerButtonState().isRightSuppressedUntilRelease);
    const effectiveLeft = isDrivingCam && buttons.left && !leftSuppressed;
    const effectiveRight = isDrivingCam && buttons.right && !rightSuppressed;
    const effectiveMiddle = isDrivingCam && buttons.middle;
    const keysMask = adapter ? adapter.getVt13KeyboardMask() : 0;

    const hasMotion = mouseX !== 0 || mouseY !== 0 || mouseZ !== 0;
    const vt = st.vt13State;
    const sig = `${vt.modeSwitch}|${vt.leftX}|${vt.leftY}|${vt.rightX}|${vt.rightY}|${vt.wheel}|${vt.pause ? 1 : 0}${vt.fn1 ? 1 : 0}${vt.fn2 ? 1 : 0}${vt.trigger ? 1 : 0}${vt.power ? 1 : 0}|${effectiveLeft ? 1 : 0}${effectiveRight ? 1 : 0}${effectiveMiddle ? 1 : 0}|${keysMask}`;

    if (!hasMotion && sig === this.lastVt13Signature && nowMs - this.lastVt13SendMs < 33) {
      return;
    }
    this.lastVt13Signature = sig;
    this.lastVt13SendMs = nowMs;
    this.runtime.engineBridge.sendVt13Input(vt, {
      mouseX,
      mouseY,
      mouseZ,
      mouseLeft: effectiveLeft,
      mouseRight: effectiveRight,
      mouseMiddle: effectiveMiddle,
      keysMask,
    });
  }

  private maybePushMid360Frame(
    nowMs: number,
    frame: RenderFrameState,
    activeHilPose: McuHilPosePayload | null,
  ): void {
    if (nowMs - this.lastMid360PushMs < MID360_SCAN_INTERVAL_MS) return;
    if (frame.robots.length === 0) return;

    const st = useAppStore.getState();
    const localRobot =
      frame.robots.find((r) => r.robotId === st.selectedRobotId) ??
      frame.robots.find((r) => r.isLocalPlayer) ??
      frame.robots[0];
    if (!localRobot) return;

    this.lastMid360PushMs = nowMs;
    const nowSec = nowMs / 1000;
    const dtSec = this.prevMid360TimeSec > 0 ? Math.max(0.01, nowSec - this.prevMid360TimeSec) : 0;
    this.prevMid360TimeSec = nowSec;

    const phys = this.runtime.session.getPhysicsBridge().getRobotState(localRobot.robotId);
    const linearVelocity = activeHilPose?.linearVelocity ?? phys?.linearVelocity ?? { x: 0, y: 0, z: 0 };
    const angularVelocity = activeHilPose?.angularVelocity ?? phys?.angularVelocity ?? { x: 0, y: 0, z: 0 };

    const batch = generateMid360ScanBatch({
      arenaId: frame.arenaId as ArenaId,
      robotId: localRobot.robotId,
      sensorOriginWorld: {
        x: localRobot.position.x,
        y: localRobot.position.y,
        z: localRobot.position.z + MID360_MOUNT_HEIGHT_M,
      },
      orientation: localRobot.orientation,
      linearVelocity,
      angularVelocity,
      prevLinearVelocity: this.prevMid360LinVel,
      dtSec,
      otherRobots: frame.robots,
      seq: ++this.mid360Seq,
      timestampNs: BigInt(Math.max(0, Math.round(nowMs * 1_000_000))),
      model: this.mid360Model,
    });
    this.prevMid360LinVel = { ...linearVelocity };
    this.runtime.engineBridge.sendMid360Frame(batch);
  }

  private syncArenaHudAndScope(nowMs: number, frame: RenderFrameState, backend: IRenderBackend): void {
    const st = useAppStore.getState();
    const snap = this.runtime.session.getLatestMatchSnapshot();
    const perf = this.runtime.session.getPerformanceStats();
    if (st.controlSource !== 'mcu') {
      this.clearLatestMcuHilPose();
    }
    const isMcuDriver =
      st.controlSource === 'mcu' &&
      st.selectedTeam !== 'spectator' &&
      st.selectedRobotId > 0;
    const activeHilPose = isMcuDriver ? this.getActiveMcuHilPose(st) : null;
    let effectivePerf: SimPerformanceStats;
    if (isMcuDriver) {
      if (activeHilPose) {
        const rtf = Number.isFinite(activeHilPose.localRobotTimeScale)
          ? Math.max(0, activeHilPose.localRobotTimeScale)
          : 0;
        const loadPct = Number.isFinite(activeHilPose.cpuLoadPct)
          ? activeHilPose.cpuLoadPct
          : -1;
        const systemCpuPct = (activeHilPose as { systemCpuPct?: number }).systemCpuPct;
        effectivePerf = {
          ...perf,
          localRobotTimeScale: rtf,
          physicsStepMs: Number.isFinite(activeHilPose.physicsStepMs)
            ? activeHilPose.physicsStepMs
            : perf.physicsStepMs,
          physicsHz: 1000,
          isLocalSlowdownActive: rtf > 0 && rtf < 0.95,
          engineBackend: 'local-dotnet-mujoco',
        };
        useAppStore.getState().setMcuRuntime({
          phase: 'running',
          rtf,
          loadPct,
          ...(typeof systemCpuPct === 'number' && Number.isFinite(systemCpuPct)
            ? { systemCpuPct }
            : {}),
          error: null,
        });
      } else {
        effectivePerf = {
          ...perf,
          localRobotTimeScale: 0,
          isLocalSlowdownActive: false,
        };
      }
    } else {
      effectivePerf = perf;
    }
    st.setMatchSnapshot(snap);
    st.setPerfStats(effectivePerf);
    st.setRenderStats(backend.getStats());

    const isSpectatorNow = st.selectedTeam === 'spectator' || st.selectedRobotId <= 0;
    if (isSpectatorNow) {
      const sessionCamMode = this.runtime.session.getCameraStateMachine().currentMode as CameraMode;
      const sessionObsId = this.runtime.session.getObservedRobotId();
      if (st.cameraMode !== sessionCamMode) {
        st.setCameraMode(sessionCamMode);
        this.inputAdapter?.setCameraMode?.(sessionCamMode);
      }
      this.inputAdapter?.setDriverContext?.({
        hasSpectatorFollowTarget:
          sessionObsId > 0 && (sessionCamMode === 1 || sessionCamMode === 2),
      });
    }

    const poses: ViewportMinimapRobotPose[] = frame.robots.map((r) => ({
      robotId: r.robotId, team: r.team, x: r.position.x, y: r.position.y,
      yawRad: yawFromQuatZUp(r.orientation), gimbalYawRad: r.gimbalYawRad, isAlive: r.isAlive, isLocalPlayer: r.isLocalPlayer,
    }));
    const selfPose = !isSpectatorNow ? poses.find((p) => p.robotId === st.selectedRobotId) : undefined;
    this.callbacks.onHudFrameSync?.({
      minimapRobots: poses,
      observerPose: selfPose ? { x: selfPose.x, y: selfPose.y, yawRad: selfPose.gimbalYawRad ?? selfPose.yawRad } : undefined,
    });

    const selfMatch = !isSpectatorNow
      ? snap.robots.find((r) => r.robotId === st.selectedRobotId)
      : undefined;
    if (selfMatch && st.openOverlays.oscilloscope) {
      const sampleT = snap.elapsedSeconds || nowMs / 1000;
      const prevSample = st.oscilloscopeSamples[st.oscilloscopeSamples.length - 1];
      const prevVals = prevSample?.values;
      const selfFrame = frame.robots.find((r) => r.robotId === selfMatch.robotId);
      const physics = this.runtime.session.getPhysicsBridge?.();
      const selfPhys = physics?.getRobotState?.(selfMatch.robotId) ?? null;
      const localEnergy =
        physics?.getLocalEnergyTelemetry?.(selfMatch.robotId) ??
        (snap.localChassisEnergy?.robotId === selfMatch.robotId ? snap.localChassisEnergy : null);

      const pos = activeHilPose?.position ?? selfPhys?.position ?? selfFrame?.position;
      const linVel = activeHilPose?.linearVelocity ?? selfPhys?.linearVelocity;
      const angVel = activeHilPose?.angularVelocity ?? selfPhys?.angularVelocity;
      const chassisSpeedMps = linVel ? Math.hypot(linVel.x, linVel.y) : 0;
      const baseYawRad = activeHilPose?.orientation
        ? yawFromQuatZUp(activeHilPose.orientation)
        : (selfPose?.yawRad ?? 0);
      const gimbalYawRad =
        activeHilPose?.gimbalYawRad ??
        selfPose?.gimbalYawRad ??
        selfPhys?.gimbalWorldYawRad ??
        baseYawRad;
      const gimbalPitchRad =
        activeHilPose?.gimbalPitchRad ??
        selfFrame?.gimbalPitchRad ??
        selfPhys?.gimbalPitchRad ??
        0;
      // Exact native RefereeLink.Downlink.cs 0x0203 / 0x020B coordinate & heading mapping:
      // glTF XZ = (posMj.x, -posMj.y); refX = width/2 - posMj.x; refY = depth/2 - posMj.y;
      // angle = (270 - gimbalYawDeg) mod 360.
      const refArenaWidth =
        snap.arenaId === 'rmuc2027_7v7'
          ? 28
          : snap.arenaId === 'rmul2027_3v3'
            ? 12
            : snap.arenaId === 'rmul2027_1v1'
              ? 5
              : 32;
      const refArenaDepth =
        snap.arenaId === 'rmuc2027_7v7'
          ? 15
          : snap.arenaId === 'rmul2027_3v3'
            ? 8
            : snap.arenaId === 'rmul2027_1v1'
              ? 5
              : 32;
      const toRefPos = (p: Vec3Tuple | undefined) =>
        p ? { x: refArenaWidth * 0.5 - p.x, y: refArenaDepth * 0.5 - p.y } : { x: 0, y: 0 };
      const selfRefPos = toRefPos(pos);
      const headingDeg = ((((270 - (gimbalYawRad * 180) / Math.PI) % 360) + 360) % 360);

      const hilEnergy = activeHilPose?.energy ?? null;
      const hilBattery = activeHilPose?.battery ?? null;
      const hilCap = activeHilPose?.capacitor ?? null;
      const chassisPowerW = hilEnergy?.powerW ?? localEnergy?.powerW ?? selfMatch.chassisPowerWatts;
      const capCapacityJ = hilCap?.capacityJ ?? hilEnergy?.capacityJ ?? localEnergy?.capacityJ ?? 2000;
      const capEnergyJ =
        hilCap?.energyJ ??
        hilEnergy?.capacitorJ ??
        localEnergy?.capacitorJ ??
        Math.max(0, Math.min(1, selfMatch.superCapEnergyRatio)) * capCapacityJ;
      const capRatio = capCapacityJ > 0 ? Math.max(0, Math.min(1, capEnergyJ / capCapacityJ)) : 0;
      const bufferEnergyJ = hilEnergy?.bufferJ ?? localEnergy?.bufferJ ?? capRatio * 60;
      const capTerminalV = hilCap?.terminalV ?? 23.85 * Math.sqrt(capRatio);
      const capVirtualBufferJ = hilCap?.virtualBufferJ ?? bufferEnergyJ;
      const capTargetPowerW = hilCap?.targetPowerW ?? hilEnergy?.limitW ?? localEnergy?.limitW ?? selfMatch.chassisPowerLimitWatts;
      const busVoltageV = hilBattery?.voltageV ?? 24.0 - Math.min(2.4, chassisPowerW * 0.0085);
      const busCurrentA = hilBattery?.currentA ?? (busVoltageV > 0.1 ? chassisPowerW / busVoltageV : 0);
      const busPowerW = hilBattery?.powerW ?? chassisPowerW;
      const busDropV = hilBattery?.dropV ?? Math.max(0, 24.0 - busVoltageV);

      const radSToRpm = 60 / (Math.PI * 2);
      const hilMotors = activeHilPose?.motors ?? null;
      const findHilMotor = (re: RegExp) => hilMotors?.find((m) => re.test(m.name));
      const mLeft = findHilMotor(/left.*wheel|wheel.*left|wheel_l|fl_wheel|m3508_1/i);
      const mRight = findHilMotor(/right.*wheel|wheel.*right|wheel_r|fr_wheel|m3508_2/i);
      const mFeeder = findHilMotor(/feed|loader|dial|trigger|m2006/i);
      const mFriction = findHilMotor(/fric|flywheel|shoot/i);

      const forwardMps = linVel ? linVel.x * Math.cos(baseYawRad) + linVel.y * Math.sin(baseYawRad) : 0;
      const yawRateRadS = angVel?.z ?? 0;
      const wheelRadiusM = Math.max(
        0.03,
        this.manifestRegistry.getSync(selfMatch.profileId)?.standingPose.wheelRadiusM ?? 0.08,
      );
      const wLeftRadS = (forwardMps - yawRateRadS * 0.22) / wheelRadiusM;
      const wRightRadS = (forwardMps + yawRateRadS * 0.22) / wheelRadiusM;
      const wheelLeftRpm = mLeft ? mLeft.speedRadS * radSToRpm : wLeftRadS * radSToRpm;
      const wheelRightRpm = mRight ? mRight.speedRadS * radSToRpm : wRightRadS * radSToRpm;
      const wheelLeftTorqueNm = mLeft
        ? mLeft.torqueNm
        : Math.abs(wLeftRadS) > 0.25
          ? Math.max(-12, Math.min(12, (chassisPowerW * 0.5) / wLeftRadS))
          : 0;
      const wheelRightTorqueNm = mRight
        ? mRight.torqueNm
        : Math.abs(wRightRadS) > 0.25
          ? Math.max(-12, Math.min(12, (chassisPowerW * 0.5) / wRightRadS))
          : 0;

      const isHeavy = selfMatch.robotId % 100 === 1;
      const prevAmmo = isHeavy
        ? prevVals?.projectile_allowance_42mm
        : prevVals?.projectile_allowance_17mm;
      const dtSec = prevSample ? Math.max(0.02, sampleT - prevSample.timestampS) : 0.05;
      const shotsInStep =
        (activeHilPose?.shots?.length ?? 0) > 0
          ? activeHilPose!.shots!.length
          : prevAmmo !== undefined && selfMatch.ammoRemaining < prevAmmo
            ? prevAmmo - selfMatch.ammoRemaining
            : 0;
      const launchingFreqHz =
        typeof activeHilPose?.launcherRateHz === 'number' && Number.isFinite(activeHilPose.launcherRateHz) && activeHilPose.launcherRateHz > 0
          ? Math.round(activeHilPose.launcherRateHz)
          : shotsInStep > 0
            ? Math.min(30, Math.round(shotsInStep / dtSec))
            : 0;
      const resolvedInitialSpeed =
        typeof activeHilPose?.lastShotSpeedMps === 'number' && Number.isFinite(activeHilPose.lastShotSpeedMps) && activeHilPose.lastShotSpeedMps > 0
          ? activeHilPose.lastShotSpeedMps
          : typeof selfMatch.lastShotSpeedMps === 'number' && Number.isFinite(selfMatch.lastShotSpeedMps)
            ? selfMatch.lastShotSpeedMps
            : snap.muzzleSpeedMps;
      const feederRpm = mFeeder ? mFeeder.speedRadS * radSToRpm : launchingFreqHz * 7.5;
      const shooterRailOn =
        selfMatch.shooterPowerOn ??
        (snap.stage !== 5 &&
          selfMatch.isOnline &&
          selfMatch.isAlive &&
          !selfMatch.isRedCardEjected &&
          !selfMatch.isHeatLocked &&
          selfMatch.fireLockRemainingSeconds <= 0 &&
          selfMatch.weaknessRemainingSeconds <= 0);
      const frictionWheelRpm = mFriction
        ? mFriction.speedRadS * radSToRpm
        : shooterRailOn
          ? Math.round((snap.muzzleSpeedMps / (Math.PI * 2 * 0.03)) * 60)
          : 0;

      const armorHits = this.runtime.session.getLastArmorHits?.() ?? [];
      let latestSelfHit = undefined;
      for (let i = armorHits.length - 1; i >= 0; i -= 1) {
        const hit = armorHits[i];
        if (hit.targetId === selfMatch.robotId && hit.surfaceKind === 'robot-armor') {
          latestSelfHit = hit;
          break;
        }
      }
      const prevHp = prevVals?.current_HP ?? prevVals?.['referee.hp'];
      let armorId = prevVals?.armor_id ?? 0;
      let hpDeductReason = prevVals?.HP_deduction_reason ?? 0;
      let hitSeq = prevVals?.hit_sequence ?? 0;
      let hitPosX = prevVals?.hit_position_x ?? 0;
      let hitPosY = prevVals?.hit_position_y ?? 0;
      if (latestSelfHit) {
        armorId = latestSelfHit.armorId;
        hpDeductReason = 0;
        hitSeq += 1;
        hitPosX = Math.round(latestSelfHit.hitPosXMm);
        hitPosY = Math.round(latestSelfHit.hitPosYMm);
      } else if (prevHp !== undefined && selfMatch.hp < prevHp) {
        hpDeductReason = selfMatch.isHeatLocked ? 2 : selfMatch.chassisCutSeconds > 0 ? 4 : 0;
        hitSeq += 1;
      }

      const teamStats = this.runtime.session.getRefereeEngine?.()?.getTeamInternalStats?.(selfMatch.team);
      const propSnap = this.runtime.session.getArenaPropUiSnapshot?.();
      const dartRemainingTime =
        typeof teamStats?.dartWindowSeconds === 'number' && Number.isFinite(teamStats.dartWindowSeconds)
          ? Math.max(0, Math.round(teamStats.dartWindowSeconds))
          : 0;
      const teamStation = propSnap?.station[selfMatch.team === 'blue' ? 1 : 0];
      const stationDoor = teamStation?.door ?? 0;
      const stationMoving = Boolean(teamStation?.moving);
      const dartInfoBits = (stationMoving ? 2 : stationDoor >= 0.95 ? 0 : 1) << 9;

      const allyPosBySlot = (slot: number) =>
        frame.robots.find((r) => r.team === selfMatch.team && r.robotId % 100 === slot)?.position;
      const ally1Pos = allyPosBySlot(1);
      const ally3Pos = allyPosBySlot(3);
      const ally4Pos = allyPosBySlot(4);

      const ally1Ref = toRefPos(ally1Pos);
      const ally3Ref = toRefPos(ally3Pos);
      const ally4Ref = toRefPos(ally4Pos);

      st.pushOscilloscopeSample({
        timestampS: sampleT,
        values: {
          'power.chassis_w': chassisPowerW,
          'power.supercap_pct': capRatio * 100,
          'referee.heat': selfMatch.currentHeat,
          'referee.hp': selfMatch.hp,
          'motor.gimbal_yaw': gimbalYawRad * (180 / Math.PI),
          'sim.local_scale': effectivePerf.localRobotTimeScale * 100,
          'robot_pos.x': selfRefPos.x,
          'robot_pos.y': selfRefPos.y,
          'chassis.speed_mps': chassisSpeedMps,
          stage_remain_time: snap.phaseRemainingSeconds,
          current_HP: selfMatch.hp,
          chassis_power: chassisPowerW,
          buffer_energy: bufferEnergyJ,
          chassis_voltage: Math.round(busVoltageV * 1000),
          chassis_current: Math.round(busCurrentA * 1000),
          shooter_17mm_barrel_heat: isHeavy ? 0 : selfMatch.currentHeat,
          shooter_42mm_barrel_heat: isHeavy ? selfMatch.currentHeat : 0,
          projectile_allowance_17mm: isHeavy ? 0 : selfMatch.ammoRemaining,
          projectile_allowance_42mm: isHeavy ? selfMatch.ammoRemaining : 0,
          x: selfRefPos.x,
          y: selfRefPos.y,
          angle: headingDeg,
          armor_id: armorId,
          HP_deduction_reason: hpDeductReason,
          hit_sequence: hitSeq,
          hit_position_x: hitPosX,
          hit_position_y: hitPosY,
          dart_remaining_time: dartRemainingTime,
          dart_info: dartInfoBits,
          launching_frequency: launchingFreqHz,
          initial_speed: resolvedInitialSpeed,
          heavyengineer_x: ally1Ref.x,
          heavyengineer_y: ally1Ref.y,
          standard_3_x: ally3Ref.x,
          standard_3_y: ally3Ref.y,
          standard_4_x: ally4Ref.x,
          standard_4_y: ally4Ref.y,
          chassis_speed_mps: chassisSpeedMps,
          wheel_left_rpm: wheelLeftRpm,
          wheel_right_rpm: wheelRightRpm,
          wheel_left_torque_nm: wheelLeftTorqueNm,
          wheel_right_torque_nm: wheelRightTorqueNm,
          gimbal_yaw_rad: gimbalYawRad,
          gimbal_pitch_rad: gimbalPitchRad,
          feeder_rpm: feederRpm,
          friction_wheel_rpm: frictionWheelRpm,
          battery_bus_voltage_v: busVoltageV,
          battery_bus_current_a: busCurrentA,
          battery_bus_power_w: busPowerW,
          battery_voltage_drop_v: busDropV,
          cap_energy_pct: capRatio * 100,
          cap_energy_j: capEnergyJ,
          cap_terminal_v: capTerminalV,
          cap_virtual_buffer_j: capVirtualBufferJ,
          cap_target_power_w: capTargetPowerW,
          ...(activeHilPose
            ? {
                SyncTimeStamp: Math.round(activeHilPose.simTimeSec * 1000),
                'mcu.can_tx_hz': activeHilPose.boards?.[0]?.canTxRateHz ?? 0,
                'mcu.can_rx_hz': activeHilPose.boards?.[0]?.canRxRateHz ?? 0,
                'mcu.cpu_load_pct': activeHilPose.cpuLoadPct,
              }
            : {}),
        },
      });
    }
  }

  private commitVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    this.pendingVisualNotify = null;
    this.callbacks.onVisualReadyKeyChange?.(`${arenaId}|${venueId}`);
    this.runtime.notifyArenaVisualReady(arenaId, venueId);
    this.scheduleBackgroundRobotModelPrewarm();
  }

  private scheduleBackgroundRobotModelPrewarm(): void {
    if (this.robotPrewarmScheduled || this.disposed || !this.backend || !this.backendReady) return;
    this.robotPrewarmScheduled = true;
    const token = this.mountToken;
    const backend = this.backend;
    this.robotPrewarmTimer = setTimeout(() => {
      this.robotPrewarmTimer = null;
      void this.runBackgroundRobotModelPrewarm(backend, token);
    }, 300);
  }

  private async runBackgroundRobotModelPrewarm(backend: IRenderBackend, token: number): Promise<void> {
    if (this.disposed || token !== this.mountToken || this.backend !== backend) return;
    const profileIds = useAppStore
      .getState()
      .robotCatalog.filter((entry) => !entry.isCustomImported && Boolean(entry.profileId))
      .map((entry) => entry.profileId);

    for (let i = 0; i < profileIds.length; i += 1) {
      if (this.disposed || token !== this.mountToken || this.backend !== backend) return;
      try {
        await backend.ensureRobotModel(profileIds[i]);
      } catch (err) {
        offlineLogger.warn(
          'RENDER',
          `Background prewarm ensureRobotModel(${profileIds[i]}) failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (i + 1 < profileIds.length) {
        await waitOneAnimationFrame();
      }
    }
  }

  private resolveRollbackBackendId(failedId: RenderBackendId): RenderBackendId | null {
    const previousWorking = this.lastWorkingBackendId ?? lastConfirmedWorkingBackendId;
    if (
      previousWorking &&
      previousWorking !== failedId &&
      !failedBackendsSinceSuccess.has(previousWorking)
    ) {
      return previousWorking;
    }
    if (failedId !== 'three-webgl2' && !failedBackendsSinceSuccess.has('three-webgl2')) {
      return 'three-webgl2';
    }
    return null;
  }

  private async bootBackend(canvas: HTMLCanvasElement, backendId: RenderBackendId, token: number): Promise<void> {
    let backend: IRenderBackend | null = null;
    const stale = () => {
      if (!this.disposed && token === this.mountToken && this.backend === backend) return false;
      try {
        backend?.dispose();
      } catch {
        // ignore repeated/partial teardown errors
      }
      if (backend && this.backend === backend) {
        this.backend = null;
      }
      return true;
    };

    try {
      // Overlap dynamic render backend chunk loading & GPU device init with boot asset verification
      const bootAssetsPromise = this.runtime.waitForBootAssetsReady();
      const maybeBackend = this.backendFactory(backendId, {
        assetBaseUrl: './assets',
        assetUrlResolver: (rel) => this.runtime.resolveAssetUrl(rel),
      });
      const resolvedBackend =
        maybeBackend && typeof (maybeBackend as PromiseLike<IRenderBackend>).then === 'function'
          ? await maybeBackend
          : (maybeBackend as IRenderBackend);
      backend = resolvedBackend;
      if (this.disposed || token !== this.mountToken) {
        try {
          backend.dispose();
        } catch {
          // ignore repeated/partial teardown errors
        }
        return;
      }
      this.backend = backend;

      const initPromise = backend.init(canvas, useAppStore.getState().renderQuality).then(() => {
        if (stale() || !backend) return;

        // Re-apply active industrial camera config right after backend init succeeds so
        // WebGPU <-> WebGL2 switches never drop an active camera stream.
        this.configureIndustrialCamera(this.resolveCurrentIndustrialCameraConfig());

        const rect = canvas.getBoundingClientRect();
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        backend.resize(Math.max(1, rect.width), Math.max(1, rect.height), dpr);

        const initStats = backend.getStats();
        this.runtime.reportRestoreProgress({
          percent: 30,
          phaseLabel: `GPU 渲染后端就绪 · ${initStats.backendBadge}`,
          currentFile: initStats.gpuName,
        });
      });

      await Promise.all([initPromise, bootAssetsPromise]);
      if (stale()) return;

      const stInit = useAppStore.getState();
      const { arenaId: initArena, venueId: initVenue } = stInit;
      const arenaLabel = getArenaDisplayLabel(initArena);
      const initEpoch = ++this.arenaLoadEpoch;

      const shouldPreloadRobot =
        stInit.screen === 'arena' ||
        (stInit.bootDecision?.mode === 'instant-restore' && stInit.bootDecision.targetState.screen === 'arena');

      this.runtime.reportRestoreProgress({
        percent: 45,
        phaseLabel: shouldPreloadRobot
          ? `并行解码赛场与战车 3D 资产 · ${arenaLabel}`
          : `解码赛场 3D 资产 · ${arenaLabel}`,
        currentFile: `arenas/${initArena}/field.glb`,
      });

      if (shouldPreloadRobot) {
        // Arena (`ArenaRoot`/`VenueRoot`/`PropsRoot`) and Robot (`RobotsRoot`) load independent GLBs safely in parallel
        await Promise.all([
          backend.loadArena(initArena, initVenue),
          backend.ensureRobotModel(stInit.selectedProfileId).then(() => {
            if (!this.disposed && token === this.mountToken) {
              this.runtime.reportRestoreProgress({
                percent: 60,
                phaseLabel: `战车 3D 模型已就绪 · ${stInit.selectedProfileId}`,
                currentFile: `robots/${stInit.selectedProfileId}/model/robot.glb`,
              });
            }
          }),
        ]);
      } else {
        await backend.loadArena(initArena, initVenue);
      }
      if (stale()) return;

      this.runtime.reportRestoreProgress({
        percent: 70,
        phaseLabel: `预热 GPU 着色器管线 · ${arenaLabel}`,
        currentFile: `arenas/${initArena}/field.glb`,
      });
      const backendExt = backend as RenderBackendExtended;
      if (typeof backendExt.prewarmSceneAsync === 'function') {
        const initialFrame = shouldPreloadRobot
          ? this.runtime.session?.getLatestRenderFrame?.()
          : undefined;
        await backendExt.prewarmSceneAsync({
          cameraPose: initialFrame?.mainCamera ?? computeMenuOrbitPose(initArena, 0),
          ...(initialFrame?.robots && initialFrame.robots.length > 0
            ? { robots: initialFrame.robots }
            : {}),
          onStage: (fraction01, stageLabel, currentFile) => {
            if (this.disposed || token !== this.mountToken) return;
            const percent = Math.round(75 + Math.max(0, Math.min(1, fraction01)) * 20);
            this.runtime.reportRestoreProgress({
              percent,
              phaseLabel: `${stageLabel} · ${arenaLabel}`,
              ...(currentFile ? { currentFile } : {}),
            });
          },
        });
        if (stale()) return;
      }

      // Promote confirmed working backend ONLY after init, loadArena, and prewarmSceneAsync succeed.
      this.lastWorkingBackendId = backend.id;
      lastConfirmedWorkingBackendId = backend.id;
      failedBackendsSinceSuccess.clear();

      // If F5 refreshed directly into `'arena'`, wait for `WebLocalSession.startArena()`
      // (which runs in parallel with 3D GLB decode & shader prewarm) so Frame 1 renders
      // with the real spawned robot & saved camera pose — zero post-fade camera/robot jump.
      if (
        useAppStore.getState().screen === 'arena' &&
        this.runtime.isArenaRestoreSessionPending?.()
      ) {
        this.runtime.reportRestoreProgress({
          percent: 96,
          phaseLabel: `同步仿真物理与战车出生点 · ${arenaLabel}`,
          currentFile: `arenas/${initArena}/physics/arena.xml`,
        });
        await this.runtime.waitForArenaSessionReady?.();
        if (stale()) return;
      }

      if (initEpoch === this.arenaLoadEpoch) {
        this.loadedArenaKey = `${initArena}|${initVenue}`;
        this.renderedArena = { arenaId: initArena, venueId: initVenue };
        this.pendingVisualNotify = {
          arenaId: initArena,
          venueId: initVenue,
          framesRemaining: 1,
        };
      }
      this.backendReady = true;

      const queued = this.queuedArenaCommit;
      this.queuedArenaCommit = null;
      const stAfter = useAppStore.getState();
      if (queued && (queued.arenaId !== initArena || queued.venueId !== initVenue) && queued.arenaId === stAfter.arenaId && queued.venueId === stAfter.venueId) {
        void this.loadAndCommitArena(queued.arenaId, queued.venueId);
      } else if (stAfter.arenaId !== initArena || stAfter.venueId !== initVenue) {
        void this.loadAndCommitArena(stAfter.arenaId, stAfter.venueId);
      }

      const stats = backend.getStats();
      useAppStore.getState().setRenderStats(stats);
      offlineLogger.updateEnvironment({ renderBackend: stats.backendBadge, gpuName: stats.gpuName });
      offlineLogger.info('RENDER', `Initialized Layer 0 ${stats.backendBadge} (${stats.gpuName})`);

      const camSrc = backend.getIndustrialCameraSource();
      if (camSrc) {
        this.unsubIndustrial?.();
        this.unsubIndustrial = null;
        this.configureIndustrialCamera(this.resolveCurrentIndustrialCameraConfig());
        this.unsubIndustrial = camSrc.subscribe((pkt) => {
          if (!this.runtime.localEngine.isConnected()) return;
          const packed = packSmicFrameInto(pkt, this.smicPackBuffer);
          this.smicPackBuffer = packed.buffer;
          this.runtime.localEngine.sendSmicFrame(packed.packet);
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      offlineLogger.error('RENDER', `Backend init error (${backendId}): ${errMsg}`);
      try {
        backend?.dispose();
      } catch {
        // ignore partial dispose errors
      }
      if (backend && this.backend === backend) this.backend = null;
      this.backendReady = false;

      if (!this.disposed && token === this.mountToken) {
        failedBackendsSinceSuccess.add(backendId);
        const rollbackTarget = this.resolveRollbackBackendId(backendId);
        const st = useAppStore.getState();
        const localizedErr = localizeRuntimeError(err, '请检查显卡驱动或刷新页面');
        if (rollbackTarget) {
          const targetLabel = RENDER_BACKEND_LABELS[rollbackTarget] ?? rollbackTarget;
          st.pushToast(
            'error',
            `渲染切换失败，已回退至 ${targetLabel}（${localizedErr}）`,
            4800,
            'render:backend-error',
          );
          st.setActiveRenderBackendId(rollbackTarget);
        } else {
          st.pushToast('error', `渲染初始化失败：${localizedErr}`, 4800, 'render:backend-error');
          st.setRenderStats({
            ...st.renderStats,
            fps: 0,
            frameTimeMs: 0,
            gpuUtilizationPct: null,
            renderWorkMs: null,
          });
          this.commitVisualReady(st.arenaId, st.venueId);
        }
      }
      return;
    }

    if (stale()) return;
    this.lastTickMs = this.nowFn(); this.fpsPacer.reset(); this.lastUiSyncMs = 0; this.inputSeq = 0;
    const loop = (nowMs: number) => {
      this.rafId = 0;
      if (this.disposed || token !== this.mountToken || this.backend !== backend) return;
      if (useAppStore.getState().desktopHandoffState.status === 'parked-in-desktop') return;
      this.stepFrameTick(nowMs);
      if (
        !this.disposed &&
        token === this.mountToken &&
        this.backend === backend &&
        useAppStore.getState().desktopHandoffState.status !== 'parked-in-desktop' &&
        typeof requestAnimationFrame === 'function'
      ) {
        this.rafId = requestAnimationFrame(loop);
      }
    };
    this.renderLoopFn = loop;
    if (
      useAppStore.getState().desktopHandoffState.status !== 'parked-in-desktop' &&
      typeof requestAnimationFrame === 'function'
    ) {
      this.rafId = requestAnimationFrame(loop);
    }
  }

  private async loadAndCommitArena(nextArenaId: ArenaId, nextVenueId: VenueId): Promise<void> {
    const backend = this.backend;
    if (this.disposed) return;
    if (!backend || !this.backendReady) {
      this.queuedArenaCommit = { arenaId: nextArenaId, venueId: nextVenueId };
      return;
    }
    const targetKey = `${nextArenaId}|${nextVenueId}`;
    if (this.loadedArenaKey === targetKey && this.renderedArena.arenaId === nextArenaId && this.renderedArena.venueId === nextVenueId) {
      this.commitVisualReady(nextArenaId, nextVenueId);
      return;
    }
    const isVenueOnlyToggle = this.renderedArena.arenaId === nextArenaId && this.renderedArena.venueId !== nextVenueId;
    const epoch = ++this.arenaLoadEpoch;
    this.arenaSwitchInFlight = !isVenueOnlyToggle;
    try {
      if (!isVenueOnlyToggle) {
        this.runtime.reportArenaSwitchProgress?.(targetKey, {
          percent: 55,
          phaseLabel: '正在装配 3D 赛场与材质…',
          currentFile: nextArenaId === 'lab_flat' ? '' : `arenas/${nextArenaId}/field.glb`,
        });
      }

      await backend.loadArena(nextArenaId, nextVenueId);
      if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;

      const backendExt = backend as RenderBackendExtended;
      if (!isVenueOnlyToggle && typeof backendExt.prewarmSceneAsync === 'function') {
        this.runtime.reportArenaSwitchProgress?.(targetKey, {
          percent: 80,
          phaseLabel: '正在预热渲染管线…',
          currentFile: nextArenaId === 'lab_flat' ? '' : `arenas/${nextArenaId}/field.glb`,
        });
        const st = useAppStore.getState();
        const sessionFrame =
          st.screen === 'arena' ? this.runtime.session?.getLatestRenderFrame?.() : undefined;
        await backendExt.prewarmSceneAsync({
          cameraPose:
            sessionFrame && sessionFrame.arenaId === nextArenaId
              ? sessionFrame.mainCamera
              : computeMenuOrbitPose(nextArenaId, 0),
          onStage: (fraction01, stageLabel, currentFile) => {
            if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
            const percent = Math.round(80 + Math.max(0, Math.min(1, fraction01)) * 16);
            this.runtime.reportArenaSwitchProgress?.(targetKey, {
              percent,
              phaseLabel: fraction01 >= 1 ? '正在预热渲染管线…' : `正在预热渲染管线 · ${stageLabel}`,
              ...(currentFile ? { currentFile } : {}),
            });
          },
        });
        if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      }

      if (!isVenueOnlyToggle && this.runtime.isArenaSwitchSessionPending?.()) {
        await this.runtime.waitForArenaSwitchSessionReady?.();
        if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      }

      this.loadedArenaKey = targetKey;
      this.renderedArena = { arenaId: nextArenaId, venueId: nextVenueId };
      this.pendingVisualNotify = {
        arenaId: nextArenaId,
        venueId: nextVenueId,
        framesRemaining: 1,
      };
    } catch (err) {
      offlineLogger.warn('RENDER', `Arena switch mount error (${nextArenaId}): ${err instanceof Error ? err.message : String(err)}`);
      if (epoch === this.arenaLoadEpoch) this.commitVisualReady(nextArenaId, nextVenueId);
    } finally {
      if (epoch === this.arenaLoadEpoch) {
        this.arenaSwitchInFlight = false;
      }
    }
  }
}
