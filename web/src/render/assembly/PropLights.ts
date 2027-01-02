import { ARMOR_ROLE, updatePropArmor } from '../ArmorDisplay';
import * as THREE from 'three';
import type { RenderPropState } from '@/contracts';
import { resolveTeamRuneVisual } from '../props/energyRuneLights';
import { OFF, UNIFIED_GREEN_LED } from '../props/arenaPropTextures';
import {
  applyTechCoreLightState, resolveTechCoreAngleDeg, resolveTechCoreStage, type TechCoreLightStyle,
} from '../props/techCoreLights';
import {
  PROP_BLUE, PROP_CORE_UNLIT, PROP_CRYSTAL_GLASS, PROP_DIFFUSER_DARK, PROP_RED,
  redrawPropHpColumnStrip, type PropLightTarget,
} from './PropRoleMaterials';

export const BASE_MAX_HP_REF = 5000;
export const OUTPOST_MAX_HP_REF = 1000;

const RED_CORE_STYLE: TechCoreLightStyle = {
  teamColor: PROP_RED,
  opposingTeamColor: PROP_BLUE,
  unlitColor: PROP_CORE_UNLIT,
  diffuserDark: PROP_DIFFUSER_DARK,
  litColorScale: 0.18,
  idleBarIntensity: 7.5,
  activeIntensity: 10.0,
  whiteActiveIntensity: 9.5,
};

const BLUE_CORE_STYLE: TechCoreLightStyle = {
  ...RED_CORE_STYLE,
  teamColor: PROP_BLUE,
  opposingTeamColor: PROP_RED,
};

function setEmitter(material: THREE.MeshStandardMaterial, color: THREE.Color, intensity: number): void {
  material.emissive.copy(intensity ? color : OFF);
  material.emissiveIntensity = intensity;
  if (intensity) material.color.copy(color).multiplyScalar(0.18);
  else material.color.copy(PROP_DIFFUSER_DARK);
}

function runeIntensity(
  lightRole: number, slot: number, side: ReturnType<typeof resolveTeamRuneVisual>,
): number {
  if (!side.active) return 0;
  if (lightRole === 1 && slot === 5) return side.allCompleted ? 11.5 : 6.5;
  const bullseye = lightRole === 14;
  const bit = 1 << Math.min(4, Math.max(0, slot));
  if (side.allCompleted) return bullseye ? 12.5 : 11.5;
  if (side.lockedMask5 & bit) return bullseye ? 9.5 : 8.5;
  if (side.litMask5 & bit) return bullseye ? 13.0 : 10.5;
  return 0;
}

