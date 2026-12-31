import * as THREE from 'three';
import {
  exposureEvToMs,
  type CameraImagingPreset,
  type IIndustrialCameraSource,
  type IndustrialCameraConfig,
  type IndustrialFramePacket,
  type RenderCameraPose,
} from '@/contracts';
import type { ProjectileTrailRenderer } from './ProjectileTrailRenderer';
import { mujocoCameraToThree } from './CoordinateTransform';

const DEFAULT_INDUSTRIAL_CONFIG: IndustrialCameraConfig = {
  enabled: false,
  width: 640,
  height: 480,
  targetFps: 30,
  codec: 'mjpeg',
  jpegQuality: 0.82,
  exposureEv: -3.0,
};

const LIVE_EXPOSURE_EV_REF = 0.065;

interface BandwidthSample {
  timeMs: number;
  bytes: number;
}

type FrameListener = (packet: IndustrialFramePacket) => void;

export interface IndustrialGradingParams {
  exposure: number;
  temperature: number;
  tint: number;
  gamma: number;
  saturation: number;
  contrast: number;
}

export interface HiddenObjectRecord {
  object: THREE.Object3D;
  prevVisible: boolean;
}

export interface WebGpuBufferLike {
  mapAsync: (mode: number) => Promise<void>;
  getMappedRange: (offset?: number, size?: number) => ArrayBuffer;
  unmap: () => void;
  destroy: () => void;
}

export interface WebGpuCommandEncoderLike {
  copyTextureToBuffer: (
    source: { texture: unknown; origin?: { x: number; y: number; z: number } },
    destination: {
      buffer: unknown;
      offset?: number;
      bytesPerRow: number;
      rowsPerImage?: number;
    },
    copySize: { width: number; height: number; depthOrArrayLayers?: number },
  ) => void;
  finish: () => unknown;
}

export interface WebGpuDeviceLike {
  createBuffer: (desc: { size: number; usage: number; label?: string }) => WebGpuBufferLike;
  createCommandEncoder: (desc?: { label?: string }) => WebGpuCommandEncoderLike;
  queue: {
    submit: (commandBuffers: unknown[]) => void;
  };
}

export interface WebGpuBackendTextureDataLike {
  texture?: { format?: string };
  textureDescriptorGPU?: { format?: string };
  format?: string;
}

export interface WebGpuBackendLike {
  isWebGPUBackend?: boolean;
  device?: WebGpuDeviceLike;
  get?: (object: unknown) => WebGpuBackendTextureDataLike | undefined;
}

export interface WebGpuCopyLayout {
  unpaddedBytesPerRow: number;
  bytesPerRow: number;
  bufferSize: number;
}

export interface WebGpuTexelFormatInfo {
  bytesPerTexel: number;
  kind: 'u8' | 'u16' | 'f32';
  isBgra: boolean;
}

const GPU_BUFFER_USAGE_MAP_READ =
  typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.MAP_READ : 0x0001;
const GPU_BUFFER_USAGE_COPY_DST =
  typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.COPY_DST : 0x0008;
const GPU_MAP_MODE_READ = typeof GPUMapMode !== 'undefined' ? GPUMapMode.READ : 0x0001;

/**
 * Compute WebGPU-spec-compliant 256-byte aligned row stride and minimum staging buffer size
 * for `GPUCommandEncoder.copyTextureToBuffer`.
 * Works around three@0.175.0 `WebGPUTextureUtils.copyTextureToBuffer` allocating only
 * `width * height * bytesPerTexel` (which fails WebGPU validation for widths like 1440 or 800
 * where `width * bytesPerTexel` is not divisible by 256, leaving readback buffers zero-filled).
 */
export function computeWebGpuCopyLayout(
  width: number,
  height: number,
  bytesPerTexel: number,
): WebGpuCopyLayout {
  const unpaddedBytesPerRow = width * bytesPerTexel;
  const bytesPerRow = Math.ceil(unpaddedBytesPerRow / 256) * 256;
  const bufferSize = bytesPerRow * height;
  return { unpaddedBytesPerRow, bytesPerRow, bufferSize };
}

/** Resolve bytes-per-texel and element kind from a WebGPU texture format or Three.js texture type. */
export function resolveWebGpuTexelFormat(
  gpuFormat: string | undefined,
  textureType: THREE.TextureDataType,
): WebGpuTexelFormatInfo {
  switch (gpuFormat) {
    case 'rgba8unorm':
    case 'rgba8unorm-srgb':
    case 'rgba8uint':
      return { bytesPerTexel: 4, kind: 'u8', isBgra: false };
    case 'bgra8unorm':
    case 'bgra8unorm-srgb':
      return { bytesPerTexel: 4, kind: 'u8', isBgra: true };
    case 'rgba16float':
    case 'rgba16uint':
      return { bytesPerTexel: 8, kind: 'u16', isBgra: false };
    case 'rgba32float':
      return { bytesPerTexel: 16, kind: 'f32', isBgra: false };
    default:
      if (textureType === THREE.FloatType) {
        return { bytesPerTexel: 16, kind: 'f32', isBgra: false };
      }
      if (textureType === THREE.HalfFloatType) {
        return { bytesPerTexel: 8, kind: 'u16', isBgra: false };
      }
      return { bytesPerTexel: 4, kind: 'u8', isBgra: false };
  }
}

/**
 * Unpack 256-byte row-aligned WebGPU `copyTextureToBuffer` bytes into a tightly packed
 * destination buffer (`width * height * bytesPerTexel`), optionally swapping BGRA -> RGBA.
 */
export function unpackAlignedWebGpuRows(
  srcBytes: Uint8Array,
  dstBytes: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  bytesPerTexel: number,
  bytesPerRow: number,
  swapBgra = false,
): void {
  if (width <= 0 || height <= 0 || bytesPerTexel <= 0) return;
  const unpaddedRowBytes = width * bytesPerTexel;
  const requiredSrcBytes = bytesPerRow * (height - 1) + unpaddedRowBytes;
  if (srcBytes.byteLength < requiredSrcBytes || dstBytes.byteLength < unpaddedRowBytes * height) {
    return;
  }

  if (!swapBgra && bytesPerRow === unpaddedRowBytes) {
    dstBytes.set(srcBytes.subarray(0, unpaddedRowBytes * height), 0);
    return;
  }

  for (let y = 0; y < height; y++) {
    const srcOffset = y * bytesPerRow;
    const dstOffset = y * unpaddedRowBytes;
    if (!swapBgra) {
      dstBytes.set(srcBytes.subarray(srcOffset, srcOffset + unpaddedRowBytes), dstOffset);
    } else {
      for (let i = 0; i < unpaddedRowBytes; i += 4) {
        dstBytes[dstOffset + i] = srcBytes[srcOffset + i + 2];
        dstBytes[dstOffset + i + 1] = srcBytes[srcOffset + i + 1];
        dstBytes[dstOffset + i + 2] = srcBytes[srcOffset + i];
        dstBytes[dstOffset + i + 3] = srcBytes[srcOffset + i + 3];
      }
    }
  }
}

export interface WebGpuOffscreenCaptureHandle {
  canvas: HTMLCanvasElement;
  renderer: {
    toneMapping: THREE.ToneMapping;
    toneMappingExposure: number;
    backend?: WebGpuBackendLike;
    getRenderTarget?: () => THREE.RenderTarget | null;
    setRenderTarget?: (target: THREE.RenderTarget | null) => void;
    render: (scene: THREE.Scene, camera: THREE.Camera) => unknown;
    readRenderTargetPixelsAsync?: (
      renderTarget: THREE.RenderTarget,
      x: number,
      y: number,
      width: number,
      height: number,
    ) => Promise<ArrayBufferView>;
  };
  isPreviewingAimbot: boolean;
}

interface WebGlPostUniforms {
  tHdr: THREE.IUniform<THREE.Texture | null>;
  uExposure: THREE.IUniform<number>;
  uTemperature: THREE.IUniform<number>;
  uTint: THREE.IUniform<number>;
  uGamma: THREE.IUniform<number>;
  uSaturation: THREE.IUniform<number>;
  uContrast: THREE.IUniform<number>;
  uFlipY: THREE.IUniform<number>;
}

interface WebGlBayerPostUniforms extends WebGlPostUniforms {
  uInvWidth: THREE.IUniform<number>;
  uHeight: THREE.IUniform<number>;
}

interface WebGlPboSlot {
  buffer: WebGLBuffer;
  sync: WebGLSync | null;
  width: number;
  height: number;
  packedBayer: boolean;
  nowMs: number;
  timestampNs: bigint;
}

interface WebGpuReadbackSlot {
  buffer: WebGpuBufferLike | null;
  size: number;
  device: WebGpuDeviceLike | null;
  inFlight: boolean;
}

interface WebGpuPostPassHandle {
  hdrTexture: THREE.Texture;
  exposureUniform: { value: number };
  temperatureUniform: { value: number };
  tintUniform: { value: number };
  gammaUniform: { value: number };
  saturationUniform: { value: number };
  contrastUniform: { value: number };
  invWidthUniform?: { value: number };
  heightUniform?: { value: number };
  render: (renderer: WebGpuOffscreenCaptureHandle['renderer']) => void;
  renderBayer?: (renderer: WebGpuOffscreenCaptureHandle['renderer']) => void;
  dispose: () => void;
}

/**
 * Compute linear tone-mapping exposure multiplier for the independent industrial aimbot camera,
 * matching `ThreeJsRenderBackend.computeImagingExposure` 1:1:
 * - Manual / Hikvision (`autoExposure === false` or `ispProfile === 'hikvision-low-exp'`):
 *   `(clamp(exposureMs, 0.1, 30.0) / 16.0) * 10^(clamp(gainDb, 0, 24) / 20.0)`
 *   (falling back to `exposureEvToMs(exposureEv)` when `exposureMs` is absent)
 * - Auto Exposure: `2^(exposureEv - 0.065)`
 */
