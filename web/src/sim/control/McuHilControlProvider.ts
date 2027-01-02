import type { ExtendedDirectControlInput, McuHilPosePayload, McuPoseBridge, McuPoseShmDescriptor, SightGraphicPrimitive, Vec3Tuple } from '@/contracts';
import { EMPTY_DIRECT_INPUT, type LocalChassisEnergyTelemetry } from '../sessionFrameAssembler';
import type { ExternalLocalPose } from '../physics/PhysicsBridge';
import type { ControlInputSink, LocalControlProvider, LocalDriveSnapshot, LocalDriveStep } from './RobotControlProvider';

// The engine publishes at 60 Hz. A full second without telemetry indicates a stalled stream.
const HIL_SILENCE_SEC = 1;

interface HilEvents {
  setMcuTelemetry(energy: LocalChassisEnergyTelemetry | null, graphics?: readonly SightGraphicPrimitive[] | null): void;
  applyMcuDischargedShot(robotId: number, origin: Vec3Tuple, velocity: Vec3Tuple, speedMps: number): unknown;
  applyLocalChassisOverpower(robotId: number): void;
}

/** Consume events on the 60–120 Hz engine stream, sample continuous state once per display frame. */
export class McuHilControlProvider implements LocalControlProvider {
  private pose: ExternalLocalPose | null = null;
  private telemetry: McuHilPosePayload | null = null;
  private source: { bridge: McuPoseBridge; descriptor: McuPoseShmDescriptor } | null = null;
  private sampledUs = -1;
  private cutActive = false;
  private silenceSec = 0;

  routeInput(input: ExtendedDirectControlInput, sink?: ControlInputSink): ExtendedDirectControlInput {
    const driving = input.cameraMode === 1 || input.cameraMode === 2;
    sink?.sendVt13(input, driving);
    return driving ? { ...EMPTY_DIRECT_INPUT, cameraMode: input.cameraMode } : input;
  }

  setPoseSource(bridge: McuPoseBridge | undefined, descriptor?: McuPoseShmDescriptor | null): void {
    if (this.source && this.source.descriptor.name === descriptor?.name && this.source.bridge === bridge) return;
    this.source?.bridge.closeMcuPoseShm?.();
    this.source = null;
    this.sampledUs = -1;
    if (descriptor && bridge?.pollMcuPoseShm && bridge.closeMcuPoseShm && bridge.openMcuPoseShm?.(descriptor)) {
      this.source = { bridge, descriptor };
    }
  }

  private samplePose(robotId: number): void {
    const source = this.source;
    const ws = this.telemetry;
    if (!source || !ws || ws.robotId !== robotId) return;
    const v = source.bridge.pollMcuPoseShm?.();
    // SMP1 packed scalars: sim seconds, MCU us, seat, flags, xyz, xyzw, v, omega, yaw, pitch, joints.
    const keys = source.descriptor.joints;
    if (!v || v.length !== 19 + keys.length || v[2] !== robotId || v[1] < ws.mcuTimeUs ||
        v[1] <= this.sampledUs || !v.every(Number.isFinite)) return;
    this.sampledUs = v[1];
    this.silenceSec = 0;
    const joints: Record<string, number> = {};
    for (let i = 0; i < keys.length; i++) joints[keys[i]] = v[19 + i];
    this.pose = {
      robotId, profileId: ws.profileId, arenaId: ws.arenaId, isGrounded: !!(v[3] & 1),
      position: { x: v[4], y: v[5], z: v[6] },
      orientation: { x: v[7], y: v[8], z: v[9], w: v[10] },
      linearVelocity: { x: v[11], y: v[12], z: v[13] },
      angularVelocity: { x: v[14], y: v[15], z: v[16] },
      gimbalYawRad: v[17], gimbalPitchRad: v[18], joints,
    };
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
    // A delayed socket event must never replace a newer mapped pose, even during a torn read.
    if (!this.source || pose.mcuTimeUs > this.sampledUs) this.pose = pose;
    this.telemetry = pose;
    let notify = false;
    const energy = pose.energy;
    if (energy) {
      const capacityJ = Number.isFinite(energy.capacityJ) && energy.capacityJ > 0 ? energy.capacityJ : 2000;
      const capacitorJ = Number.isFinite(energy.capacitorJ) ? Math.max(0, energy.capacitorJ) : 0;
      const cutSeconds = Number.isFinite(energy.cutSeconds) ? Math.max(0, energy.cutSeconds) : 0;
      const cutActive = cutSeconds > 0.05;
      const tripped = cutActive && !this.cutActive && !seed;
      this.cutActive = cutActive;
      events.setMcuTelemetry({
        robotId: pose.robotId,
        powerW: Number.isFinite(energy.powerW) ? Math.max(0, energy.powerW) : 0,
        bufferJ: Number.isFinite(energy.bufferJ) ? Math.max(0, energy.bufferJ) : 60,
        capacitorJ, capacityJ, capacitorRatio: Math.min(1, capacitorJ / capacityJ), cutSeconds,
        capacitorEnabled: Boolean(energy.capacitorEnabled), limitEnabled: Boolean(energy.limitEnabled),
        limitW: Number.isFinite(energy.limitW) ? Math.max(0, energy.limitW) : 60,
      }, pose.customUiGraphics);
      if (tripped) {
        events.applyLocalChassisOverpower(pose.robotId);
        notify = true;
      }
    } else {
      events.setMcuTelemetry(null, pose.customUiGraphics);
      this.cutActive = false;
    }
    if (!seed && pose.shots) {
      for (const shot of pose.shots) {
        if (events.applyMcuDischargedShot(pose.robotId, shot.origin, shot.velocity, shot.speedMps)) notify = true;
      }
    }
    return notify;
  }

  step(frame: LocalDriveStep): LocalDriveSnapshot {
    const { physics, robotId, worldDtSec, remoteMotion } = frame;
    if (this.telemetry) {
      this.silenceSec += worldDtSec;
      this.samplePose(robotId);
    }
    const telemetryExpired = this.telemetry !== null && this.silenceSec >= HIL_SILENCE_SEC;
    if (telemetryExpired) this.clearTelemetry();
    // The MCU owns the local chassis even during startup or an interrupted telemetry stream.
    physics.setExternalLocalPose(this.pose, true);
    const result = physics.step(robotId, 0, worldDtSec, EMPTY_DIRECT_INPUT, false, false, remoteMotion);
    return { ...result, state: this.pose ? physics.getRobotState(robotId) : null, telemetryExpired };
  }

  private clearTelemetry(): void {
    this.pose = null;
    this.telemetry = null;
    this.cutActive = false;
    this.silenceSec = 0;
  }

  reset(): void {
    this.setPoseSource(undefined);
    this.clearTelemetry();
  }
}
