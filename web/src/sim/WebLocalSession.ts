import { defaultSeatProfile, type SeatVehicles } from './seatVehicles';
import {
  assign3v3FormationSlotWithSwap, assignFormationSlotWithSwap,
  createDefaultMatchFormations, createDefaultTeamFormation,
  DEFAULT_BLUE_3V3_FORMATION, DEFAULT_RED_3V3_FORMATION,
  DEFAULT_RENDER_QUALITY, DEFAULT_WEB_CAPABILITIES,
  FORMATION_3V3_SLOT_KEYS, FORMATION_SLOT_KEYS,
  formations3v3Equal, normalizeTeam3v3Formation, normalizeTeamFormation,
  resolveRobotPowerRails, resolveTeam3v3Formation,
  type ArenaId, type CameraMode, type ControlLeaseState, type ControlSource, type DirectControlInput,
  type McuHilPosePayload,
  type McuPoseBridge,
  type McuPoseShmDescriptor,
  type EngineCapabilities, type ExtendedDirectControlInput,
  type Formation3v3SlotKey, type FormationSlotKey,
  type FormationTeam, type ISimulationSession, type MatchStage, type MatchStartingFormations,
  type PlayerActionKind, type RenderFrameState, type RenderPropState,
  type RenderQualityConfig, type SessionMode, type SightGraphicPrimitive, type SimPerformanceStats,
  type Team3v3StartingFormation, type TeamStartingFormation, type Vec3Tuple, type VenueId,
} from '@/contracts';
import type { MatchTickMsg, PropPoseStateMsg } from '@/net/ProtoCodec';
import { DEFAULT_ROBOT_PARAMETERS, type RobotManifest, type RobotParameters } from './types';
import { clamp, lengthVec3, yawFromQuat } from './math3d';
import { RobotManifestRegistry } from './RobotManifestRegistry';
import { LAUNCHER_FIELDS, recordedShotSpeed, selectedLauncherPatch } from './launcherSettings';
import type { LoadedRobotZipPackage } from './RobotZipLoader';
import {
  getRosterForArena, HERO_42MM_RAW_DAMAGE, INFANTRY_17MM_RAW_DAMAGE, isReservedAerialSeat, RuneStage,
} from './referee/RuleSet2027';
import { MATCH_STAGE, RefereeEngine2027, type RefereeEvent } from './referee/RefereeEngine2027';
import {
  BallisticsEngine,
  sampleDispersedVelocity,
  type ArmorHitEvent0x0206,
  type AutoAimSolution,
  type ProjectileAmmoType,
  type ProjectileInstance,
} from './combat/BallisticsEngine';
import { LocalClockIsolator } from './physics/LocalClockIsolator';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { RemoteRobotMotionTarget, RobotSpawnPose } from './physics/KinematicFallbackWorld';
import { PhysicsBridge, type ExternalLocalPose, type PhysicsErrorInfo } from './physics/PhysicsBridge';
import { DirectControlProvider } from './control/DirectControlProvider';
import { McuHilControlProvider } from './control/McuHilControlProvider';
import { RemotePeerControlProvider, type RemoteSight } from './control/RemotePeerControlProvider';
import type { ControlInputSink, LocalControlProvider } from './control/RobotControlProvider';
import {
  CameraStateMachine,
  computePropLocateCameraPose,
  sortRobotIdsOfficial,
  SpectatorCameraStateMachine,
  type ArenaPropLocateTarget,
} from './CameraStateMachine';
import {
  ArenaPropController,
  arenaPropCommandToProto,
  type ArenaPropCommand,
  type ArenaPropDeviceId,
  type ArenaPropSpinDir,
  type ArenaPropTeamSide,
  type ArenaPropUiSnapshot,
} from './ArenaPropController';
import { normalizeAutoAimFovDeg } from './autoaim/AutoAimProjection';
import { createIdleAutoAimTelemetry, WebSimpleAutoAim, type WebAutoAimTelemetry } from './autoaim/WebSimpleAutoAim';
import {
  applyArmorHitsToReferee, assembleCombatTargets, assembleRenderFrameState,
  assembleWebMatchSnapshot, buildAutoAimUpdateParams,
  collectOnlineRobotPositions, computeBallisticsWorldBounds, consumePendingDirectInput,
  EMPTY_DIRECT_INPUT, isSemiAutoLauncher, mergeDirectControlInput,
  resolveLocalChassisPowerPolicy, resolveMuzzleSpeedMps, resolveNonOverlappingSpawnPose,
  resolveSessionSpawnPose, resolveWeaponAmmoType,
  type LocalChassisEnergyTelemetry, type WebMatchSnapshot,
} from './sessionFrameAssembler';

export type {
  ArenaPropCommand,
  ArenaPropDeviceId,
  ArenaPropLocateTarget,
  ArenaPropSpinDir,
  ArenaPropTeamSide,
  ArenaPropUiSnapshot,
  LocalChassisEnergyTelemetry,
  WebMatchSnapshot,
};
export { ArenaPropController, arenaPropCommandToProto };

export interface ShotPolicy {
  readonly protectHeat: boolean;
  readonly measuredSpeedMps?: number;
}

type ShotListener = (shot: ProjectileInstance, policy: ShotPolicy) => void;

interface SessionControlProviders {
  direct: LocalControlProvider;
  mcu: Pick<McuHilControlProvider, 'step' | 'reset' | 'routeInput' | 'ingest' | 'setPoseSource' | 'setPose' | 'hasPose' | 'getTelemetry'>;
  remote: Pick<RemotePeerControlProvider, 'step' | 'reset' | 'bind' | 'getSight' | 'setSight'>;
}

export interface WebLocalSessionOptions {
  controlProviders?: Partial<SessionControlProviders>;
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
  onUnfoldBlocked?: () => void;
  /** Report MuJoCo WASM errors to `useAppStore` (physicsError + error Toast) & `offlineLogger` (default: true when WASM enabled). */
  reportPhysicsErrorsToStore?: boolean;
  autoRunLoop?: boolean;
  /** Initial arena used for synchronous t=0 snapshot/camera/referee setup before async `startArena()`. */
  initialArenaId?: ArenaId;
  /** Initial venue used for synchronous t=0 render frame setup before async `startArena()`. */
  initialVenueId?: VenueId;
  /** Initial robot profile ID used for synchronous t=0 setup before async `startArena()`. */
  initialProfileId?: string;
  /** Initial local robot ID (<= 0 for Spectator mode) used for synchronous t=0 setup. */
  initialRobotId?: number;
  /** Initial camera mode (1..5) used for synchronous t=0 setup. */
  initialCameraMode?: CameraMode;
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

/**
 * Browser-local complete simulation engine implementing `ISimulationSession`:
 * - One local control provider plus the room's remote peer provider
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
  private readonly arenaStartedListeners = new Set<(arenaId: ArenaId) => void>();
  private readonly matchResetListeners = new Set<(resetSequence: number) => void>();
  private readonly propListeners = new Set<(snapshot: ArenaPropUiSnapshot) => void>();
  private readonly stepFrameListeners = new Set<(worldClockSec: number) => void>();
  private readonly shotFiredListeners = new Set<ShotListener>();
  private readonly armorHitListeners = new Set<(hit: ArmorHitEvent0x0206) => void>();
  private readonly overpowerTrippedListeners = new Set<(robotId: number) => void>();
  private readonly lastShotSpeedByRobot = new Map<number, number>();
  private readonly providers: SessionControlProviders;
  private controlSource: ControlSource = 'direct';
  private authoritativeOnlineSeatsProvider: (() => ReadonlySet<number> | null) | null = null;
  private authoritativeMatchTick: MatchTickMsg | null = null;
  private suspendedByRoom = false;
  private authorityBlocked?: () => boolean;

  private get adjudicationSuspended(): boolean {
    return this.suspendedByRoom || this.authorityBlocked?.() === true;
  }
  private monotonicResetSequence = 0;
  private hasStartedArenaOnce = false;
  private transitionToken = 0;

  private referee: RefereeEngine2027;
  private arenaId: ArenaId = 'rmuc2027_7v7';
  private venueId: VenueId = 'default_studio';
  private localRobotId = 3;
  private observedRobotId = 3;
  private isSpectator = false;
  private localProfileId = 'wheel_leg';
  private personalParameters: RobotParameters;
  private roomParameters: Partial<RobotParameters> | null = null;
  private parameters: RobotParameters;
  private renderQuality: RenderQualityConfig;
  private formations: MatchStartingFormations = createDefaultMatchFormations();

  private pendingInput: ExtendedDirectControlInput = { ...EMPTY_DIRECT_INPUT };
  private lastExternalInputCameraMode: CameraMode = 1;
  private programmaticCameraLock: {
    targetMode: CameraMode;
    ignoredOldMode: CameraMode;
    remainingFrames: number;
  } | null = null;
  private powerRuneKeyHeld = false;
  private autoAimToggled = false;
  private wasAutoAimActiveLastStep = false;
  private fireCooldownSec = 0;
  private fireTriggerBufferSec = 0;
  private wasFirePrimaryHeld = false;
  private semiAutoAutoAimArmed = false;
  private pendingRuneMask = 0;
  private runeRetryClockSec = 0;
  private readonly propController: ArenaPropController;
  private wasPropsAnimating = false;
  private lastPropNotifyWorldSec = -1;
  private lastAutoAim: AutoAimSolution | null = null;
  private lastAutoAimTelemetry: WebAutoAimTelemetry = createIdleAutoAimTelemetry();
  private lastArmorHits: ArmorHitEvent0x0206[] = [];
  private armorHitFilter: ((hit: ArmorHitEvent0x0206) => boolean) | null = null;
  private lastPhysicsError: PhysicsErrorInfo | null = null;
  private readonly onPhysicsErrorCallback?: (error: PhysicsErrorInfo) => void;
  private readonly reportPhysicsErrorsToStore: boolean;

  private latestRenderFrame: RenderFrameState;
  private latestMatchSnapshot: WebMatchSnapshot;
  private telemetryDirty = false;
  private combatRenderDirty = false;
  private rafHandle: number | null = null;
  private lastRafTimeMs = 0;
  private disposed = false;

  public onArmorHit?: (hit: ArmorHitEvent0x0206) => void;

  constructor(options: WebLocalSessionOptions = {}) {
    this.providers = {
      direct: options.controlProviders?.direct ?? new DirectControlProvider(),
      mcu: options.controlProviders?.mcu ?? new McuHilControlProvider(),
      remote: options.controlProviders?.remote ?? new RemotePeerControlProvider(),
    };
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
      onUnfoldBlocked: options.onUnfoldBlocked,
    });
    this.ballistics = new BallisticsEngine();
    this.clockIsolator = new LocalClockIsolator();
    this.camera = new CameraStateMachine();
    this.spectatorCamera = new SpectatorCameraStateMachine();
    this.autoAimer = new WebSimpleAutoAim();
    this.propController = new ArenaPropController(this.rng);

    this.arenaId = options.initialArenaId ?? 'rmuc2027_7v7';
    this.ballistics.configureArena(this.arenaId);
    this.venueId = options.initialVenueId ?? 'default_studio';
    this.localProfileId = options.initialProfileId ?? defaultSeatProfile(options.initialRobotId ?? 0);
    if (options.initialRobotId !== undefined) {
      this.isSpectator = options.initialRobotId <= 0 || isReservedAerialSeat(options.initialRobotId);
      this.localRobotId = this.isSpectator ? 0 : options.initialRobotId;
      this.observedRobotId = this.isSpectator ? 0 : this.localRobotId;
    }

    const rawInitialCameraMode: CameraMode =
      options.initialCameraMode ?? (this.isSpectator ? 3 : 1);
    const initialCameraMode: CameraMode =
      this.isSpectator && (rawInitialCameraMode === 1 || rawInitialCameraMode === 2)
        ? 3
        : rawInitialCameraMode;
    this.camera.configureArena(this.arenaId, initialCameraMode);
    this.pendingInput = { ...EMPTY_DIRECT_INPUT, cameraMode: initialCameraMode };
    this.lastExternalInputCameraMode = initialCameraMode;

    this.referee = new RefereeEngine2027(this.arenaId, this.rng, { defaultRobotsOffline: true });
    if (options.initialRobotId !== undefined && this.localRobotId > 0) {
      this.pilotedRobotIds.add(this.localRobotId);
      this.referee.setRobotProfile(this.localRobotId, this.localProfileId);
      this.referee.setRobotOnline(this.localRobotId, true);
    }

    this.parameters = {
      ...DEFAULT_ROBOT_PARAMETERS,
      ...selectedLauncherPatch(options.robotParameters ?? {}, this.getLauncherAmmoType()),
    };
    this.parameters.autoAimFovDeg = normalizeAutoAimFovDeg(this.parameters.autoAimFovDeg);
    this.autoAimer.setConfiguredFovDeg(this.parameters.autoAimFovDeg);
    this.lastAutoAimTelemetry = createIdleAutoAimTelemetry(this.parameters.autoAimFovDeg);
    this.personalParameters = this.parameters;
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

  getLocalRobotId(): number {
    return this.localRobotId;
  }

  getLocalProfileId(): string {
    return this.localProfileId;
  }

  hasVehicle(profileId: string): boolean {
    return this.registry.has(profileId);
  }

  getSeatProfile(robotId: number): string {
    if (robotId <= 0) return this.localProfileId;
    return this.referee.getRobotInternal(robotId)?.profileId || defaultSeatProfile(robotId);
  }

  getSeatVehicles(): Record<string, string> {
    const vehicles: Record<string, string> = {};
    for (const { robotId } of getRosterForArena(this.arenaId)) {
      const profile = this.getSeatProfile(robotId);
      if (profile !== defaultSeatProfile(robotId)) vehicles[robotId] = profile;
    }
    return vehicles;
  }

  getArenaId(): ArenaId {
    return this.arenaId;
  }

  getTransitionToken(): number {
    return this.transitionToken;
  }

  getMonotonicResetSequence(): number {
    return Math.max(this.monotonicResetSequence, this.referee.getSnapshot().resetSequence);
  }

  syncResetSequence(minSeq: number): void {
    if (!Number.isSafeInteger(minSeq) || minSeq < 0) return;
    if (minSeq > this.monotonicResetSequence) {
      this.monotonicResetSequence = minSeq;
    }
    this.referee.setResetSequence(this.monotonicResetSequence);
  }

  getLauncherAmmoType(robotId = this.localRobotId, profileId?: string): ProjectileAmmoType {
    const profile = profileId ?? (robotId === this.localRobotId ? this.localProfileId : this.getSeatProfile(robotId));
    return resolveWeaponAmmoType(robotId, this.registry.getSync(profile));
  }

  /** The generic projectile fields describe the requested seat, including after a seat change. */
  getRobotParameters(robotId = this.localRobotId, profileId?: string): RobotParameters {
    const launcher = LAUNCHER_FIELDS[this.getLauncherAmmoType(robotId, profileId)];
    return {
      ...this.parameters,
      projectileMuzzleSpeedMps: this.parameters[launcher.speed],
      projectileSpeedRangeMps: this.parameters[launcher.range],
    };
  }

