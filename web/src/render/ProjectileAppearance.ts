import * as THREE from 'three';

// UV-charged 17 mm phosphor is a saturated mint cyan. Keep the core
// above the peak-channel threshold and the floor pellets below it.
export const PHOSPHOR_CHROMA_RGB = [0.08, 1.0, 0.68] as const;
export const FLYING_EMISSIVE_PEAK_17MM = 4.0;
// Main-view radiance before the shutter and coverage masks. A fast crossing
// still clears the LIVE peak threshold at the center of the streak.
export const PHOSPHOR_TRAIL_PEAK = 6.8;
export const PHOSPHOR_MIN_DWELL = 0.64;
export const PHOSPHOR_HALO_RADIUS = 1.6;
export const SENSOR_TRAIL_PEAK = 1.2;
export const RESTING_EMISSIVE_PEAK = 0.72;

// RMUL white dimpled TPE has no internal emitter.
// Crisp matte-satin off-white body + restrained cool-silver kinetic wake strictly below bloom threshold
// (< 1.3875 soft-knee / 1.85 default / 2.55 LIVE) so heavy shots never glow neon green or blow out white.
export const HEAVY_42MM_ROUGHNESS = 0.46;
export const HEAVY_42MM_RESTING_ROUGHNESS = 0.48;
export const HEAVY_42MM_METALNESS = 0.02;
export const HEAVY_42MM_TRAIL_CHROMA_RGB = [0.86, 0.91, 0.97] as const;
export const WHITE_TRAIL_PEAK = 0.67;
export const STREAK_OPACITY = 0.78;
export const HEAVY_42MM_STREAK_RADIUS_SCALE = 0.88;

// RMUC translucent TPE, calibrated to the native 42 mm phosphor in linear HDR.
export const LUMINOUS_42MM_CHROMA_RGB = [0.19, 0.97, 0.52] as const;
export const LUMINOUS_42MM_EMISSIVE_PEAK = 4.8;
export const LUMINOUS_42MM_OPACITY = 0.68;
export const LUMINOUS_42MM_LANDING_PEAK = LUMINOUS_42MM_EMISSIVE_PEAK * LUMINOUS_42MM_OPACITY;

export const HIDDEN_INSTANCE_MATRIX = new THREE.Matrix4().compose(
  new THREE.Vector3(0, -1e6, 0),
  new THREE.Quaternion(),
  new THREE.Vector3(0, 0, 0),
);

/** Projected in the head plane, with the front edge at the sphere's equator. */
export function buildCapsuleStreakGeometry(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(2, 1).translate(0, -0.5, 0);
}

