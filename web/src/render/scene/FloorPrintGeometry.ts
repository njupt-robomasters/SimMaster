import * as THREE from 'three';

export interface FloorPrintPatchJson {
  material: string;
  plane: [number, number, number];
  offset: [number, number];
  vertices: Array<[number, number]>;
}

export interface FloorPrintManifestJson {
  version: number;
  pixelsPerMetre: number;
  remove?: Record<string, Array<[number, number]>>;
  patches: FloorPrintPatchJson[];
}

/**
 * Build single-draw BufferGeometry for all patches in `floor-print.json`
 * matching `backend/render/assets/floor_print.cpp:25-44`.
 */
export function buildFloorPrintGeometry(
  manifest: FloorPrintManifestJson,
  atlasW: number,
  atlasH: number,
  liftM = 0.0018,
): THREE.BufferGeometry {
  const scale = manifest.pixelsPerMetre || 128;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  for (const patch of manifest.patches) {
    if (!Array.isArray(patch.plane) || patch.plane.length !== 3) continue;
    if (!Array.isArray(patch.offset) || patch.offset.length !== 2) continue;
    if (!Array.isArray(patch.vertices) || patch.vertices.length < 3) continue;

    const [px, pz, pd] = patch.plane;
    const [ox, oy] = patch.offset;
    const len = Math.hypot(px, 1, pz);
    const nx = px / len;
    const ny = 1 / len;
    const nz = pz / len;

    const triVertCount = Math.floor(patch.vertices.length / 3) * 3;
    for (let i = 0; i < triVertCount; i++) {
      const pt = patch.vertices[i];
      const x = pt[0];
      const z = pt[1];
      const y = pd - px * x - pz * z;
      positions.push(x + nx * liftM, y + ny * liftM, z + nz * liftM);
      normals.push(nx, ny, nz);
      uvs.push((x * scale + ox) / atlasW, (z * scale + oy) / atlasH);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

/**
 * Build WebGL2 SDF-antialiased `fieldPaint` decal material matching `backend/render/shaders/material.hlsli:57-71`
 * and `props.hlsli:80-83` (R -> red, G -> white, B -> blue, A -> signed edge distance), including
 * chart-gutter gradient clamping (`scale = 32 / max(32, span)` + `textureGrad`) and anti-noise thresholding.
 */
export function createWebGlFloorPrintMaterial(
  floorPrintTex: THREE.Texture,
  atlasW: number,
  atlasH: number,
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: floorPrintTex,
    transparent: true,
    depthWrite: false,
    roughness: 0.88,
    metalness: 0.0,
    envMapIntensity: 0.14,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  mat.customProgramCacheKey = () => `simmaster-floor-print-v2-${atlasW}x${atlasH}`;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      /* glsl */ `
      #ifdef USE_MAP
        vec2 fpSize = vec2( ${atlasW.toFixed(1)}, ${atlasH.toFixed(1)} );
        vec2 fpDx = dFdx( vMapUv );
        vec2 fpDy = dFdy( vMapUv );
        float fpSpan = length( fpDx * fpSize ) + length( fpDy * fpSize );
        float fpScale = 32.0 / max( 32.0, fpSpan );
        vec4 fpMask = textureGrad( map, vMapUv, fpDx * fpScale, fpDy * fpScale );
        float fpDist = ( fpMask.a - 0.5 ) * 4.0;
        float fpWidth = max( fwidth( fpDist ) * 0.85, 0.0025 );
        float fpEdge = clamp( fpDist / fpWidth + 0.5, 0.0, 1.0 );
        float fpRgbSum = fpMask.r + fpMask.g + fpMask.b;
        vec3 fpNorm = fpMask.rgb / max( fpRgbSum, 0.001 );
        float fpValid = smoothstep( 0.015, 0.06, fpRgbSum );
        vec2 fpFootprint = fwidth( vMapUv ) * fpSize;
        float fpFade = smoothstep( 0.55, 1.2, max( fpFootprint.x, fpFootprint.y ) );
        vec3 fpFinal = mix( fpNorm * fpEdge * fpValid, fpMask.rgb, fpFade ) * fpScale;
        float fpCoverage = clamp( fpFinal.r + fpFinal.g + fpFinal.b, 0.0, 1.0 );
        vec3 fpPaint = (
          fpFinal.r * vec3( 0.70, 0.016, 0.012 ) +
          fpFinal.g * vec3( 0.78, 0.80, 0.83 ) +
          fpFinal.b * vec3( 0.014, 0.12, 0.72 )
        ) / max( fpCoverage, 0.001 );
        diffuseColor.rgb = fpPaint;
        diffuseColor.a = fpCoverage;
      #endif
      `,
    );
  };
  return mat;
}

interface PreparedPatchBounds {
  px: number;
  pz: number;
  pd: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  vertices: ReadonlyArray<readonly [number, number]>;
}

function pointInTriangle2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const v0x = cx - ax;
  const v0z = cz - az;
  const v1x = bx - ax;
  const v1z = bz - az;
  const v2x = px - ax;
  const v2z = pz - az;
  const d00 = v0x * v0x + v0z * v0z;
  const d01 = v0x * v1x + v0z * v1z;
  const d02 = v0x * v2x + v0z * v2z;
  const d11 = v1x * v1x + v1z * v1z;
  const d12 = v1x * v2x + v1z * v2z;
  const denom = d00 * d11 - d01 * d01;
  if (Math.abs(denom) < 1e-12) return false;
  const inv = 1 / denom;
  const u = (d11 * d02 - d01 * d12) * inv;
  const v = (d00 * d12 - d01 * d02) * inv;
  return u >= -0.02 && v >= -0.02 && u + v <= 1.02;
}

