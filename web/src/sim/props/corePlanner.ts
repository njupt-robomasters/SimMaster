import {
  areBothCoreArmsClear,
  CORE_LOCAL_X,
  CORE_LOCAL_Y,
  CORE_RADIANS,
  CORE_SOCKET_FACE,
  isSingleCoreArmClear,
  solveCoreIk,
  type CoreClearanceState,
  type CorePose6,
} from '../coreIk';
import { advanceCoreSide, createCoreSide, type CoreSideState } from './coreMotion';
import type { TeamPair } from './propTypes';

function cloneCoreSide(c: CoreSideState): CoreSideState {
  return {
    ...c,
    pose: [...c.pose],
    goal: [...c.goal],
    destination: [...c.destination],
  };
}

function toClearanceState(c: CoreSideState): CoreClearanceState {
  return {
    team: c.team,
    turn: c.turnDeg,
    shoulder: c.shoulderDeg,
    elbow: c.elbowDeg,
    wrist: c.wristDeg,
    transfer: c.yawDeg,
    spin: c.spinDeg,
    lift: c.liftMm,
    pitch: c.pitchDeg,
    roll: c.rollDeg,
  };
}

function isTrajectoryClearSingle(seedCore: CoreSideState): boolean {
  for (const time of [2.0, 5.99, 7.3]) {
    const probe = cloneCoreSide(seedCore);
    advanceCoreSide(probe, time);
    if (!isSingleCoreArmClear(toClearanceState(probe))) return false;
  }
  const sim = cloneCoreSide(seedCore);
  // At 20 Hz the longest demo needs 232 steps to return home.
  const stepDt = 1 / 20;
  for (let frame = 0; frame <= 232; ++frame) {
    if (!isSingleCoreArmClear(toClearanceState(sim))) return false;
    if (advanceCoreSide(sim, stepDt)) break;
  }
  return true;
}

function isTrajectoryClearPair(redSeed: CoreSideState, blueSeed: CoreSideState): boolean {
  for (const time of [2.0, 5.99, 7.3]) {
    const r = cloneCoreSide(redSeed);
    const b = cloneCoreSide(blueSeed);
    advanceCoreSide(r, time);
    advanceCoreSide(b, time);
    if (!areBothCoreArmsClear(toClearanceState(r), toClearanceState(b))) return false;
  }
  const r = cloneCoreSide(redSeed);
  const b = cloneCoreSide(blueSeed);
  const stepDt = 1 / 20;
  for (let frame = 0; frame <= 232; ++frame) {
    if (!areBothCoreArmsClear(toClearanceState(r), toClearanceState(b))) return false;
    const rDone = advanceCoreSide(r, stepDt);
    const bDone = advanceCoreSide(b, stepDt);
    if (rDone && bDone) break;
  }
  return true;
}

function plan(c: CoreSideState): boolean {
  const rad: CorePose6 = [0, 0, 0, 0, 0, 0];
  c.residualMm = solveCoreIk(c.goal, rad, c.team);
  for (let i = 0; i < 6; ++i) c.destination[i] = rad[i] / CORE_RADIANS;
  return c.residualMm < 0.1;
}

