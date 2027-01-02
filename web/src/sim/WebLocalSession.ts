import { DEFAULT_VENUE_ID, parseVenueId } from '@/contracts/ISimulationSession';
import type {
  ArenaId, CameraMode, ControlSource, DirectControlInput, Formation3v3SlotKey, FormationSlotKey,
  FormationTeam, ISimulationSession, MatchStartingFormations, McuHilPosePayload, McuPoseBridge,
  McuPoseShmDescriptor, PlayerActionKind, RenderCameraPose, RenderFrameState, RenderPropState,
  RenderQualityConfig, SessionMode, SightGraphicPrimitive, Team3v3StartingFormation, TeamStartingFormation,
  Vec3Tuple, VenueId,
} from '@/contracts';
import type { MatchTickMsg, PropPoseStateMsg } from '@/net/ProtoCodec';
import type { ArenaPropCommand, ArenaPropUiSnapshot } from './ArenaPropController';
import type { ArenaPropLocateTarget } from './CameraStateMachine';
import type { ArmorHitEvent0x0206, ProjectileInstance } from './combat/BallisticsEngine';
import type { RemoteSight } from './control/RemotePeerControlProvider';
import type { ControlInputSink } from './control/RobotControlProvider';
import { lengthVec3 } from './math3d';
import type { RemoteRobotMotionTarget } from './physics/KinematicFallbackWorld';
import { LocalClockIsolator } from './physics/LocalClockIsolator';
import type { ExternalLocalPose, PhysicsBridge } from './physics/PhysicsBridge';
import { MATCH_STAGE } from './referee/RefereeEngine2027';
import { isReservedAerialSeat } from './referee/RuleSet2027';
import { RobotManifestRegistry } from './RobotManifestRegistry';
import type { LoadedRobotZipPackage } from './RobotZipLoader';
import type { SeatVehicles } from './seatVehicles';
import { FormationPlan } from './session/FormationPlan';
import { projectMatchTick, projectViewedRobot } from './session/matchProjection';
import type { RoomSeatRoster } from './session/roomPresence';
import { arenaResetSequence, SessionAuthority } from './session/SessionAuthority';
import { SessionCombat } from './session/SessionCombat';
import { SessionDrive } from './session/SessionDrive';
import { SessionFrames } from './session/SessionFrames';
import { SessionMatch } from './session/SessionMatch';
import type { HitFilter, RemoteHit, RemoteShot, RestingShot, ShotPolicy } from './session/SessionProjectiles';
import { SessionProps } from './session/SessionProps';
import { SessionRoster } from './session/SessionRoster';
import {
  browserCapabilities, browserControlLease, SessionRuntime, viewportAspect, type StepFrameOptions, type WebLocalSessionOptions,
} from './session/SessionRuntime';
import { SessionSignal } from './session/SessionSignal';
import { SessionVehicles } from './session/SessionVehicles';
import { SessionView } from './session/SessionView';
import {
  assembleCombatTargets, assembleRenderFrameState, assembleWebMatchSnapshot, EMPTY_DIRECT_INPUT,
  type LocalChassisEnergyTelemetry, type WebMatchSnapshot,
} from './sessionFrameAssembler';
import type { RobotParameters } from './types';

export { ArenaPropController, arenaPropCommandToProto } from './ArenaPropController';
export type { ArenaPropDeviceId, ArenaPropSpinDir, ArenaPropTeamSide } from './ArenaPropController';
export type { ArenaPropCommand, ArenaPropLocateTarget, ArenaPropUiSnapshot, LocalChassisEnergyTelemetry,
  ShotPolicy, StepFrameOptions, WebLocalSessionOptions, WebMatchSnapshot };

/** Coordinates arena lifetime and the order of physics, referee, combat, camera and snapshot updates. */
export class WebLocalSession implements ISimulationSession {
  readonly mode: SessionMode = 'web-local';
  private legacyOnArmorHit?: (hit: ArmorHitEvent0x0206) => void;

