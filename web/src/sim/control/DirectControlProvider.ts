import type { ExtendedDirectControlInput } from '@/contracts';
import { applyDrivingModeGate } from '../sessionFrameAssembler';
import type { ControlInputSink, LocalControlProvider, LocalDriveSnapshot, LocalDriveStep } from './RobotControlProvider';

/** Direct drive uses the simulation clock of the local robot, with independent chassis and gimbal rails. */
export class DirectControlProvider implements LocalControlProvider {
  routeInput(input: ExtendedDirectControlInput, sink?: ControlInputSink): ExtendedDirectControlInput {
    sink?.sendDirect(input);
    return input;
  }

  step(frame: LocalDriveStep): LocalDriveSnapshot {
    const { robotId, physics, localDtSec, worldDtSec, power, remoteMotion } = frame;
    const input = applyDrivingModeGate(frame.input, frame.canDrive);
    const gated = {
      ...input,
      moveForward: power.drivePowered ? input.moveForward : 0,
      moveRight: power.drivePowered ? input.moveRight : 0,
      spinTop: power.drivePowered && input.spinTop,
      spinDirection: power.drivePowered ? input.spinDirection : 0,
      jump: power.drivePowered && input.jump,
      jumpJustPressed: power.drivePowered && input.jumpJustPressed,
      boostCap: power.drivePowered && input.boostCap,
      gimbalYawDeltaRad: power.gimbalPowered ? input.gimbalYawDeltaRad : 0,
      gimbalPitchDeltaRad: power.gimbalPowered ? input.gimbalPitchDeltaRad : 0,
    } satisfies ExtendedDirectControlInput;
    const result = physics.step(robotId, robotId > 0 ? localDtSec : 0, worldDtSec, gated,
      power.powerLimitEnabled, power.powerTripEnabled, remoteMotion);
    return { ...result, state: robotId > 0 ? physics.getRobotState(robotId) : null };
  }
}
