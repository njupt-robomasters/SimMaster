import {
  MatchStage,
  type ArenaId, type CameraMode, type ControlSource, type HostMigrationSnapshot, type IRenderBackend, type MatchRobotSnapshot,
  type RenderBackendId, type RenderCameraPose, type RenderFrameState, type RenderQualityConfig, type RoomDirectoryEntry, type RoomMemberView, type TeamSide, type VenueId,
} from '@/contracts';
import { audioManager } from '@/audio';
import type { InputAdapter, RobotInputCapabilities } from '@/input';
import { offlineLogger } from '@/logging';
import { createRenderBackend, packSmicFrame } from '@/render';
import { computeMenuOrbitPose, type AutoAimMode, type ChassisPriority, type WeaponPriority } from '@/sim';
import { useAppStore, type RobotCatalogEntry } from '@/store';
import { getArenaDisplayLabel } from './runtime/bundleCatalogResolver';
import { simMasterRuntime, type SimMasterRuntime } from './SimMasterRuntime';

interface RenderBackendExtended extends IRenderBackend {
  captureFreezeFrameDataUrl?: (mimeType?: 'image/jpeg' | 'image/png', quality?: number) => string | null;
  drawLastFrameToCanvas?: (target: HTMLCanvasElement) => boolean;
  prewarmSceneAsync?: (options?: {
    cameraPose?: RenderFrameState['mainCamera'];
    onStage?: (fraction01: number, stageLabel: string, currentFile?: string) => void;
  }) => Promise<void>;
}

// Persisted across React controller recreations when `activeRenderBackendId` changes so failed
// mid-session backend switches always roll back cleanly to the last known working backend.
let lastConfirmedWorkingBackendId: RenderBackendId | null = null;
const failedBackendsSinceSuccess = new Set<RenderBackendId>();
let hasEverCommittedVisualReady = false;

export const CAMERA_MODE_NAMES: Record<CameraMode, string> = {
  1: '1 第一人称 (FPV)', 2: '2 第三人称 (TPV)', 3: '3 导播视角', 4: '4 俯视视角', 5: '5 自由飞行',
};

const PENALTY_ROLE_LABELS: Record<number, string> = {
  1: '重装', 2: '工程', 3: '步兵', 4: '步兵', 5: '步兵', 6: '空中', 7: '哨兵',
};

export type ExtendedPenaltyRobotSnapshot = MatchRobotSnapshot & { screenBlockSeconds?: number; isEjected?: boolean };

export interface ViewportPenaltyScreenState {
  kind: 'yellow' | 'red';
  offenderLabel: string;
  robotName: string;
  penaltyPercent: number;
  remainingSeconds: number;
  yellowCards?: number;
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

export interface ArenaViewportControllerDeps {
  runtime?: SimMasterRuntime;
  backendFactory?: typeof createRenderBackend;
  now?: () => number;
}

export function resolveRobotInputCapabilities(catalog: readonly RobotCatalogEntry[], profileId: string): RobotInputCapabilities {
  const entry = catalog.find((r) => r.profileId === profileId);
  return { canJump: Boolean(entry?.canJump), hasFold: Boolean(entry?.hasFold), hasLegs: Boolean(entry?.hasLegs) };
}

export function derivePenaltyScreenState(robot: ExtendedPenaltyRobotSnapshot | undefined): ViewportPenaltyScreenState | null {
  if (!robot) return null;
  const slot = robot.robotId % 100;
  const offenderLabel = `${robot.robotId < 100 ? 'R' : 'B'}${slot}`;
  const robotName = `${robot.robotId < 100 ? '红' : '蓝'} ${slot} ${PENALTY_ROLE_LABELS[slot] ?? `单位${slot}`}`;
  if (robot.isRedCardEjected || robot.isEjected) {
    return { kind: 'red', offenderLabel, robotName, penaltyPercent: 100, remainingSeconds: 0, yellowCards: robot.yellowCards };
  }
  const blockSec = typeof robot.screenBlockSeconds === 'number' && Number.isFinite(robot.screenBlockSeconds) ? robot.screenBlockSeconds : 0;
  return blockSec > 0
    ? { kind: 'yellow', offenderLabel, robotName, penaltyPercent: 15, remainingSeconds: blockSec, yellowCards: robot.yellowCards }
    : null;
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
  if (params.hostMigration?.actingHostPublicId) return params.hostMigration.actingHostPublicId === selfId;
  const selfMember = params.roomMembers.find((m) => m.publicPlayerId === selfId);
  return Boolean(selfMember?.isActingHost || selfMember?.isOwner);
}

export type ViewportVideoOrientation = 'normal' | 'reversed';

export interface ViewportIndustrialCameraConfig {
  enabled: boolean;
  width: number;
  height: number;
  targetFps: number;
  exposureEv: number;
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

/** Real frame-rate pacer honoring configured `maxFps` caps (`30 / 60 / 120 / 0=unlimited`). */
export function shouldRenderFrameForFpsCap(nowMs: number, lastRenderMs: number, maxFps: number): boolean {
  const minRenderIntervalMs = maxFps > 0 ? 1000 / maxFps : 0;
  return minRenderIntervalMs <= 0 || lastRenderMs === 0 || nowMs - lastRenderMs >= minRenderIntervalMs - 1.2;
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
      redBaseOpening: 0, blueBaseOpening: 0, redBaseHp: 5000, blueBaseHp: 5000,
      redOutpostAngleRad: orbitSec * 0.8 * Math.PI, blueOutpostAngleRad: orbitSec * 0.8 * Math.PI,
      redOutpostHp: 1500, blueOutpostHp: 1500, redOutpostOwner: 'red', blueOutpostOwner: 'blue',
      powerRuneAngleRad: 0, powerRuneLitMask: 0, powerRuneLockedMask: 0, powerRuneTeam: 'red',
      stationDoorOpenRed: 0, stationDoorOpenBlue: 0,
    },
  };
}

