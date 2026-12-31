import type * as THREE from 'three';
import type { CameraTargets } from './CameraTargets';
import { toneMapLinearHdrToSrgbRgba, type IndustrialGradingParams } from './CameraGrading';
import {
  computeWebGpuCopyLayout, normalizeHdrReadbackView, resolveWebGpuTexelFormat, unpackAlignedWebGpuRows,
  type WebGpuBackendLike, type WebGpuBufferLike, type WebGpuDeviceLike,
} from './WebGpuFormat';

const GPU_BUFFER_USAGE_MAP_READ =
  typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.MAP_READ : 0x0001;
const GPU_BUFFER_USAGE_COPY_DST =
  typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.COPY_DST : 0x0008;
const GPU_MAP_MODE_READ = typeof GPUMapMode !== 'undefined' ? GPUMapMode.READ : 0x0001;

interface WebGpuReadbackSlot {
  buffer: WebGpuBufferLike | null;
  size: number;
  device: WebGpuDeviceLike | null;
  inFlight: boolean;
}

/** WebGPU staging buffers must be large enough for the 256-byte pitch of every row. */
export class WebGpuReadback {
  private readonly slots: [WebGpuReadbackSlot, WebGpuReadbackSlot] = [
    { buffer: null, size: 0, device: null, inFlight: false },
    { buffer: null, size: 0, device: null, inFlight: false },
  ];
  private writeIndex = 0;

  get busy(): boolean { return this.freeSlot() < 0; }

  private freeSlot(): number {
    // Prefer an already-allocated free slot first (avoids allocating slot 1 when sequential frames never overlap),
    // otherwise take any free slot so consecutive overlapping frames double-buffer cleanly across slots 0 & 1!
    const preferred = this.writeIndex;
    const alt = 1 - preferred;
    const sPref = this.slots[preferred];
    const sAlt = this.slots[alt];
    if (!sPref.inFlight && sPref.buffer !== null) return preferred;
    if (!sAlt.inFlight && sAlt.buffer !== null) return alt;
    if (!sPref.inFlight) return preferred;
    if (!sAlt.inFlight) return alt;
    return -1;
  }

  private acquire(
    device: WebGpuDeviceLike,
    requiredSize: number,
  ): { buffer: WebGpuBufferLike; slotIndex: number } {
    const slotIndex = this.freeSlot();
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

    const slot = this.slots[slotIndex];
    this.writeIndex = 1 - slotIndex;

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

  readAligned(
    backend: WebGpuBackendLike,
    targets: CameraTargets,
    readTarget: THREE.RenderTarget,
    grading: IndustrialGradingParams,
  ): Promise<boolean> | null {
    const { width: fullWidth, height: h } = targets;
    const readWidth = readTarget.width;
    const device = backend.device;
    if (!device || typeof backend.get !== 'function') return null;

    const textureData = backend.get(readTarget.texture);
    const textureGPU = textureData?.texture;
    if (!textureGPU) return null;

    const gpuFormat =
      textureData.textureDescriptorGPU?.format ?? textureData.format ?? textureGPU.format;
    const fmt = resolveWebGpuTexelFormat(gpuFormat, readTarget.texture.type);
    const layout = computeWebGpuCopyLayout(readWidth, h, fmt.bytesPerTexel);

    const { buffer: readBuf, slotIndex } = this.acquire(device, layout.bufferSize);
    const releaseBuffer = () => {
      if (slotIndex >= 0 && this.slots[slotIndex].buffer === readBuf) {
        this.slots[slotIndex].inFlight = false;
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
        if (targets.disposed) return false;
        const mappedRange = readBuf.getMappedRange(0, layout.bufferSize);
        if (readTarget !== targets.hdr && fmt.kind === 'u8') {
          const dst = readTarget === targets.packed ? targets.bayer : targets.rgba;
          unpackAlignedWebGpuRows(
            new Uint8Array(mappedRange), dst, readWidth, h, fmt.bytesPerTexel, layout.bytesPerRow, fmt.isBgra,
          );
        } else {
          const src = fmt.kind === 'f32' ? new Float32Array(mappedRange)
            : fmt.kind === 'u16' ? new Uint16Array(mappedRange) : new Uint8Array(mappedRange);
          toneMapLinearHdrToSrgbRgba(
            src, targets.rgba, fullWidth, h, false, grading, layout.bytesPerRow / src.BYTES_PER_ELEMENT,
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

  reset(): void {
    this.writeIndex = 0;

    for (const slot of this.slots) {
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
  }
}

/** Adapt Three.js fallback readback. Some renderers return compact rows, others include padding. */
export function copyWebGpuRows(
  view: ArrayBufferView,
  targets: CameraTargets,
  readTarget: THREE.RenderTarget,
  grading: IndustrialGradingParams,
): boolean {
  const { width: w, height: h } = targets;
  if (readTarget === targets.hdr) {
    const hdrView = normalizeHdrReadbackView(view, w, h);
    const layout = computeWebGpuCopyLayout(w, h, hdrView.BYTES_PER_ELEMENT * 4);
    const stride = layout.bytesPerRow > layout.unpaddedBytesPerRow &&
      view.byteLength >= layout.bytesPerRow * (h - 1) + layout.unpaddedBytesPerRow
      ? layout.bytesPerRow / hdrView.BYTES_PER_ELEMENT : undefined;
    toneMapLinearHdrToSrgbRgba(hdrView, targets.rgba, w, h, false, grading, stride);
    return true;
  }
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const layout = computeWebGpuCopyLayout(readTarget.width, h, 4);
  if (readTarget === targets.packed) {
    unpackAlignedWebGpuRows(bytes, targets.bayer, readTarget.width, h, 4, layout.bytesPerRow);
  } else if (layout.bytesPerRow > layout.unpaddedBytesPerRow &&
    bytes.byteLength >= layout.bytesPerRow * (h - 1) + layout.unpaddedBytesPerRow) {
    unpackAlignedWebGpuRows(bytes, targets.rgba, w, h, 4, layout.bytesPerRow);
  } else {
    if (bytes.byteLength < targets.rgba.byteLength) return false;
    targets.rgba.set(bytes.subarray(0, targets.rgba.byteLength));
  }
  return true;
}
