import { OfficialMouseSensitivity } from './NativeInputModels';
import type { ConsumedPointerDeltas, PointerCaptureCallbacks, PointerCaptureOptions } from './InputTypes';

type MouseMove = MouseEvent & Partial<Pick<PointerEvent, 'getCoalescedEvents'>>;

export const DEFAULT_MOUSE_SENSITIVITY = OfficialMouseSensitivity.evaluate(
  OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE,
  60,
  60,
).effectiveRadPerPixel;
export const DEFAULT_TOUCH_SENSITIVITY = 0.0042;

/** Accumulate input in both raw pixels and radians, then drain it exactly once per frame. */
export class PointerMotion {
  private explicitMouseSensitivityOverride: number | null;
  private officialSensitivitySlider: number;
  private targetFps: number;
  private actualFps: number;
  private touchSensitivity: number;
  private invertYaw: boolean;
  private invertPitch: boolean;

  private pendingYawDeltaRad = 0;
  private pendingPitchDeltaRad = 0;
  private pendingRawMouseDxPx = 0;
  private pendingRawMouseDyPx = 0;
  private pendingWheelDelta = 0;
  private pendingTopDownPanX = 0;
  private pendingTopDownPanY = 0;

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

  public accumulateLookDelta(dxPx: number, dyPx: number, sensitivity: number): void {
    this.pendingRawMouseDxPx += dxPx;
    this.pendingRawMouseDyPx += dyPx;
    this.pendingYawDeltaRad += dxPx * sensitivity * (this.invertYaw ? -1 : 1);
    this.pendingPitchDeltaRad += dyPx * sensitivity * (this.invertPitch ? 1 : -1);
  }

  public addTouchAimDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended || (dxPx === 0 && dyPx === 0)) return;
    this.accumulateLookDelta(dxPx, dyPx, this.touchSensitivity);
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
      this.pendingTopDownPanX += dx;
      this.pendingTopDownPanY += dy;
      return;
    }
    this.accumulateLookDelta(dx, dy, touch ? this.touchSensitivity : this.getEffectiveMouseSensitivityRadPerPx());
  }

  public consumeDeltas(isDragLook: boolean): ConsumedPointerDeltas {
    const out: ConsumedPointerDeltas = {
      yawDeltaRad: this.pendingYawDeltaRad,
      pitchDeltaRad: this.pendingPitchDeltaRad,
      mouseDxPx: this.pendingRawMouseDxPx,
      mouseDyPx: this.pendingRawMouseDyPx,
      wheelDelta: this.pendingWheelDelta,
      topDownPanDeltaPx: this.pendingTopDownPanX !== 0 || this.pendingTopDownPanY !== 0
        ? { x: this.pendingTopDownPanX, y: this.pendingTopDownPanY } : undefined,
      isDragLook,
    };
    this.discardDeltas();
    return out;
  }

  public discardDeltas(): void {
    this.pendingYawDeltaRad = 0;
    this.pendingPitchDeltaRad = 0;
    this.pendingRawMouseDxPx = 0;
    this.pendingRawMouseDyPx = 0;
    this.pendingWheelDelta = 0;
    this.pendingTopDownPanX = 0;
    this.pendingTopDownPanY = 0;
  }
}
