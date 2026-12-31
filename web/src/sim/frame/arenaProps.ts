import type { ArenaId, MatchSnapshot, RenderPropState } from '@/contracts';
import { clamp, TWO_PI } from '../math3d';
import type { RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { RuneStage } from '../referee/RuleSet2027';

export const OUTPOST_ANGULAR_SPEED_RAD_S = 0.8 * Math.PI;

export interface ArenaPropAnimState {
  redOutpostAngleRad: number;
  blueOutpostAngleRad: number;
  redBaseOpening: number;
  blueBaseOpening: number;
}

export function createInitialPropAnimState(): ArenaPropAnimState {
  return { redOutpostAngleRad: 0, blueOutpostAngleRad: 0, redBaseOpening: 0, blueBaseOpening: 0 };
}

/** Advances 7V7 rotating outpost angles and base armor petals at authoritative 1.0x world dt. */
export function stepArenaPropAnimation(
  arenaId: ArenaId,
  anim: ArenaPropAnimState,
  worldDtSec: number,
  referee: RefereeEngine2027,
): ArenaPropAnimState {
  if (arenaId !== 'rmuc2027_7v7') return anim;
  const maxPetalDelta = worldDtSec * 0.5;
  const redTargetOpen = (referee.openBaseBitmask & 1) !== 0 ? 1 : 0;
  const blueTargetOpen = (referee.openBaseBitmask & 2) !== 0 ? 1 : 0;
  return {
    redOutpostAngleRad: referee.isOutpostRotationStopped('red')
      ? anim.redOutpostAngleRad
      : (anim.redOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI,
    blueOutpostAngleRad: referee.isOutpostRotationStopped('blue')
      ? anim.blueOutpostAngleRad
      : (anim.blueOutpostAngleRad + OUTPOST_ANGULAR_SPEED_RAD_S * worldDtSec) % TWO_PI,
    redBaseOpening: anim.redBaseOpening + clamp(redTargetOpen - anim.redBaseOpening, -maxPetalDelta, maxPetalDelta),
    blueBaseOpening: anim.blueBaseOpening + clamp(blueTargetOpen - anim.blueBaseOpening, -maxPetalDelta, maxPetalDelta),
  };
}

/** Assembles render-ready arena prop state from referee snapshot, animated angles, and overrides. */
export function assembleRenderPropState(
  matchSnap: MatchSnapshot,
  anim: ArenaPropAnimState,
  referee: RefereeEngine2027,
  propOverride: Partial<RenderPropState>,
): RenderPropState {
  const [redRune, blueRune] = referee.getRuneSides();
  const activeRuneTeam: 'none' | 'red' | 'blue' =
    redRune.stage !== RuneStage.Idle ? 'red' : blueRune.stage !== RuneStage.Idle ? 'blue' : 'none';
  const redBlanking = redRune.blanking > 0;
  const blueBlanking = blueRune.blanking > 0;
  return {
    redBaseOpening: anim.redBaseOpening,
    blueBaseOpening: anim.blueBaseOpening,
    redBaseHp: matchSnap.redBaseHp,
    blueBaseHp: matchSnap.blueBaseHp,
    redOutpostAngleRad: anim.redOutpostAngleRad,
    blueOutpostAngleRad: anim.blueOutpostAngleRad,
    redOutpostHp: matchSnap.redOutpostHp,
    blueOutpostHp: matchSnap.blueOutpostHp,
    redOutpostOwner: referee.getOutpostOwner('red'),
    blueOutpostOwner: referee.getOutpostOwner('blue'),
    powerRuneAngleRad: matchSnap.rune.angleRad,
    powerRuneLitMask: activeRuneTeam === 'blue' ? (blueBlanking ? 0 : blueRune.lit) : (redBlanking ? 0 : redRune.lit),
    powerRuneLockedMask: activeRuneTeam === 'blue' ? (blueBlanking ? 0 : blueRune.locked) : (redBlanking ? 0 : redRune.locked),
    powerRuneTeam: activeRuneTeam,
    powerRuneLargeMode: activeRuneTeam === 'blue' ? blueRune.large : redRune.large,
    powerRuneProgress: activeRuneTeam === 'blue' ? blueRune.groups : redRune.groups,
    redPowerRuneStage: redBlanking ? 0 : redRune.stage,
    redPowerRuneLitMask: redBlanking ? 0 : redRune.lit,
    redPowerRuneLockedMask: redBlanking ? 0 : redRune.locked,
    redPowerRuneLargeMode: redRune.large,
    redPowerRuneProgress: redRune.groups,
    bluePowerRuneStage: blueBlanking ? 0 : blueRune.stage,
    bluePowerRuneLitMask: blueBlanking ? 0 : blueRune.lit,
    bluePowerRuneLockedMask: blueBlanking ? 0 : blueRune.locked,
    bluePowerRuneLargeMode: blueRune.large,
    bluePowerRuneProgress: blueRune.groups,
    stationDoorOpenRed: 0,
    stationDoorOpenBlue: 0,
    ...propOverride,
  };
}