  exportPropStates(): PropPoseStateMsg[] {
    return this.propController.exportPropStates();
  }

  applyPropPoseState(state: PropPoseStateMsg): ArenaPropUiSnapshot {
    const sideEffect = this.propController.applyPropPoseState(state);
    if (sideEffect.refereeAction !== undefined && sideEffect.refereeValue !== undefined) {
      this.referee.applyCommand(sideEffect.refereeAction, undefined, sideEffect.refereeValue);
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    const uiSnap = this.getArenaPropUiSnapshot();
    this.notifyArenaPropListeners();
    return uiSnap;
  }

  hydrateFromPropStates(states: readonly PropPoseStateMsg[]): ArenaPropUiSnapshot {
    const commits = this.propController.hydrateFromPropStates(states);
    if (commits.length > 0) {
      for (const c of commits) {
        this.referee.applyCommand(c.refereeAction, undefined, c.refereeValue);
      }
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    const uiSnap = this.getArenaPropUiSnapshot();
    this.notifyArenaPropListeners();
    return uiSnap;
  }

  setStartingFormations(formations: MatchStartingFormations): MatchStartingFormations {
    const prevSpawns = this.captureOnlineSpawnPoses();
    const red3v3 = formations.red3v3 ? normalizeTeam3v3Formation('red', formations.red3v3) : undefined;
    const blue3v3 = formations.blue3v3 ? normalizeTeam3v3Formation('blue', formations.blue3v3) : undefined;
    this.formations = {
      red: normalizeTeamFormation('red', formations.red),
      blue: normalizeTeamFormation('blue', formations.blue),
      ...(red3v3 && !formations3v3Equal(red3v3, DEFAULT_RED_3V3_FORMATION) ? { red3v3 } : {}),
      ...(blue3v3 && !formations3v3Equal(blue3v3, DEFAULT_BLUE_3V3_FORMATION) ? { blue3v3 } : {}),
    };
    this.applyFormationChangeToPhysics(prevSpawns);
    this.notifyFormationListeners();
    return this.getStartingFormations();
  }

  subscribeArenaStarted(listener: (arenaId: ArenaId) => void): () => void {
    this.arenaStartedListeners.add(listener);
    return () => {
      this.arenaStartedListeners.delete(listener);
    };
  }

  subscribeMatchReset(listener: (resetSequence: number) => void): () => void {
    this.matchResetListeners.add(listener);
    return () => {
      this.matchResetListeners.delete(listener);
    };
  }

  /**
   * Executes a remote Host-authorized match reset on a multiplayer client:
   * resets transient runtime (projectiles, auto-aim, props, queued inputs), removes offline robots,
   * and snaps ALL currently online robots (including local Guest robot) to their configured
   * starting formation slots cleanly with zero velocity and preset yaw.
   */
  applyRemoteMatchReset(resetSequence: number): void {
    if (Number.isSafeInteger(resetSequence) && resetSequence > this.monotonicResetSequence) {
      this.monotonicResetSequence = resetSequence;
    }
    this.referee.setResetSequence(this.monotonicResetSequence);
    this.resetTransientFieldRuntime(true);
    this.clearQueuedTransientInput();
    const fallback = this.physics.getFallbackWorld();
    for (const phys of this.physics.getAllRobotStates()) {
      if (!this.referee.getRobotInternal(phys.robotId)?.isOnline) {
        fallback.removeRobot(phys.robotId);
      }
    }
    for (const r of this.referee.getSnapshot().robots) {
      if (r.isOnline) this.placeRobotAtSpawn(r.robotId, false);
    }
    this.syncOnlinePositions();
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
  }

  setRemoteMotionProvider(provider: (() => readonly RemoteRobotMotionTarget[]) | null): void {
    if (provider) this.providers.remote.bind(provider);
    else {
      this.providers.remote.reset();
      if (this.isSpectator) this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
  }

  setRemoteSight(robotId: number, sight: RemoteSight | null): void {
    this.providers.remote.setSight(robotId, sight);
    if (this.isSpectator && this.observedRobotId === robotId) this.latestMatchSnapshot = this.buildMatchSnapshot();
  }

  /** Recheck the lease at the point of use, including the first step after a suspended tab wakes. */
  setAuthorityGuard(blocked?: () => boolean): void {
    this.authorityBlocked = blocked;
  }

  /** Keep the last visible frame, discard commands buffered before a loss of authority. */
  setAdjudicationSuspended(suspended: boolean): void {
    if (this.suspendedByRoom === suspended) return;
    this.suspendedByRoom = suspended;
    this.pendingInput = { ...EMPTY_DIRECT_INPUT, cameraMode: this.camera.currentMode };
  }

  /**
   * Registers an authoritative multiplayer online seat provider (wired by `MultiplayerSessionBridge`).
   * Used during `reset_match` so ONLY currently online seated members remain active and EVERY ghost,
   * offline, or vacated robot is wiped cleanly back to `未参战` (`isOnline=false, participated=false`).
   */
  setAuthoritativeOnlineSeatsProvider(provider: (() => ReadonlySet<number> | null) | null): void {
    this.authoritativeOnlineSeatsProvider = provider;
  }

  private syncAuthoritativeTickRobotPresence(robotId: number, online: boolean, participated: boolean): void {
    const robots = this.authoritativeMatchTick?.robots;
    if (!Array.isArray(robots)) return;
    const entry = robots.find((r) => r.robotId === robotId);
    if (!entry) return;
    entry.online = online;
    entry.hasEverJoined = participated;
    const hp = entry.hp ?? 0;
    const ejected = Boolean(entry.redCardEjected);
    entry.disabled = !online || hp <= 0 || ejected;
  }

  /**
   * Optional pre-referee armor hit filter (used by `MultiplayerSessionBridge` to prevent
   * mirrored remote projectiles from double-applying damage after an authoritative `HitReport`).
   */
  setArmorHitFilter(filter: ((hit: ArmorHitEvent0x0206) => boolean) | null): void {
    this.armorHitFilter = filter;
  }

  subscribeStepFrame(listener: (worldClockSec: number) => void): () => void {
    this.stepFrameListeners.add(listener);
    return () => {
      this.stepFrameListeners.delete(listener);
    };
  }

  subscribeShotFired(listener: ShotListener): () => void {
    this.shotFiredListeners.add(listener);
    return () => {
      this.shotFiredListeners.delete(listener);
    };
  }

  private notifyShotFired(shot: ProjectileInstance, policy: ShotPolicy): void {
    for (const listener of this.shotFiredListeners) {
      try { listener(shot, policy); } catch { /* isolate */ }
    }
  }

  subscribeArmorHit(listener: (hit: ArmorHitEvent0x0206) => void): () => void {
    this.armorHitListeners.add(listener);
    return () => {
      this.armorHitListeners.delete(listener);
    };
  }

  subscribeOverpowerTripped(listener: (robotId: number) => void): () => void {
    this.overpowerTrippedListeners.add(listener);
    return () => {
      this.overpowerTrippedListeners.delete(listener);
    };
  }

  /** A guest reports the trip and takes its penalty from the host's next snapshot. */
  applyLocalChassisOverpower(robotId: number): void {
    if (this.adjudicationSuspended || this.isSpectator || robotId !== this.localRobotId) return;
    if (!this.authoritativeMatchTick) {
      if (!this.referee.applyChassisOverpower(robotId)) return;
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
    for (const listener of this.overpowerTrippedListeners) {
      try { listener(robotId); } catch { /* isolate */ }
    }
  }

  /** Keep the layer immutable so an unchanged packet does not repaint the sight canvas. */
  setMcuCustomUiGraphics(graphics: readonly SightGraphicPrimitive[]): void {
    if (this.referee.setCustomUiGraphics(graphics)) this.telemetryDirty = true;
  }

  clearMcuCustomUiGraphics(): void {
    this.setMcuCustomUiGraphics([]);
  }

  setControlSource(source: ControlSource): void {
    if (this.controlSource === source) return;
    this.resetLocalControl();
    this.controlSource = source;
    this.physics.setExternalLocalPose(null, source === 'mcu');
    this.latestMatchSnapshot = this.buildMatchSnapshot();
  }

  private resetLocalControl(): void {
    this.providers[this.controlSource].reset?.();
    if (this.controlSource === 'mcu') {
      this.physics.setExternalEnergy(null);
      this.referee.clearCustomUiGraphics();
    }
    this.pendingInput = { ...EMPTY_DIRECT_INPUT, cameraMode: this.camera.currentMode };
    this.autoAimer.release();
    this.lastAutoAim = null;
    this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    this.fireTriggerBufferSec = 0;
    this.powerRuneKeyHeld = false;
    this.wasFirePrimaryHeld = false;
    this.semiAutoAutoAimArmed = false;
    this.wasAutoAimActiveLastStep = false;
    this.pendingRuneMask = 0;
    this.runeRetryClockSec = 0;
  }

  setMcuPoseSource(bridge: McuPoseBridge | undefined, descriptor?: McuPoseShmDescriptor | null): void {
    if (this.controlSource === 'mcu') this.providers.mcu.setPoseSource(bridge, descriptor);
  }

  clearMcuHilPose(): void {
    if (this.controlSource !== 'mcu') return;
    this.providers.mcu.reset();
    this.physics.setExternalLocalPose(null, true);
    this.setMcuTelemetry(null, []);
  }

  getMcuHilTelemetry(): McuHilPosePayload | null {
    return this.providers.mcu.getTelemetry();
  }

  private matchesLocalSeat(pose: ExternalLocalPose): boolean {
    return !this.disposed && !this.isSpectator && pose.robotId === this.localRobotId &&
      pose.profileId === this.localProfileId && pose.arenaId === this.arenaId;
  }

  setExternalLocalPose(pose: ExternalLocalPose | null): void {
    if (pose && !this.matchesLocalSeat(pose)) return;
    this.setControlSource(pose ? 'mcu' : 'direct');
    if (pose) this.providers.mcu.setPose(pose);
  }

  ingestMcuHilPose(pose: McuHilPosePayload, seed = false): boolean {
    if (this.controlSource !== 'mcu' || !this.matchesLocalSeat(pose)) return false;
    if (!pose.running) {
      this.clearMcuHilPose();
      return false;
    }
    return this.providers.mcu.ingest(pose, this, seed);
  }

  /** Commit both continuous fields before any discrete trip/shot event. Project on demand or at frame end. */
  setMcuTelemetry(energy: LocalChassisEnergyTelemetry | null, graphics?: readonly SightGraphicPrimitive[] | null): void {
    if (energy && energy.robotId !== this.localRobotId) return;
    if (this.physics.setExternalEnergy(energy)) this.telemetryDirty = true;
    if (energy && energy.robotId > 0) {
      this.referee.setRobotChassisTelemetry(energy.robotId, energy.powerW, energy.capacitorRatio);
    }
    if (graphics) this.setMcuCustomUiGraphics(graphics);
  }

  /**
   * Registers a physical projectile discharged by MCU HIL friction-wheel + feeder hardware:
   * updates barrel heat, allowed/reserve ammo, overheat/overspeed locks, muzzle speed, and spawns
   * the projectile in BallisticsEngine identically to native ArenaMcu -> Referee.TryFire(measuredDischarge: true).
   */
  applyMcuDischargedShot(
    robotId: number,
    origin: Vec3Tuple,
    velocity: Vec3Tuple,
    measuredSpeedMps = lengthVec3(velocity),
  ): ProjectileInstance | null {
    if (this.adjudicationSuspended || !(measuredSpeedMps > 0)) return null;
    const speed = recordedShotSpeed(lengthVec3(velocity), measuredSpeedMps);
    if (!Number.isFinite(speed) || speed <= 0.1) return null;

    const ammoType = this.getLauncherAmmoType(robotId);
    const permission = this.referee.tryFire(robotId, speed, {
      heavy: ammoType === '42mm', protectHeat: false, measuredDischarge: true,
    });
    if (!permission.allowed) return null;
    this.lastShotSpeedByRobot.set(robotId, speed);

    const shot = this.ballistics.spawnProjectile(
      robotId,
      { x: origin.x, y: origin.y, z: origin.z },
      { x: velocity.x / speed, y: velocity.y / speed, z: velocity.z / speed },
      speed,
      ammoType,
    );
    shot.velocity = { ...velocity };
    this.notifyShotFired(shot, { protectHeat: false, measuredSpeedMps: speed });
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Math.round(this.clockIsolator.worldClockSec * 1000));
    return shot;
  }

  /** Apply combat immediately. Project it once at the next simulation frame or explicit read. */
  invalidateRemoteCombat(): void {
    this.telemetryDirty = true;
    this.combatRenderDirty = true;
  }

  /**
   * Spawns a remote peer's projectile into the local ballistics simulation without dispersion
   * and without firing `shotFiredListeners` (strictly echo-free).
   */
  spawnRemoteProjectile(params: {
    shooterId: number;
    position: Vec3Tuple;
    velocity: Vec3Tuple;
    ammoType: ProjectileAmmoType;
    measuredSpeedMps?: number;
  }): ProjectileInstance {
    const speed = lengthVec3(params.velocity);
    if (params.shooterId > 0 && Number.isFinite(speed) && speed > 0.1) {
      this.lastShotSpeedByRobot.set(params.shooterId, recordedShotSpeed(speed, params.measuredSpeedMps));
    }
    const forward: Vec3Tuple =
      speed > 1e-6
        ? { x: params.velocity.x / speed, y: params.velocity.y / speed, z: params.velocity.z / speed }
        : { x: 1, y: 0, z: 0 };
    const shot = this.ballistics.spawnProjectile(
      params.shooterId,
      params.position,
      forward,
      speed,
      params.ammoType,
    );
    shot.velocity = { ...params.velocity };
    this.invalidateRemoteCombat();
    return shot;
  }

  /**
   * Registers a remote resting floor pellet into the local ballistics simulation for floor ammo visuals.
   */
  addRemoteRestingShot(params: {
    shooterId: number;
    position: Vec3Tuple;
    ammoType: ProjectileAmmoType;
  }, existing?: ProjectileInstance): ProjectileInstance {
    const shot = existing ?? this.ballistics.spawnProjectile(
      params.shooterId,
      params.position,
      { x: 1, y: 0, z: 0 },
      0,
      params.ammoType,
    );
    this.ballistics.setProjectileResting(shot, params.position);
    this.combatRenderDirty = true;
    return shot;
  }

  /**
   * Applies an inbound remote combat `HitReport` onto the local referee (authoritative on Host).
   */
  applyRemoteArmorHit(params: {
    attackerId: number;
    victimId: number;
    armorId: number;
    targetType: number;
    impactSpeedMps: number;
    hitPosXMm: number;
    hitPosYMm: number;
    ammoType: ProjectileAmmoType;
  }): void {
    const rawDmg = params.ammoType === '42mm' ? HERO_42MM_RAW_DAMAGE : INFANTRY_17MM_RAW_DAMAGE;
    const slot = params.victimId > 0 ? params.victimId % 100 : 0;
    if (params.targetType === 1 || slot === 12) {
      this.referee.hitPowerRune(
        params.attackerId,
        params.victimId,
        params.armorId,
        params.hitPosXMm,
        params.hitPosYMm,
        params.impactSpeedMps,
        params.ammoType === '17mm',
      );
    } else if (params.victimId > 0) {
      const team: 'red' | 'blue' = params.victimId < 100 ? 'red' : 'blue';
      if (slot === 11) {
        this.referee.applyOutpostDamage(team, rawDmg, params.attackerId);
      } else if (slot === 10) {
        this.referee.applyBaseDamage(team, rawDmg, params.attackerId);
      } else {
        this.referee.applyRobotDamage(params.attackerId, params.victimId, rawDmg);
      }
    }
    this.invalidateRemoteCombat();
  }

  /**
   * Applies (or clears with `null`) the Host's authoritative `MatchTick` onto a multiplayer client.
   * Continuously hydrates the underlying `RefereeEngine2027` so Host Migration mid-match preserves
   * exact stage, clock, scores, HP, territories, zones, power rune, and monotonic `resetSequence`.
   */
  applyAuthoritativeMatchTick(tick: MatchTickMsg | null): void {
    const prevStage = this.referee.currentStage;
    const previous = this.authoritativeMatchTick;
    this.authoritativeMatchTick = tick;
    if (!tick) this.referee.clearRuneCorrection();
    if (tick) {
      const preserveOnlineRobotId =
        !this.isSpectator && this.localRobotId > 0 && this.pilotedRobotIds.has(this.localRobotId)
          ? this.localRobotId
          : undefined;
      // Pre-apply infantry performance changes during practice stages so chassisPowerLimitWatts
      // updates cleanly alongside maxHp/heatLimit/coolingRate before exact tick hydration.
      if (Array.isArray(tick.robots) && this.referee.isPractice) {
        for (const tr of tick.robots) {
          const rid = tr?.robotId ?? 0;
          if (rid <= 0 || tr.customOverride || (tr.chassis === undefined && tr.weapon === undefined)) continue;
          const existing = this.referee.getRobotInternal(rid);
          if (!existing || existing.customPerformanceOverride) continue;
          const nextChassis =
            tr.chassis !== undefined ? (tr.chassis === 1 ? 'power' : 'health') : existing.chassisPriority;
          const nextWeapon =
            tr.weapon !== undefined ? (tr.weapon === 1 ? 'burst' : 'cooling') : existing.weaponPriority;
          if (nextChassis !== existing.chassisPriority || nextWeapon !== existing.weaponPriority) {
            this.referee.setPerformance(rid, nextChassis, nextWeapon);
          }
        }
      }
      this.referee.hydrateFromMatchTick(tick, {
        preserveOnlineRobotId,
        smoothRune: Boolean(previous?.rune && previous.resetSequence === tick.resetSequence),
      });
      if (prevStage !== MATCH_STAGE.InProgress && tick.stage === MATCH_STAGE.InProgress) {
        this.clearRecordedShotSpeeds();
      }
      if (typeof tick.resetSequence === 'number' && Number.isSafeInteger(tick.resetSequence)) {
        this.monotonicResetSequence = Math.max(this.monotonicResetSequence, tick.resetSequence);
      }
    }
    if (tick?.robots) {
      const fb = this.physics.getFallbackWorld();
      let removedAny = false;
      for (const r of tick.robots) {
        const rid = r.robotId ?? 0;
        if (rid <= 0 || (!this.isSpectator && rid === this.localRobotId)) continue;
        const refRobot = this.referee.getRobotInternal(rid);
        const hasPhysicsBody = fb.hasRobot(rid);
        const wantOnline = Boolean(r.online);
        if (wantOnline) {
          if (!hasPhysicsBody || !this.pilotedRobotIds.has(rid)) {
            const existingProfileId = this.physics.getRobotState(rid)?.profileId || refRobot?.profileId;
            this.setRemotePlayerOnline(rid, true, existingProfileId);
          }
        } else if (hasPhysicsBody || this.pilotedRobotIds.has(rid)) {
          this.pilotedRobotIds.delete(rid);
          fb.removeRobot(rid);
          removedAny = true;
        }
      }
      if (removedAny) {
        this.syncOnlinePositions();
      }
    }
    this.syncCollidableRobotsToPhysics();
    this.reconcileSpectatorCamera();
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Math.round(this.clockIsolator.worldClockSec * 1000));
  }

  private isRobotOnlineForCamera(robotId: number): boolean {
    if (!Number.isInteger(robotId) || robotId <= 0) return false;
    const tickRobot = this.authoritativeMatchTick?.robots?.find((r) => r.robotId === robotId);
    if (tickRobot !== undefined) {
      return Boolean(tickRobot.online);
    }
    return Boolean(this.referee.getRobotInternal(robotId)?.isOnline);
  }

  private reconcileSpectatorCamera(): void {
    if (!this.isSpectator) return;
    if (this.observedRobotId > 0 && !this.isRobotOnlineForCamera(this.observedRobotId)) {
      this.observedRobotId = 0;
      if (this.camera.currentMode === 1 || this.camera.currentMode === 2) {
        this.camera.setMode(3);
        this.pendingInput.cameraMode = 3;
      }
    } else if (
      this.observedRobotId <= 0 &&
      (this.camera.currentMode === 1 || this.camera.currentMode === 2)
    ) {
      this.camera.setMode(3);
      this.pendingInput.cameraMode = 3;
    }
  }

  getObservedRobotId(): number {
    return this.observedRobotId;
  }

  setSpectatorMode(spectator: boolean): void {
    if (spectator) this.setControlSource('direct');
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
    if (this.isSpectator) {
      if (mode === 1 || mode === 2) {
        if (!this.isRobotOnlineForCamera(this.observedRobotId)) {
          this.reconcileSpectatorCamera();
          return;
        }
      } else {
        this.observedRobotId = 0;
      }
    }
    this.camera.setMode(mode);
    this.pendingInput.cameraMode = mode;
    if (this.lastExternalInputCameraMode !== mode) {
      this.programmaticCameraLock = {
        targetMode: mode,
        ignoredOldMode: this.lastExternalInputCameraMode,
        remainingFrames: 6,
      };
    } else {
      this.programmaticCameraLock = null;
    }
    if (!this.isSpectator && mode !== 1 && mode !== 2) {
      this.autoAimer.release();
    } else if (this.isSpectator && (mode === 1 || mode === 2) && this.observedRobotId > 0) {
      this.spectatorCamera.recordAttachment(false, this.observedRobotId, mode);
    }
  }

  /**
   * Moves the FreeFly camera (Mode 5) directly to the 1:1 Native SimMaster prop preset
   * framing the requested prop and team side, without snapping back on stale polled input.
   */
  locatePropCamera(
    prop: ArenaPropLocateTarget,
    team: 'red' | 'blue',
  ): RenderFrameState['mainCamera'] {
    const preset = computePropLocateCameraPose(this.arenaId, prop, team, 68.0);
    const pose = this.camera.focusFreeCamera(preset.eye, preset.target, preset.fovDeg);
    this.pendingInput.cameraMode = 5;
    if (this.lastExternalInputCameraMode !== 5) {
      this.programmaticCameraLock = {
        targetMode: 5,
        ignoredOldMode: this.lastExternalInputCameraMode,
        remainingFrames: 6,
      };
    } else {
      this.programmaticCameraLock = null;
    }
    if (this.isSpectator) {
      this.observedRobotId = 0;
    }
    this.autoAimer.release();
    this.lastAutoAim = null;
    this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    this.latestRenderFrame = this.buildRenderFrame(Date.now(), pose);
    return pose;
  }

  setObservedRobotId(robotId: number): void {
    if (this.isSpectator && robotId > 0 && !this.isRobotOnlineForCamera(robotId)) {
      return;
    }
    this.observedRobotId = robotId > 0 ? robotId : 0;
    if (this.isSpectator && this.observedRobotId > 0 && (this.camera.currentMode === 1 || this.camera.currentMode === 2)) {
      this.spectatorCamera.recordAttachment(false, this.observedRobotId, this.camera.currentMode);
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
  }

  getArenaPropController(): ArenaPropController {
    return this.propController;
  }

  getArenaPropUiSnapshot(): ArenaPropUiSnapshot {
    return this.propController.getUiSnapshot(this.getLatestMatchSnapshot(), this.referee);
  }

  subscribeArenaProps(listener: (snapshot: ArenaPropUiSnapshot) => void): () => void {
    this.propListeners.add(listener);
    return () => {
      this.propListeners.delete(listener);
    };
  }

  private notifyArenaPropListeners(): void {
    if (this.propListeners.size === 0) return;
    const snap = this.getArenaPropUiSnapshot();
    for (const listener of this.propListeners) listener(snap);
  }

  applyPropCommand(cmd: ArenaPropCommand): ArenaPropUiSnapshot {
    const sideEffect = this.propController.applyCommand(cmd);
    if (cmd.type === 'setEnergySpec') {
      this.referee.setRuneDevice(cmd.team === 'blue' ? 1 : 0, cmd.isLarge ? 1 : 0, null, false, false);
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    } else if (cmd.type === 'resetDevice' && cmd.device === 'energy') {
      this.referee.setRuneDevice(cmd.team === 'blue' ? 1 : 0, null, null, false, true);
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
    if (sideEffect.refereeAction !== undefined && sideEffect.refereeValue !== undefined) {
      this.referee.applyCommand(sideEffect.refereeAction, undefined, sideEffect.refereeValue);
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    const uiSnap = this.getArenaPropUiSnapshot();
    this.notifyArenaPropListeners();
    return uiSnap;
  }

  applyPropOverride(patch: Partial<RenderPropState>): void {
    const refCommits = this.propController.applyRenderPropPatch(patch);
    if (refCommits.length > 0) {
      for (const c of refCommits) {
        this.referee.applyCommand(c.refereeAction, undefined, c.refereeValue);
      }
      this.latestMatchSnapshot = this.buildMatchSnapshot();
    }
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
  }

  clearPropOverrides(): void {
    this.propController.resetAll();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
  }

  /**
   * Opens the launching team's dart station hatch smoothly and applies 250 test dart damage
   * to the opponent's Outpost or Base, refreshing both MatchSnapshot and RenderFrame immediately.
   */
  launchDartTest(
    team: 'red' | 'blue',
    target: 'outpost' | 'base-fixed' | 'base-random' = 'outpost',
  ): void {
    const opponent: 'red' | 'blue' = team === 'red' ? 'blue' : 'red';
    this.propController.applyCommand({ type: 'setStationDoorSmooth', team, open: true });
    if (target === 'outpost') {
      this.referee.applyOutpostDamage(opponent, 250);
    } else {
      this.referee.applyBaseDamage(opponent, 250);
    }
    const snap = this.referee.getSnapshot();
    if (target === 'outpost' && this.propController.hasManualOverride(opponent, 'outpost')) {
      this.propController.applyCommand({
        type: 'setOutpostHp',
        team: opponent,
        hp: opponent === 'red' ? snap.redOutpostHp : snap.blueOutpostHp,
      });
    } else if (target !== 'outpost' && this.propController.hasManualOverride(opponent, 'base')) {
      this.propController.applyCommand({
        type: 'setBaseHp',
        team: opponent,
        hp: opponent === 'red' ? snap.redBaseHp : snap.blueBaseHp,
      });
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
  }

  getTeamFormation(team: FormationTeam): TeamStartingFormation {
    return { ...this.formations[team] };
  }

  getTeam3v3Formation(team: FormationTeam): Team3v3StartingFormation {
    return resolveTeam3v3Formation(this.formations, team);
  }

  getStartingFormations(): MatchStartingFormations {
    return {
      red: { ...this.formations.red },
      blue: { ...this.formations.blue },
      ...(this.formations.red3v3 ? { red3v3: { ...this.formations.red3v3 } } : {}),
      ...(this.formations.blue3v3 ? { blue3v3: { ...this.formations.blue3v3 } } : {}),
    };
  }

  setTeamFormation(
    team: FormationTeam,
    formation: Partial<TeamStartingFormation>,
  ): TeamStartingFormation {
    const prevSpawns = this.captureOnlineSpawnPoses();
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
    this.applyFormationChangeToPhysics(prevSpawns);
    this.notifyFormationListeners();
    return { ...next };
  }

  setTeam3v3Formation(
    team: FormationTeam,
    formation: Partial<Team3v3StartingFormation>,
  ): Team3v3StartingFormation {
    const prevSpawns = this.captureOnlineSpawnPoses();
    const current = resolveTeam3v3Formation(this.formations, team);
    const changedSlots = FORMATION_3V3_SLOT_KEYS.filter(
      (slot) => formation[slot] !== undefined && formation[slot] !== current[slot],
    );
    const next =
      changedSlots.length === 1
        ? assign3v3FormationSlotWithSwap(current, changedSlots[0], formation[changedSlots[0]]!)
        : normalizeTeam3v3Formation(team, { ...current, ...formation });
    const default3v3 = team === 'red' ? DEFAULT_RED_3V3_FORMATION : DEFAULT_BLUE_3V3_FORMATION;
    const key = team === 'red' ? 'red3v3' : 'blue3v3';
    const updated: MatchStartingFormations = { ...this.formations };
    if (formations3v3Equal(next, default3v3)) {
      delete updated[key];
    } else {
      updated[key] = next;
    }
    this.formations = updated;
    this.applyFormationChangeToPhysics(prevSpawns);
    this.notifyFormationListeners();
    return { ...next };
  }

  setFormationSlot(
    team: FormationTeam,
    slot: FormationSlotKey,
    robotId: number,
  ): TeamStartingFormation {
    const prevSpawns = this.captureOnlineSpawnPoses();
    const next = assignFormationSlotWithSwap(this.formations[team], slot, robotId);
    this.formations = {
      ...this.formations,
      [team]: next,
    };
    this.applyFormationChangeToPhysics(prevSpawns);
    this.notifyFormationListeners();
    return { ...next };
  }

  set3v3FormationSlot(
    team: FormationTeam,
    slot: Formation3v3SlotKey,
    robotId: number,
  ): Team3v3StartingFormation {
    const prevSpawns = this.captureOnlineSpawnPoses();
    const current = resolveTeam3v3Formation(this.formations, team);
    const next = assign3v3FormationSlotWithSwap(current, slot, robotId);
    const default3v3 = team === 'red' ? DEFAULT_RED_3V3_FORMATION : DEFAULT_BLUE_3V3_FORMATION;
    const key = team === 'red' ? 'red3v3' : 'blue3v3';
    const updated: MatchStartingFormations = { ...this.formations };
    if (formations3v3Equal(next, default3v3)) {
      delete updated[key];
    } else {
      updated[key] = next;
    }
    this.formations = updated;
    this.applyFormationChangeToPhysics(prevSpawns);
    this.notifyFormationListeners();
    return { ...next };
  }

  resetTeamFormation(team?: FormationTeam, arenaId?: ArenaId): MatchStartingFormations {
    const prevSpawns = this.captureOnlineSpawnPoses();
    if (arenaId === 'rmul2027_3v3') {
      const updated: MatchStartingFormations = { ...this.formations };
      if (!team || team === 'red') delete updated.red3v3;
      if (!team || team === 'blue') delete updated.blue3v3;
      this.formations = updated;
    } else if (arenaId === 'rmuc2027_7v7' || arenaId === 'lab_flat') {
      this.formations = team
        ? { ...this.formations, [team]: createDefaultTeamFormation(team) }
        : {
            ...this.formations,
            red: createDefaultTeamFormation('red'),
            blue: createDefaultTeamFormation('blue'),
          };
    } else {
      if (team) {
        const updated: MatchStartingFormations = {
          ...this.formations,
          [team]: createDefaultTeamFormation(team),
        };
        delete updated[team === 'red' ? 'red3v3' : 'blue3v3'];
        this.formations = updated;
      } else {
        this.formations = createDefaultMatchFormations();
      }
    }
    this.applyFormationChangeToPhysics(prevSpawns);
    this.notifyFormationListeners();
    return this.getStartingFormations();
  }

  private captureOnlineSpawnPoses(): Map<number, RobotSpawnPose> {
    const prev = new Map<number, RobotSpawnPose>();
    if (!this.hasStartedArenaOnce) return prev;
    for (const r of this.referee.getSnapshot().robots) {
      if (r.isOnline) prev.set(r.robotId, this.resolveSpawnPose(r.robotId));
    }
    return prev;
  }

  private applyFormationChangeToPhysics(prevSpawns: ReadonlyMap<number, RobotSpawnPose>): void {
    this.syncAssignedSpawnPosesToPhysics();
    if (!this.hasStartedArenaOnce || this.referee.currentStage !== MATCH_STAGE.NotStarted) return;
    let movedAny = false;
    for (const r of this.referee.getSnapshot().robots) {
      if (!r.isOnline) continue;
      const oldPose = prevSpawns.get(r.robotId);
      const nextPose = this.resolveSpawnPose(r.robotId);
      const changed =
        !oldPose ||
        Math.hypot(oldPose.position.x - nextPose.position.x, oldPose.position.y - nextPose.position.y) > 1e-4 ||
        Math.abs(oldPose.yawRad - nextPose.yawRad) > 1e-4;
      if (changed) {
        this.placeRobotAtSpawn(r.robotId, false);
        movedAny = true;
      }
    }
    if (movedAny) {
      this.syncOnlinePositions();
      this.latestMatchSnapshot = this.buildMatchSnapshot();
      this.latestRenderFrame = this.buildRenderFrame(Date.now());
    }
  }

  private syncAssignedSpawnPosesToPhysics(): void {
    for (const phys of this.physics.getAllRobotStates()) {
      this.physics.setAssignedSpawnPose(phys.robotId, this.resolveSpawnPose(phys.robotId));
    }
  }

  subscribeFormations(listener: (formations: MatchStartingFormations) => void): () => void {
    this.formationListeners.add(listener);
    return () => {
      this.formationListeners.delete(listener);
    };
  }

  resolveLivePose(robotId: number): RobotSpawnPose | null {
    if (this.disposed || this.isSpectator || this.localRobotId !== robotId) return null;
    const robot = this.physics.getRobotState(robotId);
    return robot ? { position: { ...robot.position }, yawRad: yawFromQuat(robot.orientation) } : null;
  }

  resolveSpawnPose(robotId: number): RobotSpawnPose {
    return resolveSessionSpawnPose(this.arenaId, robotId, this.formations);
  }

  setRemotePlayerOnline(
    robotId: number,
    online: boolean,
    profileId?: string,
    options?: { forceUnjoined?: boolean },
  ): void {
    if (!Number.isInteger(robotId) || robotId <= 0 || (online && isReservedAerialSeat(robotId))) return;
    if (online) {
      this.pilotedRobotIds.add(robotId);
      if (profileId) this.referee.setRobotProfile(robotId, profileId);
      this.referee.setRobotOnline(robotId, true);
      this.placeRobotAtSpawn(robotId, true);
      this.syncAuthoritativeTickRobotPresence(robotId, true, true);
    } else {
      this.pilotedRobotIds.delete(robotId);
      this.referee.setRobotOnline(robotId, false, options);
      this.physics.getFallbackWorld().removeRobot(robotId);
      const refRobot = this.referee.getRobotInternal(robotId);
      this.syncAuthoritativeTickRobotPresence(robotId, false, Boolean(refRobot?.participated));
    }
    this.syncOnlinePositions();
    this.reconcileSpectatorCamera();
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  /**
   * Authoritatively reconciles ALL non-local robots in `RefereeEngine2027`, `pilotedRobotIds`,
   * `PhysicsBridge`, and any cached `authoritativeMatchTick` overlay strictly against the live
   * multiplayer `room.members` roster:
   * - Online seated members (`onlineSeatIds`) -> online & spawned with matching profile;
   * - Offline members (`offlineSeatIds` / `knownMatchParticipantSeatIds`) in active match -> `离线` (`isOnline=false, participated=true`);
   * - Offline members in non-match stage (`NotStarted`, etc.) OR orphan/ghost robots (not owned by any member) -> `未参战` (`isOnline=false, participated=false`), physics body removed.
   */
  reconcileMultiplayerRobots(params: {
    onlineSeatIds: ReadonlySet<number>;
    offlineSeatIds: ReadonlySet<number>;
    knownMatchParticipantSeatIds?: ReadonlySet<number>;
    profileByRobotId?: ReadonlyMap<number, string | undefined>;
    vacantSeatProfile?: (robotId: number) => string | undefined;
    preserveForcedLogin?: boolean;
    forceResetToOnlineOnly?: boolean;
  }): { changed: boolean; removedRobotIds: number[]; spawnedRobotIds: number[] } {
    const localRobotId = this.isSpectator ? 0 : this.localRobotId;
    const stage = this.referee.currentStage;
    const isMatchActive =
      stage === MATCH_STAGE.InProgress ||
      stage === MATCH_STAGE.Settlement ||
      (stage === MATCH_STAGE.Paused && this.referee.pausedFromStage === MATCH_STAGE.InProgress);
    const forceUnjoinedAllUnowned = Boolean(params.forceResetToOnlineOnly) || !isMatchActive;

    const fb = this.physics.getFallbackWorld();
    const candidateIds = new Set<number>();
    for (const r of this.referee.getSnapshot().robots) candidateIds.add(r.robotId);
    for (const phys of this.physics.getAllRobotStates()) candidateIds.add(phys.robotId);
    for (const pid of this.pilotedRobotIds) candidateIds.add(pid);
    for (const oid of params.onlineSeatIds) candidateIds.add(oid);

    let changed = false;
    const removedRobotIds: number[] = [];
    const spawnedRobotIds: number[] = [];

    for (const rid of candidateIds) {
      if (!Number.isInteger(rid) || rid <= 0 || rid === localRobotId) continue;
      const refRobot = this.referee.getRobotInternal(rid);
      const isOnlineInRoster = params.onlineSeatIds.has(rid);
      const isForcedLogin = Boolean(
        params.preserveForcedLogin && !params.forceResetToOnlineOnly && refRobot?.forcedLogin,
      );

      const desiredProfile = isOnlineInRoster ? params.profileByRobotId?.get(rid) : params.vacantSeatProfile?.(rid);
      if (isOnlineInRoster || isForcedLogin) {
        if (isOnlineInRoster) this.pilotedRobotIds.add(rid);
        const hasPhys = fb.hasRobot(rid);
        if (!refRobot?.isOnline || !hasPhys) {
          if (desiredProfile) this.referee.setRobotProfile(rid, desiredProfile);
          if (!refRobot?.isOnline) this.referee.setRobotOnline(rid, true);
          this.placeRobotAtSpawn(rid, true);
          this.syncAuthoritativeTickRobotPresence(rid, true, true);
          changed = true;
          spawnedRobotIds.push(rid);
        } else if (desiredProfile && refRobot.profileId !== desiredProfile) {
          this.syncRemoteRobotProfile(rid, desiredProfile);
          changed = true;
        }
        continue;
      }

      // Not owned by any currently online member (and not a preserved forcedLogin robot):
      if (desiredProfile && refRobot && desiredProfile !== refRobot.profileId) {
        this.referee.setRobotProfile(rid, desiredProfile);
        changed = true;
      }
      const isKnownOfflineMember =
        params.offlineSeatIds.has(rid) || Boolean(params.knownMatchParticipantSeatIds?.has(rid));
      const keepAsOfflineMidMatch =
        !forceUnjoinedAllUnowned &&
        isMatchActive &&
        isKnownOfflineMember &&
        Boolean(refRobot?.participated);

      const wasPiloted = this.pilotedRobotIds.delete(rid);
      const hadPhys = fb.hasRobot(rid);
      if (hadPhys) fb.removeRobot(rid);

      const tickEntry = this.authoritativeMatchTick?.robots?.find((r) => r.robotId === rid);
      const tickWasWrong = Boolean(
        tickEntry &&
          (Boolean(tickEntry.online) !== false ||
            Boolean(tickEntry.hasEverJoined) !== keepAsOfflineMidMatch),
      );

      if (keepAsOfflineMidMatch) {
        const wasOnline = Boolean(refRobot?.isOnline);
        if (wasOnline) {
          this.referee.setRobotOnline(rid, false, { forceUnjoined: false });
        }
        this.syncAuthoritativeTickRobotPresence(rid, false, true);
        if (wasOnline || wasPiloted || hadPhys || tickWasWrong) {
          changed = true;
          removedRobotIds.push(rid);
        }
      } else {
        const needsClear = Boolean(
          refRobot && (refRobot.isOnline || refRobot.participated || refRobot.forcedLogin),
        );
        if (needsClear) {
          this.referee.setRobotOnline(rid, false, { forceUnjoined: true });
        }
        this.syncAuthoritativeTickRobotPresence(rid, false, false);
        if (needsClear || wasPiloted || hadPhys || tickWasWrong) {
          changed = true;
          removedRobotIds.push(rid);
        }
      }
    }

    if (changed) {
      this.syncOnlinePositions();
      this.reconcileSpectatorCamera();
      this.latestMatchSnapshot = this.buildMatchSnapshot();
      this.latestRenderFrame = this.buildRenderFrame(Date.now());
    }
    return { changed, removedRobotIds, spawnedRobotIds };
  }

  /**
   * Hot-swaps a remote robot's vehicle profile in place WITHOUT teleporting it back to spawn.
   * Updates `RefereeEngine2027` and `KinematicFallbackWorld` manifest/joints cleanly.
   */
  syncRemoteRobotProfile(robotId: number, profileId: string): void {
    if (!Number.isInteger(robotId) || robotId <= 0) return;
    if (!this.isSpectator && robotId === this.localRobotId) return;
    const cleanProfileId = typeof profileId === 'string' ? profileId.trim() : '';
    if (!cleanProfileId) return;

    const manifest = this.registry.getSync(cleanProfileId);
    const resolvedProfileId = this.registry.has(cleanProfileId) ? manifest.profileId : cleanProfileId;
    this.referee.setRobotProfile(robotId, resolvedProfileId);

    const fb = this.physics.getFallbackWorld();
    if (fb.hasRobot(robotId)) {
      const current = fb.getRobotState(robotId);
      if (!current || current.profileId !== manifest.profileId) {
        fb.setRobotManifest(robotId, manifest);
      }
    }

    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Math.round(this.clockIsolator.worldClockSec * 1000));
  }

  private notifyFormationListeners(): void {
    const snap = this.getStartingFormations();
    for (const listener of this.formationListeners) listener(snap);
  }

  private syncOnlinePositions(): void {
    this.syncCollidableRobotsToPhysics();
    const positions = collectOnlineRobotPositions(this.physics.getAllRobotStates(), this.referee);
    if (this.controlSource === 'mcu' && !this.providers.mcu.hasPose()) positions.delete(this.localRobotId);
    this.referee.updateField(positions);
  }

  private syncCollidableRobotsToPhysics(): void {
    this.physics.setCollidableRobotIds(this.referee.getCollidableRobotIds());
  }

  private resolveViewedCameraTarget() {
    const viewedRobotId = this.isSpectator ? this.observedRobotId : this.localRobotId;
    const viewedState = viewedRobotId > 0 ? this.physics.getRobotState(viewedRobotId) : null;
    const viewedManifest = viewedState ? this.registry.getSync(viewedState.profileId) : null;
    return { viewedRobotId, viewedState, viewedManifest };
  }

  applyRefereeCommand(action: string, targetId?: number, value?: number): void {
    if (this.adjudicationSuspended) return;
    const normalizedAction =
      action === 'set-robot-hp' || action === 'set_robot_hp' ? 'set-hp' : action;
    const resolvedTarget = targetId ?? (this.localRobotId > 0 ? this.localRobotId : 3);
    if (normalizedAction === 'pause-toggle') {
      if (this.getLatestMatchSnapshot().stage === MATCH_STAGE.Paused) {
        this.referee.resume();
      } else {
        this.referee.pause();
      }
    } else if (normalizedAction === 'trigger-rune-small') {
      this.propController.clearEnergyOverrideForLiveRune();
      this.referee.selectPracticeRune(resolvedTarget, false);
      this.referee.triggerPowerRune(resolvedTarget);
    } else if (normalizedAction === 'trigger-rune-large') {
      this.propController.clearEnergyOverrideForLiveRune();
      this.referee.selectPracticeRune(resolvedTarget, true);
      this.referee.triggerPowerRune(resolvedTarget);
    } else if (normalizedAction === 'teleport_spawn' || normalizedAction === 'teleport-spawn') {
      this.referee.applyCommand(normalizedAction, resolvedTarget, value);
      this.placeRobotAtSpawn(resolvedTarget, false);
      this.syncOnlinePositions();
    } else if (normalizedAction === 'force_login_robot' || normalizedAction === 'force-login-robot') {
      if (isReservedAerialSeat(resolvedTarget)) return;
      this.referee.applyCommand(normalizedAction, resolvedTarget, value);
      this.placeRobotAtSpawn(resolvedTarget, true);
      this.syncOnlinePositions();
    } else if (normalizedAction === 'reset_robot' || normalizedAction === 'reset-robot') {
      this.lastShotSpeedByRobot.delete(resolvedTarget);
      this.referee.resetRobot(resolvedTarget, { isPilotedPlayer: this.pilotedRobotIds.has(resolvedTarget) });
      if (!this.referee.getRobotInternal(resolvedTarget)?.isOnline) {
        this.physics.getFallbackWorld().removeRobot(resolvedTarget);
      } else {
        this.placeRobotAtSpawn(resolvedTarget, false);
      }
      this.syncOnlinePositions();
    } else if (normalizedAction === 'reset' || normalizedAction === 'reset_match' || normalizedAction === 'reset-match') {
      // In multiplayer, reconcile `pilotedRobotIds` strictly against currently online seated members
      // BEFORE resetting the referee so ZERO ghost/offline/vacated robots can ever survive `reset_match`!
      const authoritativeOnlineSeats = this.authoritativeOnlineSeatsProvider?.() ?? null;
      if (authoritativeOnlineSeats) {
        this.pilotedRobotIds.clear();
        for (const id of authoritativeOnlineSeats) {
          if (Number.isInteger(id) && id > 0) this.pilotedRobotIds.add(id);
        }
      }
      const savedProfiles = new Map<number, string>();
      for (const id of this.pilotedRobotIds) {
        const prof = this.referee.getRobotInternal(id)?.profileId;
        if (prof) savedProfiles.set(id, prof);
      }
      this.referee.resetMatch(this.pilotedRobotIds);
      const nextResetSeq = Math.max(
        this.monotonicResetSequence,
        this.referee.getSnapshot().resetSequence,
      );
      this.monotonicResetSequence = nextResetSeq;
      this.referee.setResetSequence(nextResetSeq);
      for (const [id, prof] of savedProfiles) this.referee.setRobotProfile(id, prof);
      this.resetTransientFieldRuntime(true);
      this.clearQueuedTransientInput();
      const fallback = this.physics.getFallbackWorld();
      for (const phys of this.physics.getAllRobotStates()) {
        if (!this.referee.getRobotInternal(phys.robotId)?.isOnline) fallback.removeRobot(phys.robotId);
      }
      for (const r of this.referee.getSnapshot().robots) {
        if (r.isOnline) this.placeRobotAtSpawn(r.robotId, false);
      }
      this.syncOnlinePositions();
      this.latestMatchSnapshot = this.buildMatchSnapshot();
      this.latestRenderFrame = this.buildRenderFrame(Date.now());
      for (const listener of this.matchResetListeners) {
        try { listener(nextResetSeq); } catch { /* isolate */ }
      }
    } else {
      const prevStage = this.referee.currentStage;
      this.referee.applyCommand(normalizedAction, resolvedTarget, value);
      if (normalizedAction === 'trigger-rune') {
        this.propController.clearEnergyOverrideForLiveRune();
      } else if (normalizedAction === 'set-red-base-hp') {
        this.propController.clearManualOverride('red', 'base');
      } else if (normalizedAction === 'set-blue-base-hp') {
        this.propController.clearManualOverride('blue', 'base');
      } else if (normalizedAction === 'set-red-outpost-hp') {
        this.propController.clearManualOverride('red', 'outpost');
      } else if (normalizedAction === 'set-blue-outpost-hp') {
        this.propController.clearManualOverride('blue', 'outpost');
      } else if (normalizedAction === 'destroy-outpost') {
        const isBlue = resolvedTarget === 2 || resolvedTarget >= 100;
        this.propController.clearManualOverride(isBlue ? 'blue' : 'red', 'outpost');
      }
      if (prevStage !== MATCH_STAGE.InProgress && this.referee.currentStage === MATCH_STAGE.InProgress) {
        this.resetTransientFieldRuntime(false);
      }
    }
    const postSnap = this.referee.getSnapshot();
    for (const r of postSnap.robots) {
      const rails = resolveRobotPowerRails(r, postSnap);
      this.physics.setChassisPowerLimit(
        r.robotId,
        r.chassisPowerLimitWatts,
        r.chassisCutSeconds,
        rails.chassisPowerOn,
        rails.gimbalPowerOn,
      );
    }
    this.syncCollidableRobotsToPhysics();
    this.reconcileSpectatorCamera();
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
  }

  private clearRecordedShotSpeeds(): void {
    this.lastShotSpeedByRobot.clear();
    this.referee.clearRecordedShotSpeeds();
  }

  private resolveRobotLastShotSpeed(robotId: number, fallbackSpeed?: number): number {
    if (this.lastShotSpeedByRobot.has(robotId)) {
      return this.lastShotSpeedByRobot.get(robotId) ?? 0;
    }
    return typeof fallbackSpeed === 'number' && Number.isFinite(fallbackSpeed) && fallbackSpeed > 0
      ? fallbackSpeed
      : 0;
  }

  private resetTransientFieldRuntime(clearPropOverrides: boolean): void {
    this.ballistics.clear();
    this.clearRecordedShotSpeeds();
    this.autoAimer.release();
    this.lastAutoAim = null;
    this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    this.lastArmorHits = [];
    this.fireCooldownSec = 0;
    this.fireTriggerBufferSec = 0;
    this.wasFirePrimaryHeld = false;
    this.semiAutoAutoAimArmed = false;
    this.pendingRuneMask = 0;
    this.runeRetryClockSec = 0;
    this.powerRuneKeyHeld = false;
    if (clearPropOverrides) {
      this.propController.matchReset();
    } else {
      // Match start (`InProgress`): strictly close dart station gates & clear warmup overrides
      this.propController.matchReset();
    }
    this.wasPropsAnimating = false;
    this.lastPropNotifyWorldSec = -1;
  }

  private clearQueuedTransientInput(): void {
    this.pendingInput.gimbalYawDeltaRad = 0;
    this.pendingInput.gimbalPitchDeltaRad = 0;
    this.pendingInput.wheelDelta = 0;
    this.pendingInput.jumpJustPressed = false;
    this.pendingInput.firePrimary = false;
    this.wasFirePrimaryHeld = false;
    this.semiAutoAutoAimArmed = false;
  }

  private placeRobotAtSpawn(robotId: number, avoidOverlap: boolean): void {
    this.syncCollidableRobotsToPhysics();
    const spawn = resolveNonOverlappingSpawnPose(
      this.arenaId, robotId, this.resolveSpawnPose(robotId),
      avoidOverlap, this.physics.getAllRobotStates(), this.referee,
    );
    const profileId = this.getSeatProfile(robotId);
    this.physics.spawnRobot(robotId, this.registry.getSync(profileId), spawn);
  }

  selectPracticeRune(large: boolean): void {
    const id = this.localRobotId > 0 ? this.localRobotId : 3;
    this.propController.clearEnergyOverrideForLiveRune();
    this.referee.selectPracticeRune(id, large);
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
  }

  setOrbitMenuActive(active: boolean, resetTime = false): void {
    this.camera.setOrbitMenuActive(active, resetTime);
  }

  /** Handles `Tab` key for Spectator camera cycling (no-op for logged-in players). */
  cycleSpectatorTarget(): boolean {
    const aliveOnline = sortRobotIdsOfficial(
      this.getLatestMatchSnapshot().robots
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
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    return true;
  }

  getLastArmorHits(): readonly ArmorHitEvent0x0206[] {
    return this.lastArmorHits;
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    const patch = selectedLauncherPatch(params, this.getLauncherAmmoType());
    this.personalParameters = { ...this.personalParameters, ...patch };
    this.applyEffectiveRobotParameters();
  }

  /** The whole room override is replaced on changes and removed on departure. */
  setRoomRobotParameters(params: Partial<RobotParameters> | null): void {
    this.roomParameters = params;
    this.applyEffectiveRobotParameters();
  }

  private applyEffectiveRobotParameters(): void {
    this.parameters = { ...this.personalParameters, ...this.roomParameters };
    this.parameters.autoAimFovDeg = normalizeAutoAimFovDeg(this.parameters.autoAimFovDeg);
    this.autoAimer.setConfiguredFovDeg(this.parameters.autoAimFovDeg);
    this.lastAutoAimTelemetry = {
      ...this.lastAutoAimTelemetry,
      fovDeg: this.parameters.autoAimFovDeg,
    };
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
    this.registry.register(pkg.manifest);
    this.customPackages.set(pkg.profileId, pkg);
    if (existing && existing !== pkg) existing.dispose();
  }

  /** Keep both the manifest and blob URLs of the previous package valid until seat activation succeeds. */
  async replaceLiveRobotPackage(pkg: LoadedRobotZipPackage, cameraMode: CameraMode): Promise<void> {
    const id = pkg.profileId;
    const seat = this.localRobotId;
    const previous = this.customPackages.get(id);
    const manifest = this.registry.getSync(id);
    this.registry.register(pkg.manifest);
    this.customPackages.set(id, pkg);
    try {
      await this.setLocalPlayerSeat(seat, id, cameraMode);
    } catch (error) {
      if (previous) this.customPackages.set(id, previous);
      else this.customPackages.delete(id);
      this.registry.register(manifest);
      if (!this.disposed && this.localRobotId === seat && this.localProfileId === id) {
        await this.setLocalPlayerSeat(seat, id, cameraMode);
      }
      throw error;
    }
    if (previous && previous !== pkg) previous.dispose();
  }

  async startArena(
    arenaId: ArenaId,
    venueId: VenueId,
    profileId: string,
    robotId: number,
    initialCameraMode?: CameraMode,
    options?: { minResetSequence?: number; slotVehicles?: SeatVehicles },
  ): Promise<void> {
    if (isReservedAerialSeat(robotId)) robotId = 0;
    const token = ++this.transitionToken;
    const wasPlayer = !this.isSpectator && this.localRobotId > 0;
    const prevResetSeq = Math.max(
      this.monotonicResetSequence,
      this.referee.getSnapshot().resetSequence,
    );
    const prevArenaId = this.arenaId;
    const hasExplicitMinReset =
      typeof options?.minResetSequence === 'number' && Number.isSafeInteger(options.minResetSequence);
    const nextResetSeq = hasExplicitMinReset
      ? Math.max(prevResetSeq, options!.minResetSequence!)
      : this.hasStartedArenaOnce && (prevArenaId !== arenaId || prevResetSeq > 0)
        ? prevResetSeq + 1
        : prevResetSeq;

    const localManifest = await this.registry.resolve(profileId);
    if (token !== this.transitionToken) return;

    this.resetLocalControl();
    if (robotId <= 0) this.controlSource = 'direct';
    this.arenaId = arenaId;
    this.ballistics.configureArena(this.arenaId);
    this.venueId = venueId;
    this.isSpectator = robotId <= 0;
    this.localRobotId = robotId > 0 ? robotId : 0;
    this.localProfileId = profileId;
    this.monotonicResetSequence = nextResetSeq;
    this.hasStartedArenaOnce = true;

    this.pilotedRobotIds.clear();
    this.referee = new RefereeEngine2027(arenaId, this.rng, {
      defaultRobotsOffline: true,
      initialResetSequence: nextResetSeq,
    });
    for (const [id, profile] of Object.entries(options?.slotVehicles ?? {})) {
      if (this.registry.has(profile)) this.referee.setRobotProfile(Number(id), profile);
    }
    if (this.localRobotId > 0) {
      this.pilotedRobotIds.add(this.localRobotId);
      this.referee.setRobotProfile(this.localRobotId, localManifest.profileId);
      this.referee.setRobotOnline(this.localRobotId, true);
    }

    this.ballistics.clear();
    this.lastShotSpeedByRobot.clear();
    this.clockIsolator.reset();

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
    const rawInitialMode: CameraMode =
      initialCameraMode ?? (this.isSpectator ? switchRes.targetMode : 1); // 1=FPV for player, 3=Broadcast for spectator
    const initialMode: CameraMode =
      this.isSpectator &&
      (rawInitialMode === 1 || rawInitialMode === 2) &&
      !this.isRobotOnlineForCamera(this.observedRobotId)
        ? 3
        : rawInitialMode;
    this.camera.setOrbitMenuActive(false);
    this.camera.configureArena(arenaId, initialMode);
    this.pendingInput = { ...EMPTY_DIRECT_INPUT, cameraMode: initialMode };
    this.lastExternalInputCameraMode = initialMode;
    this.programmaticCameraLock = null;

    this.fireCooldownSec = 0;
    this.propController.matchReset();
    this.wasPropsAnimating = false;
    this.lastPropNotifyWorldSec = -1;
    this.lastAutoAim = null;
    this.autoAimer.setConfiguredFovDeg(this.parameters.autoAimFovDeg);
    this.lastAutoAimTelemetry = createIdleAutoAimTelemetry(this.parameters.autoAimFovDeg);
    this.lastArmorHits = [];
    this.lastPhysicsError = null;
    this.authoritativeMatchTick = null;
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
        const pid = this.referee.getRobotInternal(entry.robotId)?.profileId ?? localManifest.profileId;
        additionalRobots.push({ robotId: entry.robotId, manifest: this.registry.getSync(pid) });
      }
    }

    const customPkg = this.customPackages.get(localManifest.profileId);
    await this.physics.loadArena(
      arenaId, primaryPhysicsId, localManifest, additionalRobots, customPkg,
    );
    if (token !== this.transitionToken) return;
    this.physics.setExternalLocalPose(null, this.controlSource === 'mcu');

    if (this.isSpectator) {
      this.physics.getFallbackWorld().removeRobot(primaryPhysicsId);
    } else {
      this.placeRobotAtSpawn(this.localRobotId, false);
      for (const extra of additionalRobots) this.placeRobotAtSpawn(extra.robotId, false);
    }

    this.syncOnlinePositions();
    const initialLocal =
      this.localRobotId > 0
        ? this.referee.getSnapshot().robots.find((r) => r.robotId === this.localRobotId)
        : undefined;
    if (initialLocal) {
      const policy = resolveLocalChassisPowerPolicy(
        arenaId,
        this.referee.currentStage,
        initialLocal,
        localManifest,
        this.parameters,
        this.referee.pausedFromStage,
      );
      this.physics.setChassisPowerLimit(
        this.localRobotId,
        policy.resolvedPowerLimitW,
        policy.cutSeconds,
        policy.drivePowered,
        policy.gimbalPowered,
      );
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
    this.notifyArenaPropListeners();
    for (const listener of this.arenaStartedListeners) {
      try { listener(arenaId); } catch { /* isolate */ }
    }
  }

  /**
   * Switches the local player's seat and/or robot profile mid-match WITHOUT wiping
   * `RefereeEngine2027` (preserves stage, match clock, scores, HP, gold, cards, buffs, territories).
   * Reloads the local robot's physics body, manifest, and capabilities cleanly.
   */
  async setLocalPlayerSeat(
    robotId: number,
    profileId?: string,
    cameraMode?: CameraMode,
    roomProfile?: string,
    transferredPose?: RemoteRobotMotionTarget,
  ): Promise<void> {
    if (isReservedAerialSeat(robotId)) return;
    const token = ++this.transitionToken;
    const nextIsSpectator = !Number.isInteger(robotId) || robotId <= 0;
    const nextRobotId = nextIsSpectator ? 0 : robotId;
    const changingVehicle = nextRobotId > 0 && !this.isSpectator && this.localRobotId === nextRobotId;
    const nextProfileId = roomProfile || (changingVehicle && profileId?.trim()) || this.getSeatProfile(nextRobotId);
    const prevRobotId = this.localRobotId;
    if (nextIsSpectator && this.controlSource === 'mcu') this.setControlSource('direct');
    else this.resetLocalControl();
    this.fireCooldownSec = 0;
    this.referee.clearCustomUiGraphics();

    if (nextIsSpectator) {
      if (prevRobotId > 0) {
        this.lastShotSpeedByRobot.delete(prevRobotId);
        this.referee.clearRecordedShotSpeeds(prevRobotId);
        this.pilotedRobotIds.delete(prevRobotId);
        this.referee.setRobotOnline(prevRobotId, false);
        this.physics.getFallbackWorld().removeRobot(prevRobotId);
        this.syncAuthoritativeTickRobotPresence(
          prevRobotId,
          false,
          Boolean(this.referee.getRobotInternal(prevRobotId)?.participated),
        );
      }
      this.isSpectator = true;
      this.localRobotId = 0;
      this.localProfileId = nextProfileId;
      this.observedRobotId = 0;
      this.setCameraMode(cameraMode ?? 3);
      this.syncOnlinePositions();
      this.latestMatchSnapshot = this.buildMatchSnapshot();
      this.latestRenderFrame = this.buildRenderFrame(Date.now());
      return;
    }

    const nextManifest = await this.registry.resolve(nextProfileId);
    if (this.disposed || token !== this.transitionToken) return;
    // An old HIL packet can arrive while loading a replacement vehicle asynchronously.
    if (this.providers.mcu.hasPose()) this.clearMcuHilPose();
    const currentPrevRobotId = this.localRobotId;
    const currentPrevIsSpectator = this.isSpectator;
    const existingAllStates = this.physics.getAllRobotStates();
    const inherited = transferredPose?.robotId === nextRobotId && transferredPose.position && transferredPose.orientation
      ? { ...transferredPose, position: transferredPose.position, orientation: transferredPose.orientation } : undefined;
    const existingLocalState = inherited ?? (
      currentPrevRobotId === nextRobotId && !currentPrevIsSpectator
        ? this.physics.getRobotState(nextRobotId)
        : null);

    if (currentPrevRobotId > 0 && currentPrevRobotId !== nextRobotId) {
      this.lastShotSpeedByRobot.delete(currentPrevRobotId);
      this.referee.clearRecordedShotSpeeds(currentPrevRobotId);
      this.pilotedRobotIds.delete(currentPrevRobotId);
      this.referee.setRobotOnline(currentPrevRobotId, false);
      this.physics.getFallbackWorld().removeRobot(currentPrevRobotId);
      this.syncAuthoritativeTickRobotPresence(
        currentPrevRobotId,
        false,
        Boolean(this.referee.getRobotInternal(currentPrevRobotId)?.participated),
      );
    }

    this.isSpectator = false;
    this.localRobotId = nextRobotId;
    this.localProfileId = nextManifest.profileId;
    this.observedRobotId = nextRobotId;
    this.pilotedRobotIds.add(nextRobotId);

    this.referee.setRobotProfile(nextRobotId, nextManifest.profileId);
    if (!this.referee.getRobotInternal(nextRobotId)?.isOnline) {
      this.referee.setRobotOnline(nextRobotId, true);
    }
    this.syncAuthoritativeTickRobotPresence(nextRobotId, true, true);

    const targetSpawn: RobotSpawnPose = existingLocalState
      ? {
          position: {
            x: existingLocalState.position.x,
            y: existingLocalState.position.y,
            z: existingLocalState.position.z,
          },
          yawRad: yawFromQuat(existingLocalState.orientation),
          gimbalWorldYawRad: existingLocalState.gimbalWorldYawRad,
          gimbalPitchRad: existingLocalState.gimbalPitchRad,
        }
      : resolveNonOverlappingSpawnPose(
          this.arenaId,
          nextRobotId,
          this.resolveSpawnPose(nextRobotId),
          true,
          this.physics.getAllRobotStates(),
          this.referee,
        );

    const otherOnlineRobots = existingAllStates
      .filter(
        (r) =>
          r.robotId !== nextRobotId &&
          r.robotId !== currentPrevRobotId &&
          Boolean(this.referee.getRobotInternal(r.robotId)?.isOnline),
      )
      .map((r) => ({
        robotId: r.robotId,
        manifest: this.registry.getSync(r.profileId),
        state: r,
      }));

    const customPkg = this.customPackages.get(nextManifest.profileId);
    const needsPhysicsReload = !this.physics.matchesLoadedScene(this.arenaId, nextManifest, customPkg);

    if (needsPhysicsReload) {
      await this.physics.loadArena(
        this.arenaId,
        nextRobotId,
        nextManifest,
        otherOnlineRobots.map((o) => ({ robotId: o.robotId, manifest: o.manifest })),
        customPkg,
      );
      if (this.disposed || token !== this.transitionToken) return;
      this.physics.spawnRobot(nextRobotId, nextManifest, targetSpawn);
      const fb = this.physics.getFallbackWorld();
      for (const other of otherOnlineRobots) {
        fb.setRobotPoseDirect(
          other.robotId,
          other.state.position,
          other.state.orientation,
          other.state.joints,
          other.state.linearVelocity,
          other.state.angularVelocity,
          {
            isGrounded: other.state.isGrounded,
            isFolded: other.state.isFolded,
            legHeightM: other.state.legHeightM,
          },
        );
      }
    } else {
      this.physics.activateLocalRobot(nextRobotId, nextManifest, targetSpawn);
    }
    this.physics.setExternalLocalPose(null, this.controlSource === 'mcu');
    if (inherited) {
      this.physics.getFallbackWorld().setRobotPoseDirect(nextRobotId, inherited.position, inherited.orientation,
        inherited.joints, inherited.linearVelocity, inherited.angularVelocity);
    }

    const localRef = this.referee
      .getSnapshot()
      .robots.find((r) => r.robotId === nextRobotId);
    if (localRef) {
      const policy = resolveLocalChassisPowerPolicy(
        this.arenaId,
        this.referee.currentStage,
        localRef,
        nextManifest,
        this.parameters,
        this.referee.pausedFromStage,
      );
      this.physics.setChassisPowerLimit(
        nextRobotId,
        policy.resolvedPowerLimitW,
        policy.cutSeconds,
        policy.drivePowered,
        policy.gimbalPowered,
      );
    }

    const nextCam: CameraMode =
      cameraMode ??
      (this.camera.currentMode === 1 || this.camera.currentMode === 2
        ? (this.camera.currentMode as CameraMode)
        : 1);
    this.setCameraMode(nextCam);

    this.syncOnlinePositions();
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  pushInput(input: DirectControlInput, sink?: ControlInputSink): void {
    if (this.adjudicationSuspended) return;
    const incomingMode = input.cameraMode;
    this.lastExternalInputCameraMode = incomingMode;
    let resolvedInput = input;
    if (this.programmaticCameraLock) {
      if (incomingMode === this.programmaticCameraLock.targetMode) {
        this.programmaticCameraLock = null;
      } else if (
        incomingMode === this.programmaticCameraLock.ignoredOldMode &&
        this.programmaticCameraLock.remainingFrames > 0
      ) {
        this.programmaticCameraLock.remainingFrames -= 1;
        resolvedInput = { ...input, cameraMode: this.programmaticCameraLock.targetMode };
      } else {
        this.programmaticCameraLock = null;
      }
    }
    const routed = this.providers[this.controlSource].routeInput(resolvedInput, sink);
    this.pendingInput = mergeDirectControlInput(this.pendingInput, routed);
  }

  sendPlayerAction(action: PlayerActionKind, amount?: number): void {
    if (this.adjudicationSuspended || this.isSpectator || this.localRobotId <= 0) return;
    let respawned = false;
    switch (action) {
      case 'buy-ammo':
        this.referee.buyAmmo(this.localRobotId, { amount });
        break;
      case 'buy-hp':
        this.referee.buyRemoteHealth(this.localRobotId);
        break;
      case 'confirm-respawn':
        if (this.referee.isPractice) {
          respawned =
            this.referee.respawnOutsideMatch(this.localRobotId) ||
            this.referee.beginRespawn(this.localRobotId);
        } else {
          respawned =
            this.referee.beginRespawn(this.localRobotId) ||
            this.referee.respawnOutsideMatch(this.localRobotId);
        }
        break;
      case 'buy-respawn':
        respawned = this.referee.buyRespawn(this.localRobotId).accepted;
        break;
      case 'remote-ammo':
        this.referee.buyAmmo(this.localRobotId, { remote: true, amount });
        break;
      case 'trigger-power-rune':
        this.propController.clearEnergyOverrideForLiveRune();
        this.referee.triggerPowerRune(this.localRobotId);
        this.latestRenderFrame = this.buildRenderFrame(Date.now());
        this.notifyArenaPropListeners();
        break;
      case 'upright-robot':
        this.physics.uprightRobot(this.localRobotId);
        break;
      case 'return-to-spawn':
        this.placeRobotAtSpawn(this.localRobotId, false);
        this.syncOnlinePositions();
        this.latestRenderFrame = this.buildRenderFrame(Date.now());
        break;
      case 'toggle-chassis-priority':
        this.referee.toggleChassisPriority(this.localRobotId);
        break;
      case 'toggle-weapon-priority':
        this.referee.toggleWeaponPriority(this.localRobotId);
        break;
    }
    if (respawned) {
      this.syncOnlinePositions();
      const postRespawnSnap = this.referee.getSnapshot();
      const revived = postRespawnSnap.robots.find((r) => r.robotId === this.localRobotId);
      if (revived) {
        const rails = resolveRobotPowerRails(revived, postRespawnSnap);
        this.physics.setChassisPowerLimit(
          revived.robotId,
          revived.chassisPowerLimitWatts,
          revived.chassisCutSeconds,
          rails.chassisPowerOn,
          rails.gimbalPowerOn,
        );
      }
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    if (respawned) {
      this.latestRenderFrame = this.buildRenderFrame(Date.now());
    }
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
    if (this.adjudicationSuspended || this.disposed || realDtSec <= 0 || !Number.isFinite(realDtSec)) return;

    const rawInput = consumePendingDirectInput(this.pendingInput);
    if (this.isSpectator) {
      this.reconcileSpectatorCamera();
      if (
        (rawInput.cameraMode === 1 || rawInput.cameraMode === 2) &&
        !this.isRobotOnlineForCamera(this.observedRobotId)
      ) {
        const fallbackMode: CameraMode =
          this.camera.currentMode === 4 || this.camera.currentMode === 5
            ? this.camera.currentMode
            : 3;
        rawInput.cameraMode = fallbackMode;
        this.pendingInput.cameraMode = fallbackMode;
      }
    }

    // Official Match Pause freezes simulation (physics, referee, ballistics, props, firing)
    // while keeping camera navigation responsive for Broadcast / TopDown / FreeFly inspection.
    if (this.referee.currentStage === MATCH_STAGE.Paused) {
      this.autoAimer.release();
      this.lastAutoAim = null;
      this.lastAutoAimTelemetry = this.autoAimer.telemetry;
      this.lastArmorHits = [];
      this.fireTriggerBufferSec = 0;
      this.wasFirePrimaryHeld = false;
      this.semiAutoAutoAimArmed = false;
      const { viewedRobotId, viewedState, viewedManifest } = this.resolveViewedCameraTarget();
      const activePhysicsId = this.localRobotId > 0 ? this.localRobotId : 0;
      const camOut = this.camera.update(realDtSec, rawInput, viewedState, viewedManifest, {
        isSpectator: this.isSpectator,
        pitchPivotWorldOverride:
          viewedRobotId === activePhysicsId ? this.physics.getLatestPitchPivotWorld() : undefined,
      });
      this.latestMatchSnapshot = this.buildMatchSnapshot();
      this.latestRenderFrame = this.buildRenderFrame(
        Math.round(this.clockIsolator.worldClockSec * 1000), camOut.mainCamera, camOut.industrialCamera,
      );
      return;
    }

    // 1. Authoritative world clock vs slow-host isolated local robot dt
    const tick = this.clockIsolator.tick(realDtSec, options?.measuredStepMs);
    const { worldDtSec, localRobotDtSec } = tick;

    // 2. Sync referee 3-rail power state, power limit, cut timer, collidable robot mask & live arena prop states before stepping
    this.syncCollidableRobotsToPhysics();
    const localRef = this.localRobotId > 0 ? this.referee.getRobotSnapshot(this.localRobotId) : undefined;
    const stage = this.referee.currentStage;
    const powerPolicy = resolveLocalChassisPowerPolicy(
      this.arenaId,
      stage,
      localRef,
      this.registry.getSync(this.localProfileId),
      this.parameters,
      this.referee.pausedFromStage,
    );
    const screenBlocked = Boolean(localRef && (localRef.screenBlockSeconds ?? 0) > 0);

    const canDriveRobot =
      this.controlSource === 'direct' &&
      !this.isSpectator &&
      this.localRobotId > 0 &&
      !screenBlocked &&
      stage !== MATCH_STAGE.Settlement &&
      (rawInput.cameraMode === 1 || rawInput.cameraMode === 2);
    if (localRef) {
      this.physics.setChassisPowerLimit(
        this.localRobotId,
        powerPolicy.resolvedPowerLimitW,
        powerPolicy.cutSeconds,
        powerPolicy.drivePowered,
        powerPolicy.gimbalPowered,
      );
    }
    this.physics.setPropsState(
      this.propController.toRenderPropState(this.referee.getArenaPropState(), this.referee),
    );

    // 4. Step PhysicsBridge (local robot at localRobotDtSec, remote robots at worldDtSec!)
    const activePhysicsId = this.localRobotId > 0 ? this.localRobotId : 0;
    const remoteMotion = this.providers.remote.step({ localRobotId: activePhysicsId, remoteMotion: options?.remoteMotion });
    const physOut = this.providers[this.controlSource].step({
      physics: this.physics, robotId: activePhysicsId, localDtSec: localRobotDtSec, worldDtSec,
      input: rawInput, canDrive: canDriveRobot, power: powerPolicy, remoteMotion,
    });
    if (options?.measuredStepMs === undefined) {
      this.clockIsolator.recordStepDuration(physOut.measuredStepMs, worldDtSec);
    }

    const localState = physOut.state;
    if (physOut.telemetryExpired) {
      this.physics.setExternalEnergy(null);
      this.referee.clearCustomUiGraphics();
    }
    if (localState && this.localRobotId > 0) {
      this.referee.setRobotChassisTelemetry(
        this.localRobotId, localState.chassisPowerWatts, localState.superCapEnergyRatio,
      );
    }
    if (physOut.localOverpowerTripped) this.applyLocalChassisOverpower(this.localRobotId);

    // 5. Advance authoritative 2027 Referee at 1.0x `worldDtSec` (NEVER slowed by local host!)
    if (!this.adjudicationSuspended) {
      this.syncOnlinePositions();
      if (this.localRobotId > 0 && this.referee.updatePowerRuneHold(this.localRobotId, this.powerRuneKeyHeld, worldDtSec)) {
        this.propController.clearEnergyOverrideForLiveRune();
      }
      this.referee.advance(worldDtSec);
    }
    if (stage !== MATCH_STAGE.InProgress && this.referee.currentStage === MATCH_STAGE.InProgress) {
      this.resetTransientFieldRuntime(false);
    }

    // 6. Update 7V7 rotating outpost, base petals, station doors, energy rune & tech core at 1.0x `worldDtSec`
    this.propController.step(this.arenaId, worldDtSec, this.referee);

    // 7. Determine viewed robot (local player or spectator observed target) & compute mounts
    const { viewedRobotId, viewedState, viewedManifest } = this.resolveViewedCameraTarget();
    const localManifest = this.registry.getSync(this.localProfileId);
    const pitchPivotOverride =
      viewedRobotId === activePhysicsId ? this.physics.getLatestPitchPivotWorld() : undefined;
    let camOut = this.camera.update(worldDtSec, rawInput, viewedState, viewedManifest, {
      isSpectator: this.isSpectator,
      pitchPivotWorldOverride: pitchPivotOverride,
    });

    // 8. Web Simple Auto-Aim (RMB hold or Auto-Aim toggle) & Primary Launcher Firing — Driving Modes ONLY!
    // Exact native ArenaCombatController.cs:206 parity: RMB only engages Auto-Aim gating when AutoAimMode != Off.
    const postLocalRef = canDriveRobot ? this.referee.getRobotSnapshot(this.localRobotId) : undefined;
    const postLocalRails = postLocalRef
      ? resolveRobotPowerRails(postLocalRef, {
          arenaId: this.referee.arenaId, stage: this.referee.currentStage, pausedFromStage: this.referee.pausedFromStage,
        })
      : { chassisPowerOn: false, gimbalPowerOn: false, shooterPowerOn: false };
    const postScreenBlocked = Boolean(postLocalRef && (postLocalRef.screenBlockSeconds ?? 0) > 0);
    const autoAimActive =
      canDriveRobot &&
      !postScreenBlocked &&
      postLocalRails.gimbalPowerOn &&
      this.parameters.autoAimMode !== 'off' &&
      Boolean(localState && camOut.mounts) &&
      (rawInput.fireSecondary || this.autoAimToggled);

    // Keep advancing the ballistic clock and resting rounds every frame. Only flight, aim
    // and a possible new discharge require armor plates, rune geometry and robot transforms.
    const needsTargets = autoAimActive ||
      (canDriveRobot && (rawInput.firePrimary || this.fireTriggerBufferSec > 0 || this.semiAutoAutoAimArmed)) ||
      this.ballistics.hasFlyingProjectiles;
    const targets = needsTargets ? assembleCombatTargets(
      this.arenaId, this.referee.getSnapshot(), this.physics.getAllRobotStates(), this.registry,
      this.propController, this.referee,
    ) : [];
    if (needsTargets && this.controlSource === 'mcu') {
      // A first shot after a quiet interval must see the current, already advanced gate/arm pose.
      this.physics.setPropsState(this.propController.toRenderPropState(this.referee.getArenaPropState(), this.referee));
    }

    // A new lit group clears the in-flight shot gate before this frame’s aim verification.
    const localRuneSide =
      this.localRobotId > 0 ? this.referee.getRuneSides()[this.localRobotId >= 100 ? 1 : 0] : null;
    const currentRuneLitMask =
      localRuneSide && localRuneSide.stage === RuneStage.Activating ? localRuneSide.lit : 0;
    if (currentRuneLitMask !== this.pendingRuneMask) {
      this.pendingRuneMask = 0;
    }

    if (autoAimActive && localState && camOut.mounts) {
      const viewportAspect =
        typeof window !== 'undefined' && window.innerHeight > 0 && window.innerWidth > 0
          ? clamp(window.innerWidth / window.innerHeight, 0.5, 4.0)
          : 16 / 9;
      const aimParams = buildAutoAimUpdateParams(
        localRobotDtSec,
        this.localRobotId,
        localState,
        localManifest,
        camOut.mounts,
        this.parameters,
        targets,
        this.arenaId,
        this.physics.getArenaCollider(),
        camOut.mainCamera,
        viewportAspect,
        this.ballistics.config,
      );
      aimParams.suppressRuneFire = this.pendingRuneMask !== 0 && tick.worldClockSec < this.runeRetryClockSec;
      const aimRes = this.autoAimer.update(aimParams);
      this.lastAutoAim = aimRes.solution;
      this.lastAutoAimTelemetry = aimRes.telemetry;
      if (aimRes.solution) {
        this.physics.setGimbalAngles(this.localRobotId, aimRes.nextYawRad, aimRes.nextPitchRad);
        const updatedLocal = this.physics.getRobotState(this.localRobotId);
        if (updatedLocal) {
          camOut = this.camera.update(0, rawInput, updatedLocal, localManifest, {
            isSpectator: false, pitchPivotWorldOverride: pitchPivotOverride,
          });
        }
      }
    } else {
      this.autoAimer.release();
      this.lastAutoAim = null;
      this.lastAutoAimTelemetry = this.autoAimer.telemetry;
    }

    const ammoType = resolveWeaponAmmoType(this.localRobotId, localManifest);
    const isHeavy = ammoType === '42mm';
    const isSemiAuto = isSemiAutoLauncher(ammoType);
    const firePrimaryPressed = canDriveRobot && rawInput.firePrimary;
    const firePrimaryRisingEdge = firePrimaryPressed && !this.wasFirePrimaryHeld;
    this.wasFirePrimaryHeld = firePrimaryPressed;

    // Never fire a stale buffered LMB click right when RMB auto-aim is released without holding LMB
    if (!autoAimActive && this.wasAutoAimActiveLastStep && !firePrimaryPressed) {
      this.fireTriggerBufferSec = 0;
      this.semiAutoAutoAimArmed = false;
    }
    this.wasAutoAimActiveLastStep = autoAimActive;

    this.fireCooldownSec = Math.max(0, this.fireCooldownSec - localRobotDtSec);
    // Only semi-auto launchers may keep an edge armed beyond this input frame.
    if (!isSemiAuto || !canDriveRobot || !postLocalRails.shooterPowerOn || postScreenBlocked) {
      this.fireTriggerBufferSec = 0;
      this.semiAutoAutoAimArmed = false;
    } else if (firePrimaryRisingEdge) {
      this.fireTriggerBufferSec = 0.14;
      this.semiAutoAutoAimArmed = autoAimActive;
    } else {
      this.fireTriggerBufferSec = Math.max(0, this.fireTriggerBufferSec - localRobotDtSec);
      if (!firePrimaryPressed || !autoAimActive) this.semiAutoAutoAimArmed = false;
    }
    // Exact native CombatTargets.CanShoot parity: while auto-aim (RMB) is active, LMB MUST wait for
    // a locked target AND forward-ballistic firePermitted === true (never fire when unlocked or rune burst suppressed!).
    const autoAimFireAllowed =
      !autoAimActive ||
      Boolean(this.lastAutoAimTelemetry.locked && this.lastAutoAim?.firePermitted);
    const triggerWantsFire = isSemiAuto
      ? this.fireTriggerBufferSec > 0 || (autoAimActive && this.semiAutoAutoAimArmed)
      : firePrimaryPressed;
    if (
      canDriveRobot &&
      !postScreenBlocked &&
      postLocalRails.shooterPowerOn &&
      !this.adjudicationSuspended &&
      triggerWantsFire &&
      localState &&
      camOut.mounts &&
      this.fireCooldownSec <= 1e-8 &&
      autoAimFireAllowed
    ) {
      const nominalSpeed = resolveMuzzleSpeedMps(isHeavy, this.parameters);
      const sampledVelocity = sampleDispersedVelocity(
        camOut.mounts.muzzleForward,
        nominalSpeed,
        {
          projectileSpeedRangeMps: this.parameters[LAUNCHER_FIELDS[ammoType].range],
          dispersionDistanceM: this.parameters.dispersionDistanceM,
        },
        this.rng,
      );
      // 1:1 native RoomCombat.cs:453 — round actual sampled speed to 4 decimals before referee check/recording.
      const actualSpeedMps = recordedShotSpeed(lengthVec3(sampledVelocity));
      const policy = {
        protectHeat: this.parameters.directControlHeatProtectionEnabled,
        measuredDischarge: false,
      };
      const perm = this.referee.tryFire(this.localRobotId, actualSpeedMps, { heavy: isHeavy, ...policy });
      if (perm.allowed) {
        this.fireTriggerBufferSec = 0;
        this.semiAutoAutoAimArmed = false;
        this.lastShotSpeedByRobot.set(this.localRobotId, actualSpeedMps);
        if (autoAimActive && this.lastAutoAim?.kind === 'power-rune-blade') {
          this.pendingRuneMask = currentRuneLitMask;
          this.runeRetryClockSec = tick.worldClockSec + this.lastAutoAim.flightTimeSeconds + 0.15;
        }
        const spawnedShot = this.ballistics.spawnProjectile(
          this.localRobotId,
          camOut.mounts.muzzlePosition,
          sampledVelocity,
          actualSpeedMps,
          ammoType,
        );
        spawnedShot.velocity = { ...sampledVelocity };
        this.notifyShotFired(spawnedShot, policy);
        this.fireCooldownSec = 1.0 / Math.max(0.5, this.parameters.directControlFireRateHz);
      }
    }

    // 9. Step 1 ms Ballistics at 1.0x `worldDtSec` and apply 2027 0x0206 hits to Referee
    const rawArmorHits = this.ballistics.step(worldDtSec, targets, computeBallisticsWorldBounds(this.arenaId));
    const armorHits = this.adjudicationSuspended ? [] : this.armorHitFilter
      ? rawArmorHits.filter((hit) => this.armorHitFilter!(hit))
      : rawArmorHits;
    this.lastArmorHits = armorHits;
    applyArmorHitsToReferee(armorHits, this.referee, (hit) => {
      this.onArmorHit?.(hit);
      for (const listener of this.armorHitListeners) {
        try { listener(hit); } catch { /* isolate */ }
      }
    });

    // 10. Publish updated snapshots (with live autoAimTelemetry & authoritative localChassisEnergy)
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(
      Math.round(tick.worldClockSec * 1000), camOut.mainCamera, camOut.industrialCamera,
    );

    for (const listener of this.stepFrameListeners) {
      try { listener(tick.worldClockSec); } catch { /* isolate */ }
    }

    const propsAnimatingNow = this.propController.isAnimating();
    if (
      propsAnimatingNow &&
      (this.lastPropNotifyWorldSec < 0 || tick.worldClockSec - this.lastPropNotifyWorldSec >= 0.05)
    ) {
      this.lastPropNotifyWorldSec = tick.worldClockSec;
      this.notifyArenaPropListeners();
    } else if (!propsAnimatingNow && this.wasPropsAnimating) {
      this.lastPropNotifyWorldSec = tick.worldClockSec;
      this.notifyArenaPropListeners();
    }
    this.wasPropsAnimating = propsAnimatingNow;
  }

  private buildMatchSnapshot(): WebMatchSnapshot {
    this.telemetryDirty = false;
    const localEnergy = !this.isSpectator && this.localRobotId > 0
      ? this.physics.getLocalEnergyTelemetry(this.localRobotId) : null;
    const rawBase = assembleWebMatchSnapshot(
      this.referee.getSnapshot(),
      this.lastAutoAimTelemetry,
      this.localRobotId,
      localEnergy,
    );
    const viewedRobotId = this.isSpectator ? this.observedRobotId : this.localRobotId;
    const enrichedBaseRobots = rawBase.robots.map((r) => {
      const lastShotSpeedMps = this.resolveRobotLastShotSpeed(r.robotId, r.lastShotSpeedMps);
      if (r.robotId === viewedRobotId) {
        const launcherCaliberMm: 17 | 42 = this.getLauncherAmmoType(r.robotId, r.profileId) === '42mm' ? 42 : 17;
        return { ...r, lastShotSpeedMps, launcherCaliberMm };
      }
      return lastShotSpeedMps === r.lastShotSpeedMps ? r : { ...r, lastShotSpeedMps };
    });
    const viewedRobotBase =
      viewedRobotId > 0 ? enrichedBaseRobots.find((r) => r.robotId === viewedRobotId) : undefined;
    const resolvedMuzzleSpeedMps =
      viewedRobotId > 0
        ? (viewedRobotBase?.lastShotSpeedMps ?? this.lastShotSpeedByRobot.get(viewedRobotId) ?? 0)
        : 0;
    const remoteSight = this.isSpectator ? this.providers.remote.getSight(viewedRobotId) : undefined;
    const base: WebMatchSnapshot = {
      ...rawBase,
      robots: enrichedBaseRobots,
      muzzleSpeedMps: remoteSight === undefined ? resolvedMuzzleSpeedMps : remoteSight?.muzzleSpeedMps ?? 0,
      customUiGraphics: this.isSpectator ? remoteSight?.graphics ?? [] : rawBase.customUiGraphics,
    };
    const tick = this.authoritativeMatchTick;
    if (!tick) return base;

    const buffsByRobot = new Map<number, typeof base.robots[number]['buffs']>();
    for (const b of tick.robotBuffs ?? []) {
      const rid = b.robotId ?? 0;
      if (rid <= 0) continue;
      const list = buffsByRobot.get(rid) ?? [];
      list.push({
        kind: b.buffKind ?? 0,
        value: b.value ?? 0,
        remainingSeconds: b.remainingSeconds ?? 0,
        totalSeconds: b.totalDurationSeconds ?? 0,
        sourceCode: b.sourceCode ?? 0,
        isSustainedActive: Boolean(b.sustainedActive),
      });
      buffsByRobot.set(rid, list);
    }

    const tickRobotMap = new Map<number, NonNullable<MatchTickMsg['robots']>[number]>();
    for (const tr of tick.robots ?? []) {
      if (typeof tr.robotId === 'number' && tr.robotId > 0) tickRobotMap.set(tr.robotId, tr);
    }

    const preserveLocalOnlineId =
      !this.isSpectator && this.localRobotId > 0 && this.pilotedRobotIds.has(this.localRobotId)
        ? this.localRobotId
        : 0;
    const mergedStage = (tick.stage !== undefined ? tick.stage : base.stage) as MatchStage;
    const mergedPausedFromStage =
      tick.pausedFromPhase !== undefined
        ? (tick.pausedFromPhase as MatchStage)
        : base.pausedFromStage;
    const robots = base.robots.map((r) => {
      const tr = tickRobotMap.get(r.robotId);
      if (!tr) {
        const rails = resolveRobotPowerRails(
          { ...r, chassisPowerOn: undefined, gimbalPowerOn: undefined, shooterPowerOn: undefined },
          { arenaId: base.arenaId, stage: mergedStage, pausedFromStage: mergedPausedFromStage },
        );
        return { ...r, ...rails };
      }
      const hp = tr.hp ?? r.hp;
      const maxHp = tr.maxHp ?? r.maxHp;
      const preserveLocal = preserveLocalOnlineId > 0 && r.robotId === preserveLocalOnlineId;
      const isOnline = preserveLocal
        ? true
        : tr.online !== undefined
          ? Boolean(tr.online) && !tr.isLoggedOut
          : tr.isLoggedOut === true
            ? false
            : r.isOnline;
      const isRedCardEjected = tr.redCardEjected !== undefined ? Boolean(tr.redCardEjected) : r.isRedCardEjected;
      const isAlive = hp > 0 && !isRedCardEjected;
      const isDisabled = preserveLocal
        ? (!isAlive || isRedCardEjected || (tr.chassisCutSeconds ?? r.chassisCutSeconds) > 0 || (tr.weaknessRemaining ?? r.weaknessRemainingSeconds) > 0)
        : (tr.disabled !== undefined ? Boolean(tr.disabled) : !isAlive || !isOnline);
      const mergedRobot = {
        ...r,
        hp,
        maxHp,
        level: tr.level ?? r.level,
        experience: tr.experience ?? r.experience,
        ammoRemaining: tr.ammoRemaining ?? r.ammoRemaining,
        ammoReserve: tr.reserve ?? r.ammoReserve,
        currentHeat: tr.currentHeat ?? r.currentHeat,
        heatLimit: tr.heatLimit ?? r.heatLimit,
        coolingRate:
          typeof tr.customCoolingRate === 'number' && Number.isFinite(tr.customCoolingRate)
            ? Math.max(0, tr.customCoolingRate)
            : (tr.cooling ?? r.coolingRate),
        chassisPowerWatts: tr.chassisPowerWatts ?? r.chassisPowerWatts,
        chassisPowerLimitWatts:
          typeof tr.chassisPowerLimitWatts === 'number' &&
          Number.isFinite(tr.chassisPowerLimitWatts) &&
          tr.chassisPowerLimitWatts > 0
            ? tr.chassisPowerLimitWatts
            : r.chassisPowerLimitWatts,
        hasCustomPerformanceOverride: Boolean(tr.customOverride),
        chassisCutSeconds: tr.chassisCutSeconds ?? r.chassisCutSeconds,
        overpowerRemainingSeconds: tr.overpowerRemainingSeconds ?? r.overpowerRemainingSeconds,
        respawnRemainingSeconds: tr.respawn ?? r.respawnRemainingSeconds,
        respawnTotalSeconds: tr.respawnTotal ?? r.respawnTotalSeconds,
        invulnerableSeconds: tr.invulnerable ?? r.invulnerableSeconds,
        weaknessRemainingSeconds: tr.weaknessRemaining ?? r.weaknessRemainingSeconds,
        readBarRespawn: tr.readBarRespawn ?? r.readBarRespawn,
        fireLockRemainingSeconds: tr.fireLockRemainingSeconds ?? r.fireLockRemainingSeconds,
        isAlive,
        isOnline,
        hasParticipated:
          tr.hasEverJoined !== undefined ? Boolean(tr.hasEverJoined) || isOnline : r.hasParticipated,
        isDisabled,
        isHeatLocked: tr.isHeatLocked !== undefined ? Boolean(tr.isHeatLocked) : r.isHeatLocked,
        isMatchFireLocked:
          tr.isMatchFireLocked !== undefined
            ? Boolean(tr.isMatchFireLocked)
            : tr.locked !== undefined
              ? Boolean(tr.locked)
              : r.isMatchFireLocked,
        isRedCardEjected,
        yellowCards: tr.yellowCards ?? r.yellowCards,
        screenBlockSeconds: isRedCardEjected ? 0 : (tr.screenBlockSeconds ?? r.screenBlockSeconds),
        inSupplyZone: tr.supply !== undefined ? Boolean(tr.supply) : r.inSupplyZone,
        damageDealt: tr.damage ?? r.damageDealt,
        kills: tr.kills ?? r.kills,
        rfidMask1: tr.rfidMask1 ?? tr.rfidMask_1 ?? r.rfidMask1,
        rfidMask2: tr.rfidMask2 ?? tr.rfidMask_2 ?? r.rfidMask2,
        captureSeconds: tr.captureSeconds ?? r.captureSeconds,
        captureHoldSeconds: tr.captureHoldSeconds ?? r.captureHoldSeconds,
        outOfCombatSeconds: tr.combat ?? r.outOfCombatSeconds,
        pendingAmmoDelaySeconds: tr.pendingAmmoDelay ?? r.pendingAmmoDelaySeconds,
        pendingAmmoAmount: tr.pendingAmmo ?? r.pendingAmmoAmount,
        pendingHealDelaySeconds: tr.pendingHealDelay ?? r.pendingHealDelaySeconds,
        pendingHealAmount: tr.pendingHealAmount ?? r.pendingHealAmount,
        deliverySeconds: tr.delivery ?? r.deliverySeconds,
        buffs: Array.isArray(tick.robotBuffs) ? (buffsByRobot.get(r.robotId) ?? []) : r.buffs,
      };
      const rails = resolveRobotPowerRails(
        {
          ...mergedRobot,
          chassisPowerOn: undefined,
          gimbalPowerOn: undefined,
          shooterPowerOn: tr.isMatchFireLocked || tr.locked ? false : undefined,
        },
        { arenaId: base.arenaId, stage: mergedStage, pausedFromStage: mergedPausedFromStage },
      );
      return {
        ...mergedRobot,
        ...rails,
      };
    });

    const rune = tick.rune
      ? {
          angleRad: base.rune.angleRad,
          direction: (tick.rune.direction === -1 ? -1 : 1) as 1 | -1,
          redStage: tick.rune.red?.stage ?? base.rune.redStage,
          blueStage: tick.rune.blue?.stage ?? base.rune.blueStage,
          redLitMask: tick.rune.red?.lit ?? base.rune.redLitMask,
          blueLitMask: tick.rune.blue?.lit ?? base.rune.blueLitMask,
          redRemainingSec: tick.rune.red?.remaining ?? base.rune.redRemainingSec,
          blueRemainingSec: tick.rune.blue?.remaining ?? base.rune.blueRemainingSec,
          isLarge: Boolean(tick.rune.red?.large || tick.rune.blue?.large || tick.rune.practiceLarge),
          isStopped: Boolean(tick.rune.stopped),
          redOpportunities: tick.rune.red?.opportunities ?? base.rune.redOpportunities,
          blueOpportunities: tick.rune.blue?.opportunities ?? base.rune.blueOpportunities,
          redLarge: tick.rune.red?.large ?? base.rune.redLarge,
          blueLarge: tick.rune.blue?.large ?? base.rune.blueLarge,
        }
      : base.rune;

    return {
      ...base,
      sequence: tick.sequence ?? base.sequence,
      resetSequence: tick.resetSequence ?? base.resetSequence,
      stage: (tick.stage !== undefined ? tick.stage : base.stage) as MatchStage,
      phaseRemainingSeconds: tick.phaseRemainingSeconds ?? base.phaseRemainingSeconds,
      elapsedSeconds: tick.elapsed ?? base.elapsedSeconds,
      redGold: tick.redGold ?? base.redGold,
      blueGold: tick.blueGold ?? base.blueGold,
      redBaseHp: tick.redBaseHp ?? base.redBaseHp,
      blueBaseHp: tick.blueBaseHp ?? base.blueBaseHp,
      redOutpostHp: tick.redOutpostHp ?? base.redOutpostHp,
      blueOutpostHp: tick.blueOutpostHp ?? base.blueOutpostHp,
      redScore: tick.redScore ?? base.redScore,
      blueScore: tick.blueScore ?? base.blueScore,
      redControl: tick.red?.control ?? base.redControl,
      blueControl: tick.blue?.control ?? base.blueControl,
      winnerTeam: (tick.winnerTeam !== undefined ? tick.winnerTeam : base.winnerTeam) as 0 | 1 | 2,
      winReasonCode: tick.winReasonCode ?? base.winReasonCode,
      currentRound: tick.currentRound ?? base.currentRound,
      totalRounds: tick.totalRounds ?? base.totalRounds,
      redOutpostRebuilds: tick.redRebuilds ?? base.redOutpostRebuilds,
      blueOutpostRebuilds: tick.blueRebuilds ?? base.blueOutpostRebuilds,
      robots,
      rune,
    };
  }

  drainRefereeEvents(): RefereeEvent[] {
    return this.referee.drainEvents();
  }

  getLatestRenderFrame(): RenderFrameState {
    if (this.combatRenderDirty) {
      this.latestRenderFrame = this.buildRenderFrame(Math.round(this.clockIsolator.worldClockSec * 1000));
    }
    return this.latestRenderFrame;
  }

  getLatestMatchSnapshot(): WebMatchSnapshot {
    if (this.telemetryDirty) this.latestMatchSnapshot = this.buildMatchSnapshot();
    return this.latestMatchSnapshot;
  }

  getPerformanceStats(): SimPerformanceStats {
    return this.clockIsolator.getStats(this.physics.engineBackend);
  }

  /**
   * Stops active arena simulation, cancels any in-flight arena load, clears transient
   * combat/ballistics state, releases the local robot seat, and terminates the MuJoCo WASM
   * worker cleanly while keeping the session reusable for future `startArena()` calls.
   */
  stopArena(): void {
    this.transitionToken += 1;
    this.resetLocalControl();
    this.controlSource = 'direct';
    this.providers.remote.reset();
    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    this.isSpectator = true;
    this.localRobotId = 0;
    this.observedRobotId = 0;
    this.pilotedRobotIds.clear();
    this.authoritativeMatchTick = null;
    this.ballistics.clear();
    this.lastShotSpeedByRobot.clear();
    this.clockIsolator.reset();
    this.lastAutoAimTelemetry = createIdleAutoAimTelemetry(this.parameters.autoAimFovDeg);
    this.lastArmorHits = [];
    this.fireCooldownSec = 0;
    this.pendingInput = { ...EMPTY_DIRECT_INPUT, cameraMode: 3 };
    this.lastExternalInputCameraMode = 3;
    this.programmaticCameraLock = null;
    this.camera.setOrbitMenuActive(true);
    this.physics.dispose();
    const fb = this.physics.getFallbackWorld();
    for (const r of fb.getAllRobotStates()) {
      fb.removeRobot(r.robotId);
    }
    this.latestMatchSnapshot = this.buildMatchSnapshot();
    this.latestRenderFrame = this.buildRenderFrame(Date.now());
  }

  dispose(): void {
    this.disposed = true;
    this.resetLocalControl();
    this.providers.remote.reset();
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

  private buildRenderFrame(
    timestampMs: number,
    mainCamera?: RenderFrameState['mainCamera'],
    industrialCamera?: RenderFrameState['industrialCamera'],
  ): RenderFrameState {
    this.combatRenderDirty = false;
    const matchSnap = this.getLatestMatchSnapshot();
    const { viewedState, viewedManifest } = this.resolveViewedCameraTarget();
    let resolvedCamera = mainCamera;
    let resolvedIndustrial = industrialCamera;
    if (!resolvedCamera) {
      const fallbackCam = this.camera.update(0, this.pendingInput, viewedState, viewedManifest, {
        isSpectator: this.isSpectator,
      });
      resolvedCamera = fallbackCam.mainCamera;
      resolvedIndustrial = resolvedIndustrial ?? fallbackCam.industrialCamera;
    }

    return assembleRenderFrameState(
      timestampMs, this.arenaId, this.venueId, this.camera.currentMode as CameraMode,
      resolvedCamera, resolvedIndustrial, this.physics.getAllRobotStates(), matchSnap,
      this.localRobotId, this.isSpectator, viewedState?.robotId, this.ballistics.getRenderProjectiles(),
      this.propController.toRenderPropState(matchSnap, this.referee),
      this.renderQuality,
    );
  }
}
