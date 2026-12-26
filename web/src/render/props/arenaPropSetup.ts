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
const DYNAMIC_EMISSIVE_MAP_CACHE_TAG = 'prop-emissive-map';

const _tmpVert = new THREE.Vector3();

/**
 * Promote recessed vertical HP bar backplanes authored under `lightRole === 4` (within the
 * Outpost vertical HP bar height span `[0.441, 1.022]`) to `lightRole === 16` so they track
 * vertical HP height cleanly in lockstep with the outer diffuser without bleeding through at
 * partial HP, while leaving upper static/rotating Outpost armor plates (`Y > 1.05` / rotor)
 * untouched as constant-ON `role 4`.
 */
export function resolveEffectivePropLightRole(mesh: THREE.Mesh, lightRole: number): number {
  if (lightRole !== 4) return lightRole;
  const posAttr = mesh.geometry?.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return lightRole;

  mesh.updateWorldMatrix(true, false);
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    _tmpVert.fromBufferAttribute(posAttr, i).applyMatrix4(mesh.matrixWorld);
    if (_tmpVert.y < minY) minY = _tmpVert.y;
    if (_tmpVert.y > maxY) maxY = _tmpVert.y;
  }

  const barTop = OUTPOST_BAR_Y_MIN + OUTPOST_BAR_Y_SPAN;
  if (
    minY <= OUTPOST_BAR_Y_MIN + 0.05 &&
    maxY >= barTop - 0.05 &&
    maxY <= barTop + 0.05
  ) {
    return 16;
  }
  return lightRole;
}

function tagDynamicEmissiveCacheKey(mat: THREE.MeshStandardMaterial, instanceKey = ''): void {
  const prevCacheKey = mat.customProgramCacheKey.bind(mat);
  mat.customProgramCacheKey = () => {
    const base = prevCacheKey();
    // Include both per-prop instanceKey and active emissiveMap.id so three@0.175.0 WebGPU
    // RenderObjects (whose material cache key hashes only texture.mapping) never share a stale
    // bind group across Red/Blue props or across ping-pong DataTexture swaps.
    const emapId = mat.emissiveMap ? mat.emissiveMap.id : 0;
    const tag = instanceKey
      ? `${DYNAMIC_EMISSIVE_MAP_CACHE_TAG}:${instanceKey}:${emapId}`
      : `${DYNAMIC_EMISSIVE_MAP_CACHE_TAG}:${emapId}`;
    if (!base) return tag;
    if (base.includes(tag)) return base;
    return `${tag}|${base}`;
  };
}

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
 * `backend/render/shaders/props.hlsli:188-235` onto `role 1` (arm) and `role 14` (bullseye) meshes.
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
    map: null,
    normalMap: src.normalScale.x > 0.01 ? src.normalMap : null,
    normalScale: src.normalScale.clone(),
    transparent: true,
    depthWrite: false,
    opacity: 0.30,
    roughness: 0.05,
    metalness: 0.02,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    ior: 1.49,
    envMapIntensity: 0.68,
    color: CRYSTAL_GLASS_TINT.clone(),
    emissive: (team === 0 ? TEAM_RED : TEAM_BLUE).clone(),
    emissiveIntensity: 0.72,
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
 * Calibrate non-emissive (`lightRole === 0`) structural prop materials across all 5 arena props
 * (satin powder-coated steel, anodized aluminum 6-DOF arms/frames, brushed metal hardware,
 * and matte architectural team trim) balanced for WebGPU & WebGL2 under studio HDRI lighting.
 */
