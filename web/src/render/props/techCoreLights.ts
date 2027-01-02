import * as THREE from 'three';
import type { CoreLightColors } from '@/contracts';
import { CORE_ALIGN_GREEN, OFF, WHITE } from './arenaPropTextures';

export interface TechCoreLightStyle {
  teamColor: THREE.Color;
  opposingTeamColor?: THREE.Color;
  unlitColor: THREE.Color;
  diffuserDark: THREE.Color;
  litColorScale: number;
  idleBarIntensity: number;
  activeIntensity: number;
  whiteActiveIntensity: number;
}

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

function resolveCoreOverrideCode(lightRole: number, coreColor?: CoreLightColors): number {
  if (!coreColor) return lightRole === 7 ? 0 : 1;
  const group = THREE.MathUtils.clamp(lightRole - 7, 0, 2);
  const raw = coreColor[group];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return lightRole === 7 ? 0 : 1;
  return THREE.MathUtils.clamp(Math.trunc(raw), 0, 4);
}

function resolveCoreColorFromCode(code: number, style: TechCoreLightStyle): THREE.Color {
  if (code === 2) return style.opposingTeamColor ?? style.teamColor;
  if (code === 3) return CORE_ALIGN_GREEN;
  if (code === 4) return WHITE;
  return style.teamColor;
}

function lit(material: THREE.MeshStandardMaterial, color: THREE.Color, intensity: number, scale: number): void {
  material.emissive.copy(color);
  material.emissiveIntensity = intensity;
  material.color.copy(color).multiplyScalar(scale);
}

function unlit(material: THREE.MeshStandardMaterial, diffuser: THREE.Color): void {
  material.emissive.copy(OFF);
  material.emissiveIntensity = 0;
  material.color.copy(diffuser);
}

function updateArc(
  material: THREE.MeshStandardMaterial, slot: number, stage: number,
  targetDeg: number, rollDeg: number, timeSec: number, style: TechCoreLightStyle,
  overrideCode: number, resolvedColor: THREE.Color,
): void {
  const { unlitColor, litColorScale, idleBarIntensity, activeIntensity, whiteActiveIntensity } = style;
  if (stage === 0) {
    if (overrideCode === 0) return unlit(material, unlitColor);
    return lit(
      material,
      resolvedColor,
      overrideCode === 4 ? whiteActiveIntensity : idleBarIntensity,
      litColorScale,
    );
  }

  if (stage === 1) {
    // The moving white highlight keeps the underlying arc diffuser frosted.
    const pos = slot > 18 ? slot - 1 : slot;
    const tail = fract(timeSec * 0.6 - pos / 36);
    const glow = 1 - THREE.MathUtils.smoothstep(tail, 0.025, 0.24);
    if (glow > 0.005) {
      material.emissive.copy(WHITE);
      material.emissiveIntensity = whiteActiveIntensity * glow;
      material.color.copy(unlitColor);
    } else {
      unlit(material, unlitColor);
    }
    return;
  }

  if (stage === 6 || stage === 7) {
    // The target takes precedence when both angles land on the same tick.
    if (matchesCoreTickSlot(slot, coreAngleToTickSlot(targetDeg))) {
      const color = stage === 6 ? resolvedColor : CORE_ALIGN_GREEN;
      return lit(material, color, activeIntensity, litColorScale);
    }
    if (stage === 6 && matchesCoreTickSlot(slot, coreAngleToTickSlot(rollDeg))) {
      return lit(material, WHITE, whiteActiveIntensity, litColorScale);
    }
    return unlit(material, unlitColor);
  }

  // White alignment flashes at 1 Hz. The final confirmation flashes at 3 Hz.
  const aligning = stage >= 2 && stage <= 5;
  if (fract(timeSec * (aligning ? 1 : 3)) < 0.5) {
    lit(material, WHITE, aligning ? whiteActiveIntensity : activeIntensity, litColorScale);
  } else {
    unlit(material, unlitColor);
  }
}

/**
 * Evaluates all 9 official 2027 Tech Core LED stages (`0..8`) and per-zone color overrides
 * (`CoreLightColors`: `0=off, 1=own team, 2=opposing team, 3=green, 4=white`) across all 3 zones
 * (`role 7` 36-slot arc, `role 8` side strips, `role 9` MARK vision reticle), matching
 * `backend/render/pipeline/frame.cpp` & `props.hlsli:150-169`.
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
  coreColor?: CoreLightColors,
): void {
  const overrideCode = resolveCoreOverrideCode(lightRole, coreColor);
  const resolvedColor = resolveCoreColorFromCode(overrideCode, style);

  if (lightRole === 7) {
    updateArc(material, slot, stage, targetDeg, rollDeg, timeSec, style, overrideCode, resolvedColor);
    return;
  }

  if (stage === 0) {
    if (overrideCode === 0) {
      unlit(material, style.diffuserDark);
    } else {
      lit(material, resolvedColor, style.idleBarIntensity, style.litColorScale);
    }
    return;
  }

  // The side strips and MARK reticle flash at different rates only in stage 3.
  let hz = 0;
  if (stage === 2) hz = 1;
  else if (stage === 3) hz = lightRole === 9 ? 3 : 1;
  else if (stage === 4 || stage === 8) hz = 3;

  if (hz === 0 || fract(timeSec * hz) < 0.5) {
    lit(material, resolvedColor, style.activeIntensity, style.litColorScale);
  } else {
    unlit(material, style.diffuserDark);
  }
}
