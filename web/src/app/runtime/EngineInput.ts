import {
  isMatchCountdown,
  MatchStage,
  type ControlLeaseState,
  type ControlSource,
  type MatchSnapshot,
  type McuVt13Payload,
  type RenderPropState,
  type SimPropSyncPayload,
  type TeamSide,
} from '@/contracts';
import { VT13_KEY_BITMASK_MAP } from '@/input';
import type { Vt13ControlState } from '@/store/types';
import { playerScreenMask } from './PlayerScreen';

export const RELEASED_VT13_REMOTE_CONTROLS = {
  leftX: 0,
  leftY: 0,
  rightX: 0,
  rightY: 0,
  wheel: 0,
  fn1: false,
  fn2: false,
  pause: false,
  trigger: false,
  pressedKeys: {},
} as const;

export interface Vt13EligibilityState {
  screen: string;
  controlSource: ControlSource;
  selectedTeam: TeamSide;
  selectedRobotId: number;
  matchSnapshot: MatchSnapshot | null;
}

/** True when the seated MCU player may open or operate the virtual VT13 remote (all camera modes 1–5). */
export function isVt13RemoteEligible(state: Vt13EligibilityState): boolean {
  if (state.screen !== 'arena' || state.controlSource !== 'mcu') return false;
  if (state.selectedTeam === 'spectator' || state.selectedRobotId <= 0) return false;
  const snap = state.matchSnapshot;
  if (snap) {
    if (isMatchCountdown(snap) || snap.stage === MatchStage.Settlement) return false;
    const localRobot = snap.robots.find((r) => r.robotId === state.selectedRobotId);
    if (playerScreenMask(snap.stage, localRobot) !== null) return false;
    if (localRobot && (!localRobot.isAlive || localRobot.isRedCardEjected)) return false;
  }
  return true;
}

/** True when this client owns the engine controller lease and may transmit VT13 remote commands. */
export function canSendVt13Remote(
  state: Vt13EligibilityState & { lease: Pick<ControlLeaseState, 'isSelfActiveController'> },
): boolean {
  return state.lease.isSelfActiveController && isVt13RemoteEligible(state);
}

const VT13_SHORT_KEY_ALIASES: Readonly<Record<string, number>> = {
  W: 1 << 0,
  S: 1 << 1,
  A: 1 << 2,
  D: 1 << 3,
  Shift: 1 << 4,
  SHIFT: 1 << 4,
  Ctrl: 1 << 5,
  CTRL: 1 << 5,
  Control: 1 << 5,
  Q: 1 << 6,
  E: 1 << 7,
  R: 1 << 8,
  F: 1 << 9, // 0x0200
  G: 1 << 10,
  Z: 1 << 11,
  X: 1 << 12,
  C: 1 << 13,
  V: 1 << 14,
  B: 1 << 15,
};

export interface Vt13MouseInputOverride {
  mouseX?: number;
  mouseY?: number;
  mouseZ?: number;
  mouseLeft?: boolean;
  mouseRight?: boolean;
  mouseMiddle?: boolean;
  /** Optional precomputed 16-bit VT13 keyboard bitmask ORed with `pressedKeys`. */
  keysMask?: number;
}

