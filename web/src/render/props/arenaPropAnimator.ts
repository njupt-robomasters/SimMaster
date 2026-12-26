import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import type { ArenaPropLightTarget } from './arenaPropSetup';
import {
  CORE_ALIGN_GREEN,
  CORE_UNLIT_FROSTED,
  CRYSTAL_GLASS_TINT,
  DART_GREEN,
  DIFFUSER_DARK,
  OFF,
  TEAM_BLUE,
  TEAM_RED,
  WHITE,
  redrawEnergyRuneFlowArm,
  redrawEnergyRuneProgressSpine,
  updateCrystalSleeveStrip,
  updateHpDataStrip,
  type EnergyRunePatternTextures,
} from './arenaPropTextures';

export interface ArenaPropHpTracker {
  baseMaxHp: number;
  outpostMaxHp: number;
}

export interface TechCoreLightStyle {
  teamColor: THREE.Color;
  unlitColor: THREE.Color;
  diffuserDark: THREE.Color;
  litColorScale: number;
  idleBarIntensity: number;
  activeIntensity: number;
  whiteActiveIntensity: number;
}

const RED_CORE_STYLE: TechCoreLightStyle = {
  teamColor: TEAM_RED,
  unlitColor: CORE_UNLIT_FROSTED,
  diffuserDark: DIFFUSER_DARK,
  litColorScale: 0.14,
  idleBarIntensity: 5.8,
  activeIntensity: 7.2,
  whiteActiveIntensity: 6.8,
};

const BLUE_CORE_STYLE: TechCoreLightStyle = {
  teamColor: TEAM_BLUE,
  unlitColor: CORE_UNLIT_FROSTED,
  diffuserDark: DIFFUSER_DARK,
  litColorScale: 0.14,
  idleBarIntensity: 5.8,
  activeIntensity: 7.2,
  whiteActiveIntensity: 6.8,
};

function fract(value: number): number {
  const f = value - Math.floor(value);
  return f >= 1 ? 0 : f;
}

/**
 * Convert a Tech Core roll angle in degrees (`-90..+90`) to its 37-tick slot index (`0..36`, 5°/tick).
 * Matches `Core::tick` (`clamp(floor((angleDeg + 90) / 5 + 0.5), 0, 36)`).
 */
export function coreAngleToTickSlot(angleDeg: number): number {
  if (!Number.isFinite(angleDeg)) return 18;
  return THREE.MathUtils.clamp(Math.floor((angleDeg + 90) / 5 + 0.5), 0, 36);
}

/**
 * Match a physical 36-slot arc diffuser index (`0..17, 19..36`) against a tick index (`0..36`).
 * At 0° apex (`tick === 18`), both adjacent slots `17` and `19` illuminate simultaneously.
 */
export function matchesCoreTickSlot(slot: number, tick: number): boolean {
  return tick === 18 ? slot === 17 || slot === 19 : slot === tick;
}

export function resolveTechCoreStage(stage: number | undefined): number {
  if (typeof stage !== 'number' || !Number.isFinite(stage)) return 0;
  return THREE.MathUtils.clamp(Math.trunc(stage), 0, 8);
}

