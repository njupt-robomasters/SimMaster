import { runeMotionAngleAt } from '../types';
import { TWO_PI } from '../math3d';
import {
  POWER_RUNE_HOLD_TRIGGER_SECONDS,
  RefereeBuffKind,
  RefereeBuffSource,
  RuneStage,
} from './RuleSet2027';
import {
  createEmptyRuneSide,
  emitRefereeEvent,
  isInfantryId,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  teamIndex,
  type RefereeBuffState,
  type RefereeRuntimeState,
  type RobotInternalState,
  type RuneSideState,
} from './refereeInternalTypes';

export interface PowerRuneCallbacks {
  addBuff: (
    robotId: number,
    buff: Omit<RefereeBuffState, 'totalSeconds'> & { totalSeconds?: number },
  ) => void;
  addExperience: (robot: RobotInternalState, amount: number) => void;
}

export function runeMinimumRing(side: RuneSideState): number {
  return side.large ? 1 + 3 * Math.min(2, side.completedLarge) : 1;
}

export function runeHits(side: RuneSideState): number {
  let count = 0;
  for (const r of side.rings) if (r > 0) count++;
  return count;
}

export function runeAverage(side: RuneSideState): number {
  let sum = 0;
  let count = 0;
  for (const r of side.rings) {
    if (r > 0) {
      sum += r;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

export function runeSecondWindow(side: RuneSideState): boolean {
  return side.large && side.groups < 5 && (side.rings[side.groups * 2] ?? 0) > 0;
}

export function runeDefense(side: RuneSideState): number {
  if (side.stage !== RuneStage.Active || side.noTimeout) return 0;
  return side.large && runeAverage(side) > 9 ? 0.5 : 0.25;
}

/** Official 2027 Power Rune bullseye ring formula (radius 155 mm -> rings 1..10, >155 mm -> 0). */
export function computeRuneRing(xMm: number, yMm: number): number {
  const radius = Math.sqrt(xMm * xMm + yMm * yMm);
  return radius > 155 ? 0 : Math.max(1, 10 - Math.floor((radius * 10) / 155));
}

export function initializeRuneState(state: RefereeRuntimeState, opportunities = 1): void {
  state.runeMotion = {
    angle: 0,
    direction: state.rng() < 0.5 ? -1 : 1,
    time: 0,
    amplitude: 0,
    frequency: 0,
  };
  state.runeGranted = 0;
  state.runePracticeLarge = false;
  state.runeStopped = false;
  state.runes[0] = createEmptyRuneSide(opportunities);
  state.runes[1] = createEmptyRuneSide(opportunities);
}

export function resetPracticeRuneState(state: RefereeRuntimeState): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7') return;
  initializeRuneState(state, 0);
  for (const r of state.robots.values()) {
    r.buffs = r.buffs.filter((b) => b.sourceCode !== RefereeBuffSource.PowerRune);
  }
}

export function updateRuneOpportunitiesState(state: RefereeRuntimeState): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.InProgress) return;
  const t = state.matchElapsed + 1e-8;
  const due = t >= 330 ? 5 : t >= 255 ? 4 : t >= 180 ? 3 : t >= 90 ? 2 : 1;
  if (due <= state.runeGranted) return;
  const prevGranted = state.runeGranted;
  for (let i = 0; i < 2; i++) {
    const side = state.runes[i];
    const count =
      due >= 3 && prevGranted < 3
        ? due - 2
        : prevGranted === 0
          ? due
          : side.opportunities + due - prevGranted;
    side.opportunities = count;
    if (side.stage === RuneStage.Idle) side.large = due >= 3;
  }
  state.runeGranted = due;
  if (prevGranted > 0 && (due === 2 || due === 4 || due === 5)) {
    const kindZh = due >= 3 ? '大能量机关' : '小能量机关';
    emitRefereeEvent(state, 'power_rune_ready', `${kindZh}已刷新可激活次数`, 'info', 0);
  }
}

