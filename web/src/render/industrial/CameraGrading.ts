import * as THREE from 'three';
import type { CameraImagingPreset } from '@/contracts';
import { cameraExposure, cameraGrading, type CameraGrading as IndustrialGradingParams } from '../three/CameraImaging';

export type { IndustrialGradingParams };

export function computeIndustrialCameraExposure(
  imaging: CameraImagingPreset,
  fallbackExposureEv = -3.0,
): number {
  const fallbackEv = Number.isFinite(fallbackExposureEv) ? fallbackExposureEv : -3;
  return cameraExposure(imaging, fallbackEv, fallbackEv);
}

/** Resolve clamped GPU/CPU ISP grading uniforms from `aimbotImaging`. */
export function resolveIndustrialGradingParams(
  imaging: CameraImagingPreset,
  fallbackExposureEv = -3.0,
): IndustrialGradingParams {
  return cameraGrading(imaging, computeIndustrialCameraExposure(imaging, fallbackExposureEv));
}

/** Exact Three.js r175 ACES Filmic tone mapping (Narkowicz/Hill RRT+ODT fit). */
export function acesFilmicToneMapRgb(
  r: number,
  g: number,
  b: number,
  exposure: number,
): [number, number, number] {
  const scale = Math.max(exposure, 0) / 0.6;
  const sr = r * scale;
  const sg = g * scale;
  const sb = b * scale;

  // ACESInputMat * color
  const ir = 0.59719 * sr + 0.35458 * sg + 0.04823 * sb;
  const ig = 0.07600 * sr + 0.90834 * sg + 0.01566 * sb;
  const ib = 0.02840 * sr + 0.13383 * sg + 0.83777 * sb;

  // RRTAndODTFit
  const fr = (ir * (ir + 0.0245786) - 0.000090537) / (ir * (0.983729 * ir + 0.4329510) + 0.238081);
  const fg = (ig * (ig + 0.0245786) - 0.000090537) / (ig * (0.983729 * ig + 0.4329510) + 0.238081);
  const fb = (ib * (ib + 0.0245786) - 0.000090537) / (ib * (0.983729 * ib + 0.4329510) + 0.238081);

  // ACESOutputMat * color
  const or = 1.60475 * fr - 0.53108 * fg - 0.07367 * fb;
  const og = -0.10208 * fr + 1.10813 * fg - 0.00605 * fb;
  const ob = -0.00327 * fr - 0.07276 * fg + 1.07602 * fb;

  return [clamp01(or), clamp01(og), clamp01(ob)];
}