export function resolveTechCoreAngleDeg(angle: number | undefined, fallback: number): number {
  return typeof angle === 'number' && Number.isFinite(angle) ? angle : fallback;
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

interface ResolvedTeamRuneVisual {
  active: boolean;
  litMask5: number;
  lockedMask5: number;
  allCompleted: boolean;
  large: boolean;
  progress: number;
}

function resolveTeamRuneVisual(props: RenderPropState, team: 0 | 1): ResolvedTeamRuneVisual {
  const hasPerTeam =
    team === 0
      ? props.redPowerRuneLitMask !== undefined ||
        props.redPowerRuneLockedMask !== undefined ||
        props.redPowerRuneStage !== undefined
      : props.bluePowerRuneLitMask !== undefined ||
        props.bluePowerRuneLockedMask !== undefined ||
        props.bluePowerRuneStage !== undefined;

  if (hasPerTeam) {
    const litMask5 = (team === 0 ? (props.redPowerRuneLitMask ?? 0) : (props.bluePowerRuneLitMask ?? 0)) & 0x1f;
    const lockedMask5 =
      (team === 0 ? (props.redPowerRuneLockedMask ?? 0) : (props.bluePowerRuneLockedMask ?? 0)) & 0x1f;
    const stage = team === 0 ? (props.redPowerRuneStage ?? 0) : (props.bluePowerRuneStage ?? 0);
    const large = Boolean(
      team === 0
        ? (props.redPowerRuneLargeMode ?? props.powerRuneLargeMode)
        : (props.bluePowerRuneLargeMode ?? props.powerRuneLargeMode),
    );
    const progress =
      team === 0
        ? (props.redPowerRuneProgress ?? props.powerRuneProgress ?? 0)
        : (props.bluePowerRuneProgress ?? props.powerRuneProgress ?? 0);
    const allCompleted = lockedMask5 === 0x1f || stage === 2;
    const active = stage !== 0 || litMask5 !== 0 || lockedMask5 !== 0;
    return { active, litMask5, lockedMask5, allCompleted, large, progress };
  }

  const teamMatch =
    (props.powerRuneTeam === 'red' && team === 0) ||
    (props.powerRuneTeam === 'blue' && team === 1);
  if (!teamMatch) {
    return { active: false, litMask5: 0, lockedMask5: 0, allCompleted: false, large: false, progress: 0 };
  }
  const litMask5 = props.powerRuneLitMask & 0x1f;
  const lockedMask5 = props.powerRuneLockedMask & 0x1f;
  const allCompleted = lockedMask5 === 0x1f;
  const active = litMask5 !== 0 || lockedMask5 !== 0;
  return {
    active,
    litMask5,
    lockedMask5,
    allCompleted,
    large: Boolean(props.powerRuneLargeMode),
    progress: props.powerRuneProgress ?? 0,
  };
}

function updateEnergyRuneTarget(
  target: ArenaPropLightTarget,
  teamCol: THREE.Color,
  sideVis: ResolvedTeamRuneVisual,
  runePatterns: EnergyRunePatternTextures | null,
  activeFlowTex: THREE.DataTexture | null,
): void {
  const { material, lightRole, slot } = target;
  const { active: runeAnyActive, litMask5, lockedMask5, allCompleted: runeAllCompleted, large: runeLarge, progress: runeProgress } = sideVis;

  if (!runeAnyActive) {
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
  const showUnlitLargeProgress =
    !runeAllCompleted && !isLocked && !isLit && runeLarge && lightRole === 1 && runeProgress > 0 && Boolean(runePatterns && target.hasRunePatternUvs);

  if (runeAllCompleted || isLocked || isLit || showUnlitLargeProgress) {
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
            ? runeLarge
              ? runePatterns.lockedLargeArmTexture
              : runePatterns.lockedArm
            : isLit
              ? activeFlowTex
              : runePatterns.progressArmTexture;
      }
    }
    if (material.emissiveMap !== desiredMap) {
      material.emissiveMap = desiredMap;
      // Preserve WebGPU bind-group refresh whenever swapping between distinct rune state DataTextures
      // (lit -> locked -> completed -> off). In-place chevron animation uses `flowArmTexture.needsUpdate`
      // without changing the texture reference, so there is zero per-frame material churn.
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
        : isLit
          ? lightRole === 14
            ? 7.6
            : 6.8
          : 6.4;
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

/**
 * Evaluates all 9 official 2027 Tech Core LED stages (`0..8`) across all 3 light zones
 * (`role 7` 36-slot arc, `role 8` side strips, `role 9` MARK vision reticle).
 * Updates material uniforms only (zero `material.needsUpdate` churn).
 */
export function applyTechCoreLightState(
  material: THREE.MeshStandardMaterial,
  lightRole: number,
  slot: number,
  stage: number,
  targetDeg: number,
  rollDeg: number,
  timeSec: number,
  style: TechCoreLightStyle,
): void {
  const {
    teamColor,
    unlitColor,
    diffuserDark,
    litColorScale,
    idleBarIntensity,
    activeIntensity,
    whiteActiveIntensity,
  } = style;

  if (lightRole === 7) {
    if (stage === 0) {
      material.emissive.copy(OFF);
      material.emissiveIntensity = 0;
      material.color.copy(unlitColor);
      return;
    }

    if (stage === 1) {
      const pos = slot > 18 ? slot - 1 : slot;
      const tail = fract(timeSec * 0.6 - pos / 36);
      const glow = 1 - THREE.MathUtils.smoothstep(tail, 0.025, 0.24);
      if (glow > 0.005) {
        material.emissive.copy(WHITE);
        material.emissiveIntensity = whiteActiveIntensity * glow;
        material.color.copy(unlitColor);
      } else {
        material.emissive.copy(OFF);
        material.emissiveIntensity = 0;
        material.color.copy(unlitColor);
      }
      return;
    }

    if (stage >= 2 && stage <= 5) {
      const on = fract(timeSec * 1.0) < 0.5;
      if (on) {
        material.emissive.copy(WHITE);
        material.emissiveIntensity = whiteActiveIntensity;
        material.color.copy(WHITE).multiplyScalar(litColorScale);
      } else {
        material.emissive.copy(OFF);
        material.emissiveIntensity = 0;
        material.color.copy(unlitColor);
      }
      return;
    }

    if (stage === 6) {
      const targetTick = coreAngleToTickSlot(targetDeg);
      const currentTick = coreAngleToTickSlot(rollDeg);
      if (matchesCoreTickSlot(slot, targetTick)) {
        material.emissive.copy(teamColor);
        material.emissiveIntensity = activeIntensity;
        material.color.copy(teamColor).multiplyScalar(litColorScale);
      } else if (matchesCoreTickSlot(slot, currentTick)) {
        material.emissive.copy(WHITE);
        material.emissiveIntensity = whiteActiveIntensity;
        material.color.copy(WHITE).multiplyScalar(litColorScale);
      } else {
        material.emissive.copy(OFF);
        material.emissiveIntensity = 0;
        material.color.copy(unlitColor);
      }
      return;
    }

    if (stage === 7) {
      const targetTick = coreAngleToTickSlot(targetDeg);
      if (matchesCoreTickSlot(slot, targetTick)) {
        material.emissive.copy(CORE_ALIGN_GREEN);
        material.emissiveIntensity = activeIntensity;
        material.color.copy(CORE_ALIGN_GREEN).multiplyScalar(litColorScale);
      } else {
        material.emissive.copy(OFF);
        material.emissiveIntensity = 0;
        material.color.copy(unlitColor);
      }
      return;
    }

    // stage === 8: Confirmed / Recycling -> 3 Hz WHITE blink
    const on = fract(timeSec * 3.0) < 0.5;
    if (on) {
      material.emissive.copy(WHITE);
      material.emissiveIntensity = activeIntensity;
      material.color.copy(WHITE).multiplyScalar(litColorScale);
    } else {
      material.emissive.copy(OFF);
      material.emissiveIntensity = 0;
      material.color.copy(unlitColor);
    }
    return;
  }

  // Group 2 (role 8, side strips) & Group 3 (role 9, MARK vision reticle)
  let hz = 0;
  if (stage === 2) {
    hz = 1;
  } else if (stage === 3) {
    hz = lightRole === 9 ? 3 : 1;
  } else if (stage === 4 || stage === 8) {
    hz = 3;
  }

  const on = hz === 0 ? true : fract(timeSec * hz) < 0.5;
  if (on) {
    material.emissive.copy(teamColor);
    material.emissiveIntensity = stage === 0 ? idleBarIntensity : activeIntensity;
    material.color.copy(teamColor).multiplyScalar(litColorScale);
  } else {
    material.emissive.copy(OFF);
    material.emissiveIntensity = 0;
    material.color.copy(diffuserDark);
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
  runePatterns: EnergyRunePatternTextures | null,
): void {
  if (props.redBaseHp > hpTracker.baseMaxHp || props.blueBaseHp > hpTracker.baseMaxHp) {
    hpTracker.baseMaxHp = Math.max(hpTracker.baseMaxHp, props.redBaseHp, props.blueBaseHp, 10000);
  }
  if (props.redOutpostHp > hpTracker.outpostMaxHp || props.blueOutpostHp > hpTracker.outpostMaxHp) {
    hpTracker.outpostMaxHp = Math.max(hpTracker.outpostMaxHp, props.redOutpostHp, props.blueOutpostHp, 1000);
  }
  const baseMaxHp = Math.max(1, hpTracker.baseMaxHp);
  // 2027 RMUC 7V7 Outpost denominator is strictly >= 1000 (matching native SimRender frame.cpp:165
  // `float(outpost.hp) / 1000.f`), so a rebuilt 500 HP outpost ALWAYS renders at 50% height.
  const outpostMaxHp = Math.max(1000, hpTracker.outpostMaxHp);

  const redRuneVis = resolveTeamRuneVisual(props, 0);
  const blueRuneVis = resolveTeamRuneVisual(props, 1);
  const primaryFlowSide =
    redRuneVis.active && !redRuneVis.allCompleted
      ? redRuneVis
      : blueRuneVis.active && !blueRuneVis.allCompleted
        ? blueRuneVis
        : null;
  const redCoreStage = resolveTechCoreStage(props.redCoreStage);
  const blueCoreStage = resolveTechCoreStage(props.blueCoreStage);
  const redCoreTargetDeg = resolveTechCoreAngleDeg(props.redCoreTargetDeg, 45);
  const blueCoreTargetDeg = resolveTechCoreAngleDeg(props.blueCoreTargetDeg, 45);
  const redCoreRollDeg = resolveTechCoreAngleDeg(props.redCoreJoints?.roll, 0);
  const blueCoreRollDeg = resolveTechCoreAngleDeg(props.blueCoreJoints?.roll, 0);

  if (runePatterns && primaryFlowSide) {
    redrawEnergyRuneFlowArm(
      runePatterns,
      timeSec,
      primaryFlowSide.large,
      primaryFlowSide.progress,
    );
    if (primaryFlowSide.large) {
      redrawEnergyRuneProgressSpine(runePatterns, primaryFlowSide.progress);
    }
  }
  const activeFlowTex = runePatterns ? runePatterns.flowArmTexture : null;

  for (const target of targets) {
    const { material, lightRole, team } = target;
    const teamCol = team === 0 ? TEAM_RED : TEAM_BLUE;

    if (lightRole === 1 || lightRole === 14) {
      updateEnergyRuneTarget(
        target,
        teamCol,
        team === 0 ? redRuneVis : blueRuneVis,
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
      applyTechCoreLightState(
        material,
        lightRole,
        target.slot,
        team === 0 ? redCoreStage : blueCoreStage,
        team === 0 ? redCoreTargetDeg : blueCoreTargetDeg,
        team === 0 ? redCoreRollDeg : blueCoreRollDeg,
        timeSec,
        team === 0 ? RED_CORE_STYLE : BLUE_CORE_STYLE,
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
