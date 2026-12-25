import type {
  ArenaId, CameraMode, ControlSource, HostMigrationSnapshot, IRenderBackend, MatchRobotSnapshot,
  RenderBackendId, RenderFrameState, RenderQualityConfig, RoomDirectoryEntry, RoomMemberView, TeamSide, VenueId,
} from '@/contracts';
import { audioManager } from '@/audio';
import type { InputAdapter, RobotInputCapabilities } from '@/input';
import { offlineLogger } from '@/logging';
import { createRenderBackend, packSmicFrame } from '@/render';
import { computeMenuOrbitPose, type AutoAimMode, type ChassisPriority, type WeaponPriority } from '@/sim';
import { useAppStore, type RobotCatalogEntry } from '@/store';
import { simMasterRuntime, type SimMasterRuntime } from './SimMasterRuntime';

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

/** Real frame-rate pacer honoring configured `maxFps` caps (`30 / 60 / 120 / 0=unlimited`). */
export function shouldRenderFrameForFpsCap(nowMs: number, lastRenderMs: number, maxFps: number): boolean {
  const minRenderIntervalMs = maxFps > 0 ? 1000 / maxFps : 0;
  return minRenderIntervalMs <= 0 || lastRenderMs === 0 || nowMs - lastRenderMs >= minRenderIntervalMs - 1.2;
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
  private inputAdapter: InputAdapter | null = null;
  private backendReady = false;
  private disposed = false;
  private mountToken = 0;
  private arenaLoadEpoch = 0;
  private loadedArenaKey: string | null = null;
  private renderedArena: { arenaId: ArenaId; venueId: VenueId };
  private pendingVisualNotify: { arenaId: ArenaId; venueId: VenueId } | null = null;
  private orbitStartPerfMs: number;
  private rafId = 0;
  private lastTickMs = 0;
  private lastRenderMs = 0;
  private lastUiSyncMs = 0;
  private inputSeq = 0;
  private resizeObserver: ResizeObserver | null = null;
  private unsubIndustrial: (() => void) | null = null;
  private unsubArenaReady: (() => void) | null = null;

  constructor(callbacks: ArenaViewportControllerCallbacks = {}, deps: ArenaViewportControllerDeps = {}) {
    this.callbacks = callbacks;
    this.runtime = deps.runtime ?? simMasterRuntime;
    this.backendFactory = deps.backendFactory ?? createRenderBackend;
    this.nowFn = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.orbitStartPerfMs = this.nowFn();
    const { arenaId, venueId } = useAppStore.getState();
    this.renderedArena = { arenaId, venueId };
  }

  mount(canvas: HTMLCanvasElement, backendId: RenderBackendId, inputAdapter: InputAdapter): void {
    this.dispose();
    this.disposed = false;
    const token = ++this.mountToken;
    this.inputAdapter = inputAdapter;
    this.backendReady = false;
    this.loadedArenaKey = null;
    this.pendingVisualNotify = null;
    this.callbacks.onVisualReadyKeyChange?.(null);

    this.unsubArenaReady = this.runtime.subscribeArenaAssetsReady((a, v) => { void this.loadAndCommitArena(a, v); });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !this.backend) return;
        const { width, height } = entry.contentRect;
        this.backend.resize(Math.max(1, width), Math.max(1, height), window.devicePixelRatio || 1);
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
    this.backend?.dispose(); this.backend = null;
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

  configureIndustrialCamera(cfg: { enabled: boolean; width: number; height: number; targetFps: number; exposureEv: number }): void {
    const src = this.backend?.getIndustrialCameraSource?.();
    if (!src) return;
    src.configure({
      enabled: cfg.enabled, width: cfg.width || 640, height: cfg.height || 480,
      targetFps: Math.min(60, cfg.targetFps || 30), codec: 'mjpeg', jpegQuality: 0.78, exposureEv: cfg.exposureEv,
    });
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

  async applyPlayerVehicleConfig(cfg: ViewportPlayerVehicleApplyConfig, inputAdapter: InputAdapter | null): Promise<void> {
    inputAdapter?.setOfficialMouseSensitivity(cfg.sensitivity);
    this.runtime.session.setRobotParameters({ projectileMuzzleSpeedMps: cfg.muzzleSpeedMps, autoAimMode: cfg.autoAimMode });
    this.runtime.session.setAutoAimToggle(cfg.autoAimMode !== 'off');
    await Promise.resolve(
      useAppStore.getState().commands.switchPlayerRobot?.({
        team: cfg.team, robotId: cfg.robotId, profileId: cfg.profileId, controlSource: cfg.controlSource,
      }),
    );
    if (cfg.team !== 'spectator' && cfg.robotId > 0) {
      this.runtime.session.getRefereeEngine().setPerformance(cfg.robotId, cfg.chassisPriority, cfg.weaponPriority);
      useAppStore.getState().setMatchSnapshot(this.runtime.session.getLatestMatchSnapshot());
    }
  }

  /** Executes one simulation + render stepping tick (public for headless unit testing). */
  stepFrameTick(nowMs: number): void {
    const backend = this.backend;
    if (this.disposed || !backend) return;

    const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - this.lastTickMs) / 1000));
    this.lastTickMs = nowMs;
    const st = useAppStore.getState();
    const shouldRender = shouldRenderFrameForFpsCap(nowMs, this.lastRenderMs, st.renderQuality.maxFps);

    if (st.screen !== 'arena') {
      if (shouldRender) {
        this.lastRenderMs = nowMs;
        const { arenaId, venueId } = this.renderedArena;
        backend.render(buildMenuOrbitFrame(arenaId, venueId, (nowMs - this.orbitStartPerfMs) / 1000, nowMs, st.renderQuality));
        const p = this.pendingVisualNotify;
        if (p && p.arenaId === arenaId && p.venueId === venueId) this.commitVisualReady(p.arenaId, p.venueId);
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
      this.lastRenderMs = nowMs;
      frame.quality = st.renderQuality;
      backend.render(frame);
      const p = this.pendingVisualNotify;
      if (p && this.loadedArenaKey === `${p.arenaId}|${p.venueId}`) this.commitVisualReady(p.arenaId, p.venueId);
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
    this.callbacks.onVisualReadyKeyChange?.(`${arenaId}|${venueId}`);
    this.runtime.notifyArenaVisualReady(arenaId, venueId);
  }

  private async bootBackend(canvas: HTMLCanvasElement, backendId: RenderBackendId, token: number): Promise<void> {
    const backend = this.backendFactory(backendId, {
      assetBaseUrl: './assets',
      assetUrlResolver: (rel) => this.runtime.resolveAssetUrl(rel),
    });
    this.backend = backend;
    const stale = () => { if (!this.disposed && token === this.mountToken) return false; backend.dispose(); return true; };

    try {
      await backend.init(canvas, useAppStore.getState().renderQuality);
      if (stale()) return;
      const rect = canvas.getBoundingClientRect();
      backend.resize(Math.max(1, rect.width), Math.max(1, rect.height), window.devicePixelRatio || 1);

      await this.runtime.waitForBootAssetsReady();
      if (stale()) return;

      const stInit = useAppStore.getState();
      const { arenaId: initArena, venueId: initVenue } = stInit;
      const initEpoch = ++this.arenaLoadEpoch;
      await backend.loadArena(initArena, initVenue);
      if (stale()) return;
      if (stInit.screen === 'arena') {
        await backend.ensureRobotModel(stInit.selectedProfileId);
        if (stale()) return;
      }

      if (initEpoch === this.arenaLoadEpoch) {
        this.loadedArenaKey = `${initArena}|${initVenue}`;
        this.renderedArena = { arenaId: initArena, venueId: initVenue };
        this.pendingVisualNotify = { arenaId: initArena, venueId: initVenue };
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
        this.unsubIndustrial = camSrc.subscribe((pkt) => {
          if (this.runtime.localEngine.isConnected()) this.runtime.localEngine.sendSmicFrame(packSmicFrame(pkt));
        });
      }
    } catch (err) {
      offlineLogger.error('RENDER', `Backend init error: ${err instanceof Error ? err.message : String(err)}`);
      useAppStore.getState().pushToast('error', `渲染后端初始化失败，正在回退: ${err instanceof Error ? err.message : String(err)}`);
      if (backendId !== 'three-webgl2' && !this.disposed && token === this.mountToken) {
        useAppStore.getState().setActiveRenderBackendId('three-webgl2');
      } else if (!this.disposed && token === this.mountToken) {
        const { arenaId, venueId } = useAppStore.getState();
        this.commitVisualReady(arenaId, venueId);
      }
      return;
    }

    this.lastTickMs = this.nowFn(); this.lastRenderMs = 0; this.lastUiSyncMs = 0; this.inputSeq = 0;
    const loop = (nowMs: number) => {
      if (this.disposed || token !== this.mountToken) return;
      this.stepFrameTick(nowMs);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private async loadAndCommitArena(nextArenaId: ArenaId, nextVenueId: VenueId): Promise<void> {
    const backend = this.backend;
    if (!backend || !this.backendReady) return;
    const targetKey = `${nextArenaId}|${nextVenueId}`;
    if (this.loadedArenaKey === targetKey && this.renderedArena.arenaId === nextArenaId && this.renderedArena.venueId === nextVenueId) {
      this.commitVisualReady(nextArenaId, nextVenueId);
      return;
    }
    const epoch = ++this.arenaLoadEpoch;
    try {
      await backend.loadArena(nextArenaId, nextVenueId);
      if (epoch !== this.arenaLoadEpoch || this.backend !== backend) return;
      this.loadedArenaKey = targetKey;
      this.renderedArena = { arenaId: nextArenaId, venueId: nextVenueId };
      this.pendingVisualNotify = { arenaId: nextArenaId, venueId: nextVenueId };
    } catch (err) {
      offlineLogger.warn('RENDER', `Arena switch mount error (${nextArenaId}): ${err instanceof Error ? err.message : String(err)}`);
      if (epoch === this.arenaLoadEpoch) this.commitVisualReady(nextArenaId, nextVenueId);
    }
  }
}
