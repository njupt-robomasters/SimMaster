import {
  isLivingGroundCompetitor,
  POWER_RUNE_TARGET_RADIUS_M,
  RefereeBuffKind,
  RefereeBuffSource,
  RuneStage,
} from './RuleSet2027';
import {
  emitRefereeEvent,
  isInfantryId,
  isRobotAlive,
  teamIndex,
  type FieldRewardCallbacks,
  type RefereeRuntimeState,
  type RuneSideState,
} from './refereeInternalTypes';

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

export function runeArmClockRunning(side: RuneSideState): boolean {
  return side.stage === RuneStage.Activating &&
    (!side.noTimeout || (runeSecondWindow(side) && !side.inStepMode));
}

/** Blanking and arm deadlines share the match clock with the 20s attempt.
 * Split irregular frames here so a transition never discards elapsed time. */
export function nextRuneTransition(side: RuneSideState): number {
  if (side.stage === RuneStage.Idle) return Infinity;
  let time = side.noTimeout ? Infinity : side.remaining;
  if (side.autoStepRemaining > 0) time = Math.min(time, side.autoStepRemaining);
  if (side.blanking > 0) return Math.min(time, side.blanking);
  return runeArmClockRunning(side) ? Math.min(time, side.armTime) : time;
}

export function runeDefense(side: RuneSideState): number {
  if (side.stage !== RuneStage.Active || side.noTimeout) return 0;
  return side.large && runeAverage(side) > 9 ? 0.5 : 0.25;
}

/** RMUC 2027 Fig. 5-17. Internal lines use the outer band, the 150 mm rim still scores. */
export function computeRuneRing(xMm: number, yMm: number): number {
  const radiusMm = Math.hypot(xMm, yMm);
  const limitMm = 1000 * POWER_RUNE_TARGET_RADIUS_M;
  if (!Number.isFinite(radiusMm) || radiusMm > limitMm) return 0;
  return Math.max(1, 10 - Math.floor(radiusMm / (limitMm / 10)));
}

export function finishRuneGroup(
  state: RefereeRuntimeState,
  teamIdx: number,
  side: RuneSideState,
  callbacks: FieldRewardCallbacks,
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
    (r) => isInfantryId(r.id) && isLivingGroundCompetitor(r.id, r.participated, r.isOnline, isRobotAlive(r)),
  );
  if (active.large && livingInfantry.length > 0) {
    for (const r of livingInfantry) callbacks.addExperience(r, 750 / livingInfantry.length);
  }

  const defense = runeDefense(active);
  const grant = (id: number, kind: RefereeBuffKind, value: number) => {
    callbacks.addBuff(id, {
      kind,
      value,
      remainingSeconds: duration,
      source: 'PowerRune',
      sourceCode: RefereeBuffSource.PowerRune,
      isSustainedActive: false,
    });
  };
  for (const r of members) {
    grant(r.id, RefereeBuffKind.Defense, defense);
    if (!active.large) continue;
    grant(r.id, RefereeBuffKind.Attack, avg > 9 ? 3 : avg > 7 ? 2 : 1.5);
    if (avg > 3) grant(r.id, RefereeBuffKind.CoolingMultiplier, avg > 9 ? 5 : avg > 8 ? 3 : 2);
  }
  const teamZh = teamIdx === 0 ? '红方' : '蓝方';
  const runeKindZh = active.large ? '大能量机关' : '小能量机关';
  emitRefereeEvent(state, 'power_rune_active', `${teamZh}${runeKindZh}已激活！`, 'success', 0);
  return active;
}
