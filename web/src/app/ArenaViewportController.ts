import type {
  ArenaId, CameraMode, ControlSource, IRenderBackend, RenderBackendId, RenderQualityConfig,
  RoomDirectoryEntry, RoomMemberView, TeamSide, VenueId,
} from '@/contracts';
import { createLanguageTranslator, type LanguagePreference } from '@/i18n';
import type { InputAdapter, RobotInputCapabilities } from '@/input';
import { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
import { createRenderBackendAsync, type RenderBackendFactoryOptions } from '@/render/RenderBackendRegistry';
import type { AutoAimMode, ChassisPriority, ControlInputSink, WeaponPriority } from '@/sim';
import { useAppStore, type AppScreen, type RobotCatalogEntry } from '@/store';
import { simMasterRuntime, type SimMasterRuntime } from './SimMasterRuntime';
import { waitOneAnimationFrame } from './runtime/bundleCatalogResolver';
import { McuScopeBuffer } from './runtime/ScopeSamples';
import type { RenderProgress, ViewportLayers } from './runtime/ViewportHandoff';
import { GameplayFeedback, type ViewportHitMarker } from './runtime/viewport/GameplayFeedback';
import { IndustrialCamera, type ViewportIndustrialCameraConfig } from './runtime/viewport/IndustrialCamera';
import { FpsCapPacer, type ViewportVideoOrientation } from './runtime/viewport/ViewportFrames';
import { ViewportHud } from './runtime/viewport/ViewportHud';
import { ViewportMcu } from './runtime/viewport/ViewportMcu';
import { ViewportScene } from './runtime/viewport/ViewportScene';

export { computeIncomingHitRelativeAngleRad, type ViewportHitMarker } from './runtime/viewport/GameplayFeedback';
export {
  normalizeIndustrialCameraConfig, resolveIndustrialCameraConfigFromState, type ViewportIndustrialCameraConfig,
} from './runtime/viewport/IndustrialCamera';
export {
  applyVideoOrientationToFrame, buildMenuOrbitFrame, FpsCapPacer, type ViewportVideoOrientation,
} from './runtime/viewport/ViewportFrames';

export const CAMERA_MODE_NAMES: Record<CameraMode, string> = {
  1: '第一人称 (FPV)', 2: '第三人称 (TPV)', 3: '导播视角', 4: '俯视视角', 5: '自由视角',
};

const CAMERA_MODE_KEYS: Record<CameraMode, string> = {
  1: 'web.cameraMode.fpv',
  2: 'web.cameraMode.tpv',
  3: 'web.cameraMode.broadcast',
  4: 'web.cameraMode.topDown',
  5: 'web.cameraMode.free',
};

export function formatCameraModeName(mode: CameraMode, language?: LanguagePreference): string {
  return createLanguageTranslator(language)(CAMERA_MODE_KEYS[mode]);
}

export { derivePenaltyScreenState, type ExtendedPenaltyRobotSnapshot, type ViewportPenaltyScreenState } from './runtime/PlayerScreen';

export interface ViewportPlayerVehicleApplyConfig {
  team: TeamSide;
  robotId: number;
  profileId: string;
  controlSource: ControlSource;
  autoAimMode: AutoAimMode;
  sensitivity: number;
  chassisPriority: ChassisPriority;
  weaponPriority: WeaponPriority;
}

export interface ArenaViewportControllerCallbacks {
  layers?: ViewportLayers;
  onRenderProgress?: (progress: RenderProgress | null) => void;
  onVisualReadyKeyChange?: (key: string | null) => void;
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

export function deriveCanManageRoom(params: {
  currentRoom: RoomDirectoryEntry | null;
  roomMembers: readonly RoomMemberView[];
  hostUid: string | null;
  localPublicPlayerId: string | null | undefined;
}): boolean {
  if (!params.currentRoom) return true;
  const selfId = params.localPublicPlayerId?.trim();
  if (!selfId) return false;
  return params.roomMembers.some(m => m.uid === selfId && m.isOnline && m.isVerifiedIdentity &&
    (selfId === params.hostUid || m.isAdmin));
}

/**
 * Headless, non-React controller owning Layer 0 `IRenderBackend` lifecycle,
 * 60-120 FPS simulation/render stepping with real `maxFps` pacing,
 * arena hot-switch mounting, and secondary industrial camera streaming.
 */
export class ArenaViewportController {
  private readonly runtime: SimMasterRuntime;
  private readonly nowFn: () => number;
  private readonly scene: ViewportScene;
  private inputAdapter: InputAdapter | null = null;
  private disposed = false;
  private mountToken = 0;
  private vehicleConfigSeq = 0;
  private orbitElapsedSec = 0;
  private rafId = 0;
  private lastTickMs = 0;
  private readonly fpsPacer = new FpsCapPacer();
  private lastUiSyncMs = 0;
  private unsubHandoffPause: (() => void) | null = null;
  private renderLoopFn: ((nowMs: number) => void) | null = null;
  private onVisibilityChange: (() => void) | null = null;
  private videoOrientation: ViewportVideoOrientation = 'normal';
  private readonly feedback: GameplayFeedback;
  private readonly camera: IndustrialCamera;
  private readonly mcu: ViewportMcu;
  private readonly hud: ViewportHud;

  constructor(callbacks: ArenaViewportControllerCallbacks = {}, deps: ArenaViewportControllerDeps = {}) {
    this.runtime = deps.runtime ?? simMasterRuntime;
    this.nowFn = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const scope = new McuScopeBuffer();
    this.hud = new ViewportHud(this.runtime.session, scope);
    this.mcu = new ViewportMcu(this.runtime, scope, this.nowFn);
    this.camera = new IndustrialCamera(this.runtime);
    this.feedback = new GameplayFeedback(this.runtime, this.nowFn, callbacks.onArmorHit);
    this.scene = new ViewportScene(this.runtime, deps.backendFactory ?? createRenderBackendAsync, callbacks, this.camera);
  }

  mount(canvas: HTMLCanvasElement, backendId: RenderBackendId, inputAdapter: InputAdapter): void {
    this.dispose();
    this.disposed = false;
    const token = ++this.mountToken;
    this.inputAdapter = inputAdapter;
    this.scene.attach(canvas);
    this.mcu.bind(inputAdapter);
    this.camera.bind(quality => this.applyRenderQuality(quality));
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
      } else if (!parked && wasParked && !this.disposed && this.renderLoopFn) {
        this.lastTickMs = this.nowFn();
        this.fpsPacer.reset();
        if (!this.rafId && typeof requestAnimationFrame === 'function') {
          this.rafId = requestAnimationFrame(this.renderLoopFn);
        }
      }
    });
    this.feedback.bindSounds();
    if (typeof document !== 'undefined') {
      this.onVisibilityChange = () => {
        if (!document.hidden && !this.disposed) {
          this.lastTickMs = this.nowFn();
          this.fpsPacer.reset();
        }
      };
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.scene.start(canvas, backendId, () => this.startFrameLoop(token));
  }

  dispose(): void {
    this.disposed = true;
    this.mountToken += 1;
    this.vehicleConfigSeq += 1;
    if (this.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.inputAdapter = null;
    this.camera.dispose();
    this.unsubHandoffPause?.(); this.unsubHandoffPause = null;
    this.renderLoopFn = null;
    this.hud.reset();
    this.feedback.dispose();
    this.mcu.dispose();
    if (this.onVisibilityChange && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.onVisibilityChange = null;
    this.scene.dispose();
  }

  getLastWorkingBackendId(): RenderBackendId | null {
    return this.scene.getLastWorkingBackendId();
  }

  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    return this.scene.drawLastFrameToCanvas(target);
  }

  captureFreezeFrameDataUrl(mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg', quality = 0.92): string | null {
    return this.scene.captureFreezeFrameDataUrl(mimeType, quality);
  }

  requestArenaSwitch(arenaId: ArenaId, venueId: VenueId): void {
    this.scene.requestArenaSwitch(arenaId, venueId);
  }

  ensureSelectedRobotModel(screen: AppScreen, profileId: string): void {
    this.scene.ensureSelectedRobotModel(screen, profileId);
  }

  applyRenderQuality(quality: RenderQualityConfig): void {
    this.runtime.session.setRenderQuality(quality);
    this.scene.setQuality(quality);
  }

  configureIndustrialCamera(cfg: ViewportIndustrialCameraConfig): void {
    this.camera.configure(cfg);
  }

  setVideoOrientation(orientation: ViewportVideoOrientation): void {
    this.videoOrientation = orientation === 'reversed' ? 'reversed' : 'normal';
  }

  getVideoOrientation(): ViewportVideoOrientation {
    return this.videoOrientation;
  }

  syncOrbitMenuMode(isArenaScreen: boolean): void {
    this.runtime.session.setOrbitMenuActive(!isArenaScreen, false);
    if (!isArenaScreen && typeof document !== 'undefined' && document.pointerLockElement) document.exitPointerLock?.();
  }

  bindArmorHitFeedback(selectedRobotId: number): () => void {
    return this.feedback.bindArmorHitFeedback(selectedRobotId);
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

  clearLatestMcuHilPose(): void {
    this.mcu.clearLatestMcuHilPose();
  }

  async applyPlayerVehicleConfig(config: ViewportPlayerVehicleApplyConfig, inputAdapter: InputAdapter | null): Promise<void> {
    const reqSeq = ++this.vehicleConfigSeq;
    const isStale = () => this.disposed || reqSeq !== this.vehicleConfigSeq;
    const st = useAppStore.getState();
    const session = this.runtime.session;
    const isSpec = config.team === 'spectator' || config.robotId <= 0;
    const robotId = isSpec ? 0 : config.robotId;
    if (!isSpec && !isRobotSeatAvailableInArena(st.arenaId, robotId, st.lobbyRules)) return;
    inputAdapter?.setOfficialMouseSensitivity(config.sensitivity);
    const profileId = this.runtime.multiplayer?.getSeatProfile(robotId) ?? session.getSeatProfile(robotId);
    const cfg = { ...config, robotId, profileId };
    const login = async () => {
      if (isStale()) return;
      const latest = useAppStore.getState();
      if (latest.commands.selectSeat) {
        await latest.commands.selectSeat(robotId, isSpec ? 1 : 0);
        return;
      }
      const result = this.runtime.multiplayer?.selectSeat(robotId, isSpec ? 1 : 0, profileId);
      if (result && !result.ok) return;
      const camera = isSpec ? 3 : 1;
      await session.setLocalPlayerSeat(robotId, profileId, camera);
      if (isStale()) return;
      const afterSeat = useAppStore.getState();
      afterSeat.setPlayerSelection(cfg);
      afterSeat.setCameraMode(camera);
      afterSeat.setMatchSnapshot(session.getLatestMatchSnapshot());
    };
    if (isSpec) {
      this.clearLatestMcuHilPose();
      await login();
      return;
    }

    if (
      cfg.controlSource !== st.controlSource ||
      cfg.robotId !== st.selectedRobotId ||
      cfg.profileId !== st.selectedProfileId
    ) {
      this.clearLatestMcuHilPose();
    }

    await waitOneAnimationFrame();
    if (isStale()) return;
    await this.scene.loadVehicle(cfg.profileId, login);
    if (isStale() || useAppStore.getState().selectedRobotId !== cfg.robotId) return;
    this.applyRobotPerformance(cfg.robotId, cfg.chassisPriority, cfg.weaponPriority);
    useAppStore.getState().setMatchSnapshot(this.runtime.session.getLatestMatchSnapshot());
  }

  /** Executes one simulation + render stepping tick (public for headless unit testing). */
  stepFrameTick(nowMs: number): void {
    if (this.disposed || !this.scene.started) return;

    const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - this.lastTickMs) / 1000));
    this.lastTickMs = nowMs;
    const st = useAppStore.getState();
    // Pause 3D WebGPU/WebGL2 render loop while parked in Desktop so Web uses 0% GPU/VRAM.
    if (st.desktopHandoffState.status === 'parked-in-desktop') return;
    const shouldRender = this.fpsPacer.shouldRender(nowMs, st.renderQuality.maxFps);

    if (st.screen !== 'arena') {
      this.orbitElapsedSec += dtSec;
      this.scene.drawMenu(this.orbitElapsedSec, nowMs, st.renderQuality, shouldRender);
      if (nowMs - this.lastUiSyncMs >= 250) {
        this.lastUiSyncMs = nowMs;
        const stats = this.scene.stats;
        if (stats) st.setRenderStats(stats);
      }
      return;
    }

    const isMcuControl = this.mcu.driving;

    const input = this.inputAdapter?.poll(dtSec, nowMs);
    if (input) this.runtime.session.pushInput(input, this.controlInputSink);
    this.runtime.session.stepFrame(dtSec, this.runtime.isTestSlowdownEnabled() ? { measuredStepMs: 55 } : undefined);
    const frame = this.runtime.session.getLatestRenderFrame();

    if (isMcuControl) this.mcu.syncEnvironment(frame, st.selectedRobotId);

    if (shouldRender) this.scene.drawMatch(frame, st, this.videoOrientation);

    if (nowMs - this.lastUiSyncMs >= 40) {
      this.lastUiSyncMs = nowMs;
      this.hud.sync(nowMs, frame, this.scene.stats, this.inputAdapter, this.mcu.driving);
    }
  }

  private readonly controlInputSink: ControlInputSink = {
    sendVt13: (input, driving) => this.mcu.forwardVt13(this.lastTickMs, input, driving),
  };

  private startFrameLoop(token: number): void {
    if (this.renderLoopFn) return;
    this.lastTickMs = this.nowFn();
    this.fpsPacer.reset();
    this.lastUiSyncMs = 0;
    const runnable = () => !this.disposed && token === this.mountToken &&
      useAppStore.getState().desktopHandoffState.status !== 'parked-in-desktop';
    const loop = (nowMs: number) => {
      this.rafId = 0;
      if (!runnable()) return;
      try {
        this.stepFrameTick(nowMs);
      } finally {
        if (runnable() && !this.rafId) this.rafId = requestAnimationFrame(loop);
      }
    };
    this.renderLoopFn = loop;
    if (runnable() && typeof requestAnimationFrame === 'function') this.rafId = requestAnimationFrame(loop);
  }
}