export function computeIndustrialCameraExposure(
  imaging: CameraImagingPreset,
  fallbackExposureEv = -3.0,
): number {
  const isManual =
    imaging.autoExposure === true
      ? false
      : imaging.autoExposure === false || imaging.ispProfile === 'hikvision-low-exp';
  const safeFallbackEv = Number.isFinite(fallbackExposureEv) ? fallbackExposureEv : -3.0;
  const effectiveEv = Number.isFinite(imaging.exposureEv) ? imaging.exposureEv : safeFallbackEv;

  if (!isManual) {
    return Math.pow(2, effectiveEv - LIVE_EXPOSURE_EV_REF);
  }

  const rawMs = Number.isFinite(imaging.exposureMs)
    ? imaging.exposureMs!
    : exposureEvToMs(effectiveEv);
  const clampedMs = Math.max(0.01, Math.min(1000.0, rawMs));
  const gainDb = Number.isFinite(imaging.gainDb)
    ? Math.max(0.0, Math.min(48.0, imaging.gainDb!))
    : 0.0;
  return (clampedMs / 16.0) * Math.pow(10, gainDb / 20.0);
}

/** Resolve clamped GPU/CPU ISP grading uniforms from `aimbotImaging`. */
export function resolveIndustrialGradingParams(
  imaging: CameraImagingPreset,
  fallbackExposureEv = -3.0,
): IndustrialGradingParams {
  return {
    exposure: computeIndustrialCameraExposure(imaging, fallbackExposureEv),
    temperature: THREE.MathUtils.clamp(
      Number.isFinite(imaging.temperature) ? imaging.temperature! : 0.0,
      -0.3,
      0.3,
    ),
    tint: THREE.MathUtils.clamp(
      Number.isFinite(imaging.tint) ? imaging.tint! : 0.0,
      -0.2,
      0.2,
    ),
    gamma: THREE.MathUtils.clamp(
      Number.isFinite(imaging.gamma) ? imaging.gamma : 1.0,
      0.5,
      1.8,
    ),
    saturation: THREE.MathUtils.clamp(
      Number.isFinite(imaging.saturation) ? imaging.saturation : 1.0,
      0.0,
      2.0,
    ),
    contrast: THREE.MathUtils.clamp(
      Number.isFinite(imaging.contrast) ? imaging.contrast : 1.0,
      0.5,
      1.6,
    ),
  };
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

export const INDUSTRIAL_POST_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

export const INDUSTRIAL_POST_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform sampler2D tHdr;
  uniform float uExposure;
  uniform float uTemperature;
  uniform float uTint;
  uniform float uGamma;
  uniform float uSaturation;
  uniform float uContrast;
  uniform float uFlipY;

  varying vec2 vUv;

  vec3 rrtAndOdtFit(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }

  vec3 acesFilmicToneMap(vec3 color, float exposure) {
    const mat3 ACESInputMat = mat3(
      vec3(0.59719, 0.07600, 0.02840),
      vec3(0.35458, 0.90834, 0.13383),
      vec3(0.04823, 0.01566, 0.83777)
    );
    const mat3 ACESOutputMat = mat3(
      vec3( 1.60475, -0.10208, -0.00327),
      vec3(-0.53108,  1.10813, -0.07276),
      vec3(-0.07367, -0.00605,  1.07602)
    );
    vec3 c = color * (max(exposure, 0.0) / 0.6);
    c = ACESInputMat * c;
    c = rrtAndOdtFit(c);
    c = ACESOutputMat * c;
    return clamp(c, 0.0, 1.0);
  }

  vec3 linearToSrgb(vec3 c) {
    vec3 clamped = clamp(c, 0.0, 1.0);
    vec3 lo = clamped * 12.92;
    vec3 hi = 1.055 * pow(max(clamped, vec3(0.0031308)), vec3(1.0 / 2.4)) - 0.055;
    return mix(hi, lo, step(clamped, vec3(0.0031308)));
  }

  void main() {
    vec2 sampleUv = uFlipY > 0.5 ? vec2(vUv.x, 1.0 - vUv.y) : vUv;
    vec4 hdrSample = texture2D(tHdr, sampleUv);
    vec3 wbGain = vec3(1.0 + uTemperature, 1.0 - uTint, 1.0 - uTemperature);
    vec3 hdrBalanced = max(hdrSample.rgb, vec3(0.0)) * wbGain;

    vec3 toneMapped = acesFilmicToneMap(hdrBalanced, uExposure);
    vec3 srgb = linearToSrgb(toneMapped);

    vec3 lin = hdrBalanced * max(uExposure, 0.0);
    float peak = max(lin.r, max(lin.g, lin.b));
    vec3 chroma = lin / max(peak, 0.0001);
    float purity = 1.0 - min(chroma.r, min(chroma.g, chroma.b));
    float emitter = smoothstep(1.1, 4.2, peak) * smoothstep(0.58, 0.94, purity);
    vec3 chromaClamped = clamp(chroma, 0.0, 1.0);
    vec3 chromaSrgb = mix(
      vec3(0.0),
      pow(max(chromaClamped, vec3(1e-6)), vec3(1.0 / 2.2)),
      step(vec3(1e-6), chromaClamped)
    );
    vec3 col = mix(srgb, chromaSrgb, emitter * 0.78);

    float safeGamma = max(uGamma, 0.5);
    col = clamp(col, 0.0, 1.0);
    col = mix(
      vec3(0.0),
      pow(max(col, vec3(1e-6)), vec3(1.0 / safeGamma)),
      step(vec3(1e-6), col)
    );
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, uSaturation);
    col = clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);

    gl_FragColor = vec4(col, 1.0);
  }
`;

/**
 * 4x-packed GPU BayerRG8 post-pass fragment shader for WebGL2.
 * Renders into a `(width / 4) x height` RGBA8 target where each output texel packs 4 horizontally
 * adjacent BayerRG8 samples (`even row: R0, G1, R2, G3`; `odd row: G0, B1, G2, B3`), cutting
 * GPU->CPU PCIe readback and WebSocket wire bandwidth by 4x at full resolution (e.g. 1440x1080).
 */
export const INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform sampler2D tHdr;
  uniform float uExposure;
  uniform float uTemperature;
  uniform float uTint;
  uniform float uGamma;
  uniform float uSaturation;
  uniform float uContrast;
  uniform float uFlipY;
  uniform float uInvWidth;
  uniform float uHeight;

  varying vec2 vUv;

  vec3 rrtAndOdtFit(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }

  vec3 acesFilmicToneMap(vec3 color, float exposure) {
    const mat3 ACESInputMat = mat3(
      vec3(0.59719, 0.07600, 0.02840),
      vec3(0.35458, 0.90834, 0.13383),
      vec3(0.04823, 0.01566, 0.83777)
    );
    const mat3 ACESOutputMat = mat3(
      vec3( 1.60475, -0.10208, -0.00327),
      vec3(-0.53108,  1.10813, -0.07276),
      vec3(-0.07367, -0.00605,  1.07602)
    );
    vec3 c = color * (max(exposure, 0.0) / 0.6);
    c = ACESInputMat * c;
    c = rrtAndOdtFit(c);
    c = ACESOutputMat * c;
    return clamp(c, 0.0, 1.0);
  }

  vec3 linearToSrgb(vec3 c) {
    vec3 clamped = clamp(c, 0.0, 1.0);
    vec3 lo = clamped * 12.92;
    vec3 hi = 1.055 * pow(max(clamped, vec3(0.0031308)), vec3(1.0 / 2.4)) - 0.055;
    return mix(hi, lo, step(clamped, vec3(0.0031308)));
  }

  vec3 gradeHdr(vec3 hdrRgb) {
    vec3 wbGain = vec3(1.0 + uTemperature, 1.0 - uTint, 1.0 - uTemperature);
    vec3 hdrBalanced = max(hdrRgb, vec3(0.0)) * wbGain;
    vec3 toneMapped = acesFilmicToneMap(hdrBalanced, uExposure);
    vec3 srgb = linearToSrgb(toneMapped);

    vec3 lin = hdrBalanced * max(uExposure, 0.0);
    float peak = max(lin.r, max(lin.g, lin.b));
    vec3 chroma = lin / max(peak, 0.0001);
    float purity = 1.0 - min(chroma.r, min(chroma.g, chroma.b));
    float emitter = smoothstep(1.1, 4.2, peak) * smoothstep(0.58, 0.94, purity);
    vec3 chromaClamped = clamp(chroma, 0.0, 1.0);
    vec3 chromaSrgb = mix(
      vec3(0.0),
      pow(max(chromaClamped, vec3(1e-6)), vec3(1.0 / 2.2)),
      step(vec3(1e-6), chromaClamped)
    );
    vec3 col = mix(srgb, chromaSrgb, emitter * 0.78);

    float safeGamma = max(uGamma, 0.5);
    col = clamp(col, 0.0, 1.0);
    col = mix(
      vec3(0.0),
      pow(max(col, vec3(1e-6)), vec3(1.0 / safeGamma)),
      step(vec3(1e-6), col)
    );
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, uSaturation);
    return clamp((col - 0.5) * uContrast + 0.5, 0.0, 1.0);
  }

  void main() {
    float sampleV = uFlipY > 0.5 ? (1.0 - vUv.y) : vUv.y;
    float topDownY = uFlipY > 0.5 ? floor(vUv.y * uHeight) : floor((1.0 - vUv.y) * uHeight);
    float isOddRow = mod(topDownY, 2.0);

    vec3 c0 = gradeHdr(texture2D(tHdr, vec2(vUv.x - 1.5 * uInvWidth, sampleV)).rgb);
    vec3 c1 = gradeHdr(texture2D(tHdr, vec2(vUv.x - 0.5 * uInvWidth, sampleV)).rgb);
    vec3 c2 = gradeHdr(texture2D(tHdr, vec2(vUv.x + 0.5 * uInvWidth, sampleV)).rgb);
    vec3 c3 = gradeHdr(texture2D(tHdr, vec2(vUv.x + 1.5 * uInvWidth, sampleV)).rgb);

    vec4 evenOut = vec4(c0.r, c1.g, c2.r, c3.g);
    vec4 oddOut = vec4(c0.g, c1.b, c2.g, c3.b);
    gl_FragColor = mix(evenOut, oddOut, step(0.5, isOddRow));
  }
`;

/**
 * Hide all non-camera HUD/overlay objects (`userData.excludeFromIndustrialCamera === true`) and
 * the local self-robot mesh/group (`localRobotId` / `userData.robotId` / `Robot_<id>`) before
 * rendering the offscreen industrial camera pass. Returns exact prior-visibility records so
 * `restoreHiddenObjects` never flips already-hidden objects back to `visible = true`.
 */
