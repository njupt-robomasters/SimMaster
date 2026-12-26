import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import type { ArenaPropLightTarget } from './arenaPropSetup';
import {
  CORE_UNLIT_FROSTED,
  CRYSTAL_GLASS_TINT,
  DART_GREEN,
  DIFFUSER_DARK,
  OFF,
  TEAM_BLUE,
  TEAM_RED,
  WHITE,
  redrawEnergyRuneFlowArm,
  updateCrystalSleeveStrip,
  updateHpDataStrip,
  type EnergyRunePatternTextures,
} from './arenaPropTextures';

export interface ArenaPropHpTracker {
  baseMaxHp: number;
  outpostMaxHp: number;
}

const TECH_CORE_ACTIVE_TRACKS: readonly (keyof NonNullable<RenderPropState['redCoreJoints']>)[] = [
  'shoulder',
  'elbow',
  'wrist',
  'yaw',
  'spin',
  'roll',
  'lift',
];

const _tmpWorkCol = new THREE.Color();

function isTechCoreDeployed(props: RenderPropState, team: 0 | 1): boolean {
  const turnDeg = team === 0 ? props.redCoreTurnDeg : props.blueCoreTurnDeg;
  if (typeof turnDeg === 'number' && Math.abs(turnDeg) > 0.5) return true;
  const joints = team === 0 ? props.redCoreJoints : props.blueCoreJoints;
  if (!joints) return false;
  for (const key of TECH_CORE_ACTIVE_TRACKS) {
    const val = joints[key];
    if (typeof val === 'number' && Math.abs(val) > 0.5) return true;
  }
  if (
    typeof joints.pitch === 'number' &&
    Math.abs(joints.pitch) > 0.5 &&
    Math.abs(joints.pitch - 45) > 0.5
  ) {
    return true;
  }
  return false;
}

function applyDartGuideLed(
  material: THREE.MeshStandardMaterial,
  alive: boolean,
  intensity = 6.4,
): void {
  material.emissive.copy(alive ? DART_GREEN : OFF);
  material.emissiveIntensity = alive ? intensity : 0;
  material.color.copy(alive ? DART_GREEN : DIFFUSER_DARK).multiplyScalar(alive ? 0.14 : 1.0);
}