/** Exact IEC 61966-2-1 Linear -> sRGB OETF transfer function. */
export function linearToSrgbChannel(c: number): number {
  const clamped = clamp01(c);
  return clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

/**
 * Pure reference evaluator matching the WebGL2 GLSL & WebGPU TSL offscreen industrial camera
 * post-pass bit-for-bit: Linear White Balance -> ACES Filmic tone mapping with independent
 * `aimbotImaging` exposure -> Linear-to-sRGB OETF -> Emitter chroma preservation -> Gamma/Sat/Contrast.
 */
export function gradeLinearHdrPixelToSrgb(
  r: number,
  g: number,
  b: number,
  params: IndustrialGradingParams,
): [number, number, number] {
  const hbR = Math.max(0, r) * (1.0 + params.temperature);
  const hbG = Math.max(0, g) * (1.0 - params.tint);
  const hbB = Math.max(0, b) * (1.0 - params.temperature);

  const [tmR, tmG, tmB] = acesFilmicToneMapRgb(hbR, hbG, hbB, params.exposure);
  const srgbR = linearToSrgbChannel(tmR);
  const srgbG = linearToSrgbChannel(tmG);
  const srgbB = linearToSrgbChannel(tmB);

  // Emitter chroma preservation (matches backend/render/shaders/post.hlsl:236-243 & main aimbot preview)
  const exp = Math.max(0, params.exposure);
  const linR = hbR * exp;
  const linG = hbG * exp;
  const linB = hbB * exp;
  const peak = Math.max(linR, linG, linB);
  const invPeak = 1.0 / Math.max(peak, 0.0001);
  const chR = linR * invPeak;
  const chG = linG * invPeak;
  const chB = linB * invPeak;
  const purity = 1.0 - Math.min(chR, chG, chB);
  const emitter = smoothstep(1.1, 4.2, peak) * smoothstep(0.58, 0.94, purity);
  const blend = emitter * 0.78;

  let colR = srgbR;
  let colG = srgbG;
  let colB = srgbB;
  if (blend > 0) {
    const chSrgbR = Math.pow(clamp01(chR), 1 / 2.2);
    const chSrgbG = Math.pow(clamp01(chG), 1 / 2.2);
    const chSrgbB = Math.pow(clamp01(chB), 1 / 2.2);
    colR = colR + (chSrgbR - colR) * blend;
    colG = colG + (chSrgbG - colG) * blend;
    colB = colB + (chSrgbB - colB) * blend;
  }

  const safeGamma = Math.max(params.gamma, 0.5);
  if (Math.abs(safeGamma - 1.0) > 1e-4) {
    const invGamma = 1.0 / safeGamma;
    colR = Math.pow(clamp01(colR), invGamma);
    colG = Math.pow(clamp01(colG), invGamma);
    colB = Math.pow(clamp01(colB), invGamma);
  } else {
    colR = clamp01(colR);
    colG = clamp01(colG);
    colB = clamp01(colB);
  }

  if (Math.abs(params.saturation - 1.0) > 1e-4) {
    const lum = 0.2126 * colR + 0.7152 * colG + 0.0722 * colB;
    colR = lum + (colR - lum) * params.saturation;
    colG = lum + (colG - lum) * params.saturation;
    colB = lum + (colB - lum) * params.saturation;
  }

  if (Math.abs(params.contrast - 1.0) > 1e-4) {
    colR = (colR - 0.5) * params.contrast + 0.5;
    colG = (colG - 0.5) * params.contrast + 0.5;
    colB = (colB - 0.5) * params.contrast + 0.5;
  }

  return [clamp01(colR), clamp01(colG), clamp01(colB)];
}

/**
 * Convert linear HDR pixel buffer (`HalfFloatType` `Uint16Array`, `Float32Array`, or normalized
 * linear `Uint8Array`) into tone-mapped sRGB RGBA8 rows with optional vertical flip.
 */
export function toneMapLinearHdrToSrgbRgba(
  src: Uint16Array | Float32Array | Uint8Array | Uint8ClampedArray,
  dst: Uint8ClampedArray,
  width: number,
  height: number,
  flipY: boolean,
  params: IndustrialGradingParams,
  srcRowStrideElems?: number,
): void {
  if (width <= 0 || height <= 0) return;
  const rowElems = width * 4;
  const strideElems =
    srcRowStrideElems !== undefined && srcRowStrideElems >= rowElems
      ? srcRowStrideElems
      : rowElems;
  if (src.length < strideElems * (height - 1) + rowElems || dst.length < rowElems * height) return;

  const isHalfFloat = src instanceof Uint16Array;
  const isByte = src instanceof Uint8Array || src instanceof Uint8ClampedArray;
  const invByte = 1 / 255;

  for (let y = 0; y < height; y++) {
    const srcRow = (flipY ? height - 1 - y : y) * strideElems;
    const dstRow = y * rowElems;
    for (let i = 0; i < rowElems; i += 4) {
      let r: number;
      let g: number;
      let b: number;
      if (isHalfFloat) {
        r = THREE.DataUtils.fromHalfFloat(src[srcRow + i]);
        g = THREE.DataUtils.fromHalfFloat(src[srcRow + i + 1]);
        b = THREE.DataUtils.fromHalfFloat(src[srcRow + i + 2]);
      } else if (isByte) {
        r = src[srcRow + i] * invByte;
        g = src[srcRow + i + 1] * invByte;
        b = src[srcRow + i + 2] * invByte;
      } else {
        r = src[srcRow + i];
        g = src[srcRow + i + 1];
        b = src[srcRow + i + 2];
      }

      const [sr, sg, sb] = gradeLinearHdrPixelToSrgb(r, g, b, params);
      dst[dstRow + i] = Math.round(sr * 255);
      dst[dstRow + i + 1] = Math.round(sg * 255);
      dst[dstRow + i + 2] = Math.round(sb * 255);
      dst[dstRow + i + 3] = 255;
    }
  }
}

/**
 * Pack top-down RGBA8 pixels (`width * height * 4`) into Hikrobot-native `BayerRG8` (`width * height`):
 * - Even row y: R at even x, G at odd x
 * - Odd row  y: G at even x, B at odd x
 * Matches the `backend/engine/sensors/camera.cpp` Bayer layout bit-for-bit.
 */
export function packRgbaToBayerRg8(
  rgba: Uint8Array | Uint8ClampedArray,
  dstBayer: Uint8Array,
  width: number,
  height: number,
): void {
  if (width <= 0 || height <= 0) return;
  const pixelCount = width * height;
  if (rgba.byteLength < pixelCount * 4 || dstBayer.byteLength < pixelCount) return;

  for (let y = 0; y < height; y++) {
    const isOdd = (y & 1) !== 0;
    const srcRow = y * width * 4;
    const dstRow = y * width;
    if (!isOdd) {
      for (let x = 0; x < width; x += 2) {
        const s = srcRow + x * 4;
        dstBayer[dstRow + x] = rgba[s]; // R
        if (x + 1 < width) {
          dstBayer[dstRow + x + 1] = rgba[s + 5]; // G of pixel x+1
        }
      }
    } else {
      for (let x = 0; x < width; x += 2) {
        const s = srcRow + x * 4;
        dstBayer[dstRow + x] = rgba[s + 1]; // G
        if (x + 1 < width) {
          dstBayer[dstRow + x + 1] = rgba[s + 6]; // B of pixel x+1
        }
      }
    }
  }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}
