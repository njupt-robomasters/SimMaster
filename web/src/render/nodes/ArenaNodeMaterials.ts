import * as THREE from 'three';
import { LAB_HORIZON_HEX, LAB_ZENITH_HEX } from '../lighting/ArenaLights';

/**
 * Lazy-loaded Three.js WebGPU / TSL (`three/webgpu` + `three/tsl`) node material factories.
 * Imported dynamically ONLY when WebGPU is active so WebGL2 & headless Node tests incur zero overhead.
 */

// ACES-calibrated linear scene colors that display as exact sRGB #384557 (horizon) -> #142031 (zenith)
// matching native backend/render/shaders/post.hlsl & 06-native-arena-lab-flat.png with zero horizon seam.
const LAB_HORIZON_COL = new THREE.Color(LAB_HORIZON_HEX);
const LAB_ZENITH_COL = new THREE.Color(LAB_ZENITH_HEX);

/**
 * Analytic `fwidth()` infinite anti-aliased 1m/5m calibration grid for `lab_flat` on WebGPU.
 * Matches `backend/render/shaders/material.hlsli:158-194` & `06-native-arena-lab-flat.png` with shadow receiving
 * and seamless radial fog blend into the `#384557` horizon.
 */
export async function createWebGpuLabGridMaterial(): Promise<THREE.Material> {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const {
    Fn,
    abs,
    cameraPosition,
    clamp,
    color,
    float,
    floor,
    fract,
    fwidth,
    length,
    max,
    mix,
    mod,
    positionWorld,
    smoothstep,
    step,
    vec2,
    vec3,
  } = tsl;

  const gridAlbedo = Fn(() => {
    const worldXZ = positionWorld.xz;
    const fw = max(fwidth(worldXZ), vec2(1e-5, 1e-5));

    // 1m minor grid (~2.2 cm line width)
    const uv1 = worldXZ.add(0.5);
    const w1 = clamp(vec2(0.022, 0.022), fw, vec2(0.5, 0.5));
    const aa1 = fw.mul(1.5);
    const g1 = float(1.0).sub(abs(fract(uv1).mul(2.0).sub(1.0)));
    const l1 = smoothstep(w1.add(aa1), w1.sub(aa1), g1).mul(
      clamp(vec2(0.022, 0.022).div(w1), vec2(0.0, 0.0), vec2(1.0, 1.0)),
    );
    const minorLine = mix(l1.x, float(1.0), l1.y);

    // 5m major grid (~4.2 cm line width)
    const uv5 = worldXZ.mul(0.2).add(0.5);
    const fw5 = fw.mul(0.2);
    const w5 = clamp(vec2(0.0084, 0.0084), fw5, vec2(0.5, 0.5));
    const aa5 = fw5.mul(1.5);
    const g5 = float(1.0).sub(abs(fract(uv5).mul(2.0).sub(1.0)));
    const l5 = smoothstep(w5.add(aa5), w5.sub(aa5), g5).mul(
      clamp(vec2(0.0084, 0.0084).div(w5), vec2(0.0, 0.0), vec2(1.0, 1.0)),
    );
    const majorLine = mix(l5.x, float(1.0), l5.y);

    // Subtle 1m checker for speed perception
    const tile = floor(worldXZ);
    const checker = mod(abs(tile.x.add(tile.y)), float(2.0));
    const dist = length(worldXZ.sub(cameraPosition.xz));
    const checkerFade = float(1.0).sub(smoothstep(float(14.0), float(44.0), dist));
    const gridFade = float(1.0).sub(smoothstep(float(28.0), float(92.0), dist));

    const baseCol = vec3(0.048, 0.060, 0.078).add(
      vec3(0.008, 0.010, 0.014).mul(checker.mul(checkerFade)),
    );
    const c1 = mix(baseCol, vec3(0.14, 0.175, 0.228), minorLine.mul(0.68).mul(gridFade));
    const c2 = mix(c1, vec3(0.27, 0.335, 0.435), majorLine.mul(0.92).mul(gridFade));

    // Origin X (+X red) / Z (-Z north blue) crosshairs + white origin pad
    const xAxisMask = float(1.0)
      .sub(smoothstep(float(0.025), float(0.025).add(fw.y.mul(1.5)), abs(worldXZ.y)))
      .mul(clamp(float(0.035).div(max(fw.y, float(0.035))), float(0.0), float(1.0)));
    const zAxisMask = float(1.0)
      .sub(smoothstep(float(0.025), float(0.025).add(fw.x.mul(1.5)), abs(worldXZ.x)))
      .mul(clamp(float(0.035).div(max(fw.x, float(0.035))), float(0.0), float(1.0)));
    const nearX = float(1.0).sub(smoothstep(float(2.5), float(5.0), abs(worldXZ.x)));
    const nearZ = float(1.0).sub(smoothstep(float(2.5), float(5.0), abs(worldXZ.y)));

    const xCol = mix(vec3(0.45, 0.52, 0.62), vec3(0.86, 0.20, 0.24), step(float(0.0), worldXZ.x));
    const zCol = mix(vec3(0.45, 0.52, 0.62), vec3(0.18, 0.62, 0.92), step(worldXZ.y, float(0.0)));
    const c3 = mix(c2, xCol, xAxisMask.mul(mix(float(0.28), float(0.95), nearX)).mul(gridFade));
    const c4 = mix(c3, zCol, zAxisMask.mul(mix(float(0.28), float(0.95), nearZ)).mul(gridFade));

    const maxFw = max(fw.x, fw.y);
    const originDot = float(1.0).sub(
      smoothstep(float(0.075), float(0.075).add(maxFw.mul(1.5)), max(abs(worldXZ.x), abs(worldXZ.y))),
    );
    const c5 = mix(c4, vec3(0.92, 0.95, 1.0), originDot.mul(gridFade));

    // Radial fog into exact studio horizon color (#384557)
    const fogT = smoothstep(float(36.0), float(115.0), dist);
    return mix(c5, color(LAB_HORIZON_COL), fogT);
  });

  const mat = new webgpu.MeshStandardNodeMaterial({
    roughness: 0.72,
    metalness: 0.04,
  });
  mat.colorNode = gridAlbedo();
  return mat;
}