  get onArmorHit(): ((hit: ArmorHitEvent0x0206) => void) | undefined {
    return (hit: ArmorHitEvent0x0206) => {
      this.combat.rounds.hit.emit(hit);
      this.legacyOnArmorHit?.(hit);
    };
  }

  set onArmorHit(handler: ((hit: ArmorHitEvent0x0206) => void) | undefined) {
    this.legacyOnArmorHit = handler;
  }

  private readonly runtime: SessionRuntime;
  private readonly physics: PhysicsBridge;
  private readonly registry: RobotManifestRegistry;
  private readonly clock = new LocalClockIsolator();
  private readonly authority = new SessionAuthority();
  private readonly formations = new FormationPlan(previous => {
    if (this.roster.reposition(previous)) this.frames.publish();
  });
  private readonly roster: SessionRoster;
  private readonly vehicles: SessionVehicles;
  private readonly view: SessionView;
  private readonly props: SessionProps;
  private readonly drive: SessionDrive;
  private readonly combat: SessionCombat;
  private readonly started = new SessionSignal<[ArenaId]>();
  private readonly stepped = new SessionSignal<[number]>();
  private readonly tripped = new SessionSignal<[number]>();
  private readonly match: SessionMatch;
  private venueId: VenueId;
  private readonly frames = new SessionFrames(
    () => this.buildMatchSnapshot(),
    (time, match, cameras) => this.buildRenderFrame(time, match, cameras),
    () => this.worldMs,
  );

  constructor(options: WebLocalSessionOptions = {}) {
    const rng = options.rng ?? Math.random;
    this.venueId = parseVenueId(options.initialVenueId) ?? DEFAULT_VENUE_ID;
    this.registry = new RobotManifestRegistry(options.assetBaseUrl);
    this.runtime = new SessionRuntime(options, () => this.roster.arenaId);
    this.physics = this.runtime.physics;
    this.roster = new SessionRoster(options, rng, this.registry, this.physics, this.authority,
      this.formations, () => this.drive.waitingForPose);
    this.drive = new SessionDrive(options, this.roster, this.physics, this.registry);
    this.vehicles = new SessionVehicles(this.registry, this.physics, this.roster, this.runtime.useWorker, () => this.drive.isMcu);
    this.view = new SessionView(options, this.roster, this.physics, this.registry);
    this.props = new SessionProps(rng, this.roster, this.frames, () => this.getArenaPropUiSnapshot());
    this.combat = new SessionCombat(this.roster, this.drive, this.physics, this.registry,
      this.props.controller, this.authority, rng, hit => this.legacyOnArmorHit?.(hit));
    this.match = new SessionMatch(this.roster, this.authority, this.props, this.frames,
      this.physics, this.drive, this.view, this.combat);
    this.frames.publish(0);
    if (options.autoRunLoop) this.runtime.start(dt => this.stepFrame(dt));
  }

  getCapabilities() { return browserCapabilities(); }
  getControlLease() { return browserControlLease(); }
  getRefereeEngine() { return this.roster.referee; }
  getBallisticsEngine() { return this.combat.rounds.engine; }
  getClockIsolator() { return this.clock; }
  getPhysicsBridge() { return this.physics; }
  getPhysicsError() { return this.runtime.error; }
  getPerformanceStats() { return this.clock.getStats(this.physics.engineBackend); }
  drainRefereeEvents() { return this.roster.referee.drainEvents(); }
  getArenaId() { return this.roster.arenaId; }
  getTransitionToken() { return this.vehicles.token; }
  getLocalRobotId() { return this.roster.localRobotId; }
  getLocalProfileId() { return this.roster.localProfileId; }
  getRobotManifest(id: string) { return this.registry.getSync(id); }
  hasVehicle(id: string) { return this.registry.has(id); }
  getSeatProfile(id: number) { return this.roster.seatProfile(id); }
  getSeatVehicles() { return this.roster.vehicles(); }
  getLauncherAmmoType(id = this.roster.localRobotId, profile?: string) { return this.roster.launcher(id, profile); }
  getRobotParameters(id = this.roster.localRobotId, profile?: string) { return this.drive.parametersFor(id, profile); }
  registerCustomRobotPackage(pkg: LoadedRobotZipPackage) { this.vehicles.register(pkg); }
  replaceLiveRobotPackage(pkg: LoadedRobotZipPackage, mode: CameraMode) {
    return this.vehicles.replace(pkg, mode, (id, profile, camera) => this.setLocalPlayerSeat(id, profile, camera));
  }