export function stopVariableMotionIfIdle(state: RefereeRuntimeState): void {
  if (
    state.runeMotion.frequency > 0 &&
    !state.runes.some((s) => s.large && s.stage === RuneStage.Activating)
  ) {
    state.runeMotion = {
      angle: state.runeMotion.angle,
      direction: state.runeMotion.direction,
      time: 0,
      amplitude: 0,
      frequency: 0,
    };
  }
}

export function clearRuneState(state: RefereeRuntimeState, teamIdx: number): void {
  for (const r of state.robots.values()) {
    if (teamIndex(r.team) === teamIdx) {
      r.buffs = r.buffs.filter((b) => b.sourceCode !== RefereeBuffSource.PowerRune);
    }
  }
  const prev = state.runes[teamIdx];
  const cleared = createEmptyRuneSide(prev.opportunities);
  cleared.large = isPracticeStage(state) ? prev.large : state.runeGranted >= 3;
  cleared.completedLarge = prev.completedLarge;
  state.runes[teamIdx] = cleared;
  stopVariableMotionIfIdle(state);
}

function lightNextRune(state: RefereeRuntimeState, side: RuneSideState): RuneSideState {
  let mask = 0;
  const completed = side.large ? 0 : side.locked;
  const count = side.large ? 2 : 1;
  for (let i = 0; i < count; i++) {
    let bit = 0;
    let attempts = 0;
    do {
      bit = 1 << Math.floor(state.rng() * 5);
      attempts++;
    } while (((mask | completed) & bit) !== 0 && attempts < 32);
    if (((mask | completed) & bit) !== 0) {
      for (let b = 0; b < 5; b++) {
        const candidate = 1 << b;
        if (((mask | completed) & candidate) === 0) {
          bit = candidate;
          break;
        }
      }
    }
    mask |= bit;
  }
  return { ...side, lit: mask, locked: completed, armTime: 2.5, blanking: 0 };
}

function stepRuneDemo(state: RefereeRuntimeState, side: RuneSideState): RuneSideState {
  if (side.blanking > 0) return lightNextRune(state, side);
  let next = side;
  // Native RefereeEngine.PowerRune.cs:135 — advancing by button forfeits the current group, including a partly hit pair.
  if (runeSecondWindow(next)) {
    const scores = next.rings.slice();
    scores[next.groups * 2] = 0;
    next = { ...next, rings: scores };
  }
  if (next.groups >= 3) {
    return {
      ...next,
      stage: RuneStage.Active,
      groups: 5,
      lit: 0,
      locked: 31,
      armTime: 0,
      blanking: 0,
      autoStepRemaining: 0,
    };
  }
  return lightNextRune(state, {
    ...next,
    groups: next.groups + 1,
    locked: next.locked | next.lit,
  });
}

function restartRuneSequence(side: RuneSideState): RuneSideState {
  return {
    ...side,
    groups: 0,
    locked: 0,
    lit: 0,
    blanking: 0.15,
    rings: new Array<number>(10).fill(0),
    armTime: 0,
  };
}

function startRuneState(
  state: RefereeRuntimeState,
  teamIdx: number,
  large: boolean,
  manual: boolean,
  step = false,
): void {
  clearRuneState(state, teamIdx);
  state.runeStopped = false;
  if (large) {
    state.runeMotion = {
      angle: state.runeMotion.angle,
      direction: state.runeMotion.direction,
      time: 0,
      amplitude: 0.78 + state.rng() * 0.265,
      frequency: 1.884 + state.rng() * 0.116,
    };
  }
  const side = state.runes[teamIdx];
  const next: RuneSideState = {
    ...side,
    stage: RuneStage.Activating,
    large,
    inStepMode: step,
    autoStepRemaining: 0,
    noTimeout: manual,
    remaining: manual ? 0 : 20,
    opportunities: side.opportunities - (manual || isPracticeStage(state) ? 0 : 1),
  };
  state.runes[teamIdx] = lightNextRune(state, next);
}

/**
 * Native `RefereeEngine.SetRuneDevice`: manual practice/demo control for Power Rune.
 */
