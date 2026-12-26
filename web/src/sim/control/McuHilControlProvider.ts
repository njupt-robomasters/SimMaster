import type { ExtendedDirectControlInput, McuHilPosePayload, SightGraphicPrimitive, Vec3Tuple } from '@/contracts';
import { EMPTY_DIRECT_INPUT, type LocalChassisEnergyTelemetry } from '../sessionFrameAssembler';
import type { ExternalLocalPose } from '../physics/PhysicsBridge';
import type { ControlInputSink, LocalControlProvider, LocalDriveSnapshot, LocalDriveStep } from './RobotControlProvider';

// The engine publishes at 60 Hz. A full second without telemetry indicates a stalled stream.
const HIL_SILENCE_SEC = 1;

interface HilEvents {
  setExternalChassisEnergy(energy: LocalChassisEnergyTelemetry | null): void;
  setMcuCustomUiGraphics(graphics: readonly SightGraphicPrimitive[]): void;
  applyMcuDischargedShot(robotId: number, origin: Vec3Tuple, velocity: Vec3Tuple): unknown;
  getRefereeEngine(): { applyChassisOverpower(robotId: number): void };
}

/** Consume events on the 60–120 Hz engine stream, sample continuous state once per display frame. */
export class McuHilControlProvider implements LocalControlProvider {
  private pose: ExternalLocalPose | null = null;
  private telemetry: McuHilPosePayload | null = null;
  private cutActive = false;
  private silenceSec = 0;

  routeInput(input: ExtendedDirectControlInput, sink?: ControlInputSink): ExtendedDirectControlInput {
    const driving = input.cameraMode === 1 || input.cameraMode === 2;
    sink?.sendVt13(input, driving);
    return driving ? { ...EMPTY_DIRECT_INPUT, cameraMode: input.cameraMode } : input;
  }

  setPose(pose: ExternalLocalPose): void {
    this.pose = pose;
  }

  hasPose(): boolean {
    return this.pose !== null;
  }

  getTelemetry(): McuHilPosePayload | null {
    return this.telemetry;
  }

  ingest(pose: McuHilPosePayload, events: HilEvents, seed = false): boolean {
    if (pose === this.telemetry) return false;
    if (!Number.isFinite(pose.position?.x) || !Number.isFinite(pose.position.y) || !Number.isFinite(pose.position.z)) return false;
    this.silenceSec = 0;
    this.pose = pose;
    this.telemetry = pose;
    let notify = false;
    const energy = pose.energy;
    if (energy) {
      const capacityJ = Number.isFinite(energy.capacityJ) && energy.capacityJ > 0 ? energy.capacityJ : 2000;
      const capacitorJ = Number.isFinite(energy.capacitorJ) ? Math.max(0, energy.capacitorJ) : 0;
      const cutSeconds = Number.isFinite(energy.cutSeconds) ? Math.max(0, energy.cutSeconds) : 0;
      const cutActive = cutSeconds > 0.05;
      if (cutActive && !this.cutActive && !seed) {
        events.getRefereeEngine().applyChassisOverpower(pose.robotId);
        notify = true;
      }
      this.cutActive = cutActive;
      events.setExternalChassisEnergy({
        robotId: pose.robotId,
        powerW: Number.isFinite(energy.powerW) ? Math.max(0, energy.powerW) : 0,
        bufferJ: Number.isFinite(energy.bufferJ) ? Math.max(0, energy.bufferJ) : 60,
        capacitorJ, capacityJ, capacitorRatio: Math.min(1, capacitorJ / capacityJ), cutSeconds,
        capacitorEnabled: Boolean(energy.capacitorEnabled), limitEnabled: Boolean(energy.limitEnabled),
        limitW: Number.isFinite(energy.limitW) ? Math.max(0, energy.limitW) : 60,
      });
    } else {
      events.setExternalChassisEnergy(null);
      this.cutActive = false;
    }
    if (pose.customUiGraphics) events.setMcuCustomUiGraphics(pose.customUiGraphics);
    if (!seed && pose.shots) {
      for (const shot of pose.shots) {
        if (events.applyMcuDischargedShot(pose.robotId, shot.origin, shot.velocity)) notify = true;
      }
    }
    return notify;
  }

  step(frame: LocalDriveStep): LocalDriveSnapshot {
    const { physics, robotId, worldDtSec, remoteMotion } = frame;
    if (this.telemetry) this.silenceSec += worldDtSec;
    const telemetryExpired = this.silenceSec >= HIL_SILENCE_SEC;
    if (telemetryExpired) this.reset();
    // The MCU owns the local chassis even during startup or an interrupted telemetry stream.
    physics.setExternalLocalPose(this.pose, true);
    const result = physics.step(robotId, 0, worldDtSec, EMPTY_DIRECT_INPUT, false, false, remoteMotion);
    return { ...result, state: this.pose ? physics.getRobotState(robotId) : null, telemetryExpired };
  }

  reset(): void {
    this.pose = null;
    this.telemetry = null;
    this.cutActive = false;
    this.silenceSec = 0;
  }
}