export function hideExcludedObjectsForIndustrialPass(
  scene: THREE.Scene,
  localRobotId?: number | null,
): HiddenObjectRecord[] {
  const hidden: HiddenObjectRecord[] = [];
  const selfName = typeof localRobotId === 'number' ? `Robot_${localRobotId}` : null;

  scene.traverse((obj) => {
    const ud = obj.userData as Record<string, unknown> | undefined;
    const isExcludedTag = ud?.excludeFromIndustrialCamera === true;
    const isSelfRobot =
      typeof localRobotId === 'number'
        ? ud?.robotId === localRobotId || (selfName !== null && obj.name === selfName)
        : localRobotId === undefined && ud?.isLocalPlayer === true;

    if ((isExcludedTag || isSelfRobot) && obj.visible) {
      hidden.push({ object: obj, prevVisible: true });
      obj.visible = false;
    }
  });

  return hidden;
}

/** Restore exact prior `.visible` state for every object toggled by `hideExcludedObjectsForIndustrialPass`. */
export function restoreHiddenObjects(records: readonly HiddenObjectRecord[]): void {
  for (let i = records.length - 1; i >= 0; i--) {
    records[i].object.visible = records[i].prevVisible;
  }
}

/**
 * Secondary offscreen industrial aimbot camera streamer (`IIndustrialCameraSource`).
 * Shares the live Three.js scene and lighting base while rendering into a `HalfFloatType` HDR
 * offscreen target and applying an independent fullscreen post-pass (White Balance, `aimbotImaging`
 * exposure via `exposureMs`/`gainDb`/`exposureEv`, ACES Filmic tone mapping, Linear->sRGB OETF,
 * emitter chroma preservation, and ISP grading) with strict HUD/self-robot exclusion before
 * encoding MJPEG, WebCodecs H.264 Annex-B, or raw RGBA8 packets.
 *
 * Under WebGPU, renders cleanly via WebGPU `HalfFloatType` RenderTarget + TSL post-pass (or CPU
 * half-float tone-map fallback) and NEVER leaks the main bloomed FPV/spectator canvas.
 */
export class IndustrialCameraStreamer implements IIndustrialCameraSource {
  private config: IndustrialCameraConfig = { ...DEFAULT_INDUSTRIAL_CONFIG };
  private readonly listeners = new Set<FrameListener>();
  private readonly camera = new THREE.PerspectiveCamera(60, 4 / 3, 0.04, 150);

  // WebGL2 HDR -> post-pass -> LDR/Bayer readback resources (with double-buffered async PBO ring)
  private hdrRenderTarget: THREE.WebGLRenderTarget | null = null;
  private ldrRenderTarget: THREE.WebGLRenderTarget | null = null;
  private bayerRenderTarget: THREE.WebGLRenderTarget | null = null;
  private postScene: THREE.Scene | null = null;
  private postCamera: THREE.OrthographicCamera | null = null;
  private postQuadGeo: THREE.PlaneGeometry | null = null;
  private postMaterial: THREE.ShaderMaterial | null = null;
  private postUniforms: WebGlPostUniforms | null = null;
  private bayerPostScene: THREE.Scene | null = null;
  private bayerPostMaterial: THREE.ShaderMaterial | null = null;
  private bayerPostUniforms: WebGlBayerPostUniforms | null = null;
  private webGlPboGl: WebGL2RenderingContext | null = null;
  private webGlPboSlots: WebGlPboSlot[] = [];
  private webGlPboWriteIdx = 0;
  private webGlPboWidth = 0;
  private webGlPboHeight = 0;
  private webGlPboPackedBayer = false;

  // WebGPU HDR -> TSL post-pass -> LDR/Bayer readback resources (2-slot double-buffered staging ring)
  private webGpuHdrTarget: THREE.RenderTarget | null = null;
  private webGpuLdrTarget: THREE.RenderTarget | null = null;
  private webGpuBayerTarget: THREE.RenderTarget | null = null;
  private webGpuPostPass: WebGpuPostPassHandle | null = null;
  private webGpuPostPassLoading = false;
  private webGpuPostPassFailed = false;
  private webGpuPostPassSeq = 0;
  private webGpuOffscreenFailed = false;
  private readonly webGpuReadbackSlots: [WebGpuReadbackSlot, WebGpuReadbackSlot] = [
    { buffer: null, size: 0, device: null, inFlight: false },
    { buffer: null, size: 0, device: null, inFlight: false },
  ];
  private webGpuReadbackWriteIdx = 0;
  private webGpuSubmitSeq = 0;
  private webGpuLastEmittedSeq = 0;

  private pixelBuf: Uint8Array | null = null;
  private flippedBuf: Uint8ClampedArray | null = null;
  private bayerBuf: Uint8Array | null = null;
  private bayerReadBuf: Uint8Array | null = null;
  private captureCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private captureCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

  private h264Encoder: VideoEncoder | null = null;
  private h264ConfiguredKey = '';
  private h264Unavailable = false;
  private h264FrameCount = 0;

  private seq = 0;
  private captureEpoch = 0;
  private lastCaptureTimeMs = 0;
  private encodingInFlight = false;
  private readonly bandwidthWindow: BandwidthSample[] = [];
  private disposed = false;

  configure(config: IndustrialCameraConfig): void {
    const clampedW = Math.max(64, Math.min(1920, Math.round(config.width || 640))) & ~1;
    const clampedH = Math.max(64, Math.min(1920, Math.round(config.height || 480))) & ~1;
    const sizeChanged = clampedW !== this.config.width || clampedH !== this.config.height;

    this.config = {
      enabled: Boolean(config.enabled),
      width: clampedW,
      height: clampedH,
      targetFps: Math.max(1, Math.min(240, config.targetFps || 30)),
      codec: config.codec,
      jpegQuality: Math.max(0.5, Math.min(0.95, config.jpegQuality || 0.82)),
      exposureEv: Number.isFinite(config.exposureEv) ? config.exposureEv : -3.0,
      reusePayloadBuffer: Boolean(config.reusePayloadBuffer),
    };

    this.camera.aspect = clampedW / clampedH;
    this.camera.updateProjectionMatrix();
    this.webGpuOffscreenFailed = false;

    if (sizeChanged || !config.enabled) {
      this.disposeCaptureBuffers();
      this.closeH264Encoder();
    }
  }

  getConfig(): Readonly<IndustrialCameraConfig> {
    return this.config;
  }

  subscribe(listener: FrameListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getBandwidthMbps(): number {
    const now = performance.now();
    this.pruneBandwidthWindow(now);
    if (this.bandwidthWindow.length === 0) return 0;
    let totalBytes = 0;
    for (const s of this.bandwidthWindow) {
      totalBytes += s.bytes;
    }
    return (totalBytes * 8) / 1_000_000;
  }

  /**
   * Capture & encode an industrial camera frame when enabled, subscribed, and due per `targetFps`.
   * Never stalls the main viewport render loop and never mutates main camera/exposure/visibility state.
   */
  captureIfDue(
    scene: THREE.Scene,
    pose: RenderCameraPose,
    aimbotImaging: CameraImagingPreset,
    sharedWebGlRenderer: THREE.WebGLRenderer | null,
    nowMs: number,
    webGpuCapture: WebGpuOffscreenCaptureHandle | null = null,
    localRobotId?: number | null,
    projectiles?: ProjectileTrailRenderer,
    prepareView?: (camera: THREE.PerspectiveCamera) => void,
    samples = 0,
  ): void {
    if (this.disposed || !this.config.enabled || this.listeners.size === 0) return;

    // Always poll any completed WebGL2 async PBO first so GPU DMA readbacks drain immediately
    // with minimal latency (even on frames that do not start a new capture).
    if (sharedWebGlRenderer && this.webGlPboSlots.length > 0) {
      this.pollCompletedWebGl2Pbo(sharedWebGlRenderer);
    }

    if (this.encodingInFlight) return;

    const minIntervalMs = 1000 / this.config.targetFps;
    const jitterToleranceMs = Math.min(2.0, minIntervalMs * 0.08);
    if (this.lastCaptureTimeMs > 0 && nowMs - this.lastCaptureTimeMs < minIntervalMs - jitterToleranceMs) {
      return;
    }
    this.lastCaptureTimeMs = nowMs;

    const w = this.config.width;
    const h = this.config.height;

    mujocoCameraToThree(pose, this.camera);
    if (Math.abs(this.camera.aspect - w / h) > 1e-4) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }

    projectiles?.exposeTrails(this.camera.position, aimbotImaging, this.camera);
    prepareView?.(this.camera);
    this.ensureCaptureBuffers(w, h, !sharedWebGlRenderer, samples);
    const grading = resolveIndustrialGradingParams(aimbotImaging, this.config.exposureEv);
    const timestampNs = BigInt(Math.round(nowMs * 1_000_000));

    // WebGL2 path: HalfFloatType HDR pass -> fullscreen ACES/sRGB post-pass -> LDR readback
    if (sharedWebGlRenderer) {
      this.captureWebGl2(
        scene,
        sharedWebGlRenderer,
        grading,
        w,
        h,
        nowMs,
        timestampNs,
        localRobotId,
      );
      return;
    }

    // WebGPU path: NEVER create a secondary WebGLRenderer on a WebGPU scene!
    if (webGpuCapture) {
      this.captureWebGpu(
        scene,
        webGpuCapture,
        grading,
        w,
        h,
        nowMs,
        timestampNs,
        localRobotId,
      );
    }
  }

