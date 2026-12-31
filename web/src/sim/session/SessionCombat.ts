import { resolveRobotPowerRails, type DirectControlInput } from '@/contracts';
import type { ArenaPropController } from '../ArenaPropController';
import { createIdleAutoAimTelemetry, WebSimpleAutoAim, type WebAutoAimTelemetry } from '../autoaim/WebSimpleAutoAim';
import type { RobotLinkMountsWorld } from '../CameraStateMachine';
import {
  sampleDispersedVelocity, type ArmorHitEvent0x0206, type AutoAimSolution, type CombatTarget, type ProjectileAmmoType,
} from '../combat/BallisticsEngine';
import { LAUNCHER_FIELDS, recordedShotSpeed } from '../launcherSettings';
import { lengthVec3 } from '../math3d';
import type { IsolatedStepTick } from '../physics/LocalClockIsolator';
import type { PhysicsBridge } from '../physics/PhysicsBridge';
import { RuneStage } from '../referee/RuleSet2027';
import type { RobotManifestRegistry } from '../RobotManifestRegistry';
import {
  assembleCombatTargets, buildAutoAimUpdateParams, computeBallisticsWorldBounds,
  isSemiAutoLauncher, resolveMuzzleSpeedMps, resolveWeaponAmmoType,
} from '../sessionFrameAssembler';
import type { PhysicsRobotState, RobotManifest } from '../types';
import { DirectTrigger } from './DirectTrigger';
import type { SessionAuthority } from './SessionAuthority';
import type { SessionDrive } from './SessionDrive';
import { SessionProjectiles } from './SessionProjectiles';
import type { SessionRoster } from './SessionRoster';
import type { SessionView } from './SessionView';

interface CombatFrame {
  tick: IsolatedStepTick;
  input: DirectControlInput;
  local: ReturnType<SessionDrive['step']>;
  view: SessionView;
  viewportAspect: () => number;
}

interface AimingRobot {
  state: PhysicsRobotState;
  manifest: RobotManifest;
  mounts: RobotLinkMountsWorld;
}

/** One frame of local auto-aim, trigger handling, ballistic stepping and damage adjudication. */
export class SessionCombat {
  readonly rounds: SessionProjectiles;
  private readonly aimer = new WebSimpleAutoAim();
  private readonly trigger = new DirectTrigger();
  private toggled = false;
  private solution: AutoAimSolution | null = null;
  private lastTelemetry: WebAutoAimTelemetry;

  constructor(
    private readonly roster: SessionRoster,
    private readonly drive: SessionDrive,
    private readonly physics: PhysicsBridge,
    private readonly registry: RobotManifestRegistry,
    private readonly props: ArenaPropController,
    private readonly authority: SessionAuthority,
    private readonly rng: () => number,
    onHit: (hit: ArmorHitEvent0x0206) => void,
  ) {
    this.rounds = new SessionProjectiles(onHit);
    this.rounds.engine.configureArena(roster.arenaId);
    this.aimer.setConfiguredFovDeg(drive.parameters.autoAimFovDeg);
    this.lastTelemetry = createIdleAutoAimTelemetry(drive.parameters.autoAimFovDeg);
  }

  get lastSolution() { return this.solution; }
  get telemetry() { return this.lastTelemetry; }
  get autoAimToggled() { return this.toggled; }

  updateFov(): void {
    const fovDeg = this.drive.parameters.autoAimFovDeg;
    this.aimer.setConfiguredFovDeg(fovDeg);
    this.lastTelemetry = { ...this.lastTelemetry, fovDeg };
  }

  setToggle(enabled: boolean): void {
    this.toggled = enabled;
    if (!enabled) this.releaseAim();
  }

  /** A camera change releases tracking immediately. Published telemetry follows the next sample. */
  releaseTracking(): void { this.aimer.release(); }

  releaseAim(): void {
    this.aimer.release();
    this.solution = null;
    this.lastTelemetry = this.aimer.telemetry;
  }

  pause(): void {
    this.releaseAim();
    this.rounds.clearHits();
    this.trigger.clearInput();
  }

  resetControl(): void {
    this.releaseAim();
    this.trigger.resetControl();
  }

  resetSeat(): void { this.trigger.resetCooldown(); }

  resetArena(): void {
    this.rounds.clear();
    this.trigger.resetCooldown();
    const { autoAimFovDeg } = this.drive.parameters;
    this.aimer.setConfiguredFovDeg(autoAimFovDeg);
    this.lastTelemetry = createIdleAutoAimTelemetry(autoAimFovDeg);
  }

  resetMatch(): void {
    this.rounds.clear();
    this.roster.referee.clearRecordedShotSpeeds();
    this.releaseAim();
    this.trigger.resetField();
  }

  private collectTargets(aiming: boolean): CombatTarget[] {
    if (!aiming && !this.rounds.engine.hasFlyingProjectiles) return [];
    const { arenaId, referee } = this.roster;
    const targets = assembleCombatTargets(
      arenaId, referee.getSnapshot(), this.physics.getAllRobotStates(), this.registry, this.props, referee,
    );
    if (this.drive.isMcu) {
      // A shot after a quiet interval must see the gate and arm poses advanced in this frame.
      this.physics.setPropsState(this.props.toRenderPropState(referee.getArenaPropState(), referee));
    }
    return targets;
  }