function updateEnergyRuneTarget(
  target: ArenaPropLightTarget,
  teamCol: THREE.Color,
  props: RenderPropState,
  litMask5: number,
  lockedMask5: number,
  runeAnyActive: boolean,
  runeAllCompleted: boolean,
  runeLarge: boolean,
  runePatterns: EnergyRunePatternTextures | null,
  activeFlowTex: THREE.DataTexture | null,
): void {
  const { material, lightRole, team, slot } = target;
  const runeTeamMatch =
    (props.powerRuneTeam === 'red' && team === 0) ||
    (props.powerRuneTeam === 'blue' && team === 1);

  if (!runeTeamMatch || !runeAnyActive) {
    if (material.emissiveMap !== null) {
      material.emissiveMap = null;
      material.needsUpdate = true;
    }
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.color.copy(DIFFUSER_DARK);
    return;
  }

  if (lightRole === 1 && slot === 5) {
    material.emissive.copy(teamCol);
    material.emissiveIntensity = runeAllCompleted ? 7.6 : 5.8;
    material.color.copy(teamCol).multiplyScalar(0.14);
    return;
  }

  const bit = 1 << Math.min(4, Math.max(0, slot));
  const isLocked = (lockedMask5 & bit) !== 0;
  const isLit = (litMask5 & bit) !== 0;

  if (runeAllCompleted || isLocked || isLit) {
    let desiredMap: THREE.Texture | null = null;
    if (runePatterns && target.hasRunePatternUvs) {
      if (lightRole === 14) {
        desiredMap = runeAllCompleted
          ? runePatterns.completedBullseye
          : isLocked
            ? runePatterns.lockedBullseye
            : runeLarge
              ? runePatterns.largeBullseye
              : runePatterns.smallBullseye;
      } else {
        desiredMap = runeAllCompleted
          ? runePatterns.completedArm
          : isLocked
            ? runePatterns.lockedArm
            : activeFlowTex;
      }
    }
    if (material.emissiveMap !== desiredMap) {
      material.emissiveMap = desiredMap;
      material.needsUpdate = true;
    }

    material.emissive.copy(teamCol);
    material.emissiveIntensity = runeAllCompleted
      ? lightRole === 14
        ? 8.0
        : 7.0
      : isLocked
        ? lightRole === 14
          ? 6.0
          : 5.4
        : lightRole === 14
          ? 7.6
          : 6.8;
    material.color.copy(DIFFUSER_DARK);
  } else {
    if (material.emissiveMap !== null) {
      material.emissiveMap = null;
      material.needsUpdate = true;
    }
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.color.copy(DIFFUSER_DARK);
  }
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

  if (lightRole === 16 && target.hpDataStrip) {
    const nextTex = updateHpDataStrip(target.hpDataStrip, hpFrac, false, ownerTeam);
    if (nextTex) {
      material.emissiveMap = nextTex;
      // Preserve WebGPU bind-group refresh when swapping vertical HP DataTexture on role 16
      material.needsUpdate = true;
    }
  }

  if (alive) {
    material.emissive.copy(col);
    material.emissiveIntensity =
      lightRole === 4 ? 7.0 : target.hasVerticalHpStrip ? 6.4 : 6.4 * (0.25 + 0.75 * hpFrac);
    material.color.copy(lightRole === 16 && target.hasVerticalHpStrip ? DIFFUSER_DARK : col);
    if (!(lightRole === 16 && target.hasVerticalHpStrip)) {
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
  teamCol: THREE.Color,
  props: RenderPropState,
  baseMaxHp: number,
): void {
  const { material, team } = target;
  const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
  const opening = team === 0 ? props.redBaseOpening : props.blueBaseOpening;
  const hpFrac = THREE.MathUtils.clamp(hp / baseMaxHp, 0, 1);
  const openGain = THREE.MathUtils.smoothstep(opening, 0.0, 0.10);

  if (target.hpDataStrip) {
    const nextTex = updateHpDataStrip(target.hpDataStrip, hpFrac, true, team);
    if (nextTex && material.emissiveMap !== nextTex) {
      material.emissiveMap = nextTex;
      // Preserve WebGPU bind-group refresh when swapping vertical HP DataTexture on role 3
      material.needsUpdate = true;
    }
  }
  if (hpFrac > 0 && openGain > 0.001) {
    // Always tint with saturated team primary (`TEAM_RED` / `TEAM_BLUE`), matching role 2 & 16
    // so Base inner core can never wash out to white under WebGPU multi-pass texture rebinding.
    material.emissive.copy(teamCol);
    // Keep Base inner core vivid & saturated (hits full emitter chroma preservation at 4.2)
    // while keeping bloom excess ~3.3x lower than prior 8.0 so zero haze bleeds onto the lower armor plate.
    material.emissiveIntensity =
      (target.hasVerticalHpStrip ? 4.2 : 4.2 * (0.15 + 0.85 * hpFrac)) * openGain;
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
  const { material, lightRole, team } = target;
  const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
  const hpFrac = THREE.MathUtils.clamp(hp / baseMaxHp, 0, 1);
  const alive = hp > 0;

  if (lightRole === 2 && target.hpDataStrip) {
    const nextTex = updateHpDataStrip(target.hpDataStrip, hpFrac, false, team);
    if (nextTex) {
      material.emissiveMap = nextTex;
      // Preserve WebGPU bind-group refresh when swapping vertical HP DataTexture on role 2
      material.needsUpdate = true;
    }
  }
  if (alive) {
    material.emissive.copy(teamCol);
    // Role 2 (exterior petal HP strip) hits crisp vivid red/blue with minimal rib halo; role 15 (small armor-plate
    // LED lenses flanking the white Base stickers) stays saturated yet tightly contained with zero sticker bleed.
    material.emissiveIntensity = lightRole === 2 ? 4.2 : 3.35;
    material.color.copy(lightRole === 2 && target.hasVerticalHpStrip ? DIFFUSER_DARK : teamCol);
    if (!(lightRole === 2 && target.hasVerticalHpStrip)) {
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
    const maps = updateCrystalSleeveStrip(target.crystalStrip, hpFrac, opening);
    if (maps) {
      const changed =
        material.emissiveMap !== maps.emissiveTexture ||
        material.alphaMap !== maps.alphaTexture;
      material.emissiveMap = maps.emissiveTexture;
      material.alphaMap = maps.alphaTexture;
      if (changed) {
        // Preserve WebGPU bind-group refresh when swapping crystal sleeve DataTextures on role 10
        material.needsUpdate = true;
      }
    }
  }
  material.color.copy(CRYSTAL_GLASS_TINT);
  if (hpFrac > 0 && openGain > 0.001) {
    material.emissive.copy(teamCol);
    material.emissiveIntensity =
      (target.crystalStrip ? 0.72 : 0.28 + 0.44 * hpFrac) * openGain;
    material.opacity = target.crystalStrip ? 0.30 : 0.18 + 0.12 * hpFrac;
  } else {
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.opacity = 0.20;
  }
}

function updateTechCoreTarget(
  target: ArenaPropLightTarget,
  teamCol: THREE.Color,
  coreActive: boolean,
  coreWave: number,
): void {
  const { material, lightRole, slot } = target;
  if (lightRole === 7) {
    if (!coreActive) {
      material.emissive.copy(OFF);
      material.emissiveIntensity = 0;
      material.color.copy(CORE_UNLIT_FROSTED);
      return;
    }
    const posNorm = (slot > 18 ? slot - 1 : slot) / 36;
    const tail = (coreWave - posNorm + 1) % 1;
    const glow = tail < 0.22 ? 1 - THREE.MathUtils.smoothstep(tail, 0.02, 0.22) : 0;
    if (glow > 0.03) {
      _tmpWorkCol.copy(teamCol).lerp(WHITE, 0.30 * glow);
      material.emissive.copy(_tmpWorkCol);
      material.emissiveIntensity = 3.6 + 4.8 * glow;
      material.color.copy(CORE_UNLIT_FROSTED);
    } else {
      material.emissive.copy(OFF);
      material.emissiveIntensity = 0;
      material.color.copy(CORE_UNLIT_FROSTED);
    }
    return;
  }

  // Inner pedestal bars (8) & square socket reticle (9)
  material.emissive.copy(teamCol);
  material.emissiveIntensity = coreActive ? 7.2 : 5.8;
  material.color.copy(teamCol).multiplyScalar(0.14);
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
  runePatterns: EnergyRunePatternTextures | null,
): void {
  if (props.redBaseHp > hpTracker.baseMaxHp || props.blueBaseHp > hpTracker.baseMaxHp) {
    hpTracker.baseMaxHp = Math.max(hpTracker.baseMaxHp, props.redBaseHp, props.blueBaseHp, 10000);
  }
  if (props.redOutpostHp > hpTracker.outpostMaxHp || props.blueOutpostHp > hpTracker.outpostMaxHp) {
    hpTracker.outpostMaxHp = Math.max(hpTracker.outpostMaxHp, props.redOutpostHp, props.blueOutpostHp);
  }
  const baseMaxHp = Math.max(1, hpTracker.baseMaxHp);
  const outpostMaxHp = Math.max(1, hpTracker.outpostMaxHp);

  const coreWave = (timeSec * 0.6) % 1;
  const litMask5 = props.powerRuneLitMask & 0x1f;
  const lockedMask5 = props.powerRuneLockedMask & 0x1f;
  const runeAnyActive = litMask5 !== 0 || lockedMask5 !== 0;
  const runeAllCompleted = lockedMask5 === 0x1f;
  const runeLarge = Boolean(props.powerRuneLargeMode);
  const runeProgress = props.powerRuneProgress ?? 0;
  const redCoreActive = isTechCoreDeployed(props, 0);
  const blueCoreActive = isTechCoreDeployed(props, 1);

  if (runePatterns && runeAnyActive && !runeAllCompleted) {
    redrawEnergyRuneFlowArm(runePatterns, timeSec, runeLarge, runeProgress);
  }
  const activeFlowTex = runePatterns
    ? runePatterns.flowArmTextures[runePatterns.flowActiveSlot]
    : null;

  for (const target of targets) {
    const { material, lightRole, team } = target;
    const teamCol = team === 0 ? TEAM_RED : TEAM_BLUE;

    if (lightRole === 1 || lightRole === 14) {
      updateEnergyRuneTarget(
        target,
        teamCol,
        props,
        litMask5,
        lockedMask5,
        runeAnyActive,
        runeAllCompleted,
        runeLarge,
        runePatterns,
        activeFlowTex,
      );
      continue;
    }

    if (lightRole === 6) {
      applyDartGuideLed(material, (team === 0 ? props.redOutpostHp : props.blueOutpostHp) > 0);
      continue;
    }

    if (lightRole === 4 || lightRole === 16) {
      updateOutpostBarTarget(target, props, outpostMaxHp);
      continue;
    }

    if (lightRole === 5) {
      applyDartGuideLed(material, (team === 0 ? props.redBaseHp : props.blueBaseHp) > 0, 4.2);
      continue;
    }

    if (lightRole === 3) {
      updateBaseCoreTarget(target, teamCol, props, baseMaxHp);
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
      updateTechCoreTarget(target, teamCol, team === 0 ? redCoreActive : blueCoreActive, coreWave);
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