// Team activation and core stages match the arena displays. These materials
// use canvas health strips and retain the authored supply station emission.
export function updatePropEmissiveMaterials(
  targets: readonly PropLightTarget[],
  props: RenderPropState,
  timeSec: number,
): void {
  const redRune = resolveTeamRuneVisual(props, 0);
  const blueRune = resolveTeamRuneVisual(props, 1);
  const redCoreStage = resolveTechCoreStage(props.redCoreStage);
  const blueCoreStage = resolveTechCoreStage(props.blueCoreStage);
  const redCoreTargetDeg = resolveTechCoreAngleDeg(props.redCoreTargetDeg, 45);
  const blueCoreTargetDeg = resolveTechCoreAngleDeg(props.blueCoreTargetDeg, 45);
  const redCoreRollDeg = resolveTechCoreAngleDeg(props.redCoreJoints?.roll, 0);
  const blueCoreRollDeg = resolveTechCoreAngleDeg(props.blueCoreJoints?.roll, 0);

  for (const target of targets) {
    const { material, lightRole, team, slot } = target;
    const teamCol = team === 0 ? PROP_RED : PROP_BLUE;

    if (lightRole === 1 || lightRole === 14) {
      setEmitter(material, teamCol, runeIntensity(lightRole, slot, team === 0 ? redRune : blueRune));
      continue;
    }

    if (lightRole === 5 || lightRole === 6) {
      const hp = lightRole === 5
        ? (team === 0 ? props.redBaseHp : props.blueBaseHp)
        : (team === 0 ? props.redOutpostHp : props.blueOutpostHp);
      setEmitter(material, UNIFIED_GREEN_LED, hp > 0 ? 11.0 : 0);
      continue;
    }

    if (lightRole === ARMOR_ROLE.base || lightRole === ARMOR_ROLE.outpost) {
      updatePropArmor(material, lightRole, team, props);
      continue;
    }

    if (lightRole === 4 || lightRole === 16) {
      const hp = team === 0 ? props.redOutpostHp : props.blueOutpostHp;
      const owner = team === 0 ? props.redOutpostOwner : props.blueOutpostOwner;
      const alive = hp > 0;
      const hpFrac = THREE.MathUtils.clamp(hp / OUTPOST_MAX_HP_REF, 0, 1);
      const col = owner === 'red' ? PROP_RED : PROP_BLUE;
      const intensity = lightRole === 4 ? 13.0 : 11.5 * (0.3 + 0.7 * hpFrac);
      setEmitter(material, col, alive ? intensity : 0);
      continue;
    }

    // Base vertical HP crystal light core (lightRole === 3)
    if (lightRole === 3) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const hpFrac = THREE.MathUtils.clamp(hp / BASE_MAX_HP_REF, 0, 1);
      if (target.hpColumnStrip) redrawPropHpColumnStrip(target.hpColumnStrip, hpFrac);
      const intensity = target.hpColumnStrip ? 13.5 : 13.5 * (0.15 + 0.85 * hpFrac);
      setEmitter(material, teamCol, hpFrac > 0 ? intensity : 0);
      continue;
    }

    if (lightRole === 2 || lightRole === 15) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const alive = hp > 0;
      setEmitter(material, teamCol, alive ? (lightRole === 2 ? 12.5 : 10.5) : 0);
      continue;
    }

    // Base crystal translucent Fresnel sleeve (lightRole === 10) — stays strictly below bloom threshold (1.85)
    if (lightRole === 10) {
      const hp = team === 0 ? props.redBaseHp : props.blueBaseHp;
      const hpFrac = THREE.MathUtils.clamp(hp / BASE_MAX_HP_REF, 0, 1);
      material.color.copy(PROP_CRYSTAL_GLASS);
      if (hpFrac > 0) {
        material.emissive.copy(teamCol);
        material.emissiveIntensity = 0.45 + 1.15 * hpFrac;
        material.opacity = 0.24 + 0.14 * hpFrac;
      } else {
        material.emissive.copy(OFF);
        material.emissiveIntensity = 0;
        material.opacity = 0.20;
      }
      continue;
    }

    // Center tech core LEDs (lightRole === 7, 8, 9): official 9-stage state table
    if (lightRole === 7 || lightRole === 8 || lightRole === 9) {
      applyTechCoreLightState(
        material,
        lightRole,
        slot,
        team === 0 ? redCoreStage : blueCoreStage,
        team === 0 ? redCoreTargetDeg : blueCoreTargetDeg,
        team === 0 ? redCoreRollDeg : blueCoreRollDeg,
        timeSec,
        team === 0 ? RED_CORE_STYLE : BLUE_CORE_STYLE,
        team === 0 ? props.redCoreColor : props.blueCoreColor,
      );
      continue;
    }

    // Explicit disabled decorative role (props.hlsli:236)
    if (lightRole === 12) {
      material.emissive.copy(OFF);
      material.emissiveIntensity = 0;
      continue;
    }

    // Preserve baseline authored emission for supply station white R (11) & chamber lamp (13)
    material.emissive.copy(target.baseEmissive);
    material.emissiveIntensity = target.baseEmissiveIntensity;
  }
}
