import { ARMOR_ROLE, updatePropArmor } from '../ArmorDisplay';
import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import type { ArenaPropLightTarget } from './arenaPropSetup';
import {
  CORE_UNLIT_FROSTED,
  CRYSTAL_GLASS_TINT,
  DART_GREEN,
  WHITE,
  DIFFUSER_DARK,
  OFF,
  TEAM_BLUE,
  TEAM_RED,
  runeFlowPhase,
  updateCrystalSleeveStrip,
  updateHpDataStrip,
  type EnergyRunePatterns,
} from './arenaPropTextures';
import { resolveTeamRuneVisual, updateEnergyRuneTarget } from './energyRuneLights';
import {
  applyTechCoreLightState, resolveTechCoreAngleDeg, resolveTechCoreStage, type TechCoreLightStyle,
} from './techCoreLights';

export {
  applyTechCoreLightState, coreAngleToTickSlot, matchesCoreTickSlot,
  resolveTechCoreAngleDeg, resolveTechCoreStage, type TechCoreLightStyle,
} from './techCoreLights';

export interface ArenaPropHpTracker {
  baseMaxHp: number;
  outpostMaxHp: number;
}

const RED_CORE_STYLE: TechCoreLightStyle = {
  teamColor: TEAM_RED,
  opposingTeamColor: TEAM_BLUE,
  unlitColor: CORE_UNLIT_FROSTED,
  diffuserDark: DIFFUSER_DARK,
  litColorScale: 0.14,
  idleBarIntensity: 5.8,
  activeIntensity: 7.2,
  whiteActiveIntensity: 6.8,
};

const BLUE_CORE_STYLE: TechCoreLightStyle = {
  ...RED_CORE_STYLE,
  teamColor: TEAM_BLUE,
  opposingTeamColor: TEAM_RED,
};

// Linear radiance at the 16 ms reference. UV masks narrow the white mix
// to the strip centre. Matrix screens retain their separate LED primaries.
const STRIP = [new THREE.Color(1, 0.36, 0.075), new THREE.Color(0.09, 0.53, 1)];
const CORE = [new THREE.Color(1, 0.060, 0.010), new THREE.Color(0.015, 0.18, 1)];

function applyDartGuideLed(
  material: THREE.MeshStandardMaterial,
  alive: boolean,
): void {
  material.emissive.copy(alive ? WHITE : OFF);
  material.emissiveIntensity = alive ? 5.6 : 0;
  material.color.copy(alive ? DART_GREEN : DIFFUSER_DARK).multiplyScalar(alive ? 0.14 : 1.0);
}

function updateOutpostBarTarget(
  target: ArenaPropLightTarget,
  props: RenderPropState,
  outpostMaxHp: number,
): void {
  const { material, lightRole, team } = target;
  const hp = team === 0 ? props.redOutpostHp : props.blueOutpostHp;
  const owner = team === 0 ? props.redOutpostOwner : props.blueOutpostOwner;
  const alive = hp > 0;
  const hpFrac = THREE.MathUtils.clamp(hp / outpostMaxHp, 0, 1);
  const col = owner === 'red' ? TEAM_RED : TEAM_BLUE;
  const ownerTeam: 0 | 1 = owner === 'red' ? 0 : 1;

  if (target.hpDataStrip) {
    updateHpDataStrip(target.hpDataStrip, hpFrac, false, ownerTeam);
  }

  if (alive) {
    material.emissive.copy(target.hasVerticalHpStrip ? STRIP[ownerTeam] : col);
    material.emissiveIntensity = lightRole === 4 ? 3.6 : 5.4;
    material.color.copy(target.hasVerticalHpStrip ? DIFFUSER_DARK : col);
    if (!target.hasVerticalHpStrip) {
      material.color.multiplyScalar(0.14);
    }
  } else {
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.color.copy(DIFFUSER_DARK);
  }
}

function updateBaseCoreTarget(
  target: ArenaPropLightTarget,
  props: RenderPropState,
  baseMaxHp: number,
): void {
  const { material, team } = target;
  const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
  const opening = team === 0 ? props.redBaseOpening : props.blueBaseOpening;
  const hpFrac = THREE.MathUtils.clamp(hp / baseMaxHp, 0, 1);
  const openGain = THREE.MathUtils.smoothstep(opening, 0.0, 0.10);

  if (target.hpDataStrip) {
    updateHpDataStrip(target.hpDataStrip, hpFrac, true, team);
  }
  if (hpFrac > 0 && openGain > 0.001) {
    material.emissive.copy(CORE[team]).multiplyScalar(openGain);
    material.emissiveIntensity = 6.8;
    material.color.copy(DIFFUSER_DARK);
  } else {
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.color.copy(DIFFUSER_DARK);
  }
}

function updateBasePetalTarget(
  target: ArenaPropLightTarget,
  teamCol: THREE.Color,
  props: RenderPropState,
  baseMaxHp: number,
): void {
  const { material, team } = target;
  const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
  const hpFrac = THREE.MathUtils.clamp(hp / baseMaxHp, 0, 1);
  const alive = hp > 0;

  if (target.hpDataStrip) {
    updateHpDataStrip(target.hpDataStrip, hpFrac, false, team);
  }
  if (alive) {
    material.emissive.copy(target.hasVerticalHpStrip ? STRIP[team] : teamCol);
    material.emissiveIntensity = target.lightRole === 2 ? 5.4 : 3.6;
    material.color.copy(target.hasVerticalHpStrip ? DIFFUSER_DARK : teamCol);
    if (!target.hasVerticalHpStrip) {
      material.color.multiplyScalar(0.14);
    }
  } else {
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.color.copy(DIFFUSER_DARK);
  }
}

