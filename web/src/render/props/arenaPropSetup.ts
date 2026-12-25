import * as THREE from 'three';
import {
  BASE_CORE_Y_MIN,
  BASE_CORE_Y_SPAN,
  type PropLightTarget,
} from '../PropAssembly';
import {
  CORE_UNLIT_FROSTED,
  CRYSTAL_GLASS_TINT,
  RUNE_ACROSS_MAX,
  RUNE_ALONG_MIN,
  RUNE_ALONG_SPAN,
  TEAM_BLUE,
  TEAM_RED,
  createCrystalSleeveStrip,
  createHpDataStrip,
  updateCrystalSleeveStrip,
  updateHpDataStrip,
  type CrystalSleeveStrip,
  type HpDataStrip,
} from './arenaPropTextures';

const BASE_PETAL_Y_MIN = 0.614;
const BASE_PETAL_Y_SPAN = 1.03 - 0.614;
const OUTPOST_BAR_Y_MIN = 0.441;
const OUTPOST_BAR_Y_SPAN = 1.022 - 0.441;
const RUNE_HUB_Y = 2.597;

const _tmpVert = new THREE.Vector3();

export interface ArenaPropLightTarget extends PropLightTarget {
  hpDataStrip?: HpDataStrip;
  crystalStrip?: CrystalSleeveStrip;
  hasVerticalHpStrip?: boolean;
  hasRunePatternUvs?: boolean;
}

/**
 * Bake vertical world-space (or rest-space) Y UVs onto a mesh safely even under
 * `KHR_mesh_quantization` 14-bit Int16 normalized attributes (using `fromBufferAttribute`).
 */
export function bakeVerticalSpanUvs(
  mesh: THREE.Mesh,
  yMin: number,
  ySpan: number,
  disposableSink: Array<{ dispose(): void }>,
): boolean {
  const posAttr = mesh.geometry?.getAttribute('position');
  if (!posAttr || posAttr.count === 0 || ySpan <= 1e-6) return false;

  mesh.updateWorldMatrix(true, false);
  const clonedGeo = mesh.geometry.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    _tmpVert.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    uvs[i * 2] = 0.5;
    uvs[i * 2 + 1] = THREE.MathUtils.clamp((_tmpVert.y - yMin) / ySpan, 0, 1);
  }
  clonedGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = clonedGeo;
  disposableSink.push(clonedGeo);
  return true;
}

/**
 * Bake planar Energy Rune blade UVs `(u = along, v = across)` matching
 * `SimRender/shaders/props.hlsli:188-235` onto `role 1` (arm) and `role 14` (bullseye) meshes.
 */
export function bakeEnergyRuneBladeUvs(
  mesh: THREE.Mesh,
  slot: number,
  disposableSink: Array<{ dispose(): void }>,
): boolean {
  if (slot < 0 || slot > 4) return false;
  const posAttr = mesh.geometry?.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return false;

  mesh.updateWorldMatrix(true, false);
  const clonedGeo = mesh.geometry.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  const rx = Math.sin(slot * 1.256637);
  const ry = Math.cos(slot * 1.256637);

  for (let i = 0; i < posAttr.count; i++) {
    _tmpVert.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    const dx = (_tmpVert.x - _tmpVert.z) * Math.SQRT1_2;
    const dy = _tmpVert.y - RUNE_HUB_Y;
    const along = dx * rx + dy * ry;
    const across = Math.abs(dx * ry - dy * rx);
    uvs[i * 2] = THREE.MathUtils.clamp((along - RUNE_ALONG_MIN) / RUNE_ALONG_SPAN, 0, 1);
    uvs[i * 2 + 1] = THREE.MathUtils.clamp(across / RUNE_ACROSS_MAX, 0, 1);
  }
  clonedGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = clonedGeo;
  disposableSink.push(clonedGeo);
  return true;
}

/**
 * Bake specialized UVs onto a prop light mesh if its `lightRole` uses world-space vertical spans
 * or Energy Rune planar blade coordinates. Safe to call on every mesh even when materials are shared.
 */
export function bakeInteractivePropMeshUvs(
  mesh: THREE.Mesh,
  lightRole: number,
  slot: number,
  disposableSink: Array<{ dispose(): void }>,
): boolean {
  if (lightRole === 10 || lightRole === 3) {
    return bakeVerticalSpanUvs(mesh, BASE_CORE_Y_MIN, BASE_CORE_Y_SPAN, disposableSink);
  }
  if (lightRole === 2) {
    return bakeVerticalSpanUvs(mesh, BASE_PETAL_Y_MIN, BASE_PETAL_Y_SPAN, disposableSink);
  }
  if (lightRole === 16) {
    return bakeVerticalSpanUvs(mesh, OUTPOST_BAR_Y_MIN, OUTPOST_BAR_Y_SPAN, disposableSink);
  }
  if ((lightRole === 1 || lightRole === 14) && slot >= 0 && slot <= 4) {
    return bakeEnergyRuneBladeUvs(mesh, slot, disposableSink);
  }
  return false;
}

