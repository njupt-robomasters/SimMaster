import { OfficialMouseSensitivity } from './NativeInputModels';
import type { ConsumedPointerDeltas, PointerCaptureCallbacks, PointerCaptureOptions } from './InputTypes';

type MouseMove = MouseEvent & Partial<Pick<PointerEvent, 'getCoalescedEvents'>>;

export const DEFAULT_MOUSE_SENSITIVITY = OfficialMouseSensitivity.evaluate(
  OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE,
  60,
  60,
).effectiveRadPerPixel;
export const DEFAULT_TOUCH_SENSITIVITY = 0.0042;

class MotionDeltas {
  dx = 0;
  dy = 0;
  yaw = 0;
  pitch = 0;
  panX = 0;
  panY = 0;

  clear(): void {
    this.dx = this.dy = this.yaw = this.pitch = this.panX = this.panY = 0;
  }
}

/** Accumulate input in both raw pixels and radians, then drain it exactly once per frame. */
export class PointerMotion {
  private explicitMouseSensitivityOverride: number | null;
  private officialSensitivitySlider: number;
  private targetFps: number;
  private actualFps: number;
  private touchSensitivity: number;
  private invertYaw: boolean;
  private invertPitch: boolean;

  private readonly mouse = new MotionDeltas();
  private readonly touch = new MotionDeltas();
  private pendingWheelDelta = 0;

  constructor(options: PointerCaptureOptions = {}) {
    this.explicitMouseSensitivityOverride = options.mouseSensitivity ?? null;
    this.officialSensitivitySlider = options.officialSensitivitySlider ?? OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE;
    this.targetFps = options.targetFps ?? 60;
    this.actualFps = options.actualFps ?? 60;
    this.touchSensitivity = options.touchSensitivity ?? DEFAULT_TOUCH_SENSITIVITY;
    this.invertYaw = Boolean(options.invertYaw);
    this.invertPitch = Boolean(options.invertPitch);
  }

  public setOfficialMouseSensitivity(slider0To100: number, targetFps?: number, actualFps?: number): void {
    this.explicitMouseSensitivityOverride = null;
    this.officialSensitivitySlider = Math.max(0, Math.min(100, slider0To100));
    if (targetFps !== undefined) this.targetFps = targetFps;
    if (actualFps !== undefined) this.actualFps = actualFps;
  }

  public updateFrameTiming(actualFps: number, targetFps?: number): void {
    if (Number.isFinite(actualFps) && actualFps > 0) this.actualFps = actualFps;
    if (targetFps !== undefined && Number.isFinite(targetFps) && targetFps > 0) this.targetFps = targetFps;
  }

  public getOfficialSensitivitySlider(): number {
    return this.officialSensitivitySlider;
  }

  public getEffectiveMouseSensitivityRadPerPx(): number {
    if (this.explicitMouseSensitivityOverride !== null) return this.explicitMouseSensitivityOverride;
    return OfficialMouseSensitivity.evaluate(this.officialSensitivitySlider, this.targetFps, this.actualFps).effectiveRadPerPixel;
  }

  public setSensitivity(opts: PointerCaptureOptions): void {
    if (opts.mouseSensitivity !== undefined) this.explicitMouseSensitivityOverride = opts.mouseSensitivity;
    if (opts.officialSensitivitySlider !== undefined) {
      this.explicitMouseSensitivityOverride = null;
      this.officialSensitivitySlider = opts.officialSensitivitySlider;
    }
    if (opts.targetFps !== undefined) this.targetFps = opts.targetFps;
    if (opts.actualFps !== undefined) this.actualFps = opts.actualFps;
    if (opts.touchSensitivity !== undefined) this.touchSensitivity = opts.touchSensitivity;
    if (opts.invertYaw !== undefined) this.invertYaw = opts.invertYaw;
    if (opts.invertPitch !== undefined) this.invertPitch = opts.invertPitch;
  }