/** Commit a sampled pose only after IK and the swept trajectory pass for both arms. */
export function assembleCoreDemo(
  arms: TeamPair<CoreSideState>,
  side: 0 | 1,
  level: number,
  rng: () => number,
): boolean {
  const otherSide = (1 - side) as 0 | 1;
  if (arms[side].level !== 0 || (level === 4 && arms[otherSide].level !== 0)) {
    return false;
  }

  function sampleInt(lo: number, hi: number): number {
    const span = hi - lo + 1;
    return lo + Math.min(span - 1, Math.floor(rng() * span));
  }

  function sampleCoreCone(
    yawLo: number,
    yawHi: number,
    pitchLo: number,
    pitchHi: number,
  ): [number, number, number] {
    for (let guard = 0; guard < 10000; ++guard) {
      const yaw = sampleInt(yawLo, yawHi);
      const pitch = sampleInt(pitchLo, pitchHi);
      const roll = sampleInt(-45, 45);
      if (Math.sin(pitch * CORE_RADIANS) * Math.cos(yaw * CORE_RADIANS) > 0.505) {
        return [yaw, pitch, roll];
      }
    }
    return [0, 75, 0];
  }

  // The opposite socket is over a metre away. Alternate full-range samples
  // with elevated, separated targets so the partner can reach across the base.
  const maxAttempts = level === 4 ? 64 : 512;
  for (let attempt = 0; attempt < maxAttempts; ++attempt) {
    const cooperative = level === 4 && attempt % 4 !== 0;
    const reference = level === 4 && attempt === maxAttempts - 1;
    const own = createCoreSide(side);
    own.level = level;
    if (reference) {
      // A reachable pair for exhausted samplers. Both arms still pass the
      // same IK residual, single-arm and swept pair clearance checks below.
      own.goal = [-98, 132, 675, 52, 90, -42];
      own.targetDeg = -10;
    } else {
      own.goal = cooperative
        ? [sampleInt(-100, -80), sampleInt(100, 160), sampleInt(690, 700), 0, 90, 0]
        : [sampleInt(-100, 0), sampleInt(100, 300), sampleInt(500, 700), 0, 90, 0];
      if (level >= 2) {
        const orientation = cooperative
          ? sampleCoreCone(-55, 55, 80, 90)
          : sampleCoreCone(-90, 90, 0, 90);
        [own.goal[3], own.goal[4], own.goal[5]] = orientation;
      }
      if (level >= 3) own.targetDeg = sampleInt(-6, 18) * 5;
    }
    if (!plan(own)) continue;

    if (level < 4) {
      const redCand = side === 0 ? own : arms[0];
      const blueCand = side === 1 ? own : arms[1];
      if (!isTrajectoryClearPair(redCand, blueCand)) continue;
      arms[side] = own;
      advanceCoreSide(arms[side], 0);
      return true;
    }

    if (!isTrajectoryClearSingle(own)) continue;
    for (let sub = 0; sub < (reference ? 1 : 8); ++sub) {
      const other = cloneCoreSide(own);
      other.team = otherSide;
      other.targetDeg = reference ? 0 : sampleInt(-6, 18) * 5;
      const gap = reference ? 397 : sampleInt(cooperative ? 355 : 250, 400);
      for (let i = 0; i < 2; ++i) {
        const axis = i ? CORE_LOCAL_Y[side] : CORE_LOCAL_X[side];
        let delta = 0;
        for (let j = 0; j < 3; ++j) {
          delta += 1000 * (CORE_SOCKET_FACE[side][j] - CORE_SOCKET_FACE[otherSide][j]) * axis[j];
        }
        other.goal[i] = (i ? 400 + gap : -400) - own.goal[i] - delta;
      }
      const [partnerYaw, partnerPitch, partnerRoll] = reference
        ? [58, 88, -8]
        : sampleCoreCone(cooperative ? 57 : 30, 59, cooperative ? 87 : 65, 90);
      other.goal[3] = -180 + partnerYaw;
      other.goal[4] = partnerPitch;
      other.goal[5] = partnerRoll;
      if (!plan(other)) continue;

      const otherPeak = cloneCoreSide(other);
      advanceCoreSide(otherPeak, 2.0);
      if (!isSingleCoreArmClear(toClearanceState(otherPeak))) continue;

      const redCand = side === 0 ? own : other;
      const blueCand = side === 1 ? own : other;
      if (!isTrajectoryClearPair(redCand, blueCand)) continue;

      arms[side] = own;
      arms[otherSide] = other;
      advanceCoreSide(arms[0], 0);
      advanceCoreSide(arms[1], 0);
      return true;
    }
  }
  return false;
}