  subscribeArenaStarted(listener: (id: ArenaId) => void) { return this.started.subscribe(listener); }
  subscribeMatchReset(listener: (sequence: number) => void) { return this.match.reset.subscribe(listener); }
  subscribeStepFrame(listener: (worldSec: number) => void) { return this.stepped.subscribe(listener); }
  subscribeOverpowerTripped(listener: (id: number) => void) { return this.tripped.subscribe(listener); }
  subscribeArmorHit(listener: (hit: ArmorHitEvent0x0206) => void) { return this.combat.rounds.hit.subscribe(listener); }
  subscribeShotFired(listener: (shot: ProjectileInstance, policy: ShotPolicy) => void) {
    return this.combat.rounds.fired.subscribe(listener);
  }

  async startArena(
    arenaId: ArenaId, venueId: VenueId, profileId: string, robotId: number, initialMode?: CameraMode,
    options?: { minResetSequence?: number; slotVehicles?: SeatVehicles },
  ): Promise<void> {
    if (isReservedAerialSeat(robotId)) robotId = 0;
    const token = this.vehicles.advanceGeneration();
    const wasPlayer = !this.roster.isSpectator && this.roster.localRobotId > 0;
    const sequence = arenaResetSequence(this.getMonotonicResetSequence(), this.roster.hasStarted,
      this.roster.arenaId, arenaId, options?.minResetSequence);
    const manifest = await this.registry.resolve(profileId);
    if (token !== this.vehicles.token) return;

    this.resetControl(robotId <= 0 ? 'direct' : undefined);
    this.venueId = parseVenueId(venueId) ?? venueId;
    this.roster.start(arenaId, sequence, robotId, profileId, manifest.profileId, options?.slotVehicles);
    this.combat.rounds.engine.configureArena(arenaId);
    this.combat.resetArena();
    this.clock.reset();
    this.view.start(wasPlayer, this.roster.referee.getSnapshot(), initialMode);
    this.props.resetMatch();
    this.authority.enterArena(sequence);
    this.runtime.clearError();
    const scene = this.vehicles.prepareArena(manifest);
    scene.activate();
    this.roster.syncPositions();
    this.drive.initializePower(manifest);
    this.frames.publish();
    this.props.notify();
    this.started.emit(arenaId);
  }

  /** Seat transfers preserve the match and recompile physics only when the vehicle geometry changes. */
  async setLocalPlayerSeat(
    robotId: number, profileId?: string, mode?: CameraMode, roomProfile?: string, transfer?: RemoteRobotMotionTarget,
  ): Promise<void> {
    if (isReservedAerialSeat(robotId)) return;
    const token = this.vehicles.advanceGeneration();
    const id = Number.isInteger(robotId) && robotId > 0 ? robotId : 0;
    const profile = this.vehicles.seatProfile(id, profileId, roomProfile);
    if (!id && this.drive.isMcu) this.setControlSource('direct');
    else this.resetControl();
    this.combat.resetSeat();
    this.roster.referee.clearCustomUiGraphics();

    const manifest = id ? await this.registry.resolve(profile) : undefined;
    if (manifest && (this.vehicles.disposed || token !== this.vehicles.token)) return;
    if (manifest && this.drive.mcu.hasPose()) this.clearMcuHilPose();
    const previous = this.roster.localRobotId;
    if (previous > 0 && previous !== id) this.combat.rounds.forgetSpeed(previous);
    this.view.bindSeat(id);
    if (manifest) {
      const scene = this.vehicles.prepareSeat(id, manifest, transfer);
      scene.activate();
      this.drive.initializePower(manifest);
    } else {
      this.roster.changeSeat(0, profile);
    }
    this.setCameraMode(mode ?? this.view.defaultSeatMode);
    this.roster.syncPositions();
    this.frames.publish();
  }