/** The center and halo share one depth-tested draw on WebGL2 and WebGPU. */
function createStreakGradientTexture(cap: number): THREE.DataTexture {
  const width = 65, height = 64;
  const data = new Uint8Array(width * height * 4);
  for (let iy = 0; iy < height; iy++) {
    const v = iy / (height - 1);
    const tail = THREE.MathUtils.smoothstep(v, 0, cap);
    const opacity = tail * (0.90 + 0.10 * Math.max(0, (v - cap) / (1 - cap)));
    // Tuck the outer fringe under the spherical head instead of ending
    // abruptly at the edge of its equatorial plane.
    const head = THREE.MathUtils.smoothstep(v, 1 - cap * 0.5, 1);
    for (let ix = 0; ix < width; ix++) {
      const across = (2 * ix / (width - 1) - 1) * PHOSPHOR_HALO_RADIUS;
      const r = Math.hypot(across * (1 + 0.80 * head), 1 - tail);
      const core = 1 - THREE.MathUtils.smoothstep(r, 0.35, 1);
      const halo = 1 - THREE.MathUtils.smoothstep(r, 0.55, PHOSPHOR_HALO_RADIUS);
      const o = (iy * width + ix) * 4;
      data[o] = Math.round(255 * (0.65 + 0.35 * core));
      data[o + 1] = 255;
      data[o + 2] = Math.round(255 * (0.94 + 0.06 * core));
      data[o + 3] = Math.round(255 * opacity * (0.86 * core + 0.14 * halo));
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural equirectangular golf-ball dimple albedo + tangent-space normal maps (`DataTexture`,
 * zero DOM dependency -> identical on WebGPU, WebGL2, and headless Node/Vitest).
 * Uses a 260-point Fibonacci sphere (`~4.5 mm` dimples on a `42.5 mm` sphere) with subtle
 * cavity occlusion over crisp matte-satin white TPE (`#F4F6F9`).
 */
export function createGolfBallTextures(): {
  albedoMap: THREE.DataTexture;
  normalMap: THREE.DataTexture;
} {
  const width = 128;
  const height = 64;
  const dimpleCount = 260;
  const dimpleRadiusRad = 0.108;
  const cosDimpleRadius = Math.cos(dimpleRadiusRad);
  const ySearchPad = Math.sin(dimpleRadiusRad) + 0.025;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  const cx = new Float32Array(dimpleCount);
  const cy = new Float32Array(dimpleCount);
  const cz = new Float32Array(dimpleCount);
  for (let k = 0; k < dimpleCount; k++) {
    const y = 1 - (2 * k + 1) / dimpleCount;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = k * goldenAngle;
    cx[k] = Math.cos(th) * r;
    cy[k] = y;
    cz[k] = Math.sin(th) * r;
  }

  const albedoData = new Uint8Array(width * height * 4);
  const normalData = new Uint8Array(width * height * 4);

  for (let iy = 0; iy < height; iy++) {
    const v = (iy + 0.5) / height;
    const theta = (1 - v) * Math.PI;
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    // cy[k] is strictly decreasing with k -> narrow candidate latitude band for fast generation
    const kMin = Math.max(0, Math.floor(((1 - (cosTheta + ySearchPad)) * dimpleCount - 1) * 0.5));
    const kMax = Math.min(dimpleCount - 1, Math.ceil(((1 - (cosTheta - ySearchPad)) * dimpleCount - 1) * 0.5));

    for (let ix = 0; ix < width; ix++) {
      const u = (ix + 0.5) / width;
      const phi = u * Math.PI * 2;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);

      // Exact Three.js SphereGeometry outward normal & right-handed tangent basis (tu, tv)
      const px = -cosPhi * sinTheta;
      const py = cosTheta;
      const pz = sinPhi * sinTheta;
      const tux = sinPhi;
      const tuz = cosPhi;
      const tvx = cosPhi * cosTheta;
      const tvy = sinTheta;
      const tvz = -sinPhi * cosTheta;

      let bestDot = cosDimpleRadius;
      let bestK = -1;
      for (let k = kMin; k <= kMax; k++) {
        const d = px * cx[k] + py * cy[k] + pz * cz[k];
        if (d > bestDot) {
          bestDot = d;
          bestK = k;
        }
      }

      let nx = 0;
      let ny = 0;
      let nz = 1;
      let cavity = 0;

      if (bestK >= 0) {
        const clampedDot = Math.min(1, bestDot);
        const alpha = Math.acos(clampedDot);
        const t = alpha / dimpleRadiusRad;
        if (t < 1) {
          const rim = THREE.MathUtils.smoothstep(t, 0.72, 1.0);
          const slope = 0.64 * t * (1 - rim);
          // Tangent projection of vector from surface point toward dimple center
          const dtx = cx[bestK] - clampedDot * px;
          const dty = cy[bestK] - clampedDot * py;
          const dtz = cz[bestK] - clampedDot * pz;
          const dtLen = Math.hypot(dtx, dty, dtz);
          if (dtLen > 1e-6) {
            const invLen = slope / dtLen;
            nx = (dtx * tux + dtz * tuz) * invLen;
            ny = (dtx * tvx + dty * tvy + dtz * tvz) * invLen;
            nz = Math.sqrt(Math.max(0.04, 1 - nx * nx - ny * ny));
          }
          cavity = (1 - t * t) * (1 - THREE.MathUtils.smoothstep(t, 0.8, 1.0));
        }
      }

      const o = (iy * width + ix) * 4;
      // Crisp white TPE (#F4F6F9) with gentle concave dimple cavity shading (#DCE1E9)
      albedoData[o] = Math.round(THREE.MathUtils.lerp(244, 220, cavity));
      albedoData[o + 1] = Math.round(THREE.MathUtils.lerp(246, 225, cavity));
      albedoData[o + 2] = Math.round(THREE.MathUtils.lerp(249, 233, cavity));
      albedoData[o + 3] = 255;

      normalData[o] = Math.round((nx * 0.5 + 0.5) * 255);
      normalData[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalData[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalData[o + 3] = 255;
    }
  }

  const albedoMap = new THREE.DataTexture(albedoData, width, height, THREE.RGBAFormat);
  albedoMap.colorSpace = THREE.SRGBColorSpace;
  albedoMap.magFilter = THREE.LinearFilter;
  albedoMap.minFilter = THREE.LinearFilter;
  albedoMap.wrapS = THREE.RepeatWrapping;
  albedoMap.wrapT = THREE.ClampToEdgeWrapping;
  albedoMap.generateMipmaps = false;
  albedoMap.needsUpdate = true;

  const normalMap = new THREE.DataTexture(normalData, width, height, THREE.RGBAFormat);
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.magFilter = THREE.LinearFilter;
  normalMap.minFilter = THREE.LinearFilter;
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.ClampToEdgeWrapping;
  normalMap.generateMipmaps = false;
  normalMap.needsUpdate = true;

  return { albedoMap, normalMap };
}

export type ProjectileMesh = THREE.InstancedMesh<THREE.InstancedBufferGeometry>;

export function setProjectileDrawCount(mesh: ProjectileMesh, count: number): void {
  mesh.geometry.instanceCount = count;
  mesh.visible = count > 0;
}

export function makeInstancedMesh(
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  maxCount: number,
  name: string,
  withColor: boolean,
  renderOrder: number,
): ProjectileMesh {
  // r175 WebGPU derives the shader's matrix array length from mesh.count at compilation,
  // but takes the draw count from InstancedBufferGeometry. Reuse the same vertex data.
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setIndex(geo.index);
  for (const [key, attribute] of Object.entries(geo.attributes)) geometry.setAttribute(key, attribute);
  const mesh = new THREE.InstancedMesh(geometry, mat, maxCount);
  mesh.name = name;
  setProjectileDrawCount(mesh, 0);
  // Legacy WebGLRenderer prioritizes mesh.count even with instanced geometry.
  mesh.onBeforeRender = (renderer) => {
    if (renderer instanceof THREE.WebGLRenderer) mesh.count = geometry.instanceCount;
  };
  mesh.onAfterRender = () => { mesh.count = maxCount; };
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = renderOrder;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < maxCount; i++) {
    mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (withColor) {
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxCount * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor.needsUpdate = true;
  }
  return mesh;
}

export function createProjectileMaterials() {
  const streakTex = createStreakGradientTexture(0.09);
  const heavyStreakTex = createStreakGradientTexture(0.20);
  const { albedoMap, normalMap } = createGolfBallTextures();
  const flyingMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const restingMat = new THREE.MeshStandardMaterial({
    color: 0xc5cf7c, emissive: new THREE.Color(...PHOSPHOR_CHROMA_RGB),
    emissiveIntensity: RESTING_EMISSIVE_PEAK, roughness: 0.42,
  });
  // Linear black-to-white alpha ramp sampled with each instance's exposure on UV1.
  const dwell = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1);
  dwell.channel = 1;
  dwell.minFilter = dwell.magFilter = THREE.LinearFilter;
  dwell.needsUpdate = true;
  const streakMat = new THREE.MeshBasicMaterial({
    map: streakTex, alphaMap: dwell, transparent: true, opacity: STREAK_OPACITY, depthWrite: false,
  });
  const heavyStreakMat = streakMat.clone();
  heavyStreakMat.map = heavyStreakTex;

  // The opaque heavy floor pool starts at the radiance of a translucent
  // flying round, then each slot independently settles to unit gain.
  const landingGain = LUMINOUS_42MM_LANDING_PEAK / RESTING_EMISSIVE_PEAK;
  const afterglow = new THREE.DataTexture(new Uint16Array(
    [1, 1, 1, 1, landingGain, landingGain, landingGain, 1].map(THREE.DataUtils.toHalfFloat),
  ), 2, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  afterglow.channel = 1;
  afterglow.minFilter = afterglow.magFilter = THREE.LinearFilter;
  afterglow.needsUpdate = true;

  function heavyMaterial(luminous: boolean, resting: boolean) {
    // Floor pellets keep the opaque depth-writing pass even when the phosphor is still charged.
    const translucent = luminous && !resting;
    return new THREE.MeshStandardMaterial({
      color: luminous ? 0xb2f3d1 : 0xffffff,
      map: albedoMap, normalMap, normalScale: new THREE.Vector2(0.75, 0.75),
      emissive: luminous ? new THREE.Color(...LUMINOUS_42MM_CHROMA_RGB) : 0x000000,
      emissiveMap: luminous ? (resting ? afterglow : albedoMap) : null,
      emissiveIntensity: luminous ? (resting ? RESTING_EMISSIVE_PEAK : LUMINOUS_42MM_EMISSIVE_PEAK) : 0,
      transparent: translucent,
      opacity: translucent ? LUMINOUS_42MM_OPACITY : 1,
      depthWrite: true,
      roughness: resting ? HEAVY_42MM_RESTING_ROUGHNESS : HEAVY_42MM_ROUGHNESS,
      metalness: HEAVY_42MM_METALNESS,
    });
  }

  return {
    flyingMat, restingMat, streakMat, heavyStreakMat,
    heavyFlyingMat: heavyMaterial(false, false), heavyRestingMat: heavyMaterial(false, true),
    luminousFlyingMat: heavyMaterial(true, false), luminousRestingMat: heavyMaterial(true, true),
    textures: [streakTex, heavyStreakTex, dwell, afterglow, albedoMap, normalMap],
  };
}