  public accumulateLookDelta(dxPx: number, dyPx: number, sensitivity: number, touch = false): void {
    const deltas = touch ? this.touch : this.mouse;
    deltas.dx += dxPx;
    deltas.dy += dyPx;
    deltas.yaw += dxPx * sensitivity * (this.invertYaw ? -1 : 1);
    deltas.pitch += dyPx * sensitivity * (this.invertPitch ? 1 : -1);
  }

  public addTouchAimDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks, pan = false): void {
    if (suspended || (dxPx === 0 && dyPx === 0)) return;
    this.accumulateDrag(dxPx, dyPx, pan, true);
    cb.onActiveDevice?.('touch');
  }

  public injectMouseDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended) return;
    this.accumulateLookDelta(dxPx, dyPx, this.getEffectiveMouseSensitivityRadPerPx());
    if (dxPx !== 0 || dyPx !== 0) cb.onActiveDevice?.('keyboard-mouse');
  }

  public injectWheel(deltaNotches: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended || !Number.isFinite(deltaNotches) || deltaNotches === 0) return;
    this.pendingWheelDelta += deltaNotches;
    cb.onWheelZoom?.(deltaNotches);
  }

  public handleWheel(e: WheelEvent, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended) return;
    e.preventDefault();
    const raw = -e.deltaY / 100;
    const notches = Math.max(-3, Math.min(3, Math.abs(raw) < 0.05 ? -Math.sign(e.deltaY) : raw));
    this.injectWheel(notches, false, cb);
  }

  public accumulateLockedMouseMove(e: MouseMove, acquiredAt: number, cb: PointerCaptureCallbacks): void {
    const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : undefined;
    const rawEvents = coalesced?.length ? coalesced : [e];
    const nowMs = performance.now();
    const recentlyLocked = acquiredAt > 0 && nowMs - acquiredAt < 120;
    let totalDx = 0;
    let totalDy = 0;
    for (const sample of rawEvents) {
      const mx = sample.movementX || 0;
      const my = sample.movementY || 0;
      if (mx === 0 && my === 0) continue;
      // Guard Chromium Windows pointer-lock jump spikes on lock acquisition or high-polling mice.
      const mag = Math.hypot(mx, my);
      if (recentlyLocked && mag > 300) continue;
      if (mag > 450) continue;
      totalDx += mx;
      totalDy += my;
    }
    if (totalDx === 0 && totalDy === 0) return;
    this.accumulateLookDelta(totalDx, totalDy, this.getEffectiveMouseSensitivityRadPerPx());
    cb.onActiveDevice?.('keyboard-mouse');
  }

  public accumulateDrag(dx: number, dy: number, pan: boolean, touch: boolean): void {
    if (dx === 0 && dy === 0) return;
    if (pan) {
      const deltas = touch ? this.touch : this.mouse;
      deltas.panX += dx;
      deltas.panY += dy;
      return;
    }
    this.accumulateLookDelta(dx, dy, touch ? this.touchSensitivity : this.getEffectiveMouseSensitivityRadPerPx(), touch);
  }

  public consumeDeltas(isDragLook: boolean): ConsumedPointerDeltas {
    const x = this.mouse.panX + this.touch.panX;
    const y = this.mouse.panY + this.touch.panY;
    const out: ConsumedPointerDeltas = {
      yawDeltaRad: this.mouse.yaw + this.touch.yaw,
      pitchDeltaRad: this.mouse.pitch + this.touch.pitch,
      mouseDxPx: this.mouse.dx + this.touch.dx,
      mouseDyPx: this.mouse.dy + this.touch.dy,
      wheelDelta: this.pendingWheelDelta,
      topDownPanDeltaPx: x || y ? { x, y } : undefined,
      isDragLook,
    };
    this.discardDeltas();
    return out;
  }

  public discardTouchDeltas(): void {
    this.touch.clear();
  }

  public discardDeltas(): void {
    this.discardTouchDeltas();
    this.mouse.clear();
    this.pendingWheelDelta = 0;
  }
}
