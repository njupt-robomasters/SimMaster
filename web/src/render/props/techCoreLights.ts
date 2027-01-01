import * as THREE from 'three';
import { CORE_ALIGN_GREEN, OFF, WHITE } from './arenaPropTextures';

export interface TechCoreLightStyle {
  teamColor: THREE.Color;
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
): void {
  const { teamColor, unlitColor, litColorScale, activeIntensity, whiteActiveIntensity } = style;
  if (stage === 0) return unlit(material, unlitColor);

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
      const color = stage === 6 ? teamColor : CORE_ALIGN_GREEN;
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
  if (lightRole === 7) {
    updateArc(material, slot, stage, targetDeg, rollDeg, timeSec, style);
    return;
  }

  // The side strips and MARK reticle flash at different rates only in stage 3.
  let hz = 0;
  if (stage === 2) hz = 1;
  else if (stage === 3) hz = lightRole === 9 ? 3 : 1;
  else if (stage === 4 || stage === 8) hz = 3;

  if (hz === 0 || fract(timeSec * hz) < 0.5) {
    const intensity = stage === 0 ? style.idleBarIntensity : style.activeIntensity;
    lit(material, style.teamColor, intensity, style.litColorScale);
  } else {
    unlit(material, style.diffuserDark);
  }
}