  private captureWebGl2(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    grading: IndustrialGradingParams,
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
    localRobotId?: number | null,
  ): void {
    this.ensureWebGlPostPass();
    if (
      !this.hdrRenderTarget ||
      !this.ldrRenderTarget ||
      !this.postScene ||
      !this.postCamera ||
      !this.postUniforms ||
      !this.pixelBuf ||
      !this.flippedBuf
    ) {
      return;
    }

    const prevTarget = renderer.getRenderTarget();
    const prevExposure = renderer.toneMappingExposure;
    const prevToneMapping = renderer.toneMapping;
    const usePackedBayer =
      this.config.codec === 'bayer_rg8' &&
      (w & 3) === 0 &&
      (h & 1) === 0 &&
      Boolean(this.bayerRenderTarget && this.bayerPostScene && this.bayerPostUniforms && this.bayerBuf && this.bayerReadBuf);
    const readW = usePackedBayer ? w >> 2 : w;

    const gl2 = getWebGl2PboContext(renderer);
    let pboSlot: WebGlPboSlot | null = null;
    if (gl2) {
      this.ensureWebGl2PboRing(gl2, w, h, usePackedBayer);
      if (this.webGlPboSlots.length === 2) {
        const candidate = this.webGlPboSlots[this.webGlPboWriteIdx];
        if (candidate.sync !== null) {
          // Both async PBO slots are still in flight on GPU; skip starting another to avoid stalling the main thread.
          return;
        }
        pboSlot = candidate;
      }
    }

    const hidden = hideExcludedObjectsForIndustrialPass(scene, localRobotId);

    try {
      // Pass 1: Render scene in linear HDR into HalfFloatType target (main exposure never mutated)
      renderer.setRenderTarget(this.hdrRenderTarget);
      if (typeof renderer.clear === 'function') {
        renderer.clear();
      }
      renderer.render(scene, this.camera);

      // Pass 2: Fullscreen post-pass applying independent aimbot exposure, ACES Filmic & Linear->sRGB.
      // When reading via async WebGL2 PBO, flip Y on the GPU (0 ms) so rows arrive already top-down!
      if (usePackedBayer && this.bayerRenderTarget && this.bayerPostScene && this.bayerPostUniforms) {
        this.bayerPostUniforms.tHdr.value = this.hdrRenderTarget.texture;
        this.bayerPostUniforms.uExposure.value = grading.exposure;
        this.bayerPostUniforms.uTemperature.value = grading.temperature;
        this.bayerPostUniforms.uTint.value = grading.tint;
        this.bayerPostUniforms.uGamma.value = grading.gamma;
        this.bayerPostUniforms.uSaturation.value = grading.saturation;
        this.bayerPostUniforms.uContrast.value = grading.contrast;
        this.bayerPostUniforms.uFlipY.value = pboSlot ? 1.0 : 0.0;
        this.bayerPostUniforms.uInvWidth.value = 1.0 / w;
        this.bayerPostUniforms.uHeight.value = h;

        renderer.setRenderTarget(this.bayerRenderTarget);
        renderer.render(this.bayerPostScene, this.postCamera);
      } else {
        this.postUniforms.tHdr.value = this.hdrRenderTarget.texture;
        this.postUniforms.uExposure.value = grading.exposure;
        this.postUniforms.uTemperature.value = grading.temperature;
        this.postUniforms.uTint.value = grading.tint;
        this.postUniforms.uGamma.value = grading.gamma;
        this.postUniforms.uSaturation.value = grading.saturation;
        this.postUniforms.uContrast.value = grading.contrast;
        this.postUniforms.uFlipY.value = pboSlot ? 1.0 : 0.0;

        renderer.setRenderTarget(this.ldrRenderTarget);
        renderer.render(this.postScene, this.postCamera);
      }

      // Pass 3: Async double-buffered WebGL2 PBO DMA (zero pipeline stall) or sync fallback
      if (gl2 && pboSlot) {
        gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, pboSlot.buffer);
        try {
          gl2.readPixels(0, 0, readW, h, gl2.RGBA, gl2.UNSIGNED_BYTE, 0);
        } finally {
          gl2.bindBuffer(gl2.PIXEL_PACK_BUFFER, null);
        }
        const sync = gl2.fenceSync(gl2.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (sync) {
          pboSlot.sync = sync;
          pboSlot.width = w;
          pboSlot.height = h;
          pboSlot.packedBayer = usePackedBayer;
          pboSlot.nowMs = nowMs;
          pboSlot.timestampNs = timestampNs;
          this.webGlPboWriteIdx = 1 - this.webGlPboWriteIdx;
          gl2.flush();
        } else {
          // Fallback if fenceSync returned null (e.g. context lost)
          if (usePackedBayer && this.bayerRenderTarget && this.bayerPostScene && this.bayerPostUniforms && this.bayerReadBuf) {
            this.bayerPostUniforms.uFlipY.value = 0.0;
            renderer.render(this.bayerPostScene, this.postCamera);
            renderer.readRenderTargetPixels(this.bayerRenderTarget, 0, 0, readW, h, this.bayerReadBuf);
          } else {
            this.postUniforms.uFlipY.value = 0.0;
            renderer.render(this.postScene, this.postCamera);
            renderer.readRenderTargetPixels(this.ldrRenderTarget, 0, 0, w, h, this.pixelBuf);
          }
          pboSlot = null;
        }
      } else if (usePackedBayer && this.bayerRenderTarget && this.bayerReadBuf) {
        renderer.readRenderTargetPixels(this.bayerRenderTarget, 0, 0, readW, h, this.bayerReadBuf);
      } else {
        renderer.readRenderTargetPixels(this.ldrRenderTarget, 0, 0, w, h, this.pixelBuf);
      }
    } finally {
      restoreHiddenObjects(hidden);
      renderer.setRenderTarget(prevTarget);
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
    }

    if (!pboSlot) {
      if (usePackedBayer && this.bayerReadBuf && this.bayerBuf) {
        for (let y = 0; y < h; y++) {
          const srcOffset = (h - 1 - y) * w;
          this.bayerBuf.set(this.bayerReadBuf.subarray(srcOffset, srcOffset + w), y * w);
        }
        this.emitBayerBuffer(w, h, timestampNs);
      } else {
        this.processLdrRgbaRowsAndEmit(this.pixelBuf, true, w, h, nowMs, timestampNs);
      }
    }
  }

