import type { TouchControlState } from './InputTypes';
import { IDLE_TOUCH_STATE } from './RobotActionLatchState';

export interface TouchAccess {
  generation: number;
  suspended: boolean;
  drive: boolean;
  camera: boolean;
  autoAim: boolean;
}

/** Physical holds and a completed tap between polls are distinct. A cancellation must never create a tap. */
export class TouchSampler {
  private held = { ...IDLE_TOUCH_STATE };
  private pendingFire = false;
  private pendingJump = false;
  private access: TouchAccess = { generation: 0, suspended: false, drive: false, camera: false, autoAim: false };
  private readonly listeners = new Set<() => void>();

  public readonly getAccess = () => this.access;
  public readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  public setAccess(next: Omit<TouchAccess, 'generation'>): void {
    const { suspended, drive, camera, autoAim, generation } = this.access;
    if (suspended === next.suspended && drive === next.drive && camera === next.camera && autoAim === next.autoAim) return;
    this.access = { ...next, generation: drive === next.drive ? generation : generation + 1 };
    for (const listener of this.listeners) listener();
  }

  public update(patch: Partial<TouchControlState>, edge?: 'press' | 'cancel'): boolean {
    this.held = { ...this.held, ...patch };
    if (edge && patch.firePrimary !== undefined) this.pendingFire = edge === 'press';
    if (edge && patch.jump !== undefined) this.pendingJump = edge === 'press';
    return Boolean(
      (patch.moveForward !== undefined && Math.abs(patch.moveForward) > 0.01) ||
      (patch.moveRight !== undefined && Math.abs(patch.moveRight) > 0.01) ||
      patch.firePrimary || patch.fireSecondary || patch.spinTop || patch.jump || patch.crouchOrFold || patch.boostCap
    );
  }

  public read(): TouchControlState { return { ...this.held }; }

  public sample(): TouchControlState {
    if (!this.pendingFire && !this.pendingJump) return this.held;
    const sample = {
      ...this.held,
      firePrimary: this.pendingFire || this.held.firePrimary,
      jump: this.pendingJump || this.held.jump,
    };
    this.pendingFire = false;
    this.pendingJump = false;
    return sample;
  }

  public reset(): void {
    this.held = { ...IDLE_TOUCH_STATE };
    this.pendingFire = false;
    this.pendingJump = false;
  }

  /** Even a suspend/resume in one React batch must invalidate the old physical fingers. */
  public interrupt(): void {
    this.reset();
    this.access = { ...this.access, generation: this.access.generation + 1 };
    for (const listener of this.listeners) listener();
  }
}
