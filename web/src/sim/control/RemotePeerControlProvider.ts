import type { RemoteRobotMotionTarget } from '../physics/KinematicFallbackWorld';
import type { SightGraphicPrimitive } from '@/contracts';
import type { IRobotControlProvider } from './RobotControlProvider';

type MotionSource = () => readonly RemoteRobotMotionTarget[];

export interface RemoteSight {
  graphics: SightGraphicPrimitive[];
  muzzleSpeedMps: number;
}

export interface RemoteDriveStep {
  localRobotId: number;
  remoteMotion?: readonly RemoteRobotMotionTarget[];
}

/** A room supplies one sampled set per world step, independently of local input and RTF. */
export class RemotePeerControlProvider implements IRobotControlProvider<RemoteDriveStep, readonly RemoteRobotMotionTarget[]> {
  private sample: MotionSource | null = null;
  private readonly sights = new Map<number, RemoteSight>();

  bind(sample: MotionSource | null): void {
    this.sample = sample;
  }

  setSight(robotId: number, sight: RemoteSight | null): void {
    if (sight) this.sights.set(robotId, sight);
    else this.sights.delete(robotId);
  }

  getSight(robotId: number): RemoteSight | null | undefined {
    // Undefined leaves standalone spectator telemetry to the local referee. A live
    // room with no current sight for this seat must clear its previous overlay.
    return this.sights.get(robotId) ?? (this.sample ? null : undefined);
  }

  step(frame: RemoteDriveStep): readonly RemoteRobotMotionTarget[] {
    const motion = frame.remoteMotion ?? this.sample?.();
    if (!motion?.length) return [];
    return motion.filter((target) => target.robotId > 0 && target.robotId !== frame.localRobotId);
  }

  reset(): void {
    this.sample = null;
    this.sights.clear();
  }
}