/**
 * Headless, non-React controller owning Layer 0 `IRenderBackend` lifecycle,
 * 60-120 FPS simulation/render stepping with real `maxFps` pacing,
 * arena hot-switch mounting, and secondary industrial camera streaming.
 */
export class ArenaViewportController {
  private readonly runtime: SimMasterRuntime;
  private readonly backendFactory: typeof createRenderBackend;
  private readonly nowFn: () => number;
  private readonly callbacks: ArenaViewportControllerCallbacks;

  private backend: IRenderBackend | null = null;
  private mountedCanvas: HTMLCanvasElement | null = null;
  private inputAdapter: InputAdapter | null = null;
  private backendReady = false;
  private disposed = false;
  private mountToken = 0;
  private arenaLoadEpoch = 0;
  private loadedArenaKey: string | null = null;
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
  private onVisibilityChange: (() => void) | null = null;
  private lastIndustrialCameraCfg: ViewportIndustrialCameraConfig | null = null;
  private videoOrientation: ViewportVideoOrientation = 'normal';

  constructor(callbacks: ArenaViewportControllerCallbacks = {}, deps: ArenaViewportControllerDeps = {}) {
    this.callbacks = callbacks;
    this.runtime = deps.runtime ?? simMasterRuntime;
    this.backendFactory = deps.backendFactory ?? createRenderBackend;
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
    this.loadedArenaKey = null;
    this.pendingVisualNotify = null;
    this.callbacks.onVisualReadyKeyChange?.(null);

    this.unsubViewportDriver = this.runtime.attachViewportBootDriver();
    this.unsubArenaReady = this.runtime.subscribeArenaAssetsReady((a, v) => { void this.loadAndCommitArena(a, v); });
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
    if (this.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    this.unsubIndustrial?.(); this.unsubIndustrial = null;
    this.unsubArenaReady?.(); this.unsubArenaReady = null;
    this.unsubViewportDriver?.(); this.unsubViewportDriver = null;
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
    if (this.backend && this.backendReady && isArenaScreen) void this.backend.ensureRobotModel(profileId);
  }

  applyRenderQuality(quality: RenderQualityConfig): void {
    this.runtime.session.setRenderQuality(quality);
    this.backend?.setQuality(quality);
  }

  configureIndustrialCamera(cfg: ViewportIndustrialCameraConfig): void {
    this.lastIndustrialCameraCfg = { ...cfg };
    const src = this.backend?.getIndustrialCameraSource?.();
    if (!src) return;
    src.configure({
      enabled: cfg.enabled, width: cfg.width || 640, height: cfg.height || 480,
      targetFps: Math.min(60, cfg.targetFps || 30), codec: 'mjpeg', jpegQuality: 0.78, exposureEv: cfg.exposureEv,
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
    const st = useAppStore.getState();
    return {
      enabled: Boolean(st.capabilities.localEngineConnected && st.sensorsStatus.enabled),
      width: st.sensorsStatus.cameraWidth || 640,
      height: st.sensorsStatus.cameraHeight || 480,
      targetFps: Math.min(60, st.sensorsStatus.cameraFps || 30),
      exposureEv: st.renderQuality.aimbotImaging.exposureEv,
    };
  }

  syncOrbitMenuMode(isArenaScreen: boolean): void {
    this.runtime.session.setOrbitMenuActive(!isArenaScreen, false);
    if (!isArenaScreen && typeof document !== 'undefined' && document.pointerLockElement) document.exitPointerLock?.();
  }

  bindArmorHitFeedback(selectedRobotId: number): () => void {
    this.runtime.session.onArmorHit = (hit) => {
      if (hit.shooterId === selectedRobotId) {
        this.callbacks.onArmorHit?.({ timestampMs: this.nowFn(), isKill: false });
        audioManager.playSfx('hitmarker');
      } else if (hit.targetId === selectedRobotId) {
        this.callbacks.onArmorHit?.({
          timestampMs: this.nowFn(), isKill: false, relativeAngleRad: Math.atan2(hit.hitPosYMm, hit.hitPosXMm),
        });
      }
    };
    return () => { this.runtime.session.onArmorHit = undefined; };
  }

  applyRobotPerformance(
    robotId: number,
    chassisPriority: ChassisPriority,
    weaponPriority: WeaponPriority,
  ): boolean {
    if (robotId <= 0) return false;
    const ok = this.runtime.session.getRefereeEngine().setPerformance(robotId, chassisPriority, weaponPriority);
    useAppStore.getState().setMatchSnapshot(this.runtime.session.getLatestMatchSnapshot());
    return ok;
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
      st.setMatchSnapshot(session.getLatestMatchSnapshot());
      return;
    }

    if (needsFullPhysicsReload && st.commands.switchPlayerRobot) {
      await Promise.resolve(
        st.commands.switchPlayerRobot({
          team: cfg.team,
          robotId: cfg.robotId,
          profileId: cfg.profileId,
          controlSource: cfg.controlSource,
        }),
      );
    } else if (typeof sessionExt.setLocalPlayerSeat === 'function') {
      await Promise.resolve(sessionExt.setLocalPlayerSeat(cfg.robotId, cfg.profileId, 1));
      st.setSelectedTeam(cfg.team);
      st.setSelectedRobotId(cfg.robotId);
      st.setSelectedProfileId(cfg.profileId);
      st.setControlSource(cfg.controlSource);
      st.setCameraMode(1);
    } else {
      if (prevRobotId > 0 && prevRobotId !== cfg.robotId) {
        session.setRemotePlayerOnline(prevRobotId, false);
      }
      sessionExt.localRobotId = cfg.robotId;
      sessionExt.localProfileId = cfg.profileId;
      session.setRemotePlayerOnline(cfg.robotId, true, cfg.profileId);
      session.setSpectatorMode(false);
      session.setObservedRobotId(cfg.robotId);
      session.setCameraMode(1);
      this.ensureRobotModelIfInArena(true, cfg.profileId);
      st.setSelectedTeam(cfg.team);
      st.setSelectedRobotId(cfg.robotId);
      st.setSelectedProfileId(cfg.profileId);
      st.setControlSource(cfg.controlSource);
      st.setCameraMode(1);
    }

    this.runtime.session.getRefereeEngine().setPerformance(cfg.robotId, cfg.chassisPriority, cfg.weaponPriority);
    useAppStore.getState().setMatchSnapshot(this.runtime.session.getLatestMatchSnapshot());
  }

  /** Executes one simulation + render stepping tick (public for headless unit testing). */
  stepFrameTick(nowMs: number): void {
    const backend = this.backend;
    if (this.disposed || !backend) return;

    const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - this.lastTickMs) / 1000));
    this.lastTickMs = nowMs;
    const st = useAppStore.getState();
    const shouldRender = this.fpsPacer.shouldRender(nowMs, st.renderQuality.maxFps);

