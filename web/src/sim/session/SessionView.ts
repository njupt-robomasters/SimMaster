import {
  DEFAULT_RENDER_QUALITY, type CameraMode, type DirectControlInput, type ExtendedDirectControlInput,
  type MatchSnapshot, type RenderQualityConfig,
} from '@/contracts';
import {
  CameraStateMachine, computePropLocateCameraPose, sortRobotIdsOfficial, SpectatorCameraStateMachine,
  type ArenaPropLocateTarget,
} from '../CameraStateMachine';
import type { ControlInputSink, LocalControlProvider } from '../control/RobotControlProvider';
import type { PhysicsBridge } from '../physics/PhysicsBridge';
import type { RobotManifestRegistry } from '../RobotManifestRegistry';
import { consumePendingDirectInput, EMPTY_DIRECT_INPUT, mergeDirectControlInput } from '../sessionFrameAssembler';
import type { SessionRoster } from './SessionRoster';
import type { WebLocalSessionOptions } from './SessionRuntime';

const MAX_STALE_CAMERA_POLLS = 6;

function liveIds(snapshot: MatchSnapshot) {
  return sortRobotIdsOfficial(snapshot.robots.filter(r => r.isOnline && r.isAlive).map(r => r.robotId));
}

function attached(mode: CameraMode): boolean {
  return mode === 1 || mode === 2;
}

/** Resolve spectator targets and arbitrate UI mode switches against polled input. */
export class SessionView {
  readonly camera = new CameraStateMachine();
  readonly spectator = new SpectatorCameraStateMachine();
  private observed: number;
  private pending: ExtendedDirectControlInput;
  private lastExternalMode: CameraMode;
  private lock: { previous: CameraMode; target: CameraMode; remaining: number } | null = null;
  private quality: RenderQualityConfig;

  constructor(
    options: WebLocalSessionOptions,
    private readonly roster: Pick<SessionRoster, 'arenaId' | 'isSpectator' | 'localRobotId' | 'onlineForCamera'>,
    private readonly physics: PhysicsBridge,
    private readonly registry: RobotManifestRegistry,
  ) {
    const { isSpectator, arenaId, localRobotId } = roster;
    this.observed = isSpectator ? 0 : localRobotId;
    const requested = options.initialCameraMode ?? (isSpectator ? 3 : 1);
    const mode = isSpectator && attached(requested) ? 3 : requested;
    this.camera.configureArena(arenaId, mode);
    this.pending = { ...EMPTY_DIRECT_INPUT, cameraMode: mode };
    this.lastExternalMode = mode;
    this.quality = { ...DEFAULT_RENDER_QUALITY, ...options.renderQuality };
    this.camera.setFovDeg(this.quality.cameraFovDeg);
  }

  get observedRobotId() { return this.observed; }
  get viewedId() { return this.roster.isSpectator ? this.observed : this.roster.localRobotId; }
  get renderQuality() { return this.quality; }

  setQuality(patch: Partial<RenderQualityConfig>): void {
    this.quality = { ...this.quality, ...patch };
    this.camera.setFovDeg(this.quality.cameraFovDeg);
  }

  start(wasPlayer: boolean, snapshot: MatchSnapshot, requested?: CameraMode): void {
    const { arenaId, localRobotId, isSpectator } = this.roster;
    const switched = this.spectator.resolveAfterArenaSwitch(
      wasPlayer, localRobotId, isSpectator ? 3 : 1, this.observed, liveIds(snapshot),
    );
    this.observed = isSpectator ? switched.targetObservedRobotId : localRobotId;
    const mode = requested ?? (isSpectator ? switched.targetMode : 1);
    const initial = isSpectator && attached(mode) && !this.roster.onlineForCamera(this.observed) ? 3 : mode;
    this.camera.setOrbitMenuActive(false);
    this.camera.configureArena(arenaId, initial);
    this.resetInput(initial);
  }

  stop(): void {
    this.observed = 0;
    this.resetInput(3);
    this.camera.setOrbitMenuActive(true);
  }

  private resetInput(mode: CameraMode): void {
    this.pending = { ...EMPTY_DIRECT_INPUT, cameraMode: mode };
    this.lastExternalMode = mode;
    this.lock = null;
  }

  discardInput(): void {
    this.pending = { ...EMPTY_DIRECT_INPUT, cameraMode: this.camera.currentMode };
  }

  clearEdges(): void {
    this.pending.gimbalYawDeltaRad = 0;
    this.pending.gimbalPitchDeltaRad = 0;
    this.pending.wheelDelta = 0;
    this.pending.jumpJustPressed = false;
    this.pending.firePrimary = false;
  }

