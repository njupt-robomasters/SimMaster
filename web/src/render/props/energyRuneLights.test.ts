import * as THREE from 'three';
import { expect, it } from 'vitest';
import { createSampleFrame } from '../__tests__/renderFrameFixture';
import { updatePropEmissiveMaterials, type PropLightTarget } from '../PropAssembly';
import { updateArenaPropEmissiveMaterials } from './arenaPropAnimator';
import { resolveTeamRuneVisual } from './energyRuneLights';

function target(team: 0 | 1, lightRole: number, slot: number): PropLightTarget {
  const material = new THREE.MeshStandardMaterial();
  return {
    material, team, lightRole, slot, joint: 1,
    baseColor: material.color.clone(), baseEmissive: material.emissive.clone(), baseEmissiveIntensity: 1,
  };
}

it('keeps explicit zero side signals separate from shared large-rune progress', () => {
  const props = {
    ...createSampleFrame().props,
    powerRuneLitMask: 0b00101, powerRuneLargeMode: true, powerRuneProgress: 4,
    bluePowerRuneLitMask: 0b101010, bluePowerRuneLockedMask: 0b100010,
  };
  expect(resolveTeamRuneVisual(props, 0)).toEqual({
    active: true, allCompleted: false, litMask5: 5, lockedMask5: 0, large: true, progress: 4,
  });
  expect(resolveTeamRuneVisual(props, 1)).toEqual({
    active: true, allCompleted: false, litMask5: 10, lockedMask5: 2, large: true, progress: 4,
  });
  expect(resolveTeamRuneVisual({
    ...props, redPowerRuneStage: 0, redPowerRuneProgress: 0, redPowerRuneLargeMode: false,
  }, 0)).toEqual({
    active: false, allCompleted: false, litMask5: 0, lockedMask5: 0, large: false, progress: 0,
  });
});

it('keeps blade, bullseye and hub calibration distinct while selecting the same active slots', () => {
  const props = {
    ...createSampleFrame().props,
    redPowerRuneLitMask: 0b00101, redPowerRuneLockedMask: 0b00100, bluePowerRuneStage: 2,
  };
  const targets = [
    target(0, 1, 0), target(0, 14, 1), target(0, 14, 2), target(0, 1, 5),
    target(1, 1, 0), target(1, 14, 1), target(1, 1, 5),
  ];
  const intensity = () => targets.map(item => item.material.emissiveIntensity);
  try {
    updatePropEmissiveMaterials(targets, props, 0);
    expect(intensity()).toEqual([10.5, 0, 9.5, 6.5, 11.5, 12.5, 11.5]);
    updateArenaPropEmissiveMaterials(targets, props, 0, { baseMaxHp: 10000, outpostMaxHp: 1000 }, null);
    expect(intensity()).toEqual([6.8, 0, 6, 5.8, 7, 8, 7.6]);
  } finally {
    for (const item of targets) item.material.dispose();
  }
});