/**
 * Create an optical polycarbonate `MeshPhysicalMaterial` for `Crystal sleeve` (`role 10`).
 * Preserves `instanceof THREE.MeshPhysicalMaterial`, `clearcoat === 1.0`, `ior === 1.49`.
 */
export function createOpticalCrystalSleeveMaterial(
  src: THREE.MeshStandardMaterial,
  team: 0 | 1,
  strip?: CrystalSleeveStrip,
): THREE.MeshPhysicalMaterial {
  const mat = new THREE.MeshPhysicalMaterial({
    name: src.name,
    map: src.map,
    normalMap: src.normalMap,
    normalScale: src.normalScale.clone(),
    transparent: true,
    depthWrite: false,
    opacity: 0.40,
    roughness: 0.07,
    metalness: 0.02,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    ior: 1.49,
    envMapIntensity: 0.68,
    color: CRYSTAL_GLASS_TINT.clone(),
    emissive: (team === 0 ? TEAM_RED : TEAM_BLUE).clone(),
    emissiveIntensity: 1.15,
    emissiveMap: strip ? strip.emissiveTextures[strip.activeSlot] : null,
    alphaMap: strip ? strip.alphaTextures[strip.activeSlot] : null,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  mat.userData = { ...src.userData };
  return mat;
}

/**
 * Calibrate non-emissive (`lightRole === 0`) structural prop materials (satin jet-black anodized
 * aluminum, brushed silver insignia, machined collars) balanced for WebGPU & WebGL2 against `env.hdr`.
 */
export function calibrateStructuralPropMaterial(mat: THREE.MeshStandardMaterial): void {
  const hasMetalMr = Boolean(mat.normalMap && mat.normalScale.x > 0.01);
  const maxChan = Math.max(mat.color.r, mat.color.g, mat.color.b);
  const name = mat.name || '';

  if (hasMetalMr) {
    // `metal-mr.webp` has G ≈ 0.537 -> roughness factor 0.80..0.84 yields effective satin roughness ~0.43
    mat.normalScale.set(0.14, 0.14);
    if (maxChan < 0.05) {
      mat.color.setRGB(
        Math.max(mat.color.r * 1.08, 0.013),
        Math.max(mat.color.g * 1.08, 0.015),
        Math.max(mat.color.b * 1.08, 0.020),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness, 0.80, 0.84);
      mat.metalness = THREE.MathUtils.clamp(mat.metalness, 0.18, 0.24);
      mat.envMapIntensity = 0.36;
    } else if (mat.metalness <= 0.08) {
      mat.roughness = THREE.MathUtils.clamp(Math.max(0.76, mat.roughness), 0.76, 0.86);
      mat.metalness = 0.06;
      mat.envMapIntensity = 0.30;
    } else {
      mat.color.setRGB(
        Math.min(1, mat.color.r * 1.28),
        Math.min(1, mat.color.g * 1.30),
        Math.min(1, mat.color.b * 1.32),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness, 0.72, 0.82);
      mat.metalness = 0.32;
      mat.envMapIntensity = 0.52;
    }
    return;
  }

  if (maxChan < 0.045) {
    const isMachinedFrame = name === 'Revised frame' || mat.metalness >= 0.30;
    const isLighterCharcoal = maxChan >= 0.022;
    if (isMachinedFrame) {
      mat.color.setRGB(
        Math.max(mat.color.r * 1.15, 0.020),
        Math.max(mat.color.g * 1.15, 0.023),
        Math.max(mat.color.b * 1.15, 0.030),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness * 0.52, 0.28, 0.36);
      mat.metalness = 0.30;
      mat.envMapIntensity = 0.44;
    } else if (isLighterCharcoal) {
      mat.color.setRGB(
        Math.max(mat.color.r * 1.06, 0.018),
        Math.max(mat.color.g * 1.06, 0.021),
        Math.max(mat.color.b * 1.06, 0.027),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness * 0.52, 0.32, 0.40);
      mat.metalness = 0.22;
      mat.envMapIntensity = 0.38;
    } else {
      mat.color.setRGB(
        Math.max(mat.color.r * 1.15, 0.011),
        Math.max(mat.color.g * 1.15, 0.013),
        Math.max(mat.color.b * 1.15, 0.017),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness * 0.50, 0.30, 0.38);
      mat.metalness = 0.20;
      mat.envMapIntensity = 0.34;
    }
    return;
  }

  const isNeutralGrey =
    Math.abs(mat.color.r - mat.color.g) < 0.06 && Math.abs(mat.color.g - mat.color.b) < 0.06;
  if (isNeutralGrey) {
    mat.roughness = THREE.MathUtils.clamp(mat.roughness * 0.56, 0.36, 0.48);
    mat.metalness = 0.26;
    mat.envMapIntensity = 0.40;
  } else {
    mat.roughness = THREE.MathUtils.clamp(mat.roughness, 0.54, 0.74);
    mat.metalness = Math.min(mat.metalness, 0.14);
    mat.envMapIntensity = 0.32;
  }
}

/**
 * Prepare an interactive prop `lightRole > 0` mesh & material, baking quantized world-space UVs
 * for vertical HP fill columns (`role 2, 3, 16`), optical crystal glass (`role 10`), and
 * Energy Rune bullseye/chevron patterns (`role 1, 14`).
 */
export function prepareInteractivePropLightTarget(
  mesh: THREE.Mesh,
  cloned: THREE.MeshStandardMaterial,
  lightRole: number,
  team: 0 | 1,
  slot: number,
  joint: number,
  disposableSink: Array<{ dispose(): void }>,
): ArenaPropLightTarget {
  let hpDataStrip: HpDataStrip | undefined;
  let crystalStrip: CrystalSleeveStrip | undefined;
  let hasVerticalHpStrip = false;
  let hasRunePatternUvs = false;

  const baked = bakeInteractivePropMeshUvs(mesh, lightRole, slot, disposableSink);

  if (lightRole === 10) {
    if (baked) {
      crystalStrip = createCrystalSleeveStrip(disposableSink);
      const maps = updateCrystalSleeveStrip(crystalStrip, 1.0, 0.0);
      if (maps) {
        cloned.emissiveMap = maps.emissiveTexture;
        cloned.alphaMap = maps.alphaTexture;
      }
    }
    cloned.transparent = true;
    cloned.depthWrite = false;
    cloned.opacity = 0.40;
    cloned.roughness = 0.07;
    cloned.metalness = 0.02;
    cloned.envMapIntensity = 0.68;
    cloned.color.copy(CRYSTAL_GLASS_TINT);
    cloned.emissive.copy(team === 0 ? TEAM_RED : TEAM_BLUE);
    cloned.emissiveIntensity = 1.15;
    cloned.side = THREE.FrontSide;
    cloned.polygonOffset = true;
    cloned.polygonOffsetFactor = 1;
    cloned.polygonOffsetUnits = 1;
    if (cloned instanceof THREE.MeshPhysicalMaterial) {
      cloned.clearcoat = 1.0;
      cloned.clearcoatRoughness = 0.05;
      cloned.ior = 1.49;
    }
    cloned.needsUpdate = true;
  } else if (lightRole === 3) {
    if (baked) {
      hpDataStrip = createHpDataStrip(disposableSink);
      const tex = updateHpDataStrip(hpDataStrip, 1.0, true, team);
      if (tex) {
        cloned.emissiveMap = tex;
        hasVerticalHpStrip = true;
      }
    }
    cloned.roughness = 0.26;
    cloned.metalness = 0.0;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  } else if (lightRole === 2 || lightRole === 16) {
    if (baked) {
      hpDataStrip = createHpDataStrip(disposableSink);
      const tex = updateHpDataStrip(hpDataStrip, 1.0, false, team);
      if (tex) {
        cloned.emissiveMap = tex;
        hasVerticalHpStrip = true;
      }
    }
    cloned.roughness = 0.30;
    cloned.metalness = 0.0;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  } else if (lightRole === 1 || lightRole === 14) {
    // Contract-tested envMapIntensity = 0.55 for smoked acrylic rune diffusers
    hasRunePatternUvs = baked;
    cloned.roughness = 0.40;
    cloned.metalness = 0.02;
    cloned.envMapIntensity = 0.55;
    cloned.needsUpdate = true;
  } else if (lightRole === 7) {
    cloned.color.copy(CORE_UNLIT_FROSTED);
    cloned.roughness = 0.36;
    cloned.metalness = 0.02;
    cloned.envMapIntensity = 0.35;
    cloned.needsUpdate = true;
  } else if (lightRole === 11 || lightRole === 13) {
    cloned.emissiveIntensity = lightRole === 13 ? 3.2 : 4.2;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  } else {
    cloned.roughness = 0.30;
    cloned.metalness = 0.0;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  }

  return {
    material: cloned,
    lightRole,
    team,
    slot,
    joint,
    baseColor: cloned.color.clone(),
    baseEmissive: cloned.emissive.clone(),
    baseEmissiveIntensity: cloned.emissiveIntensity || 1.0,
    hpDataStrip,
    crystalStrip,
    hasVerticalHpStrip,
    hasRunePatternUvs,
  };
}