export function setRuneDeviceState(
  state: RefereeRuntimeState,
  teamIdx: number,
  spec: number | null,
  motion: number | null,
  start: boolean,
  reset: boolean,
  step = false,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || teamIdx < 0 || teamIdx > 1) return;
  const practice = isPracticeStage(state);
  if (spec !== null) state.runePracticeLarge = spec === 1;
  if (motion !== null && practice) {
    state.runeStopped = motion === 0;
    if (!state.runeStopped) {
      state.runeMotion = {
        ...state.runeMotion,
        direction: (motion === 1) !== (teamIdx === 1) ? -1 : 1,
      };
    }
  }
  if (reset) {
    state.runeStopped = false;
    state.runePracticeLarge = false;
    clearRuneState(state, teamIdx);
  }
  if (practice && (spec !== null || reset) && state.runes[teamIdx].stage === RuneStage.Idle) {
    state.runes[teamIdx] = { ...state.runes[teamIdx], large: state.runePracticeLarge };
  }
  if (start) {
    startRuneState(state, teamIdx, state.runePracticeLarge, true, step);
  }
  state.sequence++;
}

/**
 * Native `RefereeEngine.AdvanceRuneDemo`: advances a stepped Power Rune demo or switches to auto-step.
 */
export function advanceRuneDemoState(
  state: RefereeRuntimeState,
  teamIdx: number,
  automatic: boolean,
): boolean {
  if (teamIdx < 0 || teamIdx > 1 || !state.runes[teamIdx].inStepMode) return false;
  const side = state.runes[teamIdx];
  if (side.stage === RuneStage.Active) {
    clearRuneState(state, teamIdx);
  } else if (automatic) {
    state.runes[teamIdx] = { ...side, inStepMode: false, autoStepRemaining: 0.8 };
  } else {
    state.runes[teamIdx] = stepRuneDemo(state, side);
  }
  state.sequence++;
  return true;
}

function finishRuneGroup(
  state: RefereeRuntimeState,
  teamIdx: number,
  side: RuneSideState,
  callbacks: PowerRuneCallbacks,
): RuneSideState {
  const updated: RuneSideState = { ...side, groups: side.groups + 1, lit: 0, armTime: 0 };
  if (updated.groups < 5) {
    return { ...updated, blanking: 0.15 };
  }
  for (let g = 0; g < 5; g++) {
    if ((updated.rings[g * 2] ?? 0) <= 0) {
      return { ...updated, stage: RuneStage.Active, locked: 31, autoStepRemaining: 0 };
    }
  }
  const hits = runeHits(updated);
  const duration = !updated.large ? 45 : hits === 10 ? 60 : 30 + 5 * (hits - 5);
  const active: RuneSideState = {
    ...updated,
    stage: RuneStage.Active,
    remaining: duration,
    noTimeout: false,
    inStepMode: false,
    autoStepRemaining: 0,
    locked: 31,
    completedLarge: updated.completedLarge + (updated.large ? 1 : 0),
  };

  const avg = runeAverage(active);
  const members = Array.from(state.robots.values()).filter((r) => teamIndex(r.team) === teamIdx);
  const livingInfantry = members.filter(
    (r) => isInfantryId(r.id) && r.participated && isRobotAlive(r),
  );
  if (active.large && livingInfantry.length > 0) {
    for (const r of livingInfantry) callbacks.addExperience(r, 750 / livingInfantry.length);
  }

  const defVal = runeDefense(active);
  for (const r of members) {
    callbacks.addBuff(r.id, {
      kind: RefereeBuffKind.Defense,
      value: defVal,
      remainingSeconds: duration,
      source: 'PowerRune',
      sourceCode: RefereeBuffSource.PowerRune,
      isSustainedActive: false,
    });
    if (!active.large) continue;
    callbacks.addBuff(r.id, {
      kind: RefereeBuffKind.Attack,
      value: avg > 9 ? 3 : avg > 7 ? 2 : 1.5,
      remainingSeconds: duration,
      source: 'PowerRune',
      sourceCode: RefereeBuffSource.PowerRune,
      isSustainedActive: false,
    });
    if (avg > 3) {
      callbacks.addBuff(r.id, {
        kind: RefereeBuffKind.CoolingMultiplier,
        value: avg > 9 ? 5 : avg > 8 ? 3 : 2,
        remainingSeconds: duration,
        source: 'PowerRune',
        sourceCode: RefereeBuffSource.PowerRune,
        isSustainedActive: false,
      });
    }
  }
  const teamZh = teamIdx === 0 ? '红方' : '蓝方';
  const runeKindZh = active.large ? '大能量机关' : '小能量机关';
  emitRefereeEvent(state, 'power_rune_active', `${teamZh}${runeKindZh}已激活！`, 'success', 0);
  return active;
}