function updateCrystalSleeveTarget(
  target: ArenaPropLightTarget,
  teamCol: THREE.Color,
  props: RenderPropState,
  baseMaxHp: number,
): void {
  const { material, team } = target;
  const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
  const opening = team === 0 ? props.redBaseOpening : props.blueBaseOpening;
  const hpFrac = THREE.MathUtils.clamp(hp / baseMaxHp, 0, 1);
  const openGain = THREE.MathUtils.smoothstep(opening, 0.0, 0.14);

  if (target.crystalStrip) {
    updateCrystalSleeveStrip(target.crystalStrip, hpFrac, opening);
  }
  material.color.copy(CRYSTAL_GLASS_TINT);
  if (hpFrac > 0 && openGain > 0.001) {
    material.emissive.copy(teamCol).multiplyScalar(openGain);
    material.emissiveIntensity = 3.4;
    material.opacity = 0.45;
  } else {
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.opacity = 0.20;
  }
}

/**
 * Calibrated per-frame update of all interactive prop LEDs, vertical HP fill columns,
 * Base polycarbonate crystal sleeve scattering, and Energy Rune bullseye/chevron patterns.
 */
export function updateArenaPropEmissiveMaterials(
  targets: readonly ArenaPropLightTarget[],
  props: RenderPropState,
  timeSec: number,
  hpTracker: ArenaPropHpTracker,
  runePatterns: EnergyRunePatterns | null,
): void {
  if (props.redBaseHp > hpTracker.baseMaxHp || props.blueBaseHp > hpTracker.baseMaxHp) {
    hpTracker.baseMaxHp = Math.max(hpTracker.baseMaxHp, props.redBaseHp, props.blueBaseHp, 10000);
  }
  if (props.redOutpostHp > hpTracker.outpostMaxHp || props.blueOutpostHp > hpTracker.outpostMaxHp) {
    hpTracker.outpostMaxHp = Math.max(hpTracker.outpostMaxHp, props.redOutpostHp, props.blueOutpostHp, 1000);
  }
  const baseMaxHp = Math.max(1, hpTracker.baseMaxHp);
  // 2027 RMUC 7V7 Outpost denominator is strictly >= 1000 (matching native render frame.cpp:165
  // `float(outpost.hp) / 1000.f`), so a rebuilt 500 HP outpost ALWAYS renders at 50% height.
  const outpostMaxHp = Math.max(1000, hpTracker.outpostMaxHp);

  const redRuneVis = resolveTeamRuneVisual(props, 0);
  const blueRuneVis = resolveTeamRuneVisual(props, 1);
  const flowPhase = runeFlowPhase(timeSec);
  const redCoreStage = resolveTechCoreStage(props.redCoreStage);
  const blueCoreStage = resolveTechCoreStage(props.blueCoreStage);
  const redCoreTargetDeg = resolveTechCoreAngleDeg(props.redCoreTargetDeg, 45);
  const blueCoreTargetDeg = resolveTechCoreAngleDeg(props.blueCoreTargetDeg, 45);
  const redCoreRollDeg = resolveTechCoreAngleDeg(props.redCoreJoints?.roll, 0);
  const blueCoreRollDeg = resolveTechCoreAngleDeg(props.blueCoreJoints?.roll, 0);

  for (const target of targets) {
    const { material, lightRole, team } = target;
    const teamCol = team === 0 ? TEAM_RED : TEAM_BLUE;

    if (lightRole === 1 || lightRole === 14) {
      updateEnergyRuneTarget(
        target,
        teamCol,
        team === 0 ? redRuneVis : blueRuneVis,
        runePatterns,
        flowPhase,
      );
      continue;
    }

    if (lightRole === 6) {
      applyDartGuideLed(material, (team === 0 ? props.redOutpostHp : props.blueOutpostHp) > 0);
      continue;
    }

    if (lightRole === ARMOR_ROLE.base || lightRole === ARMOR_ROLE.outpost) {
      updatePropArmor(material, lightRole, team, props);
      continue;
    }

    // Roles 4 and 15 are the two dart detectors’ steady team indicators.
    if (lightRole === 4 || lightRole === 16) {
      updateOutpostBarTarget(target, props, outpostMaxHp);
      continue;
    }

    if (lightRole === 5) {
      applyDartGuideLed(material, (team === 0 ? props.redBaseHp : props.blueBaseHp) > 0);
      continue;
    }

    if (lightRole === 3) {
      updateBaseCoreTarget(target, props, baseMaxHp);
      continue;
    }

    if (lightRole === 2 || lightRole === 15) {
      updateBasePetalTarget(target, teamCol, props, baseMaxHp);
      continue;
    }

    if (lightRole === 10) {
      updateCrystalSleeveTarget(target, teamCol, props, baseMaxHp);
      continue;
    }

    if (lightRole === 7 || lightRole === 8 || lightRole === 9) {
      applyTechCoreLightState(
        material,
        lightRole,
        target.slot,
        team === 0 ? redCoreStage : blueCoreStage,
        team === 0 ? redCoreTargetDeg : blueCoreTargetDeg,
        team === 0 ? redCoreRollDeg : blueCoreRollDeg,
        timeSec,
        team === 0 ? RED_CORE_STYLE : BLUE_CORE_STYLE,
        team === 0 ? props.redCoreColor : props.blueCoreColor,
      );
      continue;
    }

    if (lightRole === 12) {
      material.emissive.copy(OFF);
      material.emissiveIntensity = 0;
      continue;
    }

    // Supply / dart station white R (11) & chamber interior warm lamp (13)
    material.emissive.copy(target.baseEmissive);
    material.emissiveIntensity = target.baseEmissiveIntensity;
  }
}