export function calibrateStructuralPropMaterial(mat: THREE.MeshStandardMaterial): void {
  const hasMetalMr = Boolean(mat.normalMap && mat.normalScale.x > 0.01);
  const maxChan = Math.max(mat.color.r, mat.color.g, mat.color.b);
  const minChan = Math.min(mat.color.r, mat.color.g, mat.color.b);
  const name = mat.name || '';

  if (hasMetalMr) {
    // `metal-mr` has G ≈ 0.539 and `metal-color` has mean ≈ 0.798.
    // Note: explicit `mat.envMap` uses `mat.envMapIntensity` directly against `env.hdr` (mean 3.10, peak 40.3),
    // so obsidian dark steel stays in 0.36..0.48 to preserve deep blacks with crisp studio bevel sheen.
    if (maxChan < 0.05) {
      const isBrushedHardware = name === 'Door bracket' || mat.metalness >= 0.20;
      if (isBrushedHardware) {
        // Dark brushed gunmetal steel (`Door bracket`): distinct metallic glint against matte door sheet
        mat.color.setRGB(
          Math.max(mat.color.r * 1.25, 0.018),
          Math.max(mat.color.g * 1.25, 0.022),
          Math.max(mat.color.b * 1.25, 0.029),
        );
        mat.roughness = THREE.MathUtils.clamp(Math.max(0.80, mat.roughness), 0.80, 0.85);
        mat.metalness = 0.42;
        mat.normalScale.set(0.12, 0.12);
        mat.envMapIntensity = 0.46;
      } else {
        // Matte-satin powder-coated dark steel skirt (`Base frame`): eff roughness ≈ 0.51
        mat.color.setRGB(
          Math.max(mat.color.r * 0.84, 0.013),
          Math.max(mat.color.g * 0.84, 0.016),
          Math.max(mat.color.b * 0.84, 0.021),
        );
        mat.roughness = THREE.MathUtils.clamp(Math.max(0.94, mat.roughness), 0.92, 0.98);
        mat.metalness = 0.16;
        mat.normalScale.set(0.11, 0.11);
        mat.envMapIntensity = 0.30;
      }
    } else if (mat.metalness <= 0.08) {
      // Matte-satin architectural team trim (`Station paint`): avoid ACES neon saturation blowout
      if (mat.color.r > mat.color.b * 2.0 && mat.color.r > 0.5) {
        mat.color.setRGB(0.44, 0.016, 0.014);
      } else if (mat.color.b > mat.color.r * 2.0 && mat.color.b > 0.5) {
        mat.color.setRGB(0.016, 0.085, 0.48);
      }
      mat.roughness = THREE.MathUtils.clamp(Math.max(0.96, mat.roughness), 0.94, 1.0);
      mat.metalness = 0.04;
      mat.normalScale.set(0.08, 0.08);
      mat.envMapIntensity = 0.20;
    } else {
      // Brushed silver aluminum emblem (`Base insignia`): crisp bright satin metal
      mat.color.setRGB(
        Math.min(1, mat.color.r * 1.28),
        Math.min(1, mat.color.g * 1.30),
        Math.min(1, mat.color.b * 1.32),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness, 0.76, 0.82);
      mat.metalness = 0.42;
      mat.normalScale.set(0.09, 0.09);
      mat.envMapIntensity = 0.52;
    }
    return;
  }

  // Clear dummy 1x1 flat normal map (normalScale === 0) to prevent quantized-UV tangent speckles
  if (mat.normalMap) {
    mat.normalMap = null;
  }

  if (maxChan < 0.045) {
    const isMachinedFrame = name === 'Revised frame' || mat.metalness >= 0.30;
    const isTechCoreArm = name === 'Tech core housing';
    const isBaseSupportCharcoal = name === 'Base support charcoal';
    const isSecondaryCharcoal = maxChan >= 0.022;
    if (isMachinedFrame) {
      // Anodized gunmetal machined framing & petal hinges (`Revised frame`)
      mat.color.setRGB(
        Math.max(mat.color.r * 0.95, 0.019),
        Math.max(mat.color.g * 0.95, 0.023),
        Math.max(mat.color.b * 0.95, 0.031),
      );
      mat.roughness = 0.42;
      mat.metalness = 0.48;
      mat.envMapIntensity = 0.48;
    } else if (isTechCoreArm) {
      // Deep satin black anodized CNC 6-DOF robot arms & rotary actuator drums (`Tech core housing`)
      mat.color.setRGB(
        Math.max(mat.color.r * 1.18, 0.011),
        Math.max(mat.color.g * 1.18, 0.013),
        Math.max(mat.color.b * 1.18, 0.018),
      );
      mat.roughness = 0.44;
      mat.metalness = 0.34;
      mat.envMapIntensity = 0.44;
    } else if (isBaseSupportCharcoal) {
      // Matte dark charcoal inner Base column collar & lower armor mount (`Base support charcoal`):
      // keeps lower Base chassis crisp dark matte black without specular light wash from the inner core.
      mat.color.setRGB(
        Math.max(mat.color.r * 0.95, 0.008),
        Math.max(mat.color.g * 0.95, 0.010),
        Math.max(mat.color.b * 0.95, 0.014),
      );
      mat.roughness = 0.72;
      mat.metalness = 0.10;
      mat.envMapIntensity = 0.24;
    } else if (isSecondaryCharcoal) {
      // Secondary dark anodized charcoal panels & structural trim
      mat.color.setRGB(
        Math.max(mat.color.r * 0.84, 0.017),
        Math.max(mat.color.g * 0.84, 0.020),
        Math.max(mat.color.b * 0.84, 0.026),
      );
      mat.roughness = 0.48;
      mat.metalness = 0.22;
      mat.envMapIntensity = 0.40;
    } else {
      // Primary obsidian-black powder-coated structural steel (`Official prop finish`, `Base support charcoal`):
      // Authentic satin roughness (0.50..0.57) + restrained IBL (0.36) keeps deep obsidian blacks while
      // wrapping clean studio highlights across Base petals, Outpost hex facets, Energy gantry, and Dart door.
      mat.color.setRGB(
        Math.max(mat.color.r * 1.0, 0.009),
        Math.max(mat.color.g * 1.0, 0.011),
        Math.max(mat.color.b * 1.0, 0.016),
      );
      mat.roughness = THREE.MathUtils.clamp(mat.roughness * 0.70, 0.48, 0.58);
      mat.metalness = 0.18;
      mat.envMapIntensity = 0.36;
    }
    return;
  }

  // Neutral / low-chroma metallic hardware (Dart door backplate & sliding rails, Energy collars, Outpost alloy)
  const chromaSpread = maxChan - minChan;
  const isMetallicHardware = chromaSpread < 0.19 && maxChan >= 0.25;
  if (isMetallicHardware) {
    mat.roughness = 0.48;
    mat.metalness = 0.46;
    mat.envMapIntensity = 0.46;
  } else {
    mat.roughness = THREE.MathUtils.clamp(mat.roughness, 0.58, 0.76);
    mat.metalness = Math.min(mat.metalness, 0.10);
    mat.envMapIntensity = 0.28;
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

  // Clear dummy 1x1 flat normal map (normalScale === 0) on LED/diffuser meshes to eliminate quantized-UV speckles
  if (cloned.normalMap && cloned.normalScale.x <= 0.01) {
    cloned.normalMap = null;
  }
  // Clear shared 1x1 white GLB dummy textures on interactive LED/diffuser meshes.
  // In three@0.175.0 WebGPU, TextureNode.getUniformHash() deduplicates slots sharing the same
  // texture UUID (e.g. static LEDs where emissiveMap === map === glbTex0), while RenderObject's
  // material cache key hashes only texture.mapping — poisoning Nodes.nodeBuilderCache so dynamic
  // emissiveMap DataTextures (role 2/3/16/1/14) would otherwise sample the 1x1 white map instead.
  cloned.map = null;
  cloned.roughnessMap = null;
  cloned.metalnessMap = null;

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
    cloned.opacity = 0.30;
    cloned.roughness = 0.05;
    cloned.metalness = 0.02;
    cloned.envMapIntensity = 0.68;
    cloned.color.copy(CRYSTAL_GLASS_TINT);
    cloned.emissive.copy(team === 0 ? TEAM_RED : TEAM_BLUE);
    cloned.emissiveIntensity = 0.72;
    cloned.side = THREE.FrontSide;
    cloned.polygonOffset = true;
    cloned.polygonOffsetFactor = 1;
    cloned.polygonOffsetUnits = 1;
    if (cloned instanceof THREE.MeshPhysicalMaterial) {
      cloned.clearcoat = 1.0;
      cloned.clearcoatRoughness = 0.04;
      cloned.ior = 1.49;
    }
    cloned.needsUpdate = true;
  } else if (lightRole === 3) {
    cloned.emissiveMap = null;
    if (baked) {
      hpDataStrip = createHpDataStrip(disposableSink);
      const tex = updateHpDataStrip(hpDataStrip, 1.0, true, team);
      if (tex) {
        cloned.emissiveMap = tex;
        hasVerticalHpStrip = true;
      }
    }
    tagDynamicEmissiveCacheKey(cloned, `t${team}:r${lightRole}:s${slot}`);
    cloned.roughness = 0.24;
    cloned.metalness = 0.0;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  } else if (lightRole === 2 || lightRole === 16) {
    cloned.emissiveMap = null;
    if (baked) {
      hpDataStrip = createHpDataStrip(disposableSink);
      const tex = updateHpDataStrip(hpDataStrip, 1.0, false, team);
      if (tex) {
        cloned.emissiveMap = tex;
        hasVerticalHpStrip = true;
      }
    }
    tagDynamicEmissiveCacheKey(cloned, `t${team}:r${lightRole}:s${slot}`);
    cloned.roughness = 0.28;
    cloned.metalness = 0.0;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  } else if (lightRole === 1 || lightRole === 14) {
    // Sleek dark smoked acrylic diffusers (r=0.22..0.24 avoids broad overhead sky grey-wash on vertical discs);
    // role 1 keeps contract-tested envMapIntensity = 0.55.
    hasRunePatternUvs = baked;
    cloned.emissiveMap = null;
    tagDynamicEmissiveCacheKey(cloned, `t${team}:r${lightRole}:s${slot}`);
    cloned.roughness = lightRole === 14 ? 0.24 : 0.22;
    cloned.metalness = 0.02;
    cloned.envMapIntensity = lightRole === 14 ? 0.28 : 0.55;
    cloned.needsUpdate = true;
  } else if (lightRole === 7) {
    // Milky frosted polycarbonate 36-slot outer ring: broad matte diffuse scatter even when unlit
    cloned.emissiveMap = null;
    cloned.color.copy(CORE_UNLIT_FROSTED);
    cloned.roughness = 0.62;
    cloned.metalness = 0.0;
    cloned.envMapIntensity = 0.34;
    cloned.needsUpdate = true;
  } else if (lightRole === 11 || lightRole === 13) {
    cloned.emissiveMap = null;
    cloned.emissiveIntensity = lightRole === 13 ? 3.8 : 6.8;
    cloned.roughness = 0.32;
    cloned.envMapIntensity = 0.45;
    cloned.needsUpdate = true;
  } else {
    cloned.emissiveMap = null;
    cloned.roughness = 0.28;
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