  getStartingFormations() { return this.formations.snapshot(); }
  getTeamFormation(team: FormationTeam) { return this.formations.team(team); }
  getTeam3v3Formation(team: FormationTeam) { return this.formations.team3v3(team); }
  setStartingFormations(value: MatchStartingFormations) { return this.formations.replace(value); }
  setTeamFormation(team: FormationTeam, patch: Partial<TeamStartingFormation>) { return this.formations.update(team, patch); }
  setTeam3v3Formation(team: FormationTeam, patch: Partial<Team3v3StartingFormation>) {
    return this.formations.update3v3(team, patch);
  }
  setFormationSlot(team: FormationTeam, slot: FormationSlotKey, id: number) { return this.formations.assign(team, slot, id); }
  set3v3FormationSlot(team: FormationTeam, slot: Formation3v3SlotKey, id: number) {
    return this.formations.assign3v3(team, slot, id);
  }
  resetTeamFormation(team?: FormationTeam, arena?: ArenaId) { return this.formations.reset(team, arena); }
  subscribeFormations(listener: (value: MatchStartingFormations) => void) { return this.formations.subscribe(listener); }
  resolveLivePose(id: number) { return this.vehicles.livePose(id); }
  resolveSpawnPose(id: number) { return this.formations.spawn(this.roster.arenaId, id); }

  getCameraStateMachine() { return this.view.camera; }
  getSpectatorCameraStateMachine() { return this.view.spectator; }
  getObservedRobotId() { return this.view.observedRobotId; }
  isSpectatorMode() { return this.roster.isSpectator; }
  setRenderQuality(quality: Partial<RenderQualityConfig>) { this.view.setQuality(quality); }
  setOrbitMenuActive(active: boolean, resetTime = false) { this.view.camera.setOrbitMenuActive(active, resetTime); }
  setSpectatorMode(spectator: boolean): void {
    if (spectator) this.setControlSource('direct');
    this.roster.setSpectator(spectator);
    if (spectator) this.combat.releaseTracking();
    this.view.selectDefault();
  }

  setCameraMode(mode: CameraMode): void {
    const previous = this.view.camera.currentMode;
    this.view.setMode(mode);
    if (mode === 3 || mode === 4 || (previous !== mode && (previous >= 3 || mode >= 3))) this.view.discardInput();
    if (!this.roster.isSpectator && mode !== 1 && mode !== 2) this.combat.releaseTracking();
  }

  locatePropCamera(prop: ArenaPropLocateTarget, team: 'red' | 'blue'): RenderCameraPose {
    const pose = this.view.locate(prop, team);
    this.combat.releaseAim();
    this.frames.refreshRender({ mainCamera: pose });
    return pose;
  }

  setObservedRobotId(id: number): void {
    if (this.view.observe(id)) this.frames.refreshMatch();
  }

  cycleSpectatorTarget(): boolean {
    if (!this.view.cycle(this.getLatestMatchSnapshot())) return false;
    this.frames.refreshMatch();
    return true;
  }

  getArenaPropController() { return this.props.controller; }
  getArenaPropUiSnapshot() { return this.props.controller.getUiSnapshot(this.getLatestMatchSnapshot(), this.roster.referee); }
  subscribeArenaProps(listener: (snapshot: ArenaPropUiSnapshot) => void) { return this.props.subscribe(listener); }
  exportPropStates() { return this.props.controller.exportPropStates(); }
  applyPropPoseState(state: PropPoseStateMsg) { return this.props.applyPose(state); }
  hydrateFromPropStates(states: readonly PropPoseStateMsg[]) { return this.props.hydrate(states); }
  applyPropCommand(command: ArenaPropCommand) { return this.props.command(command); }
  applyPropOverride(patch: Partial<RenderPropState>) { this.props.override(patch); }
  clearPropOverrides() { this.props.clearOverrides(); }
  launchDartTest(team: 'red' | 'blue', target: 'outpost' | 'base-fixed' | 'base-random' = 'outpost'): void {
    this.props.launchDart(team, target);
  }

