import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import type { ArenaPropLightTarget } from './arenaPropSetup';
import { DIFFUSER_DARK, OFF, updateRuneDisplay, type EnergyRunePatterns } from './arenaPropTextures';

interface ResolvedTeamRuneVisual {
  active: boolean;
  litMask5: number;
  lockedMask5: number;
  allCompleted: boolean;
  large: boolean;
  progress: number;
}

// A per-team signal, including an explicit zero, takes precedence over
// the shared signal. A blank slot on one side cannot light the opposite rotor.
export function resolveTeamRuneVisual(props: RenderPropState, team: 0 | 1): ResolvedTeamRuneVisual {
  const red = team === 0;
  const lit = red ? props.redPowerRuneLitMask : props.bluePowerRuneLitMask;
  const locked = red ? props.redPowerRuneLockedMask : props.bluePowerRuneLockedMask;
  const stage = red ? props.redPowerRuneStage : props.bluePowerRuneStage;
  const perTeam = lit !== undefined || locked !== undefined || stage !== undefined;
  if (!perTeam && props.powerRuneTeam !== (red ? 'red' : 'blue')) {
    return { active: false, litMask5: 0, lockedMask5: 0, allCompleted: false, large: false, progress: 0 };
  }

  const litMask5 = (perTeam ? lit ?? 0 : props.powerRuneLitMask) & 0x1f;
  const lockedMask5 = (perTeam ? locked ?? 0 : props.powerRuneLockedMask) & 0x1f;
  const large = perTeam ? (red ? props.redPowerRuneLargeMode : props.bluePowerRuneLargeMode) : undefined;
  const progress = perTeam ? (red ? props.redPowerRuneProgress : props.bluePowerRuneProgress) : undefined;
  return {
    active: (stage ?? 0) !== 0 || litMask5 !== 0 || lockedMask5 !== 0,
    allCompleted: lockedMask5 === 0x1f || stage === 2,
    litMask5,
    lockedMask5,
    large: Boolean(large ?? props.powerRuneLargeMode),
    progress: progress ?? props.powerRuneProgress ?? 0,
  };
}

export function updateEnergyRuneTarget(
  target: ArenaPropLightTarget,
  teamCol: THREE.Color,
  side: ResolvedTeamRuneVisual,
  patterns: EnergyRunePatterns | null,
  phase: number,
): void {
  const { material, lightRole, slot, runeDisplay } = target;
  const { active, litMask5, lockedMask5, allCompleted, large, progress } = side;
  if (active && lightRole === 1 && slot === 5) {
    material.emissive.copy(teamCol);
    material.emissiveIntensity = allCompleted ? 7.6 : 5.8;
    material.color.copy(teamCol).multiplyScalar(0.14);
    return;
  }

  const bit = 1 << Math.min(4, Math.max(0, slot));
  const locked = (lockedMask5 & bit) !== 0;
  const lit = (litMask5 & bit) !== 0;
  const bullseye = lightRole === 14;
  const showProgress = large && !bullseye && progress > 0 && patterns && runeDisplay;
  material.color.copy(DIFFUSER_DARK);
  if (!active || !(allCompleted || locked || lit || showProgress)) {
    // Blanking and reset switch off the emitter without removing its texture.
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    return;
  }

  if (patterns && runeDisplay) {
    const level = THREE.MathUtils.clamp(Math.floor(progress), 0, 5);
    const spine = large ? patterns.lockedLargeArms[level] : undefined;
    let pattern: Uint8Array;
    if (bullseye) {
      if (allCompleted) pattern = patterns.completedBullseye;
      else if (locked) pattern = patterns.lockedBullseye;
      else pattern = large ? patterns.largeBullseye : patterns.smallBullseye;
    } else if (allCompleted) pattern = patterns.completedArm;
    else if (locked) pattern = spine ?? patterns.lockedArm;
    else if (lit) pattern = patterns.flowArms[phase];
    else pattern = patterns.progressArms[level];
    const overlay = !bullseye && !allCompleted && !locked && lit ? spine : undefined;
    updateRuneDisplay(runeDisplay, pattern, patterns.spineOffsets, overlay);
  }
  material.emissive.copy(teamCol);
  if (allCompleted) material.emissiveIntensity = bullseye ? 8.0 : 7.0;
  else if (locked) material.emissiveIntensity = bullseye ? 6.0 : 5.4;
  else if (lit) material.emissiveIntensity = bullseye ? 7.6 : 6.8;
  else material.emissiveIntensity = 6.4;
}