/**
 * 2027 Power Rune F-key 1-second continuous hold trigger.
 * Returns true on the step when the hold reaches 1.0s and triggers the rune.
 */
export function updatePowerRuneHoldState(
  state: RefereeRuntimeState,
  robotId: number,
  holdingFKey: boolean,
  dt: number,
): boolean {
  const robot = state.robots.get(robotId);
  if (!robot || state.stage === MATCH_STAGE.Paused || state.stage === MATCH_STAGE.Settlement) {
    return false;
  }
  if (!holdingFKey || dt <= 0) {
    robot.runeHoldSeconds = 0;
    return false;
  }
  robot.runeHoldSeconds += dt;
  if (robot.runeHoldSeconds >= POWER_RUNE_HOLD_TRIGGER_SECONDS - 1e-8) {
    robot.runeHoldSeconds = 0;
    return triggerPowerRuneState(state, robotId);
  }
  return false;
}

export function selectPracticeRuneState(
  state: RefereeRuntimeState,
  robotId: number,
  large: boolean,
): boolean {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage !== MATCH_STAGE.NotStarted) {
    return false;
  }
  const robot = state.robots.get(robotId);
  if (!robot || !isInfantryId(robotId) || !robot.isOnline || robot.ejected) return false;
  const ti = teamIndex(robot.team);
  if (state.runes[ti].large === large) return true;
  clearRuneState(state, ti);
  state.runes[ti].large = large;
  state.sequence++;
  return true;
}

export function triggerPowerRuneState(state: RefereeRuntimeState, robotId: number): boolean {
  if (
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    (state.stage !== MATCH_STAGE.NotStarted && state.stage !== MATCH_STAGE.InProgress)
  ) {
    return false;
  }
  const robot = state.robots.get(robotId);
  if (!robot || !isInfantryId(robotId) || !robot.isOnline || !isRobotAlive(robot)) {
    return false;
  }
  const ti = teamIndex(robot.team);
  const side = state.runes[ti];
  if (side.stage !== RuneStage.Idle || side.opportunities <= 0) return false;
  const isLarge = side.large;
  startRuneState(state, ti, isLarge, false);
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(
    state,
    'power_rune_activating',
    `${teamZh}正在激活${isLarge ? '大能量机关' : '小能量机关'}`,
    'info',
    0,
  );
  state.sequence++;
  return true;
}

/**
 * Processes a 17mm projectile impact on a Power Rune blade.
 * Matches native `RefereeEngine.PowerRune.cs`:
 * - Small rune: 1 hit finishes the group immediately.
 * - Large rune: 1st hit opens a 1.0 s second-arm window; 2nd hit records ring & clears lit mask,
 *   and group finalizes when the 1.0 s window closes (preventing instant skip of the pair window).
 */
