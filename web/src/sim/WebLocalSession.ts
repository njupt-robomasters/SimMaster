import {
  assignFormationSlotWithSwap,
  createDefaultMatchFormations,
  createDefaultTeamFormation,
  DEFAULT_RENDER_QUALITY,
  DEFAULT_WEB_CAPABILITIES,
  FORMATION_SLOT_KEYS,
  normalizeTeamFormation,
  resolveRobotFormationPose,
  type ArenaId,
  type CameraMode,
  type ControlLeaseState,
  type DirectControlInput,
  type EngineCapabilities,
  type ExtendedDirectControlInput,
  type FormationSlotKey,
  type FormationTeam,
  type ISimulationSession,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type MatchStartingFormations,
  type PlayerActionKind,
  type RenderFrameState,
  type RenderPropState,
  type RenderQualityConfig,
  type RenderRobotState,
  type RobotLedState,
  type SessionMode,
  type SimPerformanceStats,
  type TeamStartingFormation,
  type Vec3Tuple,
  type VenueId,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from './types';
import { DEFAULT_ROBOT_PARAMETERS } from './types';
import { clamp, DEG_TO_RAD, normalizeVec3, TWO_PI, vec3 } from './math3d';
import { RobotManifestRegistry } from './RobotManifestRegistry';
import type { LoadedRobotZipPackage } from './RobotZipLoader';
import {
  getArenaDimensions,
  getArenaPlayableBounds,
  getRosterForArena,
  HERO_42MM_RAW_DAMAGE,
  INFANTRY_17MM_RAW_DAMAGE,
  RefereeBuffKind,
  RuneStage,
} from './referee/RuleSet2027';
import { MATCH_STAGE, RefereeEngine2027, type RefereeEvent } from './referee/RefereeEngine2027';
import {
  BallisticsEngine,
  buildBaseTarget,
  buildOutpostTarget,
  buildPowerRuneTarget,
  type ArmorHitEvent0x0206,
  type ArmorPlateDef,
  type AutoAimSolution,
  type CombatTarget,
} from './combat/BallisticsEngine';
import { LocalClockIsolator } from './physics/LocalClockIsolator';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import {
  getDefaultSpawnPose,
  sampleArenaFloorZ,
  type RemoteRobotMotionTarget,
  type RobotSpawnPose,
} from './physics/KinematicFallbackWorld';
import {
  PhysicsBridge,
  type LocalChassisEnergySnapshot,
  type PhysicsErrorInfo,
} from './physics/PhysicsBridge';
import {
  CameraStateMachine,
  sortRobotIdsOfficial,
  SpectatorCameraStateMachine,
} from './CameraStateMachine';
import {
  createIdleAutoAimTelemetry,
  WEB_AUTO_AIM_17MM_SPEED_MPS,
  WEB_AUTO_AIM_42MM_SPEED_MPS,
  WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
  WebSimpleAutoAim,
  type WebAutoAimTelemetry,
} from './autoaim/WebSimpleAutoAim';

/** Runtime-safe RobotLedState values matching `@/contracts/IRenderBackend` */
const LED_STATE = {
  Normal: 0 as RobotLedState,
  Buff: 1 as RobotLedState,
  Invulnerable: 2 as RobotLedState,
  CriticalOffline: 3 as RobotLedState,
  Off: 4 as RobotLedState,
  Warning: 5 as RobotLedState,
  Healing: 6 as RobotLedState,
  Respawning: 7 as RobotLedState,
  Penalty: 8 as RobotLedState,
} as const;

export type LocalChassisEnergyTelemetry = LocalChassisEnergySnapshot & {
  robotId: number;
};

/** MatchSnapshot enriched with live Web Simple Auto-Aim & local chassis energy telemetry (backward-compatible). */
export type WebMatchSnapshot = MatchSnapshot & {
  autoAimTelemetry?: WebAutoAimTelemetry;
  localChassisEnergy?: LocalChassisEnergyTelemetry;
};

export interface WebLocalSessionOptions {
  assetBaseUrl?: string;
  enableWasmWorker?: boolean;
  /** Explicitly allow `KinematicFallbackWorld` stepping (headless unit tests only). */
  allowKinematicFallback?: boolean;
  /** Optional Worker factory override for deterministic unit testing. */
  workerFactory?: () => Worker;
  /** Optional fetch implementation override for deterministic unit testing. */
  fetchImpl?: typeof fetch;
  /** Optional callback invoked when MuJoCo WASM initialization or execution fails. */
  onPhysicsError?: (error: PhysicsErrorInfo) => void;
  /** Report MuJoCo WASM errors to `useAppStore` (physicsError + error Toast) & `offlineLogger` (default: true when WASM enabled). */
  reportPhysicsErrorsToStore?: boolean;
  autoRunLoop?: boolean;
  robotParameters?: Partial<RobotParameters>;
  renderQuality?: Partial<RenderQualityConfig>;
  rng?: () => number;
}

export interface StepFrameOptions {
  /** Override measured local step duration (ms) for deterministic slow-host testing */
  measuredStepMs?: number;
  /** Optional remote robot state/velocity targets stepped at authoritative 1.0x world clock */
  remoteMotion?: readonly RemoteRobotMotionTarget[];
}

const EMPTY_INPUT: ExtendedDirectControlInput = {
  moveForward: 0,
  moveRight: 0,
  gimbalYawDeltaRad: 0,
  gimbalPitchDeltaRad: 0,
  firePrimary: false,
  fireSecondary: false,
  spinTop: false,
  spinDirection: 0,
  jump: false,
  jumpJustPressed: false,
  crouchOrFold: false,
  wantFold: false,
  legStance: 'low',
  boostCap: false,
  cameraMode: 1,
  freeFlyUp: 0,
  freeFlyFast: false,
  wheelDelta: 0,
};

const OUTPOST_ANGULAR_SPEED_RAD_S = 0.8 * Math.PI;

/**
 * Browser-local complete simulation engine implementing `ISimulationSession`:
 * - Authoritative MuJoCo WASM (`PhysicsBridge`) with zero dual-stepping fighting
 * - 1:1 2027 Official Referee (`RefereeEngine2027`)
 * - 1 ms Ballistics (`BallisticsEngine`) & Web Simple Auto-Aim (`WebSimpleAutoAim`)
 * - Slow-Host Local-Only Clock Isolator (`LocalClockIsolator`)
 * - 1:1 Native Camera Modes 1–5 + `OrbitMenu` + `SpectatorCameraStateMachine`
 * - Strict Driving Mode Gate (Modes 3/4/5 & Spectator NEVER drive/fire/rotate robot)
 */
export class WebLocalSession implements ISimulationSession {
  readonly mode: SessionMode = 'web-local';

  private readonly registry: RobotManifestRegistry;
  private readonly physics: PhysicsBridge;
  private readonly ballistics: BallisticsEngine;
  private readonly clockIsolator: LocalClockIsolator;
  private readonly camera: CameraStateMachine;
  private readonly spectatorCamera: SpectatorCameraStateMachine;
  private readonly autoAimer: WebSimpleAutoAim;
  private readonly customPackages = new Map<string, LoadedRobotZipPackage>();
  private readonly rng: () => number;
  private readonly enableWasmWorker: boolean;
  private readonly pilotedRobotIds = new Set<number>();
  private readonly formationListeners = new Set<(formations: MatchStartingFormations) => void>();

  private referee: RefereeEngine2027;
  private arenaId: ArenaId = 'lab_flat';
  private venueId: VenueId = 'default_studio';
  private localRobotId = 3;
  private observedRobotId = 3;
  private isSpectator = false;
  private localProfileId = 'wheel_leg';
  private parameters: RobotParameters;
  private renderQuality: RenderQualityConfig;
  private formations: MatchStartingFormations = createDefaultMatchFormations();

  private pendingInput: ExtendedDirectControlInput = { ...EMPTY_INPUT };
  private powerRuneKeyHeld = false;
  private autoAimToggled = false;
  private fireCooldownSec = 0;
  private fireTriggerBufferSec = 0;
  private redOutpostAngleRad = 0;
  private blueOutpostAngleRad = 0;
  private redBaseOpening = 0;
  private blueBaseOpening = 0;
  private propOverride: Partial<RenderPropState> = {};
  private lastAutoAim: AutoAimSolution | null = null;
  private lastAutoAimTelemetry: WebAutoAimTelemetry = createIdleAutoAimTelemetry();
  private lastArmorHits: ArmorHitEvent0x0206[] = [];
  private lastPhysicsError: PhysicsErrorInfo | null = null;
  private readonly onPhysicsErrorCallback?: (error: PhysicsErrorInfo) => void;
  private readonly reportPhysicsErrorsToStore: boolean;

  private latestRenderFrame: RenderFrameState;
  private latestMatchSnapshot: WebMatchSnapshot;
  private rafHandle: number | null = null;
  private lastRafTimeMs = 0;
  private disposed = false;

  public onArmorHit?: (hit: ArmorHitEvent0x0206) => void;

  constructor(options: WebLocalSessionOptions = {}) {
    this.rng = options.rng ?? Math.random;
    this.registry = new RobotManifestRegistry(options.assetBaseUrl);
    const enableWasmWorker = options.enableWasmWorker ?? true;
    this.enableWasmWorker = enableWasmWorker;
    this.onPhysicsErrorCallback = options.onPhysicsError;
    this.reportPhysicsErrorsToStore = options.reportPhysicsErrorsToStore ?? enableWasmWorker;
    this.physics = new PhysicsBridge({
      assetBaseUrl: options.assetBaseUrl,
      enableWasmWorker,
      allowKinematicFallback: options.allowKinematicFallback,
      workerFactory: options.workerFactory,
      fetchImpl: options.fetchImpl,
      onPhysicsError: (err) => this.handlePhysicsError(err),
    });
    this.ballistics = new BallisticsEngine();
    this.clockIsolator = new LocalClockIsolator();
    this.camera = new CameraStateMachine();
    this.spectatorCamera = new SpectatorCameraStateMachine();
    this.autoAimer = new WebSimpleAutoAim();
    this.referee = new RefereeEngine2027(this.arenaId, this.rng, { defaultRobotsOffline: true });
    this.parameters = { ...DEFAULT_ROBOT_PARAMETERS, ...options.robotParameters };
    this.renderQuality = { ...DEFAULT_RENDER_QUALITY, ...options.renderQuality };
    this.physics.setRobotParameters(this.parameters);

    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(0);

    if (options.autoRunLoop && typeof requestAnimationFrame === 'function') {
      this.startAnimationLoop();
    }
  }

  getCapabilities(): EngineCapabilities {
    return {
      ...DEFAULT_WEB_CAPABILITIES,
      hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
      isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
    };
  }

  getControlLease(): ControlLeaseState {
    return {
      activeControllerClientId: 'web-local',
      activeControllerKind: 'browser',
      activeControllerLabel: 'Local Browser',
      isSelfActiveController: true,
      connectedClientsCount: 1,
      leaseEpoch: 1,
    };
  }

  getRefereeEngine(): RefereeEngine2027 {
    return this.referee;
  }

  getBallisticsEngine(): BallisticsEngine {
    return this.ballistics;
  }

  getClockIsolator(): LocalClockIsolator {
    return this.clockIsolator;
  }

  getPhysicsBridge(): PhysicsBridge {
    return this.physics;
  }

  getPhysicsError(): PhysicsErrorInfo | null {
    return this.lastPhysicsError ?? this.physics.getPhysicsError();
  }

  private handlePhysicsError(error: PhysicsErrorInfo): void {
    this.lastPhysicsError = error;
    offlineLogger.error('PHYSICS', error.userMessage, {
      code: error.code,
      reason: error.reason,
      arenaId: error.arenaId ?? this.arenaId,
    });
    if (this.reportPhysicsErrorsToStore) {
      try {
        const store = useAppStore.getState();
        store.setPhysicsError(error.userMessage);
        store.pushToast('error', error.userMessage, 10000);
      } catch {
        // Isolate store errors in non-UI headless tests
      }
    }
    this.onPhysicsErrorCallback?.(error);
  }

  getCameraStateMachine(): CameraStateMachine {
    return this.camera;
  }

  getSpectatorCameraStateMachine(): SpectatorCameraStateMachine {
    return this.spectatorCamera;
  }

  getLastAutoAimSolution(): AutoAimSolution | null {
    return this.lastAutoAim;
  }

  getAutoAimTelemetry(): WebAutoAimTelemetry {
    return this.lastAutoAimTelemetry;
  }

  setAutoAimToggle(enabled: boolean): void {
    this.autoAimToggled = enabled;
    if (!enabled) {
      this.autoAimer.release();
      this.lastAutoAim = null;
      this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    }
  }

  isAutoAimToggled(): boolean {
    return this.autoAimToggled;
  }

  isSpectatorMode(): boolean {
    return this.isSpectator;
  }

  getObservedRobotId(): number {
    return this.observedRobotId;
  }

  setSpectatorMode(spectator: boolean): void {
    this.isSpectator = spectator;
    if (spectator) {
      this.autoAimer.release();
      this.camera.setMode(3); // Default to Broadcast for Spectator
      this.pendingInput.cameraMode = 3;
      this.observedRobotId = 0;
    } else if (this.localRobotId > 0) {
      this.observedRobotId = this.localRobotId;
      this.camera.setMode(1); // Default to FPV when controlling a robot
      this.pendingInput.cameraMode = 1;
    }
  }

  setCameraMode(mode: CameraMode): void {
    this.camera.setMode(mode);
    this.pendingInput.cameraMode = mode;
    if (!this.isSpectator && mode !== 1 && mode !== 2) {
      this.autoAimer.release();
    } else if (this.isSpectator && (mode === 1 || mode === 2) && this.observedRobotId > 0) {
      this.spectatorCamera.recordAttachment(false, this.observedRobotId, mode);
    }
  }

  setObservedRobotId(robotId: number): void {
    this.observedRobotId = robotId;
    if (this.isSpectator && robotId > 0 && (this.camera.currentMode === 1 || this.camera.currentMode === 2)) {
      this.spectatorCamera.recordAttachment(false, robotId, this.camera.currentMode);
    }
  }

  applyPropOverride(patch: Partial<RenderPropState>): void {
    this.propOverride = { ...this.propOverride, ...patch };
    if (typeof patch.redBaseOpening === 'number') this.redBaseOpening = patch.redBaseOpening;
    if (typeof patch.blueBaseOpening === 'number') this.blueBaseOpening = patch.blueBaseOpening;
    if (typeof patch.redOutpostAngleRad === 'number') this.redOutpostAngleRad = patch.redOutpostAngleRad;
    if (typeof patch.blueOutpostAngleRad === 'number') this.blueOutpostAngleRad = patch.blueOutpostAngleRad;
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  clearPropOverrides(): void {
    this.propOverride = {};
  }

  getTeamFormation(team: FormationTeam): TeamStartingFormation {
    return { ...this.formations[team] };
  }

  getStartingFormations(): MatchStartingFormations {
    return {
      red: { ...this.formations.red },
      blue: { ...this.formations.blue },
    };
  }

  setTeamFormation(
    team: FormationTeam,
    formation: Partial<TeamStartingFormation>,
  ): TeamStartingFormation {
    const current = this.formations[team];
    const changedSlots = FORMATION_SLOT_KEYS.filter(
      (slot) => formation[slot] !== undefined && formation[slot] !== current[slot],
    );
    const next =
      changedSlots.length === 1
        ? assignFormationSlotWithSwap(current, changedSlots[0], formation[changedSlots[0]]!)
        : normalizeTeamFormation(team, { ...current, ...formation });
    this.formations = {
      ...this.formations,
      [team]: next,
    };
    this.notifyFormationListeners();
    return { ...next };
  }

  setFormationSlot(
    team: FormationTeam,
    slot: FormationSlotKey,
    robotId: number,
  ): TeamStartingFormation {
    const next = assignFormationSlotWithSwap(this.formations[team], slot, robotId);
    this.formations = {
      ...this.formations,
      [team]: next,
    };
    this.notifyFormationListeners();
    return { ...next };
  }

  resetTeamFormation(team?: FormationTeam): MatchStartingFormations {
    this.formations = team
      ? { ...this.formations, [team]: createDefaultTeamFormation(team) }
      : createDefaultMatchFormations();
    this.notifyFormationListeners();
    return this.getStartingFormations();
  }

  subscribeFormations(listener: (formations: MatchStartingFormations) => void): () => void {
    this.formationListeners.add(listener);
    return () => {
      this.formationListeners.delete(listener);
    };
  }

  resolveSpawnPose(robotId: number): RobotSpawnPose {
    const slotPose = resolveRobotFormationPose(this.arenaId, robotId, this.formations);
    if (slotPose) {
      return {
        position: { ...slotPose.position },
        yawRad: slotPose.yawRad,
      };
    }
    return getDefaultSpawnPose(this.arenaId, robotId);
  }

  setRemotePlayerOnline(robotId: number, online: boolean, profileId?: string): void {
    if (!Number.isInteger(robotId) || robotId <= 0) return;
    if (online) {
      this.pilotedRobotIds.add(robotId);
      if (profileId) this.referee.setRobotProfile(robotId, profileId);
      this.referee.setRobotOnline(robotId, true);
      this.placeRobotAtSpawn(robotId, true);
    } else {
      this.pilotedRobotIds.delete(robotId);
      this.referee.setRobotOnline(robotId, false);
      this.physics.getFallbackWorld().removeRobot(robotId);
    }
    this.referee.updateField(this.getOnlineRobotPositionsMap());
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  private notifyFormationListeners(): void {
    const snap = this.getStartingFormations();
    for (const listener of this.formationListeners) {
      listener(snap);
    }
  }

  private getOnlineRobotPositionsMap(): Map<number, Vec3Tuple> {
    const map = new Map<number, Vec3Tuple>();
    for (const s of this.physics.getAllRobotStates()) {
      if (this.referee.getRobotInternal(s.robotId)?.isOnline) {
        map.set(s.robotId, s.position);
      }
    }
    return map;
  }

  applyRefereeCommand(action: string, targetId?: number, value?: number): void {
    const resolvedTarget = targetId ?? (this.localRobotId > 0 ? this.localRobotId : 3);
    if (action === 'pause-toggle') {
      if (this.latestMatchSnapshot.stage === MATCH_STAGE.Paused) {
        this.referee.resume();
      } else {
        this.referee.pause();
      }
    } else if (action === 'trigger-rune-small') {
      this.referee.selectPracticeRune(resolvedTarget, false);
      this.referee.triggerPowerRune(resolvedTarget);
    } else if (action === 'trigger-rune-large') {
      this.referee.selectPracticeRune(resolvedTarget, true);
      this.referee.triggerPowerRune(resolvedTarget);
    } else if (action === 'teleport_spawn' || action === 'teleport-spawn') {
      this.referee.applyCommand(action, resolvedTarget, value);
      this.placeRobotAtSpawn(resolvedTarget, false);
      this.referee.updateField(this.getOnlineRobotPositionsMap());
    } else if (action === 'force_login_robot' || action === 'force-login-robot') {
      this.referee.applyCommand(action, resolvedTarget, value);
      this.placeRobotAtSpawn(resolvedTarget, true);
      this.referee.updateField(this.getOnlineRobotPositionsMap());
    } else if (action === 'reset_robot' || action === 'reset-robot') {
      const isPiloted = this.pilotedRobotIds.has(resolvedTarget);
      this.referee.resetRobot(resolvedTarget, { isPilotedPlayer: isPiloted });
      const after = this.referee.getRobotInternal(resolvedTarget);
      if (!after?.isOnline) {
        this.physics.getFallbackWorld().removeRobot(resolvedTarget);
      } else {
        this.placeRobotAtSpawn(resolvedTarget, false);
      }
      this.referee.updateField(this.getOnlineRobotPositionsMap());
    } else if (action === 'reset' || action === 'reset_match' || action === 'reset-match') {
      const savedProfiles = new Map<number, string>();
      for (const id of this.pilotedRobotIds) {
        const prof = this.referee.getRobotInternal(id)?.profileId;
        if (prof) savedProfiles.set(id, prof);
      }
      this.referee.resetMatch(this.pilotedRobotIds);
      for (const [id, prof] of savedProfiles) {
        this.referee.setRobotProfile(id, prof);
      }
      this.resetTransientFieldRuntime(true);
      const fallback = this.physics.getFallbackWorld();
      for (const phys of this.physics.getAllRobotStates()) {
        if (!this.referee.getRobotInternal(phys.robotId)?.isOnline) {
          fallback.removeRobot(phys.robotId);
        }
      }
      for (const r of this.referee.getSnapshot().robots) {
        if (r.isOnline) {
          this.placeRobotAtSpawn(r.robotId, false);
        }
      }
      this.referee.updateField(this.getOnlineRobotPositionsMap());
    } else {
      const prevStage = this.referee.currentStage;
      this.referee.applyCommand(action, resolvedTarget, value);
      if (prevStage !== MATCH_STAGE.InProgress && this.referee.currentStage === MATCH_STAGE.InProgress) {
        this.resetTransientFieldRuntime(false);
      }
    }
    const snap = this.referee.getSnapshot();
    for (const r of snap.robots) {
      this.physics.setChassisPowerLimit(
        r.robotId,
        r.chassisPowerLimitWatts,
        r.chassisCutSeconds,
        r.isAlive && !r.isRedCardEjected && r.chassisCutSeconds <= 0,
      );
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  private resetTransientFieldRuntime(clearPropOverrides: boolean): void {
    this.ballistics.clear();
    this.autoAimer.release();
    this.lastAutoAim = null;
    this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    this.lastArmorHits = [];
    this.fireCooldownSec = 0;
    this.fireTriggerBufferSec = 0;
    this.powerRuneKeyHeld = false;
    this.redOutpostAngleRad = 0;
    this.blueOutpostAngleRad = 0;
    this.redBaseOpening = 0;
    this.blueBaseOpening = 0;
    if (clearPropOverrides) {
      this.propOverride = {};
    }
  }

  private placeRobotAtSpawn(robotId: number, avoidOverlap: boolean): void {
    const baseSpawn = this.resolveSpawnPose(robotId);
    let spawn = baseSpawn;
    if (avoidOverlap) {
      const bounds = getArenaPlayableBounds(this.arenaId);
      const others = this.physics
        .getAllRobotStates()
        .filter(
          (r) =>
            r.robotId !== robotId &&
            Boolean(this.referee.getRobotInternal(r.robotId)?.isOnline),
        );
      const isClear = (x: number, y: number) =>
        others.every((o) => Math.hypot(o.position.x - x, o.position.y - y) >= 0.75);
      if (!isClear(baseSpawn.position.x, baseSpawn.position.y)) {
        const sign = robotId < 100 ? 1 : -1;
        for (const [dx, dy] of [
          [0, 0.9],
          [0, -0.9],
          [-0.9 * sign, 0],
          [0.9 * sign, 0],
        ] as const) {
          const cx = clamp(baseSpawn.position.x + dx, bounds.minX + 0.35, bounds.maxX - 0.35);
          const cy = clamp(baseSpawn.position.y + dy, bounds.minY + 0.35, bounds.maxY - 0.35);
          if (isClear(cx, cy)) {
            spawn = { position: vec3(cx, cy, 0), yawRad: baseSpawn.yawRad };
            break;
          }
        }
      }
    }
    const refRobot = this.referee.getRobotInternal(robotId);
    const profileId = refRobot?.profileId ?? (robotId % 100 === 7 ? 'tunnel_sentry' : 'wheel_leg');
    const manifest = this.registry.getSync(profileId);
    this.physics.spawnRobot(robotId, manifest, spawn);
    if (robotId === this.localRobotId && this.physics.isWasmReady()) {
      this.physics.uprightRobot(robotId);
    }
  }

  selectPracticeRune(large: boolean): void {
    const id = this.localRobotId > 0 ? this.localRobotId : 3;
    this.referee.selectPracticeRune(id, large);
    this.latestMatchSnapshot = this.buildMatchSnapshot();
  }

  setOrbitMenuActive(active: boolean, resetTime = false): void {
    this.camera.setOrbitMenuActive(active, resetTime);
  }

  /** Handles `Tab` key for Spectator camera cycling (no-op for logged-in players). */
  cycleSpectatorTarget(): boolean {
    const aliveOnline = sortRobotIdsOfficial(
      this.latestMatchSnapshot.robots
        .filter((r) => r.isAlive && r.isOnline)
        .map((r) => r.robotId),
    );
    const res = this.spectatorCamera.handleTabPressed(
      !this.isSpectator,
      this.camera.currentMode,
      this.observedRobotId,
      aliveOnline,
    );
    if (!res.handled) return false;
    this.observedRobotId = res.targetRobotId;
    this.camera.setMode(res.targetMode);
    this.pendingInput.cameraMode = res.targetMode;
    return true;
  }

  getLastArmorHits(): readonly ArmorHitEvent0x0206[] {
    return this.lastArmorHits;
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    this.parameters = { ...this.parameters, ...params };
    this.physics.setRobotParameters(this.parameters);
    this.latestMatchSnapshot = this.buildMatchSnapshot();
  }

  setRenderQuality(quality: Partial<RenderQualityConfig>): void {
    this.renderQuality = { ...this.renderQuality, ...quality };
  }

  setPowerRuneKeyHeld(held: boolean): void {
    this.powerRuneKeyHeld = held;
  }

  registerCustomRobotPackage(pkg: LoadedRobotZipPackage): void {
    const existing = this.customPackages.get(pkg.profileId);
    if (existing && existing !== pkg) existing.dispose();
    this.customPackages.set(pkg.profileId, pkg);
    this.registry.register(pkg.manifest);
  }

  async startArena(
    arenaId: ArenaId,
    venueId: VenueId,
    profileId: string,
    robotId: number,
  ): Promise<void> {
    const wasPlayer = !this.isSpectator && this.localRobotId > 0;
    this.arenaId = arenaId;
    this.venueId = venueId;
    this.isSpectator = robotId <= 0;
    this.localRobotId = robotId > 0 ? robotId : 0;
    this.localProfileId = profileId;

    const localManifest = await this.registry.resolve(profileId);
    this.pilotedRobotIds.clear();
    this.referee = new RefereeEngine2027(arenaId, this.rng, { defaultRobotsOffline: true });
    if (this.localRobotId > 0) {
      this.pilotedRobotIds.add(this.localRobotId);
      this.referee.setRobotProfile(this.localRobotId, localManifest.profileId);
      this.referee.setRobotOnline(this.localRobotId, true);
    }

    this.ballistics.clear();
    this.clockIsolator.reset();
    this.autoAimer.release();

    const roster = getRosterForArena(arenaId);
    const aliveOnlineIds = sortRobotIdsOfficial(
      this.referee
        .getSnapshot()
        .robots.filter((r) => r.isOnline && r.isAlive)
        .map((r) => r.robotId),
    );
    const switchRes = this.spectatorCamera.resolveAfterArenaSwitch(
      wasPlayer,
      this.localRobotId,
      this.isSpectator ? 3 : 1,
      this.observedRobotId,
      aliveOnlineIds,
    );
    this.observedRobotId = this.isSpectator ? switchRes.targetObservedRobotId : this.localRobotId;
    const initialMode: CameraMode = this.isSpectator ? switchRes.targetMode : 1; // 1=FPV for player, 3=Broadcast for spectator
    this.camera.setOrbitMenuActive(false);
    this.camera.configureArena(arenaId, initialMode);
    this.pendingInput = { ...EMPTY_INPUT, cameraMode: initialMode };

    this.fireCooldownSec = 0;
    this.redOutpostAngleRad = 0;
    this.blueOutpostAngleRad = 0;
    this.redBaseOpening = 0;
    this.blueBaseOpening = 0;
    this.propOverride = {};
    this.lastAutoAim = null;
    this.lastAutoAimTelemetry = createIdleAutoAimTelemetry();
    this.lastArmorHits = [];
    this.lastPhysicsError = null;
    if (this.reportPhysicsErrorsToStore) {
      try {
        useAppStore.getState().setPhysicsError(null);
      } catch {
        // ignore store access error in headless tests
      }
    }

    const primaryPhysicsId = this.localRobotId > 0 ? this.localRobotId : (roster[0]?.robotId ?? 3);
    const additionalRobots: Array<{ robotId: number; manifest: RobotManifest }> = [];
    if (this.localRobotId > 0 && !this.enableWasmWorker) {
      for (const entry of roster) {
        if (entry.robotId === primaryPhysicsId) continue;
        const snap = this.referee.getRobotInternal(entry.robotId);
        const pid = snap?.profileId ?? localManifest.profileId;
        const m = this.registry.getSync(pid);
        additionalRobots.push({ robotId: entry.robotId, manifest: m });
      }
    }

    const customPkg = this.customPackages.get(localManifest.profileId);
    await this.physics.loadArena(
      arenaId,
      primaryPhysicsId,
      localManifest,
      additionalRobots,
      customPkg
        ? { robotXml: customPkg.robotXml, collisionMeshes: customPkg.collisionMeshes }
        : undefined,
    );

    if (this.isSpectator) {
      this.physics.getFallbackWorld().removeRobot(primaryPhysicsId);
    } else {
      this.placeRobotAtSpawn(this.localRobotId, false);
      for (const extra of additionalRobots) {
        this.placeRobotAtSpawn(extra.robotId, false);
      }
    }

    this.referee.updateField(this.getOnlineRobotPositionsMap());
    const initialSnap = this.referee.getSnapshot();
    const initialLocal =
      this.localRobotId > 0
        ? initialSnap.robots.find((r) => r.robotId === this.localRobotId)
        : undefined;
    if (initialLocal) {
      this.physics.setChassisPowerLimit(
        this.localRobotId,
        initialLocal.chassisPowerLimitWatts > 0
          ? initialLocal.chassisPowerLimitWatts
          : (localManifest.directDrive.powerLimit?.maxPowerW ?? 80),
        initialLocal.chassisCutSeconds,
        initialLocal.isAlive && !initialLocal.isRedCardEjected && initialLocal.chassisCutSeconds <= 0,
      );
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  pushInput(input: DirectControlInput): void {
    const ext = input as ExtendedDirectControlInput;
    const prevPan = this.pendingInput.topDownPanDeltaPx;
    const nextPan = ext.topDownPanDeltaPx
      ? {
          x: (prevPan?.x ?? 0) + ext.topDownPanDeltaPx.x,
          y: (prevPan?.y ?? 0) + ext.topDownPanDeltaPx.y,
        }
      : prevPan;

    this.pendingInput = {
      ...ext,
      gimbalYawDeltaRad: this.pendingInput.gimbalYawDeltaRad + input.gimbalYawDeltaRad,
      gimbalPitchDeltaRad: this.pendingInput.gimbalPitchDeltaRad + input.gimbalPitchDeltaRad,
      wheelDelta: (this.pendingInput.wheelDelta ?? 0) + (ext.wheelDelta ?? 0),
      jumpJustPressed: Boolean(this.pendingInput.jumpJustPressed || ext.jumpJustPressed),
      firePrimary: Boolean(this.pendingInput.firePrimary || input.firePrimary),
      topDownPanDeltaPx: nextPan,
    };
  }

  sendPlayerAction(action: PlayerActionKind, amount?: number): void {
    if (this.isSpectator || this.localRobotId <= 0) return;
    switch (action) {
      case 'buy-ammo':
        this.referee.buyAmmo(this.localRobotId, { amount });
        break;
      case 'buy-hp':
        this.referee.buyRemoteHealth(this.localRobotId);
        break;
      case 'confirm-respawn':
        if (!this.referee.beginRespawn(this.localRobotId)) {
          this.referee.respawnOutsideMatch(this.localRobotId);
        }
        break;
      case 'buy-respawn':
        this.referee.buyRespawn(this.localRobotId);
        break;
      case 'remote-ammo':
        this.referee.buyAmmo(this.localRobotId, { remote: true, amount });
        break;
      case 'trigger-power-rune':
        this.referee.triggerPowerRune(this.localRobotId);
        break;
      case 'upright-robot':
        this.physics.uprightRobot(this.localRobotId);
        break;
      case 'return-to-spawn':
        this.placeRobotAtSpawn(this.localRobotId, false);
        this.referee.updateField(this.getOnlineRobotPositionsMap());
        this.latestRenderFrame = this.buildRenderFrame(Date.now());
        break;
      case 'toggle-chassis-priority':
        this.referee.toggleChassisPriority(this.localRobotId);
        break;
      case 'toggle-weapon-priority':
        this.referee.toggleWeaponPriority(this.localRobotId);
        break;
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
  }

  sendRefereeCommand(action: string, targetId?: number, value?: number): void {
    this.applyRefereeCommand(action, targetId, value);
  }

  /**
   * Advances simulation by `realDtSec`.
   * - Authoritative `worldDtSec` ALWAYS equals `realDtSec` (`1.0x`) for referee, projectiles, props, remote robots.
   * - Local robot physics step uses isolated `localRobotDtSec` (`<= worldDtSec`), isolating slow-host stutter locally.
   * - Driving Mode Gate: Camera Modes 3 (Broadcast), 4 (TopDown), 5 (FreeFly), and Spectator mode
   *   COMPLETELY BLOCK robot driving, firing, and gimbal turning — WASD/Shift/Ctrl/Mouse move ONLY the camera.
   */
  stepFrame(realDtSec: number, options?: StepFrameOptions): void {
    if (this.disposed || realDtSec <= 0 || !Number.isFinite(realDtSec)) return;

    const rawInput: ExtendedDirectControlInput = { ...this.pendingInput };
    this.pendingInput.gimbalYawDeltaRad = 0;
    this.pendingInput.gimbalPitchDeltaRad = 0;
    this.pendingInput.wheelDelta = 0;
    this.pendingInput.jumpJustPressed = false;
    this.pendingInput.firePrimary = false;
    this.pendingInput.topDownPanDeltaPx = undefined;

    // Official Match Pause freezes simulation (physics, referee, ballistics, props, firing)
    // while keeping camera navigation responsive for Broadcast / TopDown / FreeFly inspection.
    if (this.referee.currentStage === MATCH_STAGE.Paused) {
      this.autoAimer.release();
      this.lastAutoAim = null;
      this.lastAutoAimTelemetry = this.autoAimer.telemetry;
      this.lastArmorHits = [];
      const viewedRobotId = this.isSpectator ? this.observedRobotId : this.localRobotId;
      const viewedState = viewedRobotId > 0 ? this.physics.getRobotState(viewedRobotId) : null;
      const viewedManifest = viewedState ? this.registry.getSync(viewedState.profileId) : null;
      const activePhysicsId = this.localRobotId > 0 ? this.localRobotId : 0;
      const pitchPivotOverride =
        viewedRobotId === activePhysicsId ? this.physics.getLatestPitchPivotWorld() : undefined;
      const camOut = this.camera.update(realDtSec, rawInput, viewedState, viewedManifest, {
        isSpectator: this.isSpectator,
        pitchPivotWorldOverride: pitchPivotOverride,
      });
      this.latestMatchSnapshot = this.buildMatchSnapshot();
      this.latestRenderFrame = this.buildRenderFrame(
        Math.round(this.clockIsolator.worldClockSec * 1000),
        camOut.mainCamera,
        camOut.industrialCamera,
      );
      return;
    }

    // 1. Authoritative world clock vs slow-host isolated local robot dt
    const tick = this.clockIsolator.tick(realDtSec, options?.measuredStepMs);
    const { worldDtSec, localRobotDtSec } = tick;

    // 2. Driving Mode Gate: ONLY Modes 1 (FPV) & 2 (TPV) while logged in as a player may drive/fire!
    const canDriveRobot =
      !this.isSpectator &&
      this.localRobotId > 0 &&
      (rawInput.cameraMode === 1 || rawInput.cameraMode === 2);

    const physicsInput: ExtendedDirectControlInput = canDriveRobot
      ? rawInput
      : {
          ...EMPTY_INPUT,
          cameraMode: rawInput.cameraMode,
          wantFold: rawInput.wantFold,
          crouchOrFold: Boolean(rawInput.wantFold),
          legStance: rawInput.legStance ?? 'low',
        };

    // 3. Sync referee power limit, cut timer & live arena prop states into physics before stepping
    const preSnap = this.referee.getSnapshot();
    const localRef =
      this.localRobotId > 0 ? preSnap.robots.find((r) => r.robotId === this.localRobotId) : undefined;
    const stage = this.referee.currentStage;
    const activeLocalManifest = this.registry.getSync(this.localProfileId);
    const resolvedPowerLimitW =
      localRef && localRef.chassisPowerLimitWatts > 0 && stage !== MATCH_STAGE.Settlement
        ? localRef.chassisPowerLimitWatts
        : (activeLocalManifest.directDrive.powerLimit?.maxPowerW ?? 80);
    const localDrivePowered = localRef
      ? localRef.isAlive && !localRef.isRedCardEjected && localRef.chassisCutSeconds <= 0
      : true;
    if (localRef) {
      this.physics.setChassisPowerLimit(
        this.localRobotId,
        resolvedPowerLimitW,
        localRef.chassisCutSeconds,
        localDrivePowered,
      );
    }
    this.physics.setPropsState(this.buildPropState(preSnap));

    // Native ArenaMcu.cs parity:
    // - powerLimitEnabled follows `!parameters.chassisUnlimitedPower` in practice, lab_flat, and matches
    //   so driving/spinning draws from the 2000 J supercapacitor and recharges when coasting/idle.
    // - powerTripEnabled (5 s overpower cut) applies ONLY in non-FreeRoam Preparation / InProgress.
    const powerLimitEnabled = !this.parameters.chassisUnlimitedPower;
    const powerTripEnabled =
      powerLimitEnabled &&
      this.arenaId !== 'lab_flat' &&
      (stage === MATCH_STAGE.Preparation || stage === MATCH_STAGE.InProgress);

    // 4. Step PhysicsBridge (local robot at localRobotDtSec, remote robots at worldDtSec!)
    const activePhysicsId = this.localRobotId > 0 ? this.localRobotId : 0;
    const effectiveLocalDtSec = this.localRobotId > 0 ? localRobotDtSec : 0;
    const physOut = this.physics.step(
      activePhysicsId,
      effectiveLocalDtSec,
      worldDtSec,
      physicsInput,
      powerLimitEnabled,
      powerTripEnabled,
      options?.remoteMotion,
    );

    if (options?.measuredStepMs === undefined) {
      this.clockIsolator.recordStepDuration(physOut.measuredStepMs, worldDtSec);
    }

    const localState = this.localRobotId > 0 ? this.physics.getRobotState(this.localRobotId) : null;
    if (localState && this.localRobotId > 0) {
      this.referee.setRobotChassisTelemetry(
        this.localRobotId,
        localState.chassisPowerWatts,
        localState.superCapEnergyRatio,
      );
    }
    if (physOut.localOverpowerTripped && this.localRobotId > 0) {
      this.referee.applyChassisOverpower(this.localRobotId);
    }

    // 5. Advance authoritative 2027 Referee at 1.0x `worldDtSec` (NEVER slowed by local host!)
    this.referee.updateField(this.getOnlineRobotPositionsMap());
    if (this.localRobotId > 0) {
      this.referee.updatePowerRuneHold(this.localRobotId, this.powerRuneKeyHeld, worldDtSec);
    }
    this.referee.advance(worldDtSec);
    if (stage !== MATCH_STAGE.InProgress && this.referee.currentStage === MATCH_STAGE.InProgress) {
      this.resetTransientFieldRuntime(false);
    }

    // 6. Update 7V7 rotating outpost & base petals at 1.0x `worldDtSec`
    if (this.arenaId === 'rmuc2027_7v7') {
      if (!this.referee.isOutpostRotationStopped('red')) {
        this.redOutpostAngleRad =
          (this.redOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI;
      }
      if (!this.referee.isOutpostRotationStopped('blue')) {
        this.blueOutpostAngleRad =
          (this.blueOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI;
      }
      const redTargetOpen = (this.referee.openBaseBitmask & 1) !== 0 ? 1 : 0;
      const blueTargetOpen = (this.referee.openBaseBitmask & 2) !== 0 ? 1 : 0;
      this.redBaseOpening += clamp(redTargetOpen - this.redBaseOpening, -worldDtSec * 0.5, worldDtSec * 0.5);
      this.blueBaseOpening += clamp(
        blueTargetOpen - this.blueBaseOpening,
        -worldDtSec * 0.5,
        worldDtSec * 0.5,
      );
    }

    const matchSnap = this.referee.getSnapshot();
    const targets = this.buildCombatTargets(matchSnap);

    // 7. Determine viewed robot (local player or spectator observed target) & compute mounts
    const viewedRobotId = this.isSpectator ? this.observedRobotId : this.localRobotId;
    const viewedState = viewedRobotId > 0 ? this.physics.getRobotState(viewedRobotId) : null;
    const viewedManifest = viewedState ? this.registry.getSync(viewedState.profileId) : null;
    const localManifest = this.registry.getSync(this.localProfileId);
    const pitchPivotOverride =
      viewedRobotId === activePhysicsId ? this.physics.getLatestPitchPivotWorld() : undefined;

    let camOut = this.camera.update(worldDtSec, rawInput, viewedState, viewedManifest, {
      isSpectator: this.isSpectator,
      pitchPivotWorldOverride: pitchPivotOverride,
    });

    // 8. Web Simple Auto-Aim (RMB hold or Auto-Aim toggle) & Primary Launcher Firing — Driving Modes ONLY!
    const localAlive =
      this.localRobotId > 0
        ? Boolean(matchSnap.robots.find((r) => r.robotId === this.localRobotId)?.isAlive)
        : false;
    const autoAimActive =
      canDriveRobot &&
      localAlive &&
      Boolean(localState && camOut.mounts) &&
      (rawInput.fireSecondary || this.autoAimToggled);

    if (autoAimActive && localState && camOut.mounts) {
      const isHeavy = this.localRobotId % 100 === 1;
      const aimSpeedMps = this.resolveMuzzleSpeedMps(isHeavy);
      const aimCam = camOut.mounts.industrialCamera ?? camOut.mounts.fpvCamera;
      const aimFovDeg = this.parameters.autoAimFovDeg;

      const aimRes = this.autoAimer.update({
        dtSec: localRobotDtSec,
        active: true,
        shooterId: this.localRobotId,
        isHeavy42mm: isHeavy,
        projectileSpeedMps: aimSpeedMps,
        currentYawRad: localState.gimbalWorldYawRad,
        currentPitchRad: localState.gimbalPitchRad,
        muzzlePosition: camOut.mounts.muzzlePosition,
        cameraPosition: aimCam.position,
        cameraForward: normalizeVec3({
          x: aimCam.target.x - aimCam.position.x,
          y: aimCam.target.y - aimCam.position.y,
          z: aimCam.target.z - aimCam.position.z,
        }),
        cameraUp: aimCam.up,
        gimbalPivot: camOut.mounts.gimbalPivot,
        barrelLengthM: camOut.mounts.barrelLengthM,
        minPitchRad: (localManifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD,
        maxPitchRad: (localManifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD,
        fovDeg: aimFovDeg,
        maxRangeM: WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
        mode: this.parameters.autoAimMode,
        targets,
      });

      this.lastAutoAim = aimRes.solution;
      this.lastAutoAimTelemetry = aimRes.telemetry;

      if (aimRes.solution) {
        this.physics.setGimbalAngles(this.localRobotId, aimRes.nextYawRad, aimRes.nextPitchRad);
        const updatedLocal = this.physics.getRobotState(this.localRobotId);
        if (updatedLocal) {
          camOut = this.camera.update(0, rawInput, updatedLocal, localManifest, {
            isSpectator: false,
            pitchPivotWorldOverride: pitchPivotOverride,
          });
        }
      }
    } else {
      this.autoAimer.release();
      this.lastAutoAim = null;
      this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    }

    this.fireCooldownSec = Math.max(0, this.fireCooldownSec - localRobotDtSec);
    if (canDriveRobot && rawInput.firePrimary) {
      this.fireTriggerBufferSec = 0.14;
    } else {
      this.fireTriggerBufferSec = Math.max(0, this.fireTriggerBufferSec - localRobotDtSec);
    }
    const wantsFire = rawInput.firePrimary || this.fireTriggerBufferSec > 0;
    if (
      canDriveRobot &&
      wantsFire &&
      localState &&
      camOut.mounts &&
      this.fireCooldownSec <= 1e-8
    ) {
      const autoAimAllows = !autoAimActive || (this.lastAutoAim?.firePermitted ?? true);
      if (autoAimAllows) {
        const isHeavy = this.localRobotId % 100 === 1;
        const speed = this.resolveMuzzleSpeedMps(isHeavy);
        const perm = this.referee.tryFire(this.localRobotId, speed, {
          heavy: isHeavy,
          protectHeat: this.parameters.directControlHeatProtectionEnabled,
        });
        if (perm.allowed) {
          this.fireTriggerBufferSec = 0;
          this.ballistics.spawnProjectile(
            this.localRobotId,
            camOut.mounts.muzzlePosition,
            camOut.mounts.muzzleForward,
            speed,
            isHeavy ? '42mm' : '17mm',
            this.parameters,
            this.rng,
          );
          const fireHz = Math.max(0.5, this.parameters.directControlFireRateHz);
          this.fireCooldownSec = 1.0 / fireHz;
        }
      }
    }

    // 9. Step 1 ms Ballistics at 1.0x `worldDtSec` and apply 2027 0x0206 hits to Referee
    const dims = getArenaDimensions(this.arenaId);
    const armorHits = this.ballistics.step(worldDtSec, targets, {
      halfWidthX: this.arenaId === 'lab_flat' ? 200 : dims.widthX * 0.5,
      halfDepthY: this.arenaId === 'lab_flat' ? 200 : dims.depthY * 0.5,
      floorZAt: (x, y) => sampleArenaFloorZ(this.arenaId, x, y),
    });
    this.lastArmorHits = armorHits;

    for (const hit of armorHits) {
      this.onArmorHit?.(hit);
      const rawDmg = hit.ammoType === '42mm' ? HERO_42MM_RAW_DAMAGE : INFANTRY_17MM_RAW_DAMAGE;
      if (hit.surfaceKind === 'robot-armor') {
        this.referee.applyRobotDamage(hit.shooterId, hit.targetId, rawDmg);
      } else if (hit.surfaceKind === 'outpost-armor') {
        this.referee.applyOutpostDamage(hit.targetId < 100 ? 'red' : 'blue', rawDmg, hit.shooterId);
      } else if (hit.surfaceKind === 'base-armor') {
        this.referee.applyBaseDamage(hit.targetId < 100 ? 'red' : 'blue', rawDmg, hit.shooterId);
      } else if (hit.surfaceKind === 'power-rune-blade') {
        this.referee.hitPowerRune(
          hit.shooterId,
          hit.targetId,
          hit.armorId,
          hit.hitPosXMm,
          hit.hitPosYMm,
          hit.impactNormalSpeedMps,
          hit.ammoType === '17mm',
        );
      }
    }

    // 10. Publish updated snapshots (with live autoAimTelemetry & authoritative localChassisEnergy)
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(
      Math.round(tick.worldClockSec * 1000),
      camOut.mainCamera,
      camOut.industrialCamera,
    );
  }

  private buildMatchSnapshot(): WebMatchSnapshot {
    const snap = this.referee.getSnapshot();
    const localEnergy =
      !this.isSpectator && this.localRobotId > 0
        ? this.physics.getLocalEnergyTelemetry(this.localRobotId)
        : null;
    return {
      ...snap,
      autoAimTelemetry: this.lastAutoAimTelemetry,
      ...(localEnergy
        ? {
            localChassisEnergy: {
              robotId: this.localRobotId,
              ...localEnergy,
            },
          }
        : {}),
    };
  }

  drainRefereeEvents(): RefereeEvent[] {
    return this.referee.drainEvents();
  }

  getLatestRenderFrame(): RenderFrameState {
    return this.latestRenderFrame;
  }

  getLatestMatchSnapshot(): WebMatchSnapshot {
    return this.latestMatchSnapshot;
  }

  getPerformanceStats(): SimPerformanceStats {
    return this.clockIsolator.getStats(this.physics.engineBackend);
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    this.physics.dispose();
    this.ballistics.clear();
    for (const pkg of this.customPackages.values()) {
      pkg.dispose();
    }
    this.customPackages.clear();
  }

  private resolveMuzzleSpeedMps(isHeavy42mm: boolean): number {
    if (isHeavy42mm) {
      return Math.min(this.parameters.projectileMuzzleSpeedMps, WEB_AUTO_AIM_42MM_SPEED_MPS);
    }
    return this.parameters.projectileMuzzleSpeedMps > 0
      ? this.parameters.projectileMuzzleSpeedMps
      : WEB_AUTO_AIM_17MM_SPEED_MPS;
  }

  private startAnimationLoop(): void {
    const tick = (nowMs: number) => {
      if (this.disposed) return;
      if (this.lastRafTimeMs > 0) {
        const dt = clamp((nowMs - this.lastRafTimeMs) / 1000, 0.001, 0.1);
        this.stepFrame(dt);
      }
      this.lastRafTimeMs = nowMs;
      this.rafHandle = requestAnimationFrame(tick);
    };
    this.rafHandle = requestAnimationFrame(tick);
  }

  private buildCombatTargets(matchSnap: MatchSnapshot): CombatTarget[] {
    const targets: CombatTarget[] = [];
    const physMap = new Map<number, PhysicsRobotState>();
    for (const ps of this.physics.getAllRobotStates()) {
      physMap.set(ps.robotId, ps);
    }

    for (const rSnap of matchSnap.robots) {
      if (!rSnap.isOnline) continue;
      const phys = physMap.get(rSnap.robotId);
      if (!phys) continue;
      const manifest = this.registry.getSync(phys.profileId);
      const plates: ArmorPlateDef[] = manifest.mounts.armor.map((a) => ({
        armorId: a.id,
        localCenterM: vec3(a.localPosMj[0], a.localPosMj[1], a.localPosMj[2]),
        localNormal: normalizeVec3(
          vec3(a.outwardNormalMj[0], a.outwardNormalMj[1], a.outwardNormalMj[2]),
        ),
        widthM: a.widthM ?? 0.14,
        heightM: a.heightM ?? 0.125,
      }));
      targets.push({
        targetId: rSnap.robotId,
        kind: 'robot-armor',
        team: rSnap.team,
        position: phys.position,
        orientation: phys.orientation,
        linearVelocity: phys.linearVelocity,
        angularVelocity: phys.angularVelocity,
        hullRadiusM: manifest.standingPose.collisionRadiusM,
        hullHeightM: manifest.standingPose.collisionHeightM,
        armorPlates: plates,
        isAlive: rSnap.isAlive,
      });
    }

    if (this.arenaId === 'rmuc2027_7v7') {
      targets.push(
        buildOutpostTarget(
          'red',
          this.redOutpostAngleRad,
          this.referee.isOutpostRotationStopped('red') ? 0 : OUTPOST_ANGULAR_SPEED_RAD_S,
          matchSnap.redOutpostHp > 0,
          this.referee.getOutpostOwner('red'),
        ),
        buildOutpostTarget(
          'blue',
          this.blueOutpostAngleRad,
          this.referee.isOutpostRotationStopped('blue') ? 0 : OUTPOST_ANGULAR_SPEED_RAD_S,
          matchSnap.blueOutpostHp > 0,
          this.referee.getOutpostOwner('blue'),
        ),
        buildBaseTarget('red', this.redBaseOpening, matchSnap.redBaseHp > 0),
        buildBaseTarget('blue', this.blueBaseOpening, matchSnap.blueBaseHp > 0),
      );
      const [redRune, blueRune] = this.referee.getRuneSides();
      const motion = this.referee.getRuneMotion();
      if (redRune.stage === RuneStage.Activating) {
        targets.push(buildPowerRuneTarget('red', motion, redRune.lit, redRune.armTime));
      }
      if (blueRune.stage === RuneStage.Activating) {
        targets.push(buildPowerRuneTarget('blue', motion, blueRune.lit, blueRune.armTime));
      }
    }

    return targets;
  }

  private buildPropState(matchSnap: MatchSnapshot): RenderPropState {
    const [redRune, blueRune] = this.referee.getRuneSides();
    const activeRuneTeam: 'none' | 'red' | 'blue' =
      redRune.stage !== RuneStage.Idle
        ? 'red'
        : blueRune.stage !== RuneStage.Idle
          ? 'blue'
          : 'none';

    return {
      redBaseOpening: this.redBaseOpening,
      blueBaseOpening: this.blueBaseOpening,
      redBaseHp: matchSnap.redBaseHp,
      blueBaseHp: matchSnap.blueBaseHp,
      redOutpostAngleRad: this.redOutpostAngleRad,
      blueOutpostAngleRad: this.blueOutpostAngleRad,
      redOutpostHp: matchSnap.redOutpostHp,
      blueOutpostHp: matchSnap.blueOutpostHp,
      redOutpostOwner: this.referee.getOutpostOwner('red'),
      blueOutpostOwner: this.referee.getOutpostOwner('blue'),
      powerRuneAngleRad: matchSnap.rune.angleRad,
      powerRuneLitMask: activeRuneTeam === 'blue' ? blueRune.lit : redRune.lit,
      powerRuneLockedMask: activeRuneTeam === 'blue' ? blueRune.locked : redRune.locked,
      powerRuneTeam: activeRuneTeam,
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
      ...this.propOverride,
    };
  }

  private buildRenderFrame(
    timestampMs: number,
    mainCamera?: RenderFrameState['mainCamera'],
    industrialCamera?: RenderFrameState['industrialCamera'],
  ): RenderFrameState {
    const matchSnap = this.latestMatchSnapshot;
    const refMap = new Map<number, MatchRobotSnapshot>();
    for (const r of matchSnap.robots) refMap.set(r.robotId, r);

    const robots: RenderRobotState[] = this.physics
      .getAllRobotStates()
      .filter((phys) => Boolean(refMap.get(phys.robotId)?.isOnline))
      .map((phys) => {
        const rSnap = refMap.get(phys.robotId);
      const hp = rSnap?.hp ?? 200;
      const maxHp = Math.max(1, rSnap?.maxHp ?? 200);
      const isAlive = rSnap?.isAlive ?? true;
      const respawnProgress =
        rSnap && !isAlive && rSnap.respawnTotalSeconds > 0
          ? clamp(1 - rSnap.respawnRemainingSeconds / rSnap.respawnTotalSeconds, 0, 1)
          : 0;
      return {
        robotId: phys.robotId,
        team: phys.team,
        profileId: phys.profileId,
        stickerNumber: phys.robotId % 100,
        position: { ...phys.position },
        orientation: { ...phys.orientation },
        joints: { ...phys.joints },
        gimbalYawRad: phys.gimbalWorldYawRad,
        gimbalPitchRad: phys.gimbalPitchRad,
        hp,
        maxHp,
        hpRatio: clamp(hp / maxHp, 0, 1),
        respawnProgress,
        ledState: resolveRobotLedState(rSnap),
        isLocalPlayer: !this.isSpectator && phys.robotId === this.localRobotId,
        isAlive,
      };
    });

    const props = this.buildPropState(matchSnap);
    const viewedRobotId = this.isSpectator ? this.observedRobotId : this.localRobotId;
    const viewedState = viewedRobotId > 0 ? this.physics.getRobotState(viewedRobotId) : null;
    const viewedManifest = viewedState ? this.registry.getSync(viewedState.profileId) : null;

    let resolvedCamera = mainCamera;
    let resolvedIndustrial = industrialCamera;
    if (!resolvedCamera) {
      const fallbackCam = this.camera.update(0, this.pendingInput, viewedState, viewedManifest, {
        isSpectator: this.isSpectator,
      });
      resolvedCamera = fallbackCam.mainCamera;
      resolvedIndustrial = resolvedIndustrial ?? fallbackCam.industrialCamera;
    }

    return {
      timestampMs,
      arenaId: this.arenaId,
      venueId: this.venueId,
      cameraMode: this.camera.currentMode as CameraMode,
      mainCamera: resolvedCamera,
      industrialCamera: resolvedIndustrial,
      robots,
      projectiles: this.ballistics.getRenderProjectiles(),
      props,
      quality: this.renderQuality,
    };
  }
}

function resolveRobotLedState(r?: MatchRobotSnapshot): RobotLedState {
  if (!r) return LED_STATE.Normal;
  if (r.isRedCardEjected) return LED_STATE.Off;
  if (!r.isOnline) return LED_STATE.CriticalOffline;
  if (!r.isAlive) {
    return r.respawnTotalSeconds > 0 ? LED_STATE.Respawning : LED_STATE.Off;
  }
  if (r.yellowCards > 0 || r.chassisCutSeconds > 0) return LED_STATE.Penalty;
  if (r.invulnerableSeconds > 0) return LED_STATE.Invulnerable;
  if (r.buffs.some((b) => b.kind === RefereeBuffKind.Healing)) return LED_STATE.Healing;
  if (r.isHeatLocked || r.weaknessRemainingSeconds > 0 || r.hp < r.maxHp * 0.25) {
    return LED_STATE.Warning;
  }
  if (r.buffs.length > 0) return LED_STATE.Buff;
  return LED_STATE.Normal;
}
