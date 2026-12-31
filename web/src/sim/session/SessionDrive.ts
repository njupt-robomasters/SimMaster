import {
  resolveRobotPowerRails, type ControlSource, type ExtendedDirectControlInput,
  type MatchRobotSnapshot, type SightGraphicPrimitive,
} from '@/contracts';
import type { ArenaPropController } from '../ArenaPropController';
import { normalizeAutoAimFovDeg } from '../autoaim/AutoAimProjection';
import { DirectControlProvider } from '../control/DirectControlProvider';
import { McuHilControlProvider } from '../control/McuHilControlProvider';
import { RemotePeerControlProvider } from '../control/RemotePeerControlProvider';
import type { LocalControlProvider } from '../control/RobotControlProvider';
import { LAUNCHER_FIELDS, selectedLauncherPatch } from '../launcherSettings';
import type { IsolatedStepTick } from '../physics/LocalClockIsolator';
import type { ExternalLocalPose, PhysicsBridge } from '../physics/PhysicsBridge';
import { MATCH_STAGE } from '../referee/RefereeEngine2027';
import type { RobotManifestRegistry } from '../RobotManifestRegistry';
import { resolveLocalChassisPowerPolicy, type LocalChassisEnergyTelemetry } from '../sessionFrameAssembler';
import { DEFAULT_ROBOT_PARAMETERS, type RobotManifest, type RobotParameters } from '../types';
import type { SessionRoster } from './SessionRoster';
import type { StepFrameOptions, WebLocalSessionOptions } from './SessionRuntime';

export interface SessionControlProviders {
  direct: LocalControlProvider;
  mcu: Pick<McuHilControlProvider, 'step' | 'reset' | 'routeInput' | 'ingest' | 'setPoseSource' | 'setPose' | 'hasPose' | 'getTelemetry'>;
  remote: Pick<RemotePeerControlProvider, 'step' | 'reset' | 'bind' | 'getSight' | 'setSight'>;
}

/** One active local drive source, with remote peers sampled independently at the world rate. */
export class SessionDrive {
  private readonly direct: LocalControlProvider;
  readonly mcu: SessionControlProviders['mcu'];
  readonly remote: SessionControlProviders['remote'];
  private source: ControlSource = 'direct';
  private personal: RobotParameters;
  private overrides: Partial<RobotParameters> | null = null;
  private effective: RobotParameters;

  constructor(
    options: WebLocalSessionOptions,
    private readonly roster: SessionRoster,
    private readonly physics: PhysicsBridge,
    private readonly registry: RobotManifestRegistry,
  ) {
    this.direct = options.controlProviders?.direct ?? new DirectControlProvider();
    this.mcu = options.controlProviders?.mcu ?? new McuHilControlProvider();
    this.remote = options.controlProviders?.remote ?? new RemotePeerControlProvider();
    this.personal = {
      ...DEFAULT_ROBOT_PARAMETERS,
      ...selectedLauncherPatch(options.robotParameters ?? {}, roster.launcher()),
    };
    this.personal.autoAimFovDeg = normalizeAutoAimFovDeg(this.personal.autoAimFovDeg);
    this.effective = this.personal;
    this.physics.setRobotParameters(this.effective);
  }

  get controlSource() { return this.source; }
  get current() { return this.isMcu ? this.mcu : this.direct; }
  get isMcu() { return this.source === 'mcu'; }
  get waitingForPose() { return this.isMcu && !this.mcu.hasPose(); }
  get parameters() { return this.effective; }

  /** Resolve generic launcher preferences using the requested seat, including when previewing a seat change. */
  parametersFor(id?: number, profileId?: string): RobotParameters {
    const fields = LAUNCHER_FIELDS[this.roster.launcher(id, profileId)];
    return {
      ...this.effective,
      projectileMuzzleSpeedMps: this.effective[fields.speed],
      projectileSpeedRangeMps: this.effective[fields.range],
    };
  }

  edit(patch: Partial<RobotParameters>): void {
    this.personal = { ...this.personal, ...selectedLauncherPatch(patch, this.roster.launcher()) };
    this.applyParameters();
  }

  replaceRoomOverrides(overrides: Partial<RobotParameters> | null): void {
    this.overrides = overrides;
    this.applyParameters();
  }

  private applyParameters(): void {
    this.effective = { ...this.personal, ...this.overrides };
    this.effective.autoAimFovDeg = normalizeAutoAimFovDeg(this.effective.autoAimFovDeg);
    this.physics.setRobotParameters(this.effective);
  }

