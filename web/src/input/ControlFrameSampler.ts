import type { CameraMode, ExtendedDirectControlInput, SpinDirection } from '@/contracts';
import type { GamepadSampleFrame } from './GamepadSampler';
import type { KeyboardSampleFrame, KeyboardSampler } from './KeyboardSampler';
import type { PointerCaptureController } from './PointerCaptureController';
import type { RobotActionLatchState } from './RobotActionLatchState';
import type { RobotActionState } from './RobotActionState';
import type { TouchControlState } from './InputTypes';

function clampAxis(value: number): number {
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

/** Drain single-frame edges once and mix the devices for the current camera and driving role. */
export class ControlFrameSampler {
  constructor(
    private readonly keyboard: KeyboardSampler,
    private readonly pointer: PointerCaptureController,
    private readonly latch: RobotActionLatchState,
    private readonly dynamicActions: RobotActionState,
  ) {}

  public compose(
    cameraMode: CameraMode,
    canDrive: boolean,
    kb: KeyboardSampleFrame,
    gp: GamepadSampleFrame,
    touch: TouchControlState,
  ): ExtendedDirectControlInput {
    const deltas = this.pointer.consumeDeltas();
    const jumpJustPressed = this.latch.consumeJumpEdge();
    const actionFrame = this.dynamicActions.consumeFrame();

    const moveForward = clampAxis(kb.moveForward + gp.moveForward + touch.moveForward);
    const moveRight = clampAxis(kb.moveRight + gp.moveRight + touch.moveRight);
    const gimbalYawDeltaRad = deltas.yawDeltaRad + gp.yawDeltaRad;
    const gimbalPitchDeltaRad = deltas.pitchDeltaRad + gp.pitchDeltaRad;

    const isCameraFlightMode = cameraMode === 3 || cameraMode === 4 || cameraMode === 5;
    const freeFlyUp = isCameraFlightMode
      ? (this.keyboard.isCodePressed('ShiftLeft') ? 1 : 0) + (this.keyboard.isCodePressed('ControlLeft') ? -1 : 0) : 0;
    const freeFlyFast = cameraMode === 5 && this.keyboard.isCodePressed('Space');

    if (!canDrive) {
      this.pointer.getPointerButtonState().clearPendingClick();
      return {
        moveForward, moveRight, gimbalYawDeltaRad, gimbalPitchDeltaRad,
        firePrimary: false, fireSecondary: false, spinTop: false, spinDirection: 0,
        jump: false, jumpJustPressed: false, crouchOrFold: false,
        wantFold: this.latch.getWantFold(), legStance: this.latch.getLegStance(),
        boostCap: false, cameraMode, freeFlyUp, freeFlyFast,
        wheelDelta: deltas.wheelDelta, mouseDxPx: deltas.mouseDxPx, mouseDyPx: deltas.mouseDyPx,
        topDownPanDeltaPx: deltas.topDownPanDeltaPx, isDragLook: deltas.isDragLook,
        robotActions: actionFrame.active,
        robotActionTriggers: [],
      };
    }

    let spinDirection: SpinDirection = 0;
    if (kb.spinCcw !== kb.spinCw) spinDirection = kb.spinCcw ? 1 : -1;
    else if (gp.spinTop || touch.spinTop) spinDirection = 1;

    const btnState = this.pointer.getPointerButtonState();
    const jump = kb.jump || gp.jump || touch.jump;
    const crouchOrFold = this.latch.getWantFold() || gp.crouchOrFold || touch.crouchOrFold;

    return {
      moveForward, moveRight, gimbalYawDeltaRad, gimbalPitchDeltaRad,
      firePrimary: btnState.consumeLeftFireInput() || gp.firePrimary || touch.firePrimary,
      fireSecondary: btnState.isRightPressed || gp.fireSecondary || touch.fireSecondary,
      spinTop: spinDirection !== 0, spinDirection, jump,
      jumpJustPressed: jumpJustPressed || (jump && this.latch.allowsJumpFallbackEdge()),
      crouchOrFold, wantFold: crouchOrFold, legStance: this.latch.getLegStance(),
      boostCap: this.keyboard.isCodePressed(kb.superCapCode) || gp.boostCap || touch.boostCap, cameraMode,
      freeFlyUp: 0, freeFlyFast: false,
      wheelDelta: deltas.wheelDelta, mouseDxPx: deltas.mouseDxPx, mouseDyPx: deltas.mouseDyPx,
      topDownPanDeltaPx: deltas.topDownPanDeltaPx, isDragLook: deltas.isDragLook,
      robotActions: actionFrame.active,
      robotActionTriggers: actionFrame.triggered,
    };
  }
}
