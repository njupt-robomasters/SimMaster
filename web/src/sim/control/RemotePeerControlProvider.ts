import type { RemoteRobotMotionTarget } from '../physics/KinematicFallbackWorld';
import type { IRobotControlProvider } from './RobotControlProvider';

type MotionSource = () => readonly RemoteRobotMotionTarget[];

export interface RemoteDriveStep {
  localRobotId: number;
  remoteMotion?: readonly RemoteRobotMotionTarget[];
}

/** A room supplies one sampled set per world step, independently of local input and RTF. */
export class RemotePeerControlProvider implements IRobotControlProvider<RemoteDriveStep, readonly RemoteRobotMotionTarget[]> {
  private sample: MotionSource | null = null;

  bind(sample: MotionSource | null): void {
    this.sample = sample;
  }

  step(frame: RemoteDriveStep): readonly RemoteRobotMotionTarget[] {
    const motion = frame.remoteMotion ?? this.sample?.();
    if (!motion?.length) return [];
    return motion.filter((target) => target.robotId > 0 && target.robotId !== frame.localRobotId);
  }

  reset(): void {
    this.sample = null;
  }
}