  reset(next = this.source): void {
    this.current.reset?.();
    if (this.isMcu) this.clearTelemetry();
    this.source = next;
  }

  private clearTelemetry(): void {
    this.physics.setExternalEnergy(null);
    this.roster.referee.clearCustomUiGraphics();
  }

  matches(pose: ExternalLocalPose): boolean {
    const { isSpectator, localRobotId, localProfileId, arenaId } = this.roster;
    return !isSpectator && pose.robotId === localRobotId && pose.profileId === localProfileId && pose.arenaId === arenaId;
  }

  /** Commit both continuous fields before discrete trip or discharge events are published. */
  telemetry(energy: LocalChassisEnergyTelemetry | null, graphics?: readonly SightGraphicPrimitive[] | null): boolean {
    if (energy && energy.robotId !== this.roster.localRobotId) return false;
    const energyChanged = this.physics.setExternalEnergy(energy);
    if (energy && energy.robotId > 0) {
      this.roster.referee.setRobotChassisTelemetry(energy.robotId, energy.powerW, energy.capacitorRatio);
    }
    const graphicsChanged = graphics && this.roster.referee.setCustomUiGraphics(graphics);
    return energyChanged || !!graphicsChanged;
  }

  /** Referee commands update all rails immediately. Revives only need to update the revived robot. */
  syncRails(id?: number): void {
    const snapshot = this.roster.referee.getSnapshot();
    for (const robot of snapshot.robots) {
      if (id !== undefined && id !== robot.robotId) continue;
      const rails = resolveRobotPowerRails(robot, snapshot);
      this.physics.setChassisPowerLimit(
        robot.robotId, robot.chassisPowerLimitWatts, robot.chassisCutSeconds, rails.chassisPowerOn, rails.gimbalPowerOn,
      );
    }
  }

  initializePower(manifest: RobotManifest): void {
    const { localRobotId, referee } = this.roster;
    if (localRobotId <= 0) return;
    const robot = referee.getSnapshot().robots.find(r => r.robotId === localRobotId);
    if (robot) this.applyPower(robot, manifest);
  }

  private applyPower(robot: MatchRobotSnapshot | undefined, manifest: RobotManifest) {
    const { arenaId, referee, localRobotId } = this.roster;
    const policy = resolveLocalChassisPowerPolicy(
      arenaId, referee.currentStage, robot, manifest, this.effective, referee.pausedFromStage,
    );
    if (robot) {
      this.physics.setChassisPowerLimit(
        localRobotId, policy.resolvedPowerLimitW, policy.cutSeconds, policy.drivePowered, policy.gimbalPowered,
      );
    }
    return policy;
  }

  step(
    tick: IsolatedStepTick, input: ExtendedDirectControlInput, props: ArenaPropController,
    remoteMotion?: StepFrameOptions['remoteMotion'],
  ) {
    const { localRobotId, isSpectator, referee, localProfileId } = this.roster;
    this.roster.syncColliders();
    const robot = localRobotId > 0 ? referee.getRobotSnapshot(localRobotId) : undefined;
    const manifest = this.registry.getSync(localProfileId);
    const power = this.applyPower(robot, manifest);
    const canDrive = !this.isMcu && !isSpectator && localRobotId > 0 && !((robot?.screenBlockSeconds ?? 0) > 0) &&
      referee.currentStage !== MATCH_STAGE.Settlement && (input.cameraMode === 1 || input.cameraMode === 2);
    this.physics.setPropsState(props.toRenderPropState(referee.getArenaPropState(), referee));
    const robotId = localRobotId > 0 ? localRobotId : 0;
    const peers = this.remote.step({ localRobotId: robotId, remoteMotion });
    const output = this.current.step({
      physics: this.physics, robotId, localDtSec: tick.localRobotDtSec, worldDtSec: tick.worldDtSec,
      input, canDrive, power, remoteMotion: peers,
    });
    if (output.telemetryExpired) this.clearTelemetry();
    const { state, measuredStepMs, localOverpowerTripped } = output;
    if (state && localRobotId > 0) {
      referee.setRobotChassisTelemetry(localRobotId, state.chassisPowerWatts, state.superCapEnergyRatio);
    }
    return { state, measuredStepMs, localOverpowerTripped, canDrive };
  }
}