  getMonotonicResetSequence() { return this.authority.resetSequence(this.roster.referee); }
  syncResetSequence(minimum: number) { this.authority.syncSequence(this.roster.referee, minimum); }
  setAuthorityGuard(blocked?: () => boolean) { this.authority.setGuard(blocked); }
  setAdjudicationSuspended(suspended: boolean) {
    if (this.authority.setSuspended(suspended)) this.view.discardInput();
  }
  setAuthoritativeOnlineSeatsProvider(provider: (() => ReadonlySet<number> | null) | null) { this.match.onlineSeats = provider; }

  applyAuthoritativeMatchTick(tick: MatchTickMsg | null): void {
    const { referee, localOnlineId } = this.roster;
    const wasInMatch = referee.isInMatch;
    this.authority.hydrate(referee, tick, localOnlineId);
    if (!wasInMatch && referee.isInMatch) this.combat.rounds.clearSpeeds(referee);
    if (tick?.robots) this.roster.applyTickPresence(tick, (id, profile) => this.setRemotePlayerOnline(id, true, profile));
    this.roster.syncColliders();
    this.view.reconcile();
    this.frames.publish(this.worldMs);
  }

  setRemoteMotionProvider(provider: (() => readonly RemoteRobotMotionTarget[]) | null): void {
    if (provider) this.drive.remote.bind(provider);
    else {
      this.drive.remote.reset();
      if (this.roster.isSpectator) this.frames.refreshMatch();
    }
  }
  setRemoteSight(id: number, sight: RemoteSight | null): void {
    this.drive.remote.setSight(id, sight);
    if (this.roster.isSpectator && this.view.observedRobotId === id) this.frames.refreshMatch();
  }
  setRemotePlayerOnline(id: number, online: boolean, profile?: string, options?: { forceUnjoined?: boolean }): void {
    if (!this.roster.setRemote(id, online, profile, options)) return;
    this.view.reconcile();
    this.frames.publish();
  }
  syncRemoteRobotProfile(id: number, profile: string): void {
    if (this.roster.updateRemoteProfile(id, profile)) this.frames.publish(this.worldMs);
  }
  reconcileMultiplayerRobots(seats: RoomSeatRoster) {
    const result = this.roster.reconcile(seats, (id, profile) => this.syncRemoteRobotProfile(id, profile));
    if (result.changed) {
      this.view.reconcile();
      this.frames.publish();
    }
    return result;
  }

  getLastAutoAimSolution() { return this.combat.lastSolution; }
  getAutoAimTelemetry() { return this.combat.telemetry; }
  setAutoAimToggle(enabled: boolean) { this.combat.setToggle(enabled); }
  isAutoAimToggled() { return this.combat.autoAimToggled; }
  getLastArmorHits() { return this.combat.rounds.lastHits; }
  setArmorHitFilter(filter: HitFilter | null) { this.combat.rounds.setFilter(filter); }
  setPowerRuneKeyHeld(held: boolean) { this.match.powerRuneHeld = held; }
  setRobotParameters(params: Partial<RobotParameters>): void {
    this.drive.edit(params);
    this.combat.updateFov();
    this.frames.refreshMatch();
  }

