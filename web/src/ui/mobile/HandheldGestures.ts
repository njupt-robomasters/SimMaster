import type { LegStance } from '@/contracts';
import type { InputAdapter } from '@/input/InputAdapter';
import { computeStickOutput } from './touchGeometry';
import type { HandheldBox, HandheldControlId, HandheldPreset } from './handheldLayout';

interface Position { x: number; y: number }
interface Finger extends Position { id: HandheldControlId }

const NEXT_STANCE: Record<LegStance, LegStance> = { low: 'middle', middle: 'high', high: 'low' };
const IDLE_STICK = { x: 0, y: 0, vx: 0, vy: 0 };
const primary = (key: HandheldControlId) => key === 'btn-fire' || key === 'btn-fire-left';

/** Each pointer owns one action until released. Both triggers feed the same primary fire input. */
export class HandheldGestures {
  private readonly fingers = new Map<number, Finger>();
  private stick = IDLE_STICK;
  private origin = { x: 0, y: 0, radius: 0, dx: 0, dy: 0 };

  constructor(
    private readonly input: InputAdapter,
    private readonly preset: HandheldPreset,
    private readonly mode: 'floating' | 'fixed',
  ) {}

  private owns(id: HandheldControlId): boolean {
    for (const key of this.fingers.values()) if (key.id === id) return true;
    return false;
  }

  public snapshot() {
    const held = new Set<HandheldControlId>();
    for (const finger of this.fingers.values()) held.add(finger.id);
    if (this.input.getTouchState().spinTop) held.add('btn-spin');
    const folded = this.input.getWantFold();
    if (folded) held.add('btn-fold');
    return { held, stick: this.stick, stance: this.input.getLegStance(), folded };
  }

  public start(pointer: number, id: HandheldControlId, point: Position, rect: HandheldBox): boolean {
    if (this.input.isSuspended() || this.fingers.has(pointer) || this.owns(id)) return false;
    if (id !== 'aim-pad' && id !== 'btn-camera' && !this.input.canDriveRobot()) return false;
    this.fingers.set(pointer, { id, ...point });
    switch (id) {
      case 'move-stick': {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const limit = this.mode === 'floating' ? rect.width * 0.2 : 0;
        const dx = Math.min(limit, Math.max(-limit, point.x - cx));
        const dy = Math.min(limit, Math.max(-limit, point.y - cy));
        this.origin = { x: cx + dx, y: cy + dy, radius: rect.width * 0.34, dx, dy };
        this.moveStick(point);
        break;
      }
      case 'btn-fire':
      case 'btn-fire-left':
        this.input.setTouchState({ firePrimary: true }, 'press');
        break;
      case 'btn-autoaim':
        this.input.setTouchState({ fireSecondary: true });
        break;
      case 'btn-jump':
        this.input.setTouchState({ jump: true }, 'press');
        break;
      case 'btn-cap':
        this.input.setTouchState({ boostCap: true });
        break;
      case 'btn-rune':
        this.input.setTouchRuneHeld(true);
        break;
    }
    return true;
  }

  private moveStick(point: Position): void {
    const { x, y, dx, dy, radius } = this.origin;
    const { clampedDx, clampedDy, vx, vy } = computeStickOutput(point.x - x, point.y - y, radius, this.preset.stickDeadzone);
    this.stick = { x: dx + clampedDx, y: dy + clampedDy, vx, vy };
    this.input.setTouchState({ moveRight: vx, moveForward: vy });
  }

  public move(pointer: number, point: Position): boolean {
    const finger = this.fingers.get(pointer);
    if (!finger || this.input.isSuspended()) return false;
    if (finger.id === 'move-stick') {
      this.moveStick(point);
      return true;
    }
    // A thumb can aim while firing. A separate aiming finger takes priority over trigger drift.
    if (finger.id === 'aim-pad' || (finger.id === 'btn-fire' && !this.owns('aim-pad'))) {
      const k = this.preset.aimSensitivity;
      this.input.addTouchAimDelta((point.x - finger.x) * k, (point.y - finger.y) * k, true);
    }
    finger.x = point.x;
    finger.y = point.y;
    return false;
  }

  public finish(pointer: number, cancelled: boolean): boolean {
    const finger = this.fingers.get(pointer);
    if (!finger) return false;
    this.fingers.delete(pointer);
    const { id } = finger;
    const edge = cancelled ? 'cancel' : undefined;
    if (primary(id)) {
      if (!this.owns('btn-fire') && !this.owns('btn-fire-left')) {
        this.input.setTouchState({ firePrimary: false }, edge);
      }
    } else if (id === 'move-stick') {
      this.stick = IDLE_STICK;
      this.input.setTouchState({ moveForward: 0, moveRight: 0 });
    } else if (id === 'btn-jump') this.input.setTouchState({ jump: false }, edge);
    else if (id === 'btn-autoaim') this.input.setTouchState({ fireSecondary: false });
    else if (id === 'btn-cap') this.input.setTouchState({ boostCap: false });
    else if (id === 'btn-rune') this.input.setTouchRuneHeld(false);
    else if (!cancelled && !this.input.isSuspended()) this.tap(id);
    return true;
  }

  private tap(id: HandheldControlId): void {
    if (id === 'btn-camera') this.input.cycleCameraMode();
    if (!this.input.canDriveRobot()) return;
    if (id === 'btn-spin') this.input.setTouchState({ spinTop: !this.input.getTouchState().spinTop });
    if (id === 'btn-fold') this.input.setWantFold(!this.input.getWantFold());
    if (id === 'btn-stance') this.input.setLegStance(NEXT_STANCE[this.input.getLegStance()]);
  }

  public reset(): void {
    this.fingers.clear();
    this.stick = IDLE_STICK;
    this.input.resetTouchState();
  }
}