  private ensureWebGl2PboRing(
    gl: WebGL2RenderingContext,
    w: number,
    h: number,
    packedBayer: boolean,
  ): void {
    if (
      this.webGlPboGl === gl &&
      this.webGlPboSlots.length === 2 &&
      this.webGlPboWidth === w &&
      this.webGlPboHeight === h &&
      this.webGlPboPackedBayer === packedBayer
    ) {
      return;
    }
    this.disposeWebGl2PboRing();
    const byteLength = packedBayer ? w * h : w * h * 4;
    const slots: WebGlPboSlot[] = [];
    for (let i = 0; i < 2; i++) {
      const buffer = gl.createBuffer();
      if (!buffer) {
        for (const created of slots) gl.deleteBuffer(created.buffer);
        return;
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      slots.push({ buffer, sync: null, width: w, height: h, packedBayer, nowMs: 0, timestampNs: 0n });
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.webGlPboGl = gl;
    this.webGlPboSlots = slots;
    this.webGlPboWriteIdx = 0;
    this.webGlPboWidth = w;
    this.webGlPboHeight = h;
    this.webGlPboPackedBayer = packedBayer;
  }

  private pollCompletedWebGl2Pbo(renderer: THREE.WebGLRenderer): void {
    const gl = getWebGl2PboContext(renderer);
    if (!gl || gl !== this.webGlPboGl || this.webGlPboSlots.length !== 2) return;

    // Poll oldest-submitted slot first (writeIdx points to the older slot when both are pending).
    const order = [this.webGlPboWriteIdx, 1 - this.webGlPboWriteIdx];
    for (const idx of order) {
      const slot = this.webGlPboSlots[idx];
      if (!slot.sync) continue;
      const status = gl.clientWaitSync(slot.sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) {
        continue;
      }
      gl.deleteSync(slot.sync);
      slot.sync = null;
      if (status === gl.WAIT_FAILED) {
        continue;
      }
      if (
        this.disposed ||
        this.encodingInFlight ||
        slot.width !== this.config.width ||
        slot.height !== this.config.height
      ) {
        continue;
      }
      if (slot.packedBayer) {
        if (!this.bayerBuf) continue;
        const requiredBytes = slot.width * slot.height;
        if (this.bayerBuf.byteLength < requiredBytes) continue;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buffer);
        try {
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.bayerBuf, 0, requiredBytes);
        } finally {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        }
        this.emitBayerBuffer(slot.width, slot.height, slot.timestampNs);
        continue;
      }
      if (!this.flippedBuf) continue;
      const requiredBytes = slot.width * slot.height * 4;
      if (this.flippedBuf.byteLength < requiredBytes) continue;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buffer);
      try {
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.flippedBuf, 0, requiredBytes);
      } finally {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      }
      this.emitEncodedFlippedBuffer(slot.width, slot.height, slot.nowMs, slot.timestampNs);
    }
  }

  private disposeWebGl2PboRing(): void {
    const gl = this.webGlPboGl;
    if (gl && this.webGlPboSlots.length > 0) {
      for (const slot of this.webGlPboSlots) {
        try {
          if (slot.sync) gl.deleteSync(slot.sync);
        } catch {
          // ignore context-lost sync deletion errors
        }
        try {
          gl.deleteBuffer(slot.buffer);
        } catch {
          // ignore context-lost buffer deletion errors
        }
      }
    }
    this.webGlPboSlots = [];
    this.webGlPboGl = null;
    this.webGlPboWriteIdx = 0;
    this.webGlPboWidth = 0;
    this.webGlPboHeight = 0;
    this.webGlPboPackedBayer = false;
  }

  private captureWebGpu(
    scene: THREE.Scene,
    handle: WebGpuOffscreenCaptureHandle,
    grading: IndustrialGradingParams,
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
    localRobotId?: number | null,
  ): void {
    const r = handle.renderer;
    const isRealWebGpuBackend = r.backend?.isWebGPUBackend === true;
    const hasDirectWebGpuReadback =
      isRealWebGpuBackend &&
      Boolean(r.backend?.device) &&
      typeof r.backend?.get === 'function';
    const canReadOffscreen =
      hasDirectWebGpuReadback || typeof r.readRenderTargetPixelsAsync === 'function';

    // Prefer native WebGPU offscreen HalfFloatType RenderTarget + post-pass/async double-buffered readback
    if (
      !this.webGpuOffscreenFailed &&
      this.webGpuHdrTarget &&
      typeof r.setRenderTarget === 'function' &&
      canReadOffscreen
    ) {
      const isRawCodec = this.config.codec === 'rgba' || this.config.codec === 'bayer_rg8';
      const overlapRingAllowed = hasDirectWebGpuReadback && isRawCodec;
      if (overlapRingAllowed && this.findFreeWebGpuReadbackSlotIndex() < 0) {
        // Both staging ring slots are still awaiting GPU DMA/mapAsync; skip submitting this tick without stalling main loop.
        return;
      }

      if (isRealWebGpuBackend && !this.webGpuPostPassFailed) {
        this.ensureWebGpuPostPass(this.webGpuHdrTarget.texture);
      }

      const prevTarget = typeof r.getRenderTarget === 'function' ? r.getRenderTarget() : null;
      const prevExposure = r.toneMappingExposure;
      const prevToneMapping = r.toneMapping;
      const hidden = hideExcludedObjectsForIndustrialPass(scene, localRobotId);

      let readTarget: THREE.RenderTarget = this.webGpuHdrTarget;
      let readWidth = w;
      let usedGpuPostPass = false;
      let usedPackedBayerPass = false;

      try {
        // Pass 1: Render scene linear HDR into HalfFloatType target (main exposure never mutated)
        r.setRenderTarget(this.webGpuHdrTarget);
        r.render(scene, this.camera);

        // Pass 2 (GPU accelerated on live WebGPU backend): TSL ACES Filmic + Linear->sRGB
        // In 'bayer_rg8' mode (width % 4 === 0), pack 4 BayerRG8 pixels per rgba8unorm texel (w/4 x h -> 4x smaller readback!)
        if (
          isRealWebGpuBackend &&
          !this.webGpuPostPassFailed &&
          this.webGpuPostPass &&
          this.webGpuPostPass.hdrTexture === this.webGpuHdrTarget.texture
        ) {
          try {
            this.webGpuPostPass.exposureUniform.value = grading.exposure;
            this.webGpuPostPass.temperatureUniform.value = grading.temperature;
            this.webGpuPostPass.tintUniform.value = grading.tint;
            this.webGpuPostPass.gammaUniform.value = grading.gamma;
            this.webGpuPostPass.saturationUniform.value = grading.saturation;
            this.webGpuPostPass.contrastUniform.value = grading.contrast;

            const canPackBayer =
              this.config.codec === 'bayer_rg8' &&
              (w & 3) === 0 &&
              (h & 1) === 0 &&
              Boolean(this.webGpuBayerTarget && this.webGpuPostPass.renderBayer);

            if (canPackBayer && this.webGpuBayerTarget && this.webGpuPostPass.renderBayer) {
              if (this.webGpuPostPass.invWidthUniform) {
                this.webGpuPostPass.invWidthUniform.value = 1.0 / w;
              }
              if (this.webGpuPostPass.heightUniform) {
                this.webGpuPostPass.heightUniform.value = h;
              }
              r.setRenderTarget(this.webGpuBayerTarget);
              this.webGpuPostPass.renderBayer(r);
              readTarget = this.webGpuBayerTarget;
              readWidth = w >> 2;
              usedGpuPostPass = true;
              usedPackedBayerPass = true;
            } else if (this.webGpuLdrTarget) {
              r.setRenderTarget(this.webGpuLdrTarget);
              this.webGpuPostPass.render(r);
              readTarget = this.webGpuLdrTarget;
              readWidth = w;
              usedGpuPostPass = true;
            }
          } catch {
            this.webGpuPostPassFailed = true;
            readTarget = this.webGpuHdrTarget;
            readWidth = w;
            usedGpuPostPass = false;
            usedPackedBayerPass = false;
          }
        }
      } catch {
        this.webGpuOffscreenFailed = true;
      } finally {
        restoreHiddenObjects(hidden);
        r.setRenderTarget(prevTarget);
        r.toneMapping = prevToneMapping;
        r.toneMappingExposure = prevExposure;
      }

      if (!this.webGpuOffscreenFailed) {
        const epoch = this.captureEpoch;
        const submitSeq = ++this.webGpuSubmitSeq;
        if (!overlapRingAllowed) {
          this.encodingInFlight = true;
        }

        // Direct aligned WebGPU double-buffered staging readback: bypasses three@0.175.0 copyTextureToBuffer's
        // under-allocated buffer bug (solid-black frames when width * bytesPerTexel % 256 !== 0) and overlaps
        // GPU render/DMA of frame N+1 while frame N's mapAsync resolves!
        const directReadPromise = hasDirectWebGpuReadback
          ? this.tryReadWebGpuRenderTargetAligned(
              r.backend!,
              readTarget,
              w,
              readWidth,
              h,
              usedGpuPostPass,
              usedPackedBayerPass,
              grading,
              epoch,
            )
          : null;

        if (directReadPromise) {
          void directReadPromise
            .then((ready) => {
              if (!ready || this.disposed || epoch !== this.captureEpoch) {
                if (!overlapRingAllowed && epoch === this.captureEpoch) {
                  this.encodingInFlight = false;
                }
                return;
              }
              if (submitSeq <= this.webGpuLastEmittedSeq) {
                if (!overlapRingAllowed && epoch === this.captureEpoch) {
                  this.encodingInFlight = false;
                }
                return;
              }
              this.webGpuLastEmittedSeq = submitSeq;
              if (usedPackedBayerPass) {
                this.emitBayerBuffer(w, h, timestampNs);
                return;
              }
              const handedOffAsync = this.emitEncodedFlippedBuffer(w, h, nowMs, timestampNs);
              if (!overlapRingAllowed && !handedOffAsync && epoch === this.captureEpoch) {
                this.encodingInFlight = false;
              }
            })
            .catch(() => {
              if (this.disposed || epoch !== this.captureEpoch) {
                return;
              }
              this.webGpuOffscreenFailed = true;
              if (!overlapRingAllowed) {
                this.encodingInFlight = false;
              }
            });
          return;
        }

        if (typeof r.readRenderTargetPixelsAsync === 'function') {
          this.encodingInFlight = true;
          void r
            .readRenderTargetPixelsAsync(readTarget, 0, 0, readWidth, h)
            .then((view) => {
              if (
                this.disposed ||
                epoch !== this.captureEpoch ||
                !this.flippedBuf ||
                this.config.width !== w ||
                this.config.height !== h
              ) {
                if (epoch === this.captureEpoch) {
                  this.encodingInFlight = false;
                }
                return;
              }
              let handedOffAsync = false;
              if (usedGpuPostPass && usedPackedBayerPass && this.bayerBuf) {
                const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
                const bayerLayout = computeWebGpuCopyLayout(readWidth, h, 4);
                unpackAlignedWebGpuRows(bytes, this.bayerBuf, readWidth, h, 4, bayerLayout.bytesPerRow);
                this.emitBayerBuffer(w, h, timestampNs);
              } else if (usedGpuPostPass) {
                const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
                const ldrLayout = computeWebGpuCopyLayout(w, h, 4);
                if (
                  ldrLayout.bytesPerRow > ldrLayout.unpaddedBytesPerRow &&
                  bytes.byteLength >= ldrLayout.bytesPerRow * (h - 1) + ldrLayout.unpaddedBytesPerRow
                ) {
                  unpackAlignedWebGpuRows(bytes, this.flippedBuf, w, h, 4, ldrLayout.bytesPerRow);
                  handedOffAsync = this.emitEncodedFlippedBuffer(w, h, nowMs, timestampNs);
                } else {
                  // WebGPU RenderTarget readback is top-down (no vertical flip)
                  handedOffAsync = this.processLdrRgbaRowsAndEmit(
                    bytes,
                    false,
                    w,
                    h,
                    nowMs,
                    timestampNs,
                  );
                }
              } else {
                const hdrView = normalizeHdrReadbackView(view, w, h);
                const hdrBytesPerTexel = hdrView.BYTES_PER_ELEMENT * 4;
                const hdrLayout = computeWebGpuCopyLayout(w, h, hdrBytesPerTexel);
                const srcStrideElems =
                  hdrLayout.bytesPerRow > hdrLayout.unpaddedBytesPerRow &&
                  view.byteLength >= hdrLayout.bytesPerRow * (h - 1) + hdrLayout.unpaddedBytesPerRow
                    ? hdrLayout.bytesPerRow / hdrView.BYTES_PER_ELEMENT
                    : undefined;
                toneMapLinearHdrToSrgbRgba(
                  hdrView,
                  this.flippedBuf,
                  w,
                  h,
                  false,
                  grading,
                  srcStrideElems,
                );
                handedOffAsync = this.emitEncodedFlippedBuffer(w, h, nowMs, timestampNs);
              }
              if (!handedOffAsync && epoch === this.captureEpoch) {
                this.encodingInFlight = false;
              }
            })
            .catch(() => {
              if (this.disposed || epoch !== this.captureEpoch) {
                return;
              }
              this.webGpuOffscreenFailed = true;
              this.encodingInFlight = false;
            });
          return;
        }

        if (!overlapRingAllowed) {
          this.encodingInFlight = false;
        }
      }
    }

    // Strict guard: NEVER blit the main bloomed FPV/TPV/spectator canvas into the aimbot camera
    // stream unless the main viewport is actively previewing the industrial aimbot camera.
    if (!handle.isPreviewingAimbot) return;
    if (!this.captureCtx || !this.captureCanvas) return;
    try {
      this.captureCtx.drawImage(handle.canvas, 0, 0, w, h);
    } catch {
      return;
    }

    if (this.config.codec === 'rgba' || this.config.codec === 'bayer_rg8') {
      try {
        const img = this.captureCtx.getImageData(0, 0, w, h);
        if (this.config.codec === 'bayer_rg8' && this.bayerBuf) {
          packRgbaToBayerRg8(img.data, this.bayerBuf, w, h);
          this.emitBayerBuffer(w, h, timestampNs);
        } else {
          this.emitPacket({
            seq: ++this.seq,
            timestampNs,
            width: w,
            height: h,
            codec: 'rgba',
            payload: new Uint8Array(img.data.buffer.slice(0)),
          });
        }
      } catch {
        // ignore readback failure
      }
      return;
    }

    if (this.config.codec === 'h264' && this.tryEncodeH264(w, h, nowMs, timestampNs)) {
      return;
    }
    this.encodeMjpegAsync(w, h, timestampNs);
  }

  /**
   * Copy already-tonemapped sRGB RGBA8 pixel rows (optionally flipping Y) into `flippedBuf`
   * and emit/encode. Returns `true` when an async MJPEG encode owns resetting `encodingInFlight`.
   */
  private processLdrRgbaRowsAndEmit(
    src: Uint8Array,
    flipY: boolean,
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): boolean {
    if (!this.flippedBuf || src.byteLength < w * h * 4) return false;
    const rowBytes = w * 4;
    const dst = this.flippedBuf;

    for (let y = 0; y < h; y++) {
      const srcOffset = (flipY ? h - 1 - y : y) * rowBytes;
      const dstOffset = y * rowBytes;
      dst.set(src.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
    }

    return this.emitEncodedFlippedBuffer(w, h, nowMs, timestampNs);
  }

  private emitBayerBuffer(w: number, h: number, timestampNs: bigint): void {
    if (!this.bayerBuf || this.bayerBuf.byteLength < w * h) return;
    const len = w * h;
    const payload = this.config.reusePayloadBuffer
      ? new Uint8Array(this.bayerBuf.buffer, this.bayerBuf.byteOffset, len)
      : this.bayerBuf.slice(0, len);
    this.emitPacket({
      seq: ++this.seq,
      timestampNs,
      width: w,
      height: h,
      codec: 'bayer_rg8',
      payload,
    });
  }

  private emitEncodedFlippedBuffer(
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): boolean {
    if (!this.flippedBuf) return false;

    if (this.config.codec === 'bayer_rg8') {
      if (!this.bayerBuf || this.bayerBuf.byteLength < w * h) {
        this.bayerBuf = new Uint8Array(w * h);
      }
      packRgbaToBayerRg8(this.flippedBuf, this.bayerBuf, w, h);
      this.emitBayerBuffer(w, h, timestampNs);
      return false;
    }

    if (this.config.codec === 'rgba') {
      const payload = this.config.reusePayloadBuffer
        ? new Uint8Array(
            this.flippedBuf.buffer,
            this.flippedBuf.byteOffset,
            this.flippedBuf.byteLength,
          )
        : new Uint8Array(this.flippedBuf.buffer.slice(0));
      this.emitPacket({
        seq: ++this.seq,
        timestampNs,
        width: w,
        height: h,
        codec: 'rgba',
        payload,
      });
      return false;
    }

    if (this.captureCtx && typeof ImageData !== 'undefined') {
      const imgData = new ImageData(
        new Uint8ClampedArray(
          this.flippedBuf.buffer,
          this.flippedBuf.byteOffset,
          this.flippedBuf.byteLength,
        ) as Uint8ClampedArray<ArrayBuffer>,
        w,
        h,
      );
      this.captureCtx.putImageData(imgData, 0, 0);
    }

    if (this.config.codec === 'h264' && this.tryEncodeH264(w, h, nowMs, timestampNs)) {
      return false;
    }

    this.encodeMjpegAsync(w, h, timestampNs);
    return true;
  }

  private ensureWebGlPostPass(): void {
    if (this.postScene && this.postCamera && this.postMaterial && this.postUniforms) return;

    const uniforms: WebGlPostUniforms = {
      tHdr: { value: null },
      uExposure: { value: 0.125 },
      uTemperature: { value: 0.0 },
      uTint: { value: 0.0 },
      uGamma: { value: 1.0 },
      uSaturation: { value: 1.0 },
      uContrast: { value: 1.0 },
      uFlipY: { value: 0.0 },
    };

    const geo = new THREE.PlaneGeometry(2, 2);
    const mat = new THREE.ShaderMaterial({
      name: 'IndustrialCameraPostPass',
      uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
      vertexShader: INDUSTRIAL_POST_VERTEX_SHADER,
      fragmentShader: INDUSTRIAL_POST_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const quad = new THREE.Mesh(geo, mat);
    quad.frustumCulled = false;

    const postScene = new THREE.Scene();
    postScene.add(quad);

    const bayerUniforms: WebGlBayerPostUniforms = {
      tHdr: { value: null },
      uExposure: { value: 0.125 },
      uTemperature: { value: 0.0 },
      uTint: { value: 0.0 },
      uGamma: { value: 1.0 },
      uSaturation: { value: 1.0 },
      uContrast: { value: 1.0 },
      uFlipY: { value: 0.0 },
      uInvWidth: { value: 1 / 1440 },
      uHeight: { value: 1080 },
    };
    const bayerMat = new THREE.ShaderMaterial({
      name: 'IndustrialCameraBayerPostPass',
      uniforms: bayerUniforms as unknown as Record<string, THREE.IUniform>,
      vertexShader: INDUSTRIAL_POST_VERTEX_SHADER,
      fragmentShader: INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const bayerQuad = new THREE.Mesh(geo, bayerMat);
    bayerQuad.frustumCulled = false;
    const bayerPostScene = new THREE.Scene();
    bayerPostScene.add(bayerQuad);

    this.postQuadGeo = geo;
    this.postMaterial = mat;
    this.postUniforms = uniforms;
    this.postScene = postScene;
    this.bayerPostMaterial = bayerMat;
    this.bayerPostUniforms = bayerUniforms;
    this.bayerPostScene = bayerPostScene;
    this.postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }

  private ensureWebGpuPostPass(hdrTexture: THREE.Texture): void {
    if (
      this.disposed ||
      this.webGpuPostPassFailed ||
      this.webGpuPostPassLoading ||
      (this.webGpuPostPass && this.webGpuPostPass.hdrTexture === hdrTexture)
    ) {
      return;
    }

    const seq = ++this.webGpuPostPassSeq;
    this.webGpuPostPassLoading = true;

    void Promise.all([import('three/webgpu'), import('three/tsl')])
      .then(([webgpuMod, tslMod]) => {
        if (
          this.disposed ||
          seq !== this.webGpuPostPassSeq ||
          this.webGpuHdrTarget?.texture !== hdrTexture
        ) {
          return;
        }

        const {
          Fn,
          acesFilmicToneMapping,
          clamp,
          dot,
          float,
          floor,
          max,
          min,
          mix,
          mod,
          pow,
          smoothstep,
          step,
          texture,
          uniform,
          uv,
          vec2,
          vec3,
          vec4,
        } = tslMod;

        const exposureUniform = uniform(0.125);
        const temperatureUniform = uniform(0.0);
        const tintUniform = uniform(0.0);
        const gammaUniform = uniform(1.0);
        const saturationUniform = uniform(1.0);
        const contrastUniform = uniform(1.0);
        const invWidthUniform = uniform(1 / 1440);
        const heightUniform = uniform(1080);

        const gradeHdrRgb = Fn(([rgb]: [ReturnType<typeof vec3>]) => {
          const wbGain = vec3(
            float(1.0).add(temperatureUniform),
            float(1.0).sub(tintUniform),
            float(1.0).sub(temperatureUniform),
          );
          const hdrBalanced = max(rgb, vec3(0.0, 0.0, 0.0)).mul(wbGain);
          const expClamped = max(exposureUniform, float(0.0));
          const toneMapped = clamp(
            acesFilmicToneMapping(hdrBalanced, expClamped),
            float(0.0),
            float(1.0),
          );
          // Safe IEC 61966-2-1 Linear->sRGB OETF (guards pow() against 0.0 in WGSL)
          const lo = toneMapped.mul(12.92);
          const hi = pow(
            max(toneMapped, vec3(0.0031308, 0.0031308, 0.0031308)),
            vec3(1.0 / 2.4),
          )
            .mul(1.055)
            .sub(0.055);
          const srgb = mix(hi, lo, step(toneMapped, vec3(0.0031308, 0.0031308, 0.0031308)));

          const lin = hdrBalanced.mul(expClamped);
          const peak = max(lin.r, max(lin.g, lin.b));
          const chroma = lin.div(max(peak, float(0.0001)));
          const purity = float(1.0).sub(min(chroma.r, min(chroma.g, chroma.b)));
          const emitter = smoothstep(float(1.1), float(4.2), peak).mul(
            smoothstep(float(0.58), float(0.94), purity),
          );
          const chromaClamped = clamp(chroma, float(0.0), float(1.0));
          const chromaSrgb = mix(
            vec3(0.0, 0.0, 0.0),
            pow(max(chromaClamped, vec3(1e-6, 1e-6, 1e-6)), vec3(1.0 / 2.2)),
            step(vec3(1e-6, 1e-6, 1e-6), chromaClamped),
          );
          let col = mix(srgb, chromaSrgb, emitter.mul(0.78));

          const safeGamma = max(gammaUniform, float(0.5));
          const clampedCol = clamp(col, float(0.0), float(1.0));
          col = mix(
            vec3(0.0, 0.0, 0.0),
            pow(max(clampedCol, vec3(1e-6, 1e-6, 1e-6)), vec3(float(1.0).div(safeGamma))),
            step(vec3(1e-6, 1e-6, 1e-6), clampedCol),
          );
          const lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
          col = mix(vec3(lum, lum, lum), col, saturationUniform);
          return clamp(col.sub(0.5).mul(contrastUniform).add(0.5), float(0.0), float(1.0));
        });

        const rgbaFragmentNode = Fn(() => {
          const hdrSample = texture(hdrTexture, uv());
          return vec4(gradeHdrRgb(hdrSample.rgb), float(1.0));
        })();

        const bayerFragmentNode = Fn(() => {
          const uvCoord = uv();
          const c0 = gradeHdrRgb(
            texture(hdrTexture, vec2(uvCoord.x.sub(invWidthUniform.mul(1.5)), uvCoord.y)).rgb,
          );
          const c1 = gradeHdrRgb(
            texture(hdrTexture, vec2(uvCoord.x.sub(invWidthUniform.mul(0.5)), uvCoord.y)).rgb,
          );
          const c2 = gradeHdrRgb(
            texture(hdrTexture, vec2(uvCoord.x.add(invWidthUniform.mul(0.5)), uvCoord.y)).rgb,
          );
          const c3 = gradeHdrRgb(
            texture(hdrTexture, vec2(uvCoord.x.add(invWidthUniform.mul(1.5)), uvCoord.y)).rgb,
          );
          const isOddRow = mod(floor(uvCoord.y.mul(heightUniform)), float(2.0));
          const evenOut = vec4(c0.r, c1.g, c2.r, c3.g);
          const oddOut = vec4(c0.g, c1.b, c2.g, c3.b);
          return mix(evenOut, oddOut, step(float(0.5), isOddRow));
        })();

        const rgbaMaterial = new webgpuMod.NodeMaterial();
        rgbaMaterial.name = 'SimMaster.IndustrialPostMat';
        rgbaMaterial.depthTest = false;
        rgbaMaterial.depthWrite = false;
        rgbaMaterial.fragmentNode = rgbaFragmentNode;
        rgbaMaterial.needsUpdate = true;

        const bayerMaterial = new webgpuMod.NodeMaterial();
        bayerMaterial.name = 'SimMaster.IndustrialBayerPostMat';
        bayerMaterial.depthTest = false;
        bayerMaterial.depthWrite = false;
        bayerMaterial.fragmentNode = bayerFragmentNode;
        bayerMaterial.needsUpdate = true;

        const rgbaQuadMesh = new webgpuMod.QuadMesh(rgbaMaterial);
        const bayerQuadMesh = new webgpuMod.QuadMesh(bayerMaterial);

        this.webGpuPostPass?.dispose();
        this.webGpuPostPass = {
          hdrTexture,
          exposureUniform: exposureUniform as unknown as { value: number },
          temperatureUniform: temperatureUniform as unknown as { value: number },
          tintUniform: tintUniform as unknown as { value: number },
          gammaUniform: gammaUniform as unknown as { value: number },
          saturationUniform: saturationUniform as unknown as { value: number },
          contrastUniform: contrastUniform as unknown as { value: number },
          invWidthUniform: invWidthUniform as unknown as { value: number },
          heightUniform: heightUniform as unknown as { value: number },
          render: (renderer) => {
            rgbaQuadMesh.render(renderer as unknown as InstanceType<typeof webgpuMod.WebGPURenderer>);
          },
          renderBayer: (renderer) => {
            bayerQuadMesh.render(renderer as unknown as InstanceType<typeof webgpuMod.WebGPURenderer>);
          },
          dispose: () => {
            (rgbaQuadMesh as unknown as { dispose?: () => void }).dispose?.();
            (bayerQuadMesh as unknown as { dispose?: () => void }).dispose?.();
            rgbaMaterial.dispose();
            bayerMaterial.dispose();
          },
        };
      })
      .catch(() => {
        this.webGpuPostPassFailed = true;
      })
      .finally(() => {
        if (seq === this.webGpuPostPassSeq) {
          this.webGpuPostPassLoading = false;
        }
      });
  }

  private tryEncodeH264(
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): boolean {
    if (this.h264Unavailable || !this.captureCanvas) return false;
    const isSecure = typeof window === 'undefined' ? true : window.isSecureContext;
    if (!isSecure || typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
      this.h264Unavailable = true;
      return false;
    }

    if ((w & 1) !== 0 || (h & 1) !== 0) return false;

    const cfgKey = `${w}x${h}@${this.config.targetFps}`;
    if (!this.h264Encoder || this.h264ConfiguredKey !== cfgKey) {
      this.closeH264Encoder();
      try {
        const encoder = new VideoEncoder({
          output: (chunk: EncodedVideoChunk) => {
            if (this.disposed) return;
            const out = new Uint8Array(chunk.byteLength);
            chunk.copyTo(out);
            const tsNs = BigInt(Math.max(0, Math.round(chunk.timestamp))) * 1000n;
            this.emitPacket({
              seq: ++this.seq,
              timestampNs: tsNs > 0n ? tsNs : timestampNs,
              width: w,
              height: h,
              codec: 'h264',
              payload: out,
            });
          },
          error: () => {
            this.h264Unavailable = true;
            this.closeH264Encoder();
          },
        });
        encoder.configure({
          codec: 'avc1.42001f',
          width: w,
          height: h,
          framerate: this.config.targetFps,
          bitrate: Math.min(8_000_000, Math.max(1_200_000, w * h * 4)),
          latencyMode: 'realtime',
          hardwareAcceleration: 'prefer-hardware',
          avc: { format: 'annexb' },
        } as VideoEncoderConfig);
        this.h264Encoder = encoder;
        this.h264ConfiguredKey = cfgKey;
        this.h264FrameCount = 0;
      } catch {
        this.h264Unavailable = true;
        this.closeH264Encoder();
        return false;
      }
    }

    if (!this.h264Encoder || this.h264Encoder.state !== 'configured') {
      return false;
    }

    try {
      const frame = new VideoFrame(this.captureCanvas as CanvasImageSource, {
        timestamp: Math.round(nowMs * 1000),
      });
      const keyFrame = this.h264FrameCount % Math.max(15, this.config.targetFps) === 0;
      this.h264FrameCount++;
      this.h264Encoder.encode(frame, { keyFrame });
      frame.close();
      return true;
    } catch {
      this.h264Unavailable = true;
      this.closeH264Encoder();
      return false;
    }
  }

  private encodeMjpegAsync(w: number, h: number, timestampNs: bigint): void {
    const canvas = this.captureCanvas;
    if (!canvas) {
      this.encodingInFlight = false;
      return;
    }
    const epoch = this.captureEpoch;
    this.encodingInFlight = true;

    const quality = this.config.jpegQuality;
    const toBlobPromise: Promise<Blob | null> =
      typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas
        ? canvas.convertToBlob({ type: 'image/jpeg', quality })
        : new Promise<Blob | null>((resolve) => {
            if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
              canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
            } else {
              resolve(null);
            }
          });

    void toBlobPromise
      .then((blob) => (blob ? blob.arrayBuffer() : null))
      .then((buf) => {
        if (!buf || this.disposed || epoch !== this.captureEpoch) return;
        this.emitPacket({
          seq: ++this.seq,
          timestampNs,
          width: w,
          height: h,
          codec: 'mjpeg',
          payload: new Uint8Array(buf),
        });
      })
      .catch(() => {
        // Ignore transient encode cancellation on resize/dispose
      })
      .finally(() => {
        if (epoch === this.captureEpoch) {
          this.encodingInFlight = false;
        }
      });
  }

  private emitPacket(packet: IndustrialFramePacket): void {
    const now = performance.now();
    this.bandwidthWindow.push({ timeMs: now, bytes: packet.payload.byteLength + 32 });
    this.pruneBandwidthWindow(now);

    for (const listener of this.listeners) {
      try {
        listener(packet);
      } catch (err) {
        console.warn('[IndustrialCameraStreamer] Listener error:', err);
      }
    }
  }

  private pruneBandwidthWindow(nowMs: number): void {
    const cutoff = nowMs - 1000;
    while (this.bandwidthWindow.length > 0 && this.bandwidthWindow[0].timeMs < cutoff) {
      this.bandwidthWindow.shift();
    }
  }

  private ensureCaptureBuffers(w: number, h: number, forWebGpu: boolean, samples = 0): void {
    const existingHdr = forWebGpu ? this.webGpuHdrTarget : this.hdrRenderTarget;
    const existingLdr = forWebGpu ? this.webGpuLdrTarget : this.ldrRenderTarget;
    if (
      existingHdr &&
      existingLdr &&
      existingHdr.width === w &&
      existingHdr.height === h &&
      existingHdr.samples === samples &&
      this.flippedBuf
    ) {
      return;
    }
    this.disposeCaptureBuffers();

    if (forWebGpu) {
      // Linear HDR HalfFloatType target preserves full emissive LED / highlight dynamic range
      this.webGpuHdrTarget = new THREE.RenderTarget(w, h, {
        samples,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.HalfFloatType,
        colorSpace: THREE.LinearSRGBColorSpace,
        depthBuffer: true,
        stencilBuffer: false,
      });
      // Use NoColorSpace (`rgba8unorm`) so post-pass writes exact sRGB bytes without double-gamma
      // and avoids three@0.175.0 copyTextureToBuffer missing `rgba8unorm-srgb` TypedArray mapping.
      this.webGpuLdrTarget = new THREE.RenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        colorSpace: THREE.NoColorSpace,
        depthBuffer: false,
        stencilBuffer: false,
      });
      if ((w & 3) === 0 && (h & 1) === 0) {
        this.webGpuBayerTarget = new THREE.RenderTarget(w >> 2, h, {
          minFilter: THREE.NearestFilter,
          magFilter: THREE.NearestFilter,
          format: THREE.RGBAFormat,
          type: THREE.UnsignedByteType,
          colorSpace: THREE.NoColorSpace,
          depthBuffer: false,
          stencilBuffer: false,
        });
      }
    } else {
      this.hdrRenderTarget = new THREE.WebGLRenderTarget(w, h, {
        samples,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.HalfFloatType,
        colorSpace: THREE.LinearSRGBColorSpace,
        depthBuffer: true,
        stencilBuffer: false,
      });
      this.ldrRenderTarget = new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        colorSpace: THREE.NoColorSpace,
        depthBuffer: false,
        stencilBuffer: false,
      });
      if ((w & 3) === 0 && (h & 1) === 0) {
        this.bayerRenderTarget = new THREE.WebGLRenderTarget(w >> 2, h, {
          minFilter: THREE.NearestFilter,
          magFilter: THREE.NearestFilter,
          format: THREE.RGBAFormat,
          type: THREE.UnsignedByteType,
          colorSpace: THREE.NoColorSpace,
          depthBuffer: false,
          stencilBuffer: false,
        });
      }
    }

    this.pixelBuf = new Uint8Array(w * h * 4);
    this.flippedBuf = new Uint8ClampedArray(w * h * 4);
    this.bayerBuf = new Uint8Array(w * h);
    this.bayerReadBuf = new Uint8Array(w * h);

    if (typeof OffscreenCanvas !== 'undefined') {
      this.captureCanvas = new OffscreenCanvas(w, h);
      this.captureCtx = this.captureCanvas.getContext('2d', { willReadFrequently: false });
    } else if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      this.captureCanvas = c;
      this.captureCtx = c.getContext('2d', { willReadFrequently: false });
    }
  }

  private closeH264Encoder(): void {
    if (this.h264Encoder) {
      try {
        if (this.h264Encoder.state !== 'closed') {
          this.h264Encoder.close();
        }
      } catch {
        // ignore
      }
      this.h264Encoder = null;
      this.h264ConfiguredKey = '';
    }
  }

  private disposeWebGlPostPass(): void {
    this.postMaterial?.dispose();
    this.postMaterial = null;
    this.bayerPostMaterial?.dispose();
    this.bayerPostMaterial = null;
    this.postQuadGeo?.dispose();
    this.postQuadGeo = null;
    this.postUniforms = null;
    this.bayerPostUniforms = null;
    this.postScene = null;
    this.bayerPostScene = null;
    this.postCamera = null;
  }

  private findFreeWebGpuReadbackSlotIndex(): number {
    // Prefer an already-allocated free slot first (avoids allocating slot 1 when sequential frames never overlap),
    // otherwise take any free slot so consecutive overlapping frames double-buffer cleanly across slots 0 & 1!
    const preferred = this.webGpuReadbackWriteIdx;
    const alt = 1 - preferred;
    const sPref = this.webGpuReadbackSlots[preferred];
    const sAlt = this.webGpuReadbackSlots[alt];
    if (!sPref.inFlight && sPref.buffer !== null) return preferred;
    if (!sAlt.inFlight && sAlt.buffer !== null) return alt;
    if (!sPref.inFlight) return preferred;
    if (!sAlt.inFlight) return alt;
    return -1;
  }

  private acquireWebGpuReadbackBuffer(
    device: WebGpuDeviceLike,
    requiredSize: number,
  ): { buffer: WebGpuBufferLike; slotIndex: number } {
    const slotIndex = this.findFreeWebGpuReadbackSlotIndex();
    if (slotIndex < 0) {
      return {
        buffer: device.createBuffer({
          label: 'SimMaster.IndustrialCamReadbackTemp',
          size: requiredSize,
          usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
        }),
        slotIndex: -1,
      };
    }

    const slot = this.webGpuReadbackSlots[slotIndex];
    this.webGpuReadbackWriteIdx = 1 - slotIndex;

    if (
      slot.buffer &&
      slot.device === device &&
      slot.size >= requiredSize &&
      slot.size <= requiredSize * 1.5
    ) {
      slot.inFlight = true;
      return { buffer: slot.buffer, slotIndex };
    }

    if (slot.buffer) {
      try {
        slot.buffer.destroy();
      } catch {
        // ignore already-destroyed GPUBuffer
      }
      slot.buffer = null;
      slot.size = 0;
      slot.device = null;
    }

    const buffer = device.createBuffer({
      label: `SimMaster.IndustrialCamReadback_${slotIndex}`,
      size: requiredSize,
      usage: GPU_BUFFER_USAGE_COPY_DST | GPU_BUFFER_USAGE_MAP_READ,
    });
    slot.buffer = buffer;
    slot.size = requiredSize;
    slot.device = device;
    slot.inFlight = true;
    return { buffer, slotIndex };
  }

  private tryReadWebGpuRenderTargetAligned(
    backend: WebGpuBackendLike,
    readTarget: THREE.RenderTarget,
    fullWidth: number,
    readWidth: number,
    h: number,
    usedGpuPostPass: boolean,
    usedPackedBayerPass: boolean,
    grading: IndustrialGradingParams,
    epoch: number,
  ): Promise<boolean> | null {
    const device = backend.device;
    if (!device || typeof backend.get !== 'function') return null;

    const textureData = backend.get(readTarget.texture);
    const textureGPU = textureData?.texture;
    if (!textureGPU) return null;

    const gpuFormat =
      textureData.textureDescriptorGPU?.format ?? textureData.format ?? textureGPU.format;
    const fmt = resolveWebGpuTexelFormat(gpuFormat, readTarget.texture.type);
    const layout = computeWebGpuCopyLayout(readWidth, h, fmt.bytesPerTexel);

    const { buffer: readBuf, slotIndex } = this.acquireWebGpuReadbackBuffer(device, layout.bufferSize);
    const releaseBuffer = () => {
      if (slotIndex >= 0 && this.webGpuReadbackSlots[slotIndex].buffer === readBuf) {
        this.webGpuReadbackSlots[slotIndex].inFlight = false;
      } else {
        try {
          readBuf.destroy();
        } catch {
          // ignore already-destroyed GPUBuffer
        }
      }
    };

    try {
      const encoder = device.createCommandEncoder({ label: 'SimMaster.IndustrialCamCopy' });
      encoder.copyTextureToBuffer(
        { texture: textureGPU, origin: { x: 0, y: 0, z: 0 } },
        { buffer: readBuf, offset: 0, bytesPerRow: layout.bytesPerRow, rowsPerImage: h },
        { width: readWidth, height: h, depthOrArrayLayers: 1 },
      );
      device.queue.submit([encoder.finish()]);
    } catch (err) {
      releaseBuffer();
      return Promise.reject(err);
    }

    return (async () => {
      let mapped = false;
      try {
        await readBuf.mapAsync(GPU_MAP_MODE_READ);
        mapped = true;
        if (
          this.disposed ||
          epoch !== this.captureEpoch ||
          !this.flippedBuf ||
          this.config.width !== fullWidth ||
          this.config.height !== h
        ) {
          return false;
        }

        const mappedRange = readBuf.getMappedRange(0, layout.bufferSize);
        if (usedGpuPostPass && usedPackedBayerPass && fmt.kind === 'u8' && this.bayerBuf) {
          const srcBytes = new Uint8Array(mappedRange, 0, layout.bufferSize);
          unpackAlignedWebGpuRows(
            srcBytes,
            this.bayerBuf,
            readWidth,
            h,
            fmt.bytesPerTexel,
            layout.bytesPerRow,
            fmt.isBgra,
          );
        } else if (usedGpuPostPass && fmt.kind === 'u8') {
          const srcBytes = new Uint8Array(mappedRange, 0, layout.bufferSize);
          unpackAlignedWebGpuRows(
            srcBytes,
            this.flippedBuf,
            fullWidth,
            h,
            fmt.bytesPerTexel,
            layout.bytesPerRow,
            fmt.isBgra,
          );
        } else if (fmt.kind === 'f32') {
          const f32 = new Float32Array(mappedRange, 0, layout.bufferSize / 4);
          toneMapLinearHdrToSrgbRgba(
            f32,
            this.flippedBuf,
            fullWidth,
            h,
            false,
            grading,
            layout.bytesPerRow / 4,
          );
        } else if (fmt.kind === 'u16') {
          const u16 = new Uint16Array(mappedRange, 0, layout.bufferSize / 2);
          toneMapLinearHdrToSrgbRgba(
            u16,
            this.flippedBuf,
            fullWidth,
            h,
            false,
            grading,
            layout.bytesPerRow / 2,
          );
        } else {
          const u8 = new Uint8Array(mappedRange, 0, layout.bufferSize);
          toneMapLinearHdrToSrgbRgba(
            u8,
            this.flippedBuf,
            fullWidth,
            h,
            false,
            grading,
            layout.bytesPerRow,
          );
        }
        return true;
      } finally {
        if (mapped) {
          try {
            readBuf.unmap();
          } catch {
            // ignore if buffer was destroyed during resize/dispose
          }
        }
        releaseBuffer();
      }
    })();
  }

  private disposeCaptureBuffers(): void {
    this.captureEpoch++;
    this.encodingInFlight = false;
    this.webGpuPostPassSeq++;
    this.webGpuPostPassLoading = false;
    this.webGpuPostPass?.dispose();
    this.webGpuPostPass = null;
    this.webGpuSubmitSeq = 0;
    this.webGpuLastEmittedSeq = 0;
    this.webGpuReadbackWriteIdx = 0;

    for (const slot of this.webGpuReadbackSlots) {
      if (slot.buffer) {
        try {
          slot.buffer.destroy();
        } catch {
          // ignore already-destroyed GPUBuffer
        }
        slot.buffer = null;
        slot.size = 0;
        slot.device = null;
        slot.inFlight = false;
      }
    }

    this.disposeWebGl2PboRing();
    this.hdrRenderTarget?.dispose();
    this.hdrRenderTarget = null;
    this.ldrRenderTarget?.dispose();
    this.ldrRenderTarget = null;
    this.bayerRenderTarget?.dispose();
    this.bayerRenderTarget = null;
    this.webGpuHdrTarget?.dispose();
    this.webGpuHdrTarget = null;
    this.webGpuLdrTarget?.dispose();
    this.webGpuLdrTarget = null;
    this.webGpuBayerTarget?.dispose();
    this.webGpuBayerTarget = null;

    this.pixelBuf = null;
    this.flippedBuf = null;
    this.bayerBuf = null;
    this.bayerReadBuf = null;
    this.captureCanvas = null;
    this.captureCtx = null;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.closeH264Encoder();
    this.disposeCaptureBuffers();
    this.disposeWebGlPostPass();
    this.bandwidthWindow.length = 0;
  }
}