export function hitPowerRuneState(
  state: RefereeRuntimeState,
  attackerId: number,
  victimId: number,
  blade: number,
  xMm: number,
  yMm: number,
  normalSpeedMps: number,
  is17Mm: boolean,
  callbacks: PowerRuneCallbacks,
): boolean {
  if (
    (victimId !== 12 && victimId !== 112) ||
    blade < 0 ||
    blade >= 5 ||
    !is17Mm ||
    !Number.isFinite(normalSpeedMps) ||
    normalSpeedMps <= 12 ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return false;
  }
  const robot = state.robots.get(attackerId);
  if (!robot) return false;
  const ti = teamIndex(robot.team);
  const side = state.runes[ti];
  const ring = computeRuneRing(xMm, yMm);
  if (
    victimId !== 12 + ti * 100 ||
    side.stage !== RuneStage.Activating ||
    side.blanking > 0 ||
    side.autoStepRemaining > 0 ||
    ring === 0
  ) {
    return false;
  }

  const bit = 1 << blade;
  if ((side.lit & bit) === 0) {
    // Official RMUC §5.6.3.1: Large Power Rune only resets when hitting a non-lit blade
    // ("击中非随机点亮的装甲模块"). Each Large Rune group clears `locked` to 0 on entry, so
    // `(side.locked & bit) !== 0` can only refer to a blade randomly lit in the CURRENT pair
    // that was already scored (e.g. a follow-up round of a burst arriving while `blanking === 0`
    // or during the remaining portion of the 1.0s second-arm window). Ignore duplicate impacts
    // on the already-hit blade(s) of the current pair instead of wiping the entire activation.
    if (side.large && (side.locked & bit) !== 0) {
      return false;
    }
    state.runes[ti] = restartRuneSequence(side);
    state.sequence++;
    return true;
  }

  const second = runeSecondWindow(side);
  const scores = side.rings.slice();
  const minRing = runeMinimumRing(side);
  scores[side.groups * 2 + (second ? 1 : 0)] = ring >= minRing ? ring : -1;
  let updated: RuneSideState = { ...side, rings: scores };

  if (ring >= minRing) {
    updated = { ...updated, lit: updated.lit & ~bit, locked: updated.locked | bit };
    if (!updated.large) {
      updated = finishRuneGroup(state, ti, updated, callbacks);
    } else if (!second) {
      updated = { ...updated, armTime: 1.0 };
    }
  } else if (second) {
    updated = { ...updated, lit: 0 };
  }
  if (updated.inStepMode && second) {
    updated = finishRuneGroup(state, ti, updated, callbacks);
  }

  state.runes[ti] = updated;
  state.sequence++;
  return true;
}

export function advanceRuneState(
  state: RefereeRuntimeState,
  dt: number,
  callbacks: PowerRuneCallbacks,
): void {
  if (state.rules.arenaId !== 'rmuc2027_7v7' || state.stage === MATCH_STAGE.Settlement) return;
  if (!state.runeStopped) {
    state.runeMotion = {
      ...state.runeMotion,
      angle: ((runeMotionAngleAt(state.runeMotion, dt) % TWO_PI) + TWO_PI) % TWO_PI,
      time: state.runeMotion.time + dt,
    };
  }

  for (let ti = 0; ti < 2; ti++) {
    let side = state.runes[ti];
    if (side.stage === RuneStage.Idle) continue;
    if (!side.noTimeout) {
      side = { ...side, remaining: side.remaining - dt };
      if (side.remaining <= 1e-8) {
        clearRuneState(state, ti);
        continue;
      }
    }
    if (side.autoStepRemaining > 0) {
      side = { ...side, autoStepRemaining: side.autoStepRemaining - dt };
      if (side.autoStepRemaining <= 1e-8) {
        side = stepRuneDemo(state, { ...side, autoStepRemaining: 0.8 });
      }
    }
    if (side.blanking > 0) {
      side = { ...side, blanking: side.blanking - dt };
      if (side.blanking <= 1e-8) side = lightNextRune(state, side);
    } else if (
      side.stage === RuneStage.Activating &&
      (!side.noTimeout || (runeSecondWindow(side) && !side.inStepMode))
    ) {
      side = { ...side, armTime: side.armTime - dt };
      if (side.armTime <= 1e-8) {
        side = runeSecondWindow(side)
          ? finishRuneGroup(state, ti, side, callbacks)
          : restartRuneSequence(side);
      }
    }
    state.runes[ti] = side;
  }
  stopVariableMotionIfIdle(state);
}