  private litMask(): number {
    const { localRobotId, referee } = this.roster;
    const side = localRobotId > 0 ? referee.getRuneSides()[localRobotId >= 100 ? 1 : 0] : null;
    return side && side.stage === RuneStage.Activating ? side.lit : 0;
  }

  private aim(
    frame: CombatFrame, camera: ReturnType<SessionView['update']>, robot: AimingRobot,
    targets: CombatTarget[], suppressRuneFire: boolean,
  ) {
    const { localRobotId, arenaId } = this.roster;
    const { tick, view, input } = frame;
    const { state, manifest, mounts } = robot;
    const params = buildAutoAimUpdateParams(
      tick.localRobotDtSec, localRobotId, state, manifest, mounts, this.drive.parameters, targets,
      arenaId, this.physics.getArenaCollider(), camera.frame.mainCamera, frame.viewportAspect(), this.rounds.engine.config,
    );
    params.suppressRuneFire = suppressRuneFire;
    const result = this.aimer.update(params);
    this.solution = result.solution;
    this.lastTelemetry = result.telemetry;
    if (result.solution) {
      this.physics.setGimbalAngles(localRobotId, result.nextYawRad, result.nextPitchRad);
      const updated = this.physics.getRobotState(localRobotId);
      if (updated) {
        return view.camera.update(0, input, updated, manifest, {
          isSpectator: false, pitchPivotWorldOverride: camera.pivot,
        });
      }
    }
    return camera.frame;
  }

  private launch(
    mounts: RobotLinkMountsWorld, ammo: ProjectileAmmoType, aiming: boolean, lit: number, worldSec: number,
  ): void {
    const { localRobotId, referee } = this.roster;
    const { parameters } = this.drive;
    const heavy = ammo === '42mm';
    const velocity = sampleDispersedVelocity(mounts.muzzleForward, resolveMuzzleSpeedMps(heavy, parameters), {
      projectileSpeedRangeMps: parameters[LAUNCHER_FIELDS[ammo].range],
      dispersionDistanceM: parameters.dispersionDistanceM,
    }, this.rng);
    const speed = recordedShotSpeed(lengthVec3(velocity));
    const policy = { protectHeat: parameters.directControlHeatProtectionEnabled, measuredDischarge: false };
    if (!referee.tryFire(localRobotId, speed, { heavy, ...policy }).allowed) return;
    const flight = aiming && this.solution?.kind === 'power-rune-blade' ? this.solution.flightTimeSeconds : undefined;
    this.trigger.consume(lit, worldSec, flight);
    this.rounds.publish(localRobotId, mounts.muzzlePosition, velocity, speed, ammo, policy);
    this.trigger.startCooldown(this.drive.parameters.directControlFireRateHz);
  }

  step(frame: CombatFrame) {
    const { tick, input, local, view } = frame;
    const { canDrive, state } = local;
    const { localRobotId, arenaId, referee } = this.roster;
    const manifest = this.registry.getSync(this.roster.localProfileId);
    const camera = view.update(tick.worldDtSec, input);
    let output = camera.frame;

    // Rails can change during this frame's referee step. Read the current state again before firing.
    const robot = canDrive ? referee.getRobotSnapshot(localRobotId) : undefined;
    const rails = resolveRobotPowerRails(robot, {
      arenaId, stage: referee.currentStage, pausedFromStage: referee.pausedFromStage,
    });
    const clear = canDrive && !this.drive.countdown && !((robot?.screenBlockSeconds ?? 0) > 0);
    const aiming = clear && rails.gimbalPowerOn && this.drive.parameters.autoAimMode !== 'off' &&
      Boolean(state && output.mounts) && (input.fireSecondary || this.toggled);
    const targets = this.collectTargets(aiming);
    const lit = this.litMask();
    const suppressRune = this.trigger.suppressRune(lit, tick.worldClockSec);
    if (aiming && state && output.mounts) {
      output = this.aim(frame, camera, { state, manifest, mounts: output.mounts }, targets, suppressRune);
    } else {
      this.releaseAim();
    }

    const ammo = resolveWeaponAmmoType(localRobotId, manifest);
    const powered = clear && rails.shooterPowerOn;
    const wantsFire = this.trigger.sample(tick.localRobotDtSec, {
      primary: clear && input.firePrimary, aiming, powered, semiAuto: isSemiAutoLauncher(ammo),
    });
    const permitted = !aiming || (this.lastTelemetry.locked && this.solution?.firePermitted);

    // An earlier contact can disable the launcher before the frame-end shot is requested.
    const hits = this.rounds.engine.step(tick.worldDtSec, targets, computeBallisticsWorldBounds(arenaId));
    this.rounds.applyHits(hits, referee, this.authority.blocked);
    if (powered && !this.authority.blocked && wantsFire && state && output.mounts && this.trigger.ready && permitted) {
      this.launch(output.mounts, ammo, aiming, lit, tick.worldClockSec);
    }
    return output;
  }
}