function triangleOverlapsFloorPrintPatches(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  patches: readonly PreparedPatchBounds[],
  planeEps = 0.0052,
): boolean {
  const mx = (ax + bx + cx) / 3;
  const mz = (az + bz + cz) / 3;

  for (let p = 0; p < patches.length; p++) {
    const patch = patches[p];
    if (mx < patch.minX || mx > patch.maxX || mz < patch.minZ || mz > patch.maxZ) continue;
    const { px, pz, pd } = patch;
    if (
      Math.abs(ay - (pd - px * ax - pz * az)) > planeEps ||
      Math.abs(by - (pd - px * bx - pz * bz)) > planeEps ||
      Math.abs(cy - (pd - px * cx - pz * cz)) > planeEps
    ) {
      continue;
    }
    const vs = patch.vertices;
    for (let k = 0; k + 2 < vs.length; k += 3) {
      if (pointInTriangle2D(mx, mz, vs[k][0], vs[k][1], vs[k + 1][0], vs[k + 1][1], vs[k + 2][0], vs[k + 2][1])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strip legacy markings and thin print skins in `field.glb` that overlap the `floor-print.json`
 * patches (including sloped ramps and thin vertical skirt walls of extruded floor decals),
 * matching `floor-print.json`'s `"remove"` set even after Meshopt triangle reordering & 14-bit
 * Int16 quantization, while preserving all elevated non-floor wall/barrier markings.
 */
export function suppressLegacyFloorMarkingsForPatches(
  fieldRoot: THREE.Object3D,
  manifest: FloorPrintManifestJson,
  disposableSink?: Array<{ dispose(): void }>,
): THREE.BufferGeometry[] {
  fieldRoot.updateMatrixWorld(true);
  const clonedGeometries: THREE.BufferGeometry[] = [];

  const preparedPatches: PreparedPatchBounds[] = [];
  for (const patch of manifest.patches) {
    if (!Array.isArray(patch.plane) || patch.plane.length !== 3 || !Array.isArray(patch.vertices) || patch.vertices.length < 3) {
      continue;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [vx, vz] of patch.vertices) {
      if (vx < minX) minX = vx;
      if (vx > maxX) maxX = vx;
      if (vz < minZ) minZ = vz;
      if (vz > maxZ) maxZ = vz;
    }
    preparedPatches.push({
      px: patch.plane[0],
      pz: patch.plane[1],
      pd: patch.plane[2],
      minX: minX - 0.02,
      maxX: maxX + 0.02,
      minZ: minZ - 0.02,
      maxZ: maxZ + 0.02,
      vertices: patch.vertices,
    });
  }

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();

  fieldRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    const matName = mat?.name ?? '';
    const ink = matName.startsWith('Floor markings ');
    if (!ink && !manifest.remove?.[matName]) return;

    // 100% of `Floor markings white` faces (3676/3676) are replaced by floor-print.json
    if (matName === 'Floor markings white') {
      obj.visible = false;
      return;
    }

    const geo = obj.geometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr) return;
    const normals = geo.getAttribute('normal');
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(obj.matrixWorld);
    const normal = new THREE.Vector3();

    const worldMat = obj.matrixWorld;
    const idxAttr = geo.getIndex();
    if (idxAttr) {
      const kept: number[] = [];
      for (let i = 0; i + 2 < idxAttr.count; i += 3) {
        const a = idxAttr.getX(i);
        const b = idxAttr.getX(i + 1);
        const c = idxAttr.getX(i + 2);
        // The Web decal is translucent. Keep the upward-facing deck underneath it.
        if (!ink && normals && normal.fromBufferAttribute(normals, a).applyNormalMatrix(normalMatrix).y >= 0.7) {
          kept.push(a, b, c);
          continue;
        }
        // `fromBufferAttribute` cleanly denormalizes Meshopt 14-bit Int16 attributes before world transform
        vA.fromBufferAttribute(posAttr, a).applyMatrix4(worldMat);
        vB.fromBufferAttribute(posAttr, b).applyMatrix4(worldMat);
        vC.fromBufferAttribute(posAttr, c).applyMatrix4(worldMat);
        if (!triangleOverlapsFloorPrintPatches(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z, preparedPatches)) {
          kept.push(a, b, c);
        }
      }
      if (kept.length === 0) {
        obj.visible = false;
      } else if (kept.length < idxAttr.count) {
        const clonedGeo = geo.clone();
        clonedGeo.setIndex(kept);
        obj.geometry = clonedGeo;
        clonedGeometries.push(clonedGeo);
        disposableSink?.push(clonedGeo);
      }
    }
  });

  return clonedGeometries;
}