  private switchMode(mode: CameraMode): void {
    this.camera.setMode(mode);
    this.pending.cameraMode = mode;
  }

  private lockMode(target: CameraMode): void {
    this.pending.cameraMode = target;
    this.lock = this.lastExternalMode === target
      ? null
      : { target, previous: this.lastExternalMode, remaining: MAX_STALE_CAMERA_POLLS };
  }

  reconcile(): void {
    if (!this.roster.isSpectator) return;
    if (this.observed > 0 && !this.roster.onlineForCamera(this.observed)) this.observed = 0;
    if (this.observed <= 0 && attached(this.camera.currentMode)) this.switchMode(3);
  }

  selectDefault(): void {
    if (this.roster.isSpectator) {
      this.switchMode(3);
      this.observed = 0;
    } else if (this.roster.localRobotId > 0) {
      this.observed = this.roster.localRobotId;
      this.switchMode(1);
    }
  }

  /** Publish the new target before any asynchronous geometry load. The lens changes when the scene is ready. */
  bindSeat(id: number): void {
    this.observed = id;
  }

  get defaultSeatMode(): CameraMode {
    const current = this.camera.currentMode;
    return this.roster.isSpectator ? 3 : attached(current) ? current : 1;
  }

  setMode(mode: CameraMode): void {
    if (this.roster.isSpectator) {
      if (attached(mode) && !this.roster.onlineForCamera(this.observed)) {
        this.reconcile();
        return;
      }
      if (!attached(mode)) this.observed = 0;
      else this.spectator.recordAttachment(false, this.observed, mode);
    }
    this.camera.setMode(mode);
    this.lockMode(mode);
  }

  locate(prop: ArenaPropLocateTarget, team: 'red' | 'blue') {
    const preset = computePropLocateCameraPose(this.roster.arenaId, prop, team, this.quality.cameraFovDeg);
    const pose = this.camera.focusFreeCamera(preset.eye, preset.target, preset.fovDeg);
    this.lockMode(5);
    if (this.roster.isSpectator) this.observed = 0;
    return pose;
  }

  observe(id: number): boolean {
    if (this.roster.isSpectator && id > 0 && !this.roster.onlineForCamera(id)) return false;
    this.observed = id > 0 ? id : 0;
    this.spectator.recordAttachment(!this.roster.isSpectator, this.observed, this.camera.currentMode);
    return true;
  }

  cycle(snapshot: MatchSnapshot): boolean {
    const next = this.spectator.handleTabPressed(!this.roster.isSpectator, this.camera.currentMode, this.observed, liveIds(snapshot));
    if (!next.handled) return false;
    this.observed = next.targetRobotId;
    this.switchMode(next.targetMode);
    return true;
  }

  push(input: DirectControlInput, provider: Pick<LocalControlProvider, 'routeInput'>, sink?: ControlInputSink): void {
    this.lastExternalMode = input.cameraMode;
    if (this.lock) {
      if (input.cameraMode === this.lock.previous && this.lock.remaining > 0) {
        this.lock.remaining--;
        input = { ...input, cameraMode: this.lock.target };
      } else {
        this.lock = null;
      }
    }
    this.pending = mergeDirectControlInput(this.pending, provider.routeInput(input, sink));
  }

  consume(): ExtendedDirectControlInput {
    const input = consumePendingDirectInput(this.pending);
    if (this.roster.isSpectator) {
      this.reconcile();
      if (attached(input.cameraMode) && !this.roster.onlineForCamera(this.observed)) {
        const mode = this.camera.currentMode;
        input.cameraMode = mode === 4 || mode === 5 ? mode : 3;
        this.pending.cameraMode = input.cameraMode;
      }
    }
    return input;
  }

  target() {
    const id = this.viewedId;
    const state = id > 0 ? this.physics.getRobotState(id) : null;
    return { state, manifest: state ? this.registry.getSyncOrFallback(state.profileId) : null };
  }

  /** Synchronous render-only reads use the pending input. Physics steps can also supply a live pitch pivot. */
  update(dt: number, input: DirectControlInput = this.pending, target = this.target()) {
    const activeId = this.roster.localRobotId > 0 ? this.roster.localRobotId : 0;
    const pivot = dt > 0 && this.viewedId === activeId ? this.physics.getLatestPitchPivotWorld() : undefined;
    const frame = this.camera.update(dt, input, target.state, target.manifest, {
      isSpectator: this.roster.isSpectator, pitchPivotWorldOverride: pivot,
    });
    return { frame, pivot };
  }
}
