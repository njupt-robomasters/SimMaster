import type { InputAdapter } from '@/input/InputAdapter';
import { computeStickOutput } from './touchGeometry';
import {
  parseHandheldActionId,
  type HandheldBox,
  type HandheldControlId,
  type HandheldPreset,
} from './handheldLayout';

interface Position { x: number; y: number }
export type FirePodZone = 'fire' | 'aim';
export type FirePodState = 'idle' | 'fire' | 'aim' | 'aim-fire';
export type GestureMoveResult = 'none' | 'stick' | 'state';

export interface StickVector {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

interface Finger extends Position {
  id: HandheldControlId;
  startX: number;
  startY: number;
  rect: HandheldBox;
  fireMode?: Exclude<FirePodState, 'idle'>;
  fireOriginZone?: FirePodZone;
}

export const IDLE_STICK: Readonly<StickVector> = Object.freeze({ x: 0, y: 0, vx: 0, vy: 0 });

/**
 * Each pointer owns one touch widget until released.
 * Right-hand `btn-fire` combines independent Fire (left half) and hold-to-Aim + slide-left-to-Fire (right half).
 */
export class HandheldGestures {
  private readonly fingers = new Map<number, Finger>();
  private stick: Readonly<StickVector> = IDLE_STICK;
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

  public getStick(): Readonly<StickVector> {
    return this.stick;
  }

  public snapshot() {
    const held = new Set<HandheldControlId>();
    let aimFireState: FirePodState = 'idle';
    for (const finger of this.fingers.values()) {
      held.add(finger.id);
      if (finger.id === 'btn-fire' && finger.fireMode) {
        aimFireState = finger.fireMode;
      }
    }
    if (this.input.getTouchState().spinTop) held.add('btn-spin');
    return { held, stick: this.stick, aimFireState };
  }

  public start(
    pointer: number,
    id: HandheldControlId,
    point: Position,
    rect: HandheldBox,
    fireZoneHint?: FirePodZone,
  ): boolean {
    if (this.input.isSuspended() || this.fingers.has(pointer) || this.owns(id)) return false;
    if (id !== 'aim-pad' && id !== 'btn-camera' && !this.input.canDriveRobot()) return false;

    const finger: Finger = { id, x: point.x, y: point.y, startX: point.x, startY: point.y, rect };
    this.fingers.set(pointer, finger);

    if (id === 'move-stick') {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const limit = this.mode === 'floating' ? rect.width * 0.2 : 0;
      const dx = Math.min(limit, Math.max(-limit, point.x - cx));
      const dy = Math.min(limit, Math.max(-limit, point.y - cy));
      this.origin = { x: cx + dx, y: cy + dy, radius: rect.width * 0.34, dx, dy };
      this.moveStick(point);
      return true;
    }

    if (id === 'btn-fire') {
      const autoAimEnabled = this.input.getTouchAccess().autoAim;
      const zone: FirePodZone = !autoAimEnabled
        ? 'fire'
        : fireZoneHint ?? (point.x >= rect.left + rect.width * 0.5 ? 'aim' : 'fire');
      finger.fireOriginZone = zone;
      if (zone === 'aim') {
        finger.fireMode = 'aim';
        this.input.setTouchState({ fireSecondary: true, firePrimary: false });
      } else {
        finger.fireMode = 'fire';
        this.input.setTouchState({ firePrimary: true, fireSecondary: false }, 'press');
      }
      return true;
    }

    const actionId = parseHandheldActionId(id);
    if (actionId) {
      this.input.setTouchActionPressed(actionId, true, 'press');
    }
    return true;
  }

  private moveStick(point: Position): void {
    const { x, y, dx, dy, radius } = this.origin;
    const { clampedDx, clampedDy, vx, vy } = computeStickOutput(point.x - x, point.y - y, radius, this.preset.stickDeadzone);
    this.stick = { x: dx + clampedDx, y: dy + clampedDy, vx, vy };
    this.input.setTouchState({ moveRight: vx, moveForward: vy });
  }

  public move(pointer: number, point: Position): GestureMoveResult {
    const finger = this.fingers.get(pointer);
    if (!finger || this.input.isSuspended()) return 'none';

    if (finger.id === 'move-stick') {
      this.moveStick(point);
      return 'stick';
    }

    if (finger.id === 'btn-fire') {
      if (finger.fireOriginZone === 'aim') {
        const dx = point.x - finger.startX;
        const threshold = Math.max(22, finger.rect.width * 0.24);
        const enterFire = dx <= -threshold || point.x <= finger.rect.left + finger.rect.width * 0.45;
        const exitFire = dx > -threshold * 0.55 && point.x > finger.rect.left + finger.rect.width * 0.52;
        let changed = false;
        if (finger.fireMode !== 'aim-fire' && enterFire) {
          finger.fireMode = 'aim-fire';
          this.input.setTouchState({ fireSecondary: true, firePrimary: true }, 'press');
          changed = true;
        } else if (finger.fireMode === 'aim-fire' && exitFire) {
          finger.fireMode = 'aim';
          this.input.setTouchState({ fireSecondary: true, firePrimary: false });
          changed = true;
        }
        finger.x = point.x;
        finger.y = point.y;
        return changed ? 'state' : 'none';
      }
      // Independent fire thumb can drag to aim when no separate aim-pad finger is active.
      if (!this.owns('aim-pad')) {
        const k = this.preset.aimSensitivity;
        this.input.addTouchAimDelta((point.x - finger.x) * k, (point.y - finger.y) * k, true);
      }
      finger.x = point.x;
      finger.y = point.y;
      return 'none';
    }

    if (finger.id === 'aim-pad') {
      const k = this.preset.aimSensitivity;
      this.input.addTouchAimDelta((point.x - finger.x) * k, (point.y - finger.y) * k, true);
    }
    finger.x = point.x;
    finger.y = point.y;
    return 'none';
  }

  public finish(pointer: number, cancelled: boolean): boolean {
    const finger = this.fingers.get(pointer);
    if (!finger) return false;
    this.fingers.delete(pointer);
    const { id } = finger;
    const edge = cancelled ? 'cancel' : undefined;

    if (id === 'btn-fire') {
      if (finger.fireMode === 'aim-fire') {
        this.input.setTouchState({ firePrimary: false, fireSecondary: false }, edge);
      } else if (finger.fireMode === 'aim') {
        this.input.setTouchState({ fireSecondary: false }, edge);
      } else {
        this.input.setTouchState({ firePrimary: false }, edge);
      }
      return true;
    }

    if (id === 'move-stick') {
      this.stick = IDLE_STICK;
      this.input.setTouchState({ moveForward: 0, moveRight: 0 });
      return true;
    }

    const actionId = parseHandheldActionId(id);
    if (actionId) {
      this.input.setTouchActionPressed(actionId, false, edge);
      return true;
    }

    if (!cancelled && !this.input.isSuspended()) this.tap(id);
    return true;
  }

  private tap(id: HandheldControlId): void {
    if (id === 'btn-camera') this.input.cycleCameraMode();
    if (!this.input.canDriveRobot()) return;
    if (id === 'btn-spin') this.input.setTouchState({ spinTop: !this.input.getTouchState().spinTop });
  }

  public reset(): void {
    this.fingers.clear();
    this.stick = IDLE_STICK;
    this.input.resetTouchState();
  }
}
