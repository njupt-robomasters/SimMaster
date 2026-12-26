import type { ExtendedDirectControlInput } from '@/contracts';
import type { PhysicsBridge, PhysicsStepOutput } from '../physics/PhysicsBridge';
import type { RemoteRobotMotionTarget } from '../physics/KinematicFallbackWorld';
import type { resolveLocalChassisPowerPolicy } from '../sessionFrameAssembler';
import type { PhysicsRobotState } from '../types';

export interface IRobotControlProvider<TStep, TSnapshot> {
  step(frame: TStep): TSnapshot;
  reset?(): void;
}

export interface ControlInputSink {
  sendDirect(input: ExtendedDirectControlInput): void;
  sendVt13(input: ExtendedDirectControlInput, driving: boolean): void;
}

export interface LocalDriveStep {
  physics: PhysicsBridge;
  robotId: number;
  localDtSec: number;
  worldDtSec: number;
  input: ExtendedDirectControlInput;
  canDrive: boolean;
  power: ReturnType<typeof resolveLocalChassisPowerPolicy>;
  remoteMotion?: readonly RemoteRobotMotionTarget[];
}

export interface LocalDriveSnapshot extends PhysicsStepOutput {
  state: PhysicsRobotState | null;
  telemetryExpired?: boolean;
}

export interface LocalControlProvider extends IRobotControlProvider<LocalDriveStep, LocalDriveSnapshot> {
  routeInput(input: ExtendedDirectControlInput, sink?: ControlInputSink): ExtendedDirectControlInput;
}
