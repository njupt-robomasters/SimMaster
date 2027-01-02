import type * as THREE from 'three';
import type { CameraTargets, CaptureTime } from './CameraTargets';
import type { IndustrialFrameEncoder } from './IndustrialFrameEncoder';

interface Slot extends CaptureTime {
  buffer: WebGLBuffer;
  sync: WebGLSync | null;
}

/** Poll completion without blocking. A busy pair drops the next capture, never the live frame. */
export class WebGlPixelReadback {
  private gl: WebGL2RenderingContext | null = null;
  private slots: Slot[] = [];
  private writeIndex = 0;
  private width = 0;
  private height = 0;
  private packed = false;

  prepare(renderer: THREE.WebGLRenderer, targets: CameraTargets, packed: boolean): 'busy' | 'sync' | 'pbo' {
    const gl = getWebGl2PboContext(renderer);
    if (!gl) return 'sync';
    this.allocate(gl, targets.width, targets.height, packed);
    if (this.slots.length !== 2) return 'sync';
    return this.slots[this.writeIndex].sync ? 'busy' : 'pbo';
  }

  /** Returns false if fence creation failed and the caller needs a synchronous read. */
  submit(time: CaptureTime): boolean {
    const gl = this.gl!;
    const slot = this.slots[this.writeIndex];
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.buffer);
    try {
      gl.readPixels(0, 0, this.packed ? this.width >> 2 : this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    slot.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!slot.sync) return false;
    slot.nowMs = time.nowMs;
    slot.timestampNs = time.timestampNs;
    this.writeIndex = 1 - this.writeIndex;
    gl.flush();
    return true;
  }

  poll(renderer: THREE.WebGLRenderer, targets: CameraTargets, encoder: IndustrialFrameEncoder): void {
    if (!this.slots.length) return;
    const gl = getWebGl2PboContext(renderer);
    if (!gl || gl !== this.gl) return;
    // The write position is the older slot when both are in flight. If both slots finished
    // during a main-thread hiccup, drop the older frame and emit only the latest snapshot.
    const olderIndex = this.writeIndex;
    const newerIndex = 1 - this.writeIndex;
    let readySlot: Slot | null = null;
    for (const index of [olderIndex, newerIndex]) {
      const slot = this.slots[index];
      if (!slot.sync) continue;
      const status = gl.clientWaitSync(slot.sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) continue;
      gl.deleteSync(slot.sync);
      slot.sync = null;
      if (status === gl.WAIT_FAILED) continue;
      readySlot = slot;
    }
    if (!readySlot || encoder.busy || targets.disposed) return;
    if (this.width !== targets.width || this.height !== targets.height) return;
    const dst = this.packed ? targets.bayer : targets.rgba;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, readySlot.buffer);
    try {
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst, 0, dst.byteLength);
    } finally {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    }
    if (this.packed) encoder.emitBayer(targets, readySlot);
    else encoder.emitRgba(targets, readySlot);
  }

  private allocate(
    gl: WebGL2RenderingContext,
    w: number,
    h: number,
    packedBayer: boolean,
  ): void {
    if (
      this.gl === gl &&
      this.slots.length === 2 &&
      this.width === w &&
      this.height === h &&
      this.packed === packedBayer
    ) {
      return;
    }
    this.reset();
    const byteLength = packedBayer ? w * h : w * h * 4;
    const slots: Slot[] = [];
    for (let i = 0; i < 2; i++) {
      const buffer = gl.createBuffer();
      if (!buffer) {
        for (const created of slots) gl.deleteBuffer(created.buffer);
        return;
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
      slots.push({ buffer, sync: null, nowMs: 0, timestampNs: 0n });
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.gl = gl;
    this.slots = slots;
    this.writeIndex = 0;
    this.width = w;
    this.height = h;
    this.packed = packedBayer;
  }

  reset(): void {
    const gl = this.gl;
    if (gl && this.slots.length > 0) {
      for (const slot of this.slots) {
        try {
          if (slot.sync) gl.deleteSync(slot.sync);
        } catch { /* intentionally ignored: context-lost sync deletion errors */ }
        try {
          gl.deleteBuffer(slot.buffer);
        } catch { /* intentionally ignored: context-lost buffer deletion errors */ }
      }
    }
    this.slots = [];
    this.gl = null;
    this.writeIndex = 0;
    this.width = 0;
    this.height = 0;
    this.packed = false;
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