  private resetControl(next?: ControlSource): void {
    this.clock.resetLoad();
    this.drive.reset(next);
    this.view.discardInput();
    this.combat.resetControl();
    this.match.powerRuneHeld = false;
  }
  setControlSource(source: ControlSource): void {
    if (this.drive.controlSource === source) return;
    this.resetControl(source);
    this.physics.setExternalLocalPose(null, this.drive.isMcu);
    this.frames.refreshMatch();
  }
  private gateInput(input: DirectControlInput): DirectControlInput {
    if (!this.drive.countdown || this.roster.isSpectator || (input.cameraMode !== 1 && input.cameraMode !== 2)) return input;
    this.view.discardInput();
    return { ...EMPTY_DIRECT_INPUT, cameraMode: input.cameraMode };
  }
  pushInput(input: DirectControlInput, sink?: ControlInputSink): void {
    if (!this.authority.blocked) this.view.push(this.gateInput(input), this.drive.current, sink);
  }
  setMcuCustomUiGraphics(graphics: readonly SightGraphicPrimitive[]): void {
    if (this.roster.referee.setCustomUiGraphics(graphics)) this.frames.invalidateMatch();
  }
  clearMcuCustomUiGraphics() { this.setMcuCustomUiGraphics([]); }
  setMcuPoseSource(bridge: McuPoseBridge | undefined, descriptor?: McuPoseShmDescriptor | null) {
    if (this.drive.isMcu) this.drive.mcu.setPoseSource(bridge, descriptor);
  }
  getMcuHilTelemetry() { return this.drive.mcu.getTelemetry(); }
  clearMcuHilPose(): void {
    if (!this.drive.isMcu) return;
    this.drive.mcu.reset();
    this.physics.setExternalLocalPose(null, true);
    this.setMcuTelemetry(null, []);
  }
  setExternalLocalPose(pose: ExternalLocalPose | null): void {
    if (pose && (this.vehicles.disposed || !this.drive.matches(pose))) return;
    this.setControlSource(pose ? 'mcu' : 'direct');
    if (pose) this.drive.mcu.setPose(pose);
  }
  ingestMcuHilPose(pose: McuHilPosePayload, seed = false): boolean {
    if (!this.drive.isMcu || this.vehicles.disposed || !this.drive.matches(pose)) return false;
    if (pose.running) return this.drive.mcu.ingest(pose, this, seed);
    this.clearMcuHilPose();
    return false;
  }
  setMcuTelemetry(energy: LocalChassisEnergyTelemetry | null, graphics?: readonly SightGraphicPrimitive[] | null) {
    if (this.drive.telemetry(energy, graphics)) this.frames.invalidateMatch();
  }
  applyLocalChassisOverpower(id: number): void {
    if (this.authority.blocked || this.roster.isSpectator || id !== this.roster.localRobotId) return;
    if (!this.authority.currentTick) {
      if (!this.roster.referee.applyChassisOverpower(id)) return;
      this.frames.refreshMatch();
    }
    this.tripped.emit(id);
  }
  applyMcuDischargedShot(id: number, origin: Vec3Tuple, velocity: Vec3Tuple, speed = lengthVec3(velocity)) {
    if (this.authority.blocked || this.drive.countdown) return null;
    const shot = this.combat.rounds.discharge(this.roster.referee, id, origin, velocity, speed, this.roster.launcher(id));
    if (shot) this.frames.publish(this.worldMs);
    return shot;
  }

  /** Remote bursts settle immediately and share one projection at the next read or frame boundary. */
  invalidateRemoteCombat(): void {
    this.frames.invalidateMatch();
    this.frames.invalidateRender();
  }
  spawnRemoteProjectile(params: RemoteShot) {
    const shot = this.combat.rounds.spawnRemote(params);
    this.invalidateRemoteCombat();
    return shot;
  }
  addRemoteRestingShot(params: RestingShot, existing?: ProjectileInstance) {
    const shot = this.combat.rounds.restRemote(params, existing);
    this.frames.invalidateRender();
    return shot;
  }
  applyRemoteArmorHit(params: RemoteHit): boolean {
    if (!this.combat.rounds.applyRemoteHit(this.roster.referee, params)) return false;
    this.invalidateRemoteCombat();
    return true;
  }

  applyRemoteMatchReset(sequence: number) { this.match.applyRemoteReset(sequence); }
  selectPracticeRune(large: boolean) { this.match.selectPracticeRune(large); }
  sendPlayerAction(action: PlayerActionKind, amount?: number) { this.match.playerAction(action, amount); }
  sendRefereeCommand(action: string, targetId?: number, value?: number): void {
    this.applyRefereeCommand(action, targetId, value);
  }
  applyRefereeCommand(action: string, targetId?: number, value?: number): void {
    this.match.refereeCommand(action, targetId, value);
  }