function getWebGl2PboContext(renderer: THREE.WebGLRenderer): WebGL2RenderingContext | null {
  if (typeof renderer.getContext !== 'function') return null;
  const ctx = renderer.getContext() as Partial<WebGL2RenderingContext> | null;
  if (
    !ctx ||
    typeof ctx.PIXEL_PACK_BUFFER !== 'number' ||
    typeof ctx.STREAM_READ !== 'number' ||
    typeof ctx.SYNC_GPU_COMMANDS_COMPLETE !== 'number' ||
    typeof ctx.fenceSync !== 'function' ||
    typeof ctx.clientWaitSync !== 'function' ||
    typeof ctx.deleteSync !== 'function' ||
    typeof ctx.createBuffer !== 'function' ||
    typeof ctx.bindBuffer !== 'function' ||
    typeof ctx.bufferData !== 'function' ||
    typeof ctx.deleteBuffer !== 'function' ||
    typeof ctx.readPixels !== 'function' ||
    typeof ctx.getBufferSubData !== 'function' ||
    typeof ctx.flush !== 'function'
  ) {
    return null;
  }
  return ctx as WebGL2RenderingContext;
}

function normalizeHdrReadbackView(
  view: ArrayBufferView,
  w: number,
  h: number,
): Uint16Array | Float32Array | Uint8Array | Uint8ClampedArray {
  if (
    view instanceof Uint16Array ||
    view instanceof Float32Array ||
    view instanceof Uint8Array ||
    view instanceof Uint8ClampedArray
  ) {
    return view;
  }
  if (view.byteLength >= w * h * 16) {
    return new Float32Array(view.buffer, view.byteOffset, view.byteLength / 4);
  }
  if (view.byteLength >= w * h * 8) {
    return new Uint16Array(view.buffer, view.byteOffset, view.byteLength / 2);
  }
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}
