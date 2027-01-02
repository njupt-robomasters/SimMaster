import * as THREE from 'three';
import type { WebGpuTslModules } from './WebGpuCameraPost';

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
    shadowMap?: { autoUpdate?: boolean };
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
  modules?: WebGpuTslModules | null;
}

export function normalizeHdrReadbackView(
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