  /** Only local drive uses the isolated clock. Pausing the match keeps camera navigation responsive. */
  stepFrame(realDtSec: number, options?: StepFrameOptions): void {
    if (this.authority.blocked || this.vehicles.disposed || realDtSec <= 0 || !Number.isFinite(realDtSec)) return;
    const input = this.gateInput(this.view.consume());
    const { referee, localRobotId } = this.roster;
    const stage = referee.currentStage;
    if (stage === MATCH_STAGE.Paused) {
      this.combat.pause();
      this.frames.publish(this.worldMs, this.view.update(realDtSec, input).frame);
      return;
    }

    const tick = this.clock.tick(realDtSec, options?.measuredStepMs);
    const props = this.props.controller;
    const local = this.drive.step(tick, input, props, options?.remoteMotion);
    if (options?.measuredStepMs === undefined && !this.drive.isMcu) {
      if (this.physics.isWasmReady()) this.clock.recordWorkerStep(local.measuredStepMs, this.physics.getWorkerStepTimeSec());
      else this.clock.recordDirectStep(local.measuredStepMs, tick.worldDtSec);
    }
    if (local.localOverpowerTripped) this.applyLocalChassisOverpower(localRobotId);

    this.match.advance(stage, tick.worldDtSec);
    const camera = this.combat.step({ tick, input, local, view: this.view, viewportAspect });
    this.frames.publish(Math.round(tick.worldClockSec * 1000), camera);
    this.stepped.emit(tick.worldClockSec);
    this.props.afterFrame(tick.worldClockSec);
  }

  private get worldMs() { return Math.round(this.clock.worldClockSec * 1000); }

  private buildMatchSnapshot(): WebMatchSnapshot {
    const { localRobotId, localOnlineId, isSpectator, referee } = this.roster;
    const energy = !isSpectator && localRobotId > 0 ? this.physics.getLocalEnergyTelemetry(localRobotId) : null;
    const raw = assembleWebMatchSnapshot(referee.getSnapshot(), this.combat.telemetry, localRobotId, energy);
    const sight = isSpectator ? this.drive.remote.getSight(this.view.viewedId) : undefined;
    const base = projectViewedRobot(raw, this.view.viewedId, isSpectator, sight, this.combat.rounds.speeds,
      (id, profile) => this.roster.launcher(id, profile));
    return projectMatchTick(base, this.authority.currentTick, localOnlineId);
  }

  private buildRenderFrame(
    timestamp: number, match: WebMatchSnapshot, cameras?: Pick<RenderFrameState, 'mainCamera' | 'industrialCamera'>,
  ): RenderFrameState {
    const target = this.view.target();
    const { mainCamera, industrialCamera } = cameras ?? this.view.update(0, undefined, target).frame;
    const { arenaId, localRobotId, isSpectator, referee } = this.roster;
    return assembleRenderFrameState(timestamp, arenaId, this.venueId, this.view.camera.currentMode, mainCamera,
      industrialCamera, this.physics.getAllRobotStates(), match, localRobotId, isSpectator, target.state?.robotId,
      this.combat.rounds.engine.getRenderProjectiles(), this.props.controller.toRenderPropState(match, referee),
      this.view.renderQuality);
  }

  getLatestRenderFrame(): RenderFrameState { return this.frames.latestRender; }
  getCollisionTargets() {
    return assembleCombatTargets(this.roster.arenaId, this.frames.latestMatch, this.physics.getAllRobotStates(),
      this.registry, this.props.controller, this.roster.referee);
  }
  getLatestMatchSnapshot(): WebMatchSnapshot { return this.frames.latestMatch; }

  stopArena(): void {
    this.vehicles.advanceGeneration();
    this.resetControl('direct');
    this.drive.remote.reset();
    this.runtime.stop();
    this.roster.stop();
    this.authority.clearTick();
    this.combat.resetArena();
    this.clock.reset();
    this.view.stop();
    this.vehicles.stop();
    this.frames.publish();
  }

  dispose(): void {
    this.vehicles.close();
    this.resetControl();
    this.drive.remote.reset();
    this.runtime.stop();
    this.physics.dispose();
    this.combat.rounds.engine.clear();
    this.vehicles.disposePackages();
  }
}
