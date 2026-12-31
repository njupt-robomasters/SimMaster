import * as THREE from 'three';

export const BASE_CORE_Y_MIN = 0.7096;
export const BASE_CORE_Y_SPAN = 0.299;

export interface PropHpColumnStrip {
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  lastBucket: number;
}

export interface PropLightTarget {
  material: THREE.MeshStandardMaterial;
  lightRole: number;
  team: 0 | 1;
  slot: number;
  joint: number;
  baseColor: THREE.Color;
  baseEmissive: THREE.Color;
  baseEmissiveIntensity: number;
  hpColumnStrip?: PropHpColumnStrip;
}

// The canvas-based prop materials use their own calibration. The arena's
// texture-driven displays have separate gain and diffuser values.
export const PROP_RED = new THREE.Color(1.0, 0.005, 0.002);
export const PROP_BLUE = new THREE.Color(0.006, 0.055, 1.0);
export const PROP_DIFFUSER_DARK = new THREE.Color(0.024, 0.028, 0.036);
export const PROP_CORE_UNLIT = new THREE.Color(0.115, 0.120, 0.128);
export const PROP_CRYSTAL_GLASS = new THREE.Color(0.065, 0.095, 0.13);

function createPropHpColumnStrip(): PropHpColumnStrip | undefined {
  if (typeof document === 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 64;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  texture.flipY = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  return { canvas, texture, lastBucket: -1 };
}

export function redrawPropHpColumnStrip(strip: PropHpColumnStrip, fraction: number): void {
  const clamped = THREE.MathUtils.clamp(fraction, 0, 1);
  const bucket = Math.round(clamped * 64);
  if (bucket === strip.lastBucket) return;
  strip.lastBucket = bucket;

  const ctx = strip.canvas.getContext('2d');
  if (!ctx) return;
  const w = strip.canvas.width;
  const h = strip.canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Match props.hlsli:246-254 vertical fill + exponential bleed above fill waterline.
  // UV v = 0 at bottom (y = 0.7096), v = 1 at top (y = 1.0086); flipY = false so yPix = v * h.
  for (let y = 0; y < h; y++) {
    const heightNorm = (y + 0.5) / h;
    let level = 0;
    if (clamped > 0) {
      // smoothstep(fraction - 0.018, fraction + 0.012, height)
      const t = THREE.MathUtils.clamp((heightNorm - (clamped - 0.018)) / 0.03, 0, 1);
      const smooth = t * t * (3 - 2 * t);
      const lit = 1 - smooth;
      const bleed = Math.pow(2, -28 * Math.max(0, heightNorm - clamped)) * 0.24;
      level = THREE.MathUtils.clamp(lit + bleed, 0, 1);
    }
    const byte = Math.round(level * 255);
    ctx.fillStyle = `rgb(${byte},${byte},${byte})`;
    ctx.fillRect(0, y, w, 1);
  }
  strip.texture.needsUpdate = true;
}

/**
 * Synthesize vertical Y-span UVs on `Base light core` (`lightRole === 3`) meshes
 * matching `backend/render/shaders/props.hlsli:245` (`span = (0.7096, 1.0086)`).
 */
export function ensureBaseCoreVerticalUvs(mesh: THREE.Mesh): PropHpColumnStrip | undefined {
  const posAttr = mesh.geometry?.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return undefined;

  const clonedGeo = mesh.geometry.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    const y = posAttr.getY(i);
    const v = THREE.MathUtils.clamp((y - BASE_CORE_Y_MIN) / BASE_CORE_Y_SPAN, 0, 1);
    uvs[i * 2] = 0.5;
    uvs[i * 2 + 1] = v;
  }
  clonedGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = clonedGeo;

  const strip = createPropHpColumnStrip();
  if (strip) {
    redrawPropHpColumnStrip(strip, 1.0);
  }
  return strip;
}

/**
 * Upgrade the Base crystal sleeve (`lightRole === 10`) to `MeshPhysicalMaterial`
 * with clearcoat & polycarbonate IOR (1.49) for studio Fresnel edge sheen without bloom blowout.
 */
export function createCrystalSleevePhysicalMaterial(
  src: THREE.MeshStandardMaterial,
  team: 0 | 1,
): THREE.MeshPhysicalMaterial {
  const mat = new THREE.MeshPhysicalMaterial({
    name: src.name,
    map: src.map,
    normalMap: src.normalMap,
    normalScale: src.normalScale.clone(),
    transparent: true,
    depthWrite: false,
    opacity: 0.38,
    roughness: 0.12,
    metalness: 0.04,
    clearcoat: 1.0,
    clearcoatRoughness: 0.08,
    ior: 1.49,
    envMapIntensity: 1.15,
    color: PROP_CRYSTAL_GLASS.clone(),
    emissive: (team === 0 ? PROP_RED : PROP_BLUE).clone(),
    emissiveIntensity: 1.6,
    side: THREE.FrontSide,
  });
  mat.userData = { ...src.userData };
  return mat;
}

/**
 * Configure baseline material properties for interactive prop light roles
 * (e.g. translucent Fresnel crystal sleeve `lightRole === 10`, unlit dark diffusers).
 */
export function configurePropRoleMaterial(
  material: THREE.MeshStandardMaterial,
  lightRole: number,
  team: 0 | 1,
  hpColumnStrip?: PropHpColumnStrip,
): void {
  if (lightRole === 10) {
    // Crystal sleeve: translucent optical polycarbonate cylinder (backend/render/shaders/forward.hlsl:4-42)
    material.transparent = true;
    material.depthWrite = false;
    material.opacity = 0.38;
    material.roughness = 0.12;
    material.metalness = 0.04;
    material.envMapIntensity = 1.15;
    material.color.copy(PROP_CRYSTAL_GLASS);
    material.emissive.copy(team === 0 ? PROP_RED : PROP_BLUE);
    material.emissiveIntensity = 1.6;
    material.side = THREE.FrontSide;
    if (material instanceof THREE.MeshPhysicalMaterial) {
      material.clearcoat = 1.0;
      material.clearcoatRoughness = 0.08;
      material.ior = 1.49;
    }
    material.needsUpdate = true;
    return;
  }

  if (lightRole === 3 && hpColumnStrip) {
    material.emissiveMap = hpColumnStrip.texture;
    material.needsUpdate = true;
  }

  if (lightRole === 1 || lightRole === 14) {
    // Energy Rune smoked acrylic diffusers: readable studio specular even when unlit
    material.roughness = 0.36;
    material.metalness = 0.04;
    material.envMapIntensity = 0.55;
    material.needsUpdate = true;
  } else if (lightRole === 7) {
    material.color.copy(PROP_CORE_UNLIT);
    material.roughness = 0.36;
    material.metalness = 0.04;
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  } else if (lightRole === 8 || lightRole === 9) {
    material.roughness = 0.36;
    material.metalness = 0.0;
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  } else if (lightRole > 0 && lightRole !== 11 && lightRole !== 13) {
    material.roughness = 0.32;
    material.metalness = 0.0;
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  } else if (lightRole === 11 || lightRole === 13) {
    material.envMapIntensity = 0.45;
    material.needsUpdate = true;
  }
}