function clampUnitAxis(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

export function clampInt16(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  const clamped = Math.max(-32768, Math.min(32767, Math.trunc(value)));
  return Object.is(clamped, -0) ? 0 : clamped;
}

/**
 * 1:1 port of native `RenderViewportControl.Input.cs:48-50` VT13 mouse scaling:
 * - Screen +Y is down; VT13 uses +Y for mouse-up (`-dyPx`) and +X for mouse-right (`+dxPx`).
 * - X uses floating scaling `dx * 0.1 * 60 * sensitivity / 100`.
 * - Y uses integer multiplier `Math.trunc(60 * sensitivity / 100)` (`-dy * 0.1 * Math.trunc(60 * sensitivity / 100)`).
 * - Z uses scroll wheel `wheel * 100` (+scroll up / -scroll down).
 */
export function computeVt13MouseCounts(
  dxPx: number,
  dyPx: number,
  wheelDelta: number,
  sensitivitySlider: number,
): { mouseX: number; mouseY: number; mouseZ: number } {
  const sens = Number.isFinite(sensitivitySlider)
    ? Math.max(0, Math.min(100, Math.round(sensitivitySlider)))
    : 36;
  const safeDx = Number.isFinite(dxPx) ? dxPx : 0;
  const safeDy = Number.isFinite(dyPx) ? dyPx : 0;
  const safeWheel = Number.isFinite(wheelDelta) ? wheelDelta : 0;
  const yMultiplier = Math.trunc((60 * sens) / 100);
  return {
    mouseX: clampInt16((safeDx * 0.1 * 60 * sens) / 100),
    mouseY: clampInt16(-safeDy * 0.1 * yMultiplier),
    mouseZ: clampInt16(safeWheel * 100),
  };
}

/**
 * Computes the exact 16-bit RoboMaster VT13 / 0x0304 keyboard bitmask from a pressed-key record,
 * preserving KeyF -> bit 9 (`0x0200`).
 */
export function computeVt13KeyBitmaskFromRecord(
  pressedKeys: Readonly<Record<string, boolean>> | undefined,
): number {
  if (!pressedKeys) return 0;
  let mask = 0;
  for (const [code, pressed] of Object.entries(pressedKeys)) {
    if (!pressed) continue;
    const bit = VT13_KEY_BITMASK_MAP[code] ?? VT13_SHORT_KEY_ALIASES[code];
    if (bit !== undefined) mask |= bit;
  }
  return mask & 0xffff;
}

/**
 * Maps UI `Vt13ControlState` plus live viewport mouse/keyboard capture state 1:1
 * onto `mcu.vt13` in the native engine.
 */
export function mapVt13ControlStateToPayload(
  vt: Vt13ControlState,
  mouse?: Vt13MouseInputOverride,
): McuVt13Payload {
  const mode = vt.modeSwitch === 'C' ? 0 : vt.modeSwitch === 'N' ? 1 : 2;
  const recordKeys = computeVt13KeyBitmaskFromRecord(vt.pressedKeys);
  const combinedKeys = (recordKeys | ((mouse?.keysMask ?? 0) & 0xffff)) & 0xffff;
  return {
    mode,
    leftX: clampUnitAxis(vt.leftX),
    leftY: clampUnitAxis(vt.leftY),
    rightX: clampUnitAxis(vt.rightX),
    rightY: clampUnitAxis(vt.rightY),
    wheel: clampUnitAxis(vt.wheel),
    pause: Boolean(vt.pause),
    fn1: Boolean(vt.fn1),
    fn2: Boolean(vt.fn2),
    trigger: Boolean(vt.trigger),
    mouseX: clampInt16(mouse?.mouseX),
    mouseY: clampInt16(mouse?.mouseY),
    mouseZ: clampInt16(mouse?.mouseZ),
    mouseLeft: Boolean(mouse?.mouseLeft),
    mouseRight: Boolean(mouse?.mouseRight),
    mouseMiddle: Boolean(mouse?.mouseMiddle),
    keys: combinedKeys,
    disconnected: !vt.power,
  };
}

/** Converts frontend `RenderPropState` to backend `SimPropSyncPayload` for native HIL physics. */
export function renderPropStateToSimPropSync(props: RenderPropState): SimPropSyncPayload {
  const toCoreAngles = (
    turnDeg: number | undefined,
    joints: RenderPropState['redCoreJoints'],
  ): number[] | undefined => {
    if (turnDeg === undefined && !joints) return undefined;
    return [
      turnDeg ?? 0,
      joints?.shoulder ?? 0,
      joints?.elbow ?? 0,
      joints?.wrist ?? 0,
      joints?.yaw ?? 0,
      joints?.spin ?? 0,
    ];
  };
  const toCoreTracks = (joints: RenderPropState['redCoreJoints']): number[] | undefined => {
    if (!joints) return undefined;
    return [joints.lift ?? 0, joints.pitch ?? 0, joints.roll ?? 0];
  };
  return {
    redBaseOpening: props.redBaseOpening,
    blueBaseOpening: props.blueBaseOpening,
    redBaseCrownOffsetMm: props.redBaseCrownOffsetMm ?? 0,
    blueBaseCrownOffsetMm: props.blueBaseCrownOffsetMm ?? 0,
    redOutpostAngleRad: props.redOutpostAngleRad,
    blueOutpostAngleRad: props.blueOutpostAngleRad,
    powerRuneAngleRad: props.powerRuneAngleRad,
    stationDoorOpenRed: props.stationDoorOpenRed,
    stationDoorOpenBlue: props.stationDoorOpenBlue,
    redCoreJointDegrees: toCoreAngles(props.redCoreTurnDeg, props.redCoreJoints) ?? null,
    blueCoreJointDegrees: toCoreAngles(props.blueCoreTurnDeg, props.blueCoreJoints) ?? null,
    redCoreTracks: toCoreTracks(props.redCoreJoints) ?? null,
    blueCoreTracks: toCoreTracks(props.blueCoreJoints) ?? null,
  };
}