    if (st.screen !== 'arena') {
      this.orbitElapsedSec += dtSec;
      if (shouldRender) {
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

    const input = this.inputAdapter?.poll(dtSec, nowMs);
    if (input) {
      this.runtime.session.pushInput(input);
      if (this.runtime.localEngine.isConnected() && st.lease.isSelfActiveController) {
        this.runtime.localEngine.sendSimInput(input, ++this.inputSeq);
      }
    }
    this.runtime.session.stepFrame(dtSec, this.runtime.isTestSlowdownEnabled() ? { measuredStepMs: 55 } : undefined);

    const frame = this.runtime.session.getLatestRenderFrame();
    if (shouldRender) {
      const frameToRender = applyVideoOrientationToFrame(
        { ...frame, quality: st.renderQuality },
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

  private syncArenaHudAndScope(nowMs: number, frame: RenderFrameState, backend: IRenderBackend): void {
    const st = useAppStore.getState();
    const snap = this.runtime.session.getLatestMatchSnapshot();
    const perf = this.runtime.session.getPerformanceStats();
    st.setMatchSnapshot(snap);
    st.setPerfStats(perf);
    st.setRenderStats(backend.getStats());

    const poses: ViewportMinimapRobotPose[] = frame.robots.map((r) => ({
      robotId: r.robotId, team: r.team, x: r.position.x, y: r.position.y,
      yawRad: r.gimbalYawRad, gimbalYawRad: r.gimbalYawRad, isAlive: r.isAlive, isLocalPlayer: r.isLocalPlayer,
    }));
    const selfPose = poses.find((p) => p.robotId === st.selectedRobotId) ?? poses[0];
    this.callbacks.onHudFrameSync?.({
      minimapRobots: poses,
      observerPose: selfPose ? { x: selfPose.x, y: selfPose.y, yawRad: selfPose.yawRad } : undefined,
    });

    const selfMatch = snap.robots.find((r) => r.robotId === st.selectedRobotId);
    if (selfMatch && st.openOverlays.oscilloscope) {
      st.pushOscilloscopeSample({
        timestampS: snap.elapsedSeconds || nowMs / 1000,
        values: {
          'power.chassis_w': selfMatch.chassisPowerWatts, 'power.supercap_pct': selfMatch.superCapEnergyRatio * 100,
          'referee.heat': selfMatch.currentHeat, 'referee.hp': selfMatch.hp,
          'motor.gimbal_yaw': (selfPose?.yawRad ?? 0) * (180 / Math.PI), 'sim.local_scale': perf.localRobotTimeScale * 100,
        },
      });
    }
  }

  private commitVisualReady(arenaId: ArenaId, venueId: VenueId): void {
    this.pendingVisualNotify = null;
    hasEverCommittedVisualReady = true;
    this.callbacks.onVisualReadyKeyChange?.(`${arenaId}|${venueId}`);
    this.runtime.notifyArenaVisualReady(arenaId, venueId);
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
    const backend = this.backendFactory(backendId, {
      assetBaseUrl: './assets',
      assetUrlResolver: (rel) => this.runtime.resolveAssetUrl(rel),
    });
    this.backend = backend;
    const stale = () => {
      if (!this.disposed && token === this.mountToken && this.backend === backend) return false;
      try {
        backend.dispose();
      } catch {
        // ignore repeated/partial teardown errors
      }
      if (this.backend === backend) {
        this.backend = null;
      }
      return true;
    };

    try {
      await backend.init(canvas, useAppStore.getState().renderQuality);
      if (stale()) return;

      // Re-apply active industrial camera config right after backend init succeeds so
      // WebGPU <-> WebGL2 switches never drop an active camera stream.
      this.configureIndustrialCamera(this.resolveCurrentIndustrialCameraConfig());

      this.lastWorkingBackendId = backend.id;
      lastConfirmedWorkingBackendId = backend.id;
      failedBackendsSinceSuccess.clear();

      const rect = canvas.getBoundingClientRect();
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      backend.resize(Math.max(1, rect.width), Math.max(1, rect.height), dpr);

      const initStats = backend.getStats();
      this.runtime.reportRestoreProgress({
        percent: 30,
        phaseLabel: `GPU 渲染后端就绪 · ${initStats.backendBadge}`,
        currentFile: initStats.gpuName,
      });

      await this.runtime.waitForBootAssetsReady();
      if (stale()) return;

      const stInit = useAppStore.getState();
      const { arenaId: initArena, venueId: initVenue } = stInit;
      const arenaLabel = getArenaDisplayLabel(initArena);
      const initEpoch = ++this.arenaLoadEpoch;

      this.runtime.reportRestoreProgress({
        percent: 45,
        phaseLabel: `解码赛场 3D 资产 · ${arenaLabel}`,
        currentFile: `arenas/${initArena}/field.glb`,
      });
      await backend.loadArena(initArena, initVenue);
      if (stale()) return;

      const shouldPreloadRobot =
        stInit.screen === 'arena' ||
        (stInit.bootDecision?.mode === 'instant-restore' && stInit.bootDecision.targetState.screen === 'arena');
      if (shouldPreloadRobot) {
        this.runtime.reportRestoreProgress({
          percent: 60,
          phaseLabel: `加载战车 3D 模型 · ${stInit.selectedProfileId}`,
          currentFile: `robots/${stInit.selectedProfileId}/model/robot.glb`,
        });
        await backend.ensureRobotModel(stInit.selectedProfileId);
        if (stale()) return;
      }

      this.runtime.reportRestoreProgress({
        percent: 70,
        phaseLabel: `预热 GPU 着色器管线 · ${arenaLabel}`,
        currentFile: `arenas/${initArena}/field.glb`,
      });
      const backendExt = backend as RenderBackendExtended;
      if (typeof backendExt.prewarmSceneAsync === 'function') {
        await backendExt.prewarmSceneAsync({
          cameraPose: computeMenuOrbitPose(initArena, 0),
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
          framesRemaining: hasEverCommittedVisualReady ? 2 : 1,
        };
      }
      this.backendReady = true;

      const stAfter = useAppStore.getState();
      if (stAfter.arenaId !== initArena || stAfter.venueId !== initVenue) {
        void this.runtime.switchArenaPreview(stAfter.arenaId, stAfter.venueId);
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
          if (this.runtime.localEngine.isConnected()) this.runtime.localEngine.sendSmicFrame(packSmicFrame(pkt));
        });
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      offlineLogger.error('RENDER', `Backend init error (${backendId}): ${errMsg}`);
      try {
        backend.dispose();
      } catch {
        // ignore partial dispose errors
      }
      if (this.backend === backend) this.backend = null;
      this.backendReady = false;

      if (!this.disposed && token === this.mountToken) {
        failedBackendsSinceSuccess.add(backendId);
        const rollbackTarget = this.resolveRollbackBackendId(backendId);
        const st = useAppStore.getState();
        if (rollbackTarget) {
          st.pushToast('error', `渲染后端切换失败，已回退至 ${rollbackTarget}: ${errMsg}`);
          st.setActiveRenderBackendId(rollbackTarget);
        } else {
          st.pushToast('error', `渲染后端初始化失败: ${errMsg}`);
          st.setRenderStats({ ...st.renderStats, fps: 0, frameTimeMs: 0 });
          this.commitVisualReady(st.arenaId, st.venueId);
        }
      }
      return;
    }

    if (stale()) return;
    this.lastTickMs = this.nowFn(); this.fpsPacer.reset(); this.lastUiSyncMs = 0; this.inputSeq = 0;
    const loop = (nowMs: number) => {
      if (this.disposed || token !== this.mountToken || this.backend !== backend) return;
      this.stepFrameTick(nowMs);
      if (typeof requestAnimationFrame === 'function') {
        this.rafId = requestAnimationFrame(loop);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(loop);
    }
  }

  private async loadAndCommitArena(nextArenaId: ArenaId, nextVenueId: VenueId): Promise<void> {
    const backend = this.backend;
    if (this.disposed || !backend || !this.backendReady) return;
    const targetKey = `${nextArenaId}|${nextVenueId}`;
    if (this.loadedArenaKey === targetKey && this.renderedArena.arenaId === nextArenaId && this.renderedArena.venueId === nextVenueId) {
      this.commitVisualReady(nextArenaId, nextVenueId);
      return;
    }
    const epoch = ++this.arenaLoadEpoch;
    try {
      await backend.loadArena(nextArenaId, nextVenueId);
      if (this.disposed || epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      this.loadedArenaKey = targetKey;
      this.renderedArena = { arenaId: nextArenaId, venueId: nextVenueId };
      this.pendingVisualNotify = {
        arenaId: nextArenaId,
        venueId: nextVenueId,
        framesRemaining: hasEverCommittedVisualReady ? 2 : 1,
      };
    } catch (err) {
      offlineLogger.warn('RENDER', `Arena switch mount error (${nextArenaId}): ${err instanceof Error ? err.message : String(err)}`);
      if (epoch === this.arenaLoadEpoch) this.commitVisualReady(nextArenaId, nextVenueId);
    }
  }
}
