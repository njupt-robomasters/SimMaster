import type { PowerRuneTickMsg, RuneSideTickMsg } from '@/net/ProtoCodec';
import { clamp, TWO_PI, wrapAngleRad } from '../math3d';
import type { RuneMotionState } from '../types';
import type { RuneStage } from './RuleSet2027';
import { MATCH_STAGE, type RefereeRuntimeState, type RuneSideState } from './refereeInternalTypes';
import { finiteField } from './refereeMatchSync';

export interface RuneCorrection {
  angle: number;
  time: number;
}

// 260 ms of relay jitter at the large rune's peak 2.09 rad/s plus a 30 FPS frame fits this window.
const RUNE_PHASE_SNAP_RAD = 0.7;
const RUNE_DAMPING_SECONDS = 0.25;
const RUNE_RATE_ADJUSTMENT = 0.15;

function hydrateRuneSide(src: RuneSideTickMsg | undefined, dst: RuneSideState): void {
  if (!src) return;
  if (typeof src.stage === 'number') dst.stage = src.stage as RuneStage;
  if (typeof src.large === 'boolean') dst.large = src.large;
  if (typeof src.noTimeout === 'boolean') dst.noTimeout = src.noTimeout;
  if (typeof src.inStepMode === 'boolean') dst.inStepMode = src.inStepMode;
  if (finiteField(src.autoStepRemaining)) {
    dst.autoStepRemaining = Math.max(0, src.autoStepRemaining);
  }
  if (typeof src.opportunities === 'number') dst.opportunities = src.opportunities;
  if (typeof src.completedLarge === 'number') dst.completedLarge = src.completedLarge;
  if (typeof src.lit === 'number') dst.lit = src.lit;
  if (typeof src.locked === 'number') dst.locked = src.locked;
  if (typeof src.groups === 'number') dst.groups = src.groups;
  if (finiteField(src.remaining)) dst.remaining = src.remaining;
  if (finiteField(src.armTime)) dst.armTime = src.armTime;
  if (finiteField(src.blanking)) dst.blanking = src.blanking;
  if (finiteField(src.bonusExperience)) dst.bonusExperience = src.bonusExperience;
  if (Array.isArray(src.rings) && src.rings.length > 0) {
    dst.rings = src.rings.slice(0, 10);
    while (dst.rings.length < 10) dst.rings.push(0);
  }
}

export function hydrateRune(
  s: RefereeRuntimeState,
  rune: PowerRuneTickMsg,
  smoothRune = false,
): RuneCorrection | null {
  const { angle, direction, time, stopped } = rune;
  const motion = s.runeMotion;
  const phase = angle !== undefined && Number.isFinite(angle) ? wrapAngleRad(angle - motion.angle) : 0;
  const continuous = smoothRune && !stopped && !s.runeStopped &&
    s.stage !== MATCH_STAGE.Paused && s.stage !== MATCH_STAGE.Settlement &&
    (direction === undefined || motion.direction === direction) && Math.abs(phase) < RUNE_PHASE_SNAP_RAD;
  // Keep the guest's phase continuous across packet arrivals, including the 2π seam.
  // A changed motion profile starts a new oscillator clock even if the arm angle is continuous.
  const correction = continuous ? { angle: phase, time: 0 } : null;
  if (!continuous && angle !== undefined && Number.isFinite(angle)) motion.angle = angle;
  if (direction === -1 || direction === 1) motion.direction = direction;
  if (time !== undefined && Number.isFinite(time)) {
    if (correction && motion.frequency === rune.frequency && Math.abs(time - motion.time) < 0.7) {
      correction.time = time - motion.time;
    } else {
      motion.time = time;
    }
  }
  if (finiteField(rune.amplitude)) s.runeMotion.amplitude = rune.amplitude;
  if (finiteField(rune.frequency)) s.runeMotion.frequency = rune.frequency;
  if (finiteField(rune.granted)) s.runeGranted = rune.granted;
  if (typeof rune.practiceLarge === 'boolean') s.runePracticeLarge = rune.practiceLarge;
  if (typeof rune.stopped === 'boolean') s.runeStopped = rune.stopped;

  hydrateRuneSide(rune.red, s.runes[0]);
  hydrateRuneSide(rune.blue, s.runes[1]);
  return correction;
}

export function applyRuneCorrection(
  before: RuneMotionState,
  motion: RuneMotionState,
  correction: RuneCorrection | null,
): void {
  if (!correction || motion === before || !(motion.time > before.time) || motion.direction !== before.direction) return;
  // Exponential convergence in simulation time, limited to 15% of the actual step.
  // Even at the slowest point of a large rune this cannot reverse the arm.
  const dt = motion.time - before.time;
  const gain = 1 - Math.exp(-dt / RUNE_DAMPING_SECONDS);
  const limit = Math.abs(wrapAngleRad(motion.angle - before.angle)) * RUNE_RATE_ADJUSTMENT;
  const timeLimit = dt * RUNE_RATE_ADJUSTMENT;
  const angle = clamp(correction.angle * gain, -limit, limit);
  const time = clamp(correction.time * gain, -timeLimit, timeLimit);
  motion.angle = (motion.angle + angle + TWO_PI) % TWO_PI;
  motion.time += time;
  correction.angle -= angle;
  correction.time -= time;
}