/**
 * Seamless industrial studio sky-dome gradient (`zenith #142031` -> `horizon #384557`) for `lab_flat` on WebGPU.
 * Matches `backend/render/shaders/post.hlsl:343-351` & `06-native-arena-lab-flat.png`.
 */
export async function createWebGpuLabSkyMaterial(): Promise<THREE.Material> {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const { Fn, color, float, mix, normalize, positionLocal, smoothstep } = tsl;

  const skyCol = Fn(() => {
    const dir = normalize(positionLocal);
    const skyMix = smoothstep(float(-0.02), float(0.24), dir.y);
    return mix(color(LAB_HORIZON_COL), color(LAB_ZENITH_COL), skyMix);
  });

  const mat = new webgpu.MeshBasicNodeMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  mat.colorNode = skyCol();
  return mat;
}

/**
 * Port of `backend/render/shaders/material.hlsli:fieldPaint` + `props.hlsli:applyFieldPaint` for WebGPU.
 * Decodes the lossless linear 8192x4096 `floor-print.png` atlas where:
 *   R = Red markings coverage, G = White markings coverage, B = Blue markings coverage, A = SDF edge distance.
 * Applies native chart-gutter gradient clamping (`scale = 32 / max(32, span)` + `textureSampleGrad`)
 * and low-coverage anti-noise thresholding to eliminate far-field aliasing and red fringe bleed.
 */
export async function createWebGpuFloorPrintMaterial(
  floorPrintTex: THREE.Texture,
  atlasW: number,
  atlasH: number,
): Promise<THREE.Material> {
  const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
  const {
    Fn,
    clamp,
    dFdx,
    dFdy,
    float,
    fwidth,
    length,
    max,
    mix,
    smoothstep,
    texture,
    uv,
    vec2,
    vec3,
    vec4,
  } = tsl;

  const atlasSize = vec2(atlasW, atlasH);
  // Calibrated matte broadcast paint albedos matching native 0.75 * teamColor under ACES Filmic
  const redCol = vec3(0.70, 0.016, 0.012);
  const whiteCol = vec3(0.78, 0.80, 0.83);
  const blueCol = vec3(0.014, 0.12, 0.72);

  const sampleDecoded = Fn(() => {
    const uvCoord = uv();
    const dx = dFdx(uvCoord);
    const dy = dFdy(uvCoord);
    const span = length(dx.mul(atlasSize)).add(length(dy.mul(atlasSize)));
    // Keep anisotropic footprint strictly inside the 64-texel chart gutter; attenuate beyond mip 5
    const scale = float(32.0).div(max(float(32.0), span));
    const mask = texture(floorPrintTex, uvCoord).grad(dx.mul(scale), dy.mul(scale));

    const dist = mask.a.sub(0.5).mul(4.0);
    const width = max(fwidth(dist).mul(0.85), float(0.0025));
    const edge = clamp(dist.div(width).add(0.5), float(0.0), float(1.0));

    const rgbSum = mask.r.add(mask.g).add(mask.b);
    const normRgb = mask.rgb.div(max(rgbSum, float(0.001)));
    // Prevent sub-threshold mip fringe traces from normalizing into saturated red/blue specks
    const validRgb = smoothstep(float(0.015), float(0.06), rgbSum);

    const footprint = fwidth(uvCoord).mul(atlasSize);
    const fade = smoothstep(float(0.55), float(1.2), max(footprint.x, footprint.y));
    const finalMask = mix(normRgb.mul(edge).mul(validRgb), mask.rgb, fade).mul(scale);
    const coverage = clamp(finalMask.r.add(finalMask.g).add(finalMask.b), float(0.0), float(1.0));

    const paintRgb = redCol
      .mul(finalMask.r)
      .add(whiteCol.mul(finalMask.g))
      .add(blueCol.mul(finalMask.b))
      .div(max(coverage, float(0.001)));

    return vec4(paintRgb, coverage);
  });

  const decoded = sampleDecoded();
  const mat = new webgpu.MeshStandardNodeMaterial({
    transparent: true,
    depthWrite: false,
    roughness: 0.88,
    metalness: 0.0,
    envMapIntensity: 0.14,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  mat.colorNode = decoded.rgb;
  mat.opacityNode = decoded.a;
  return mat;
}
