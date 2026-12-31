import type * as THREE from 'three';
import type { IndustrialGradingParams } from './CameraGrading';
import {
  hideExcludedObjectsForIndustrialPass, restoreHiddenObjects,
  type CameraFrame, type CameraTargets, type CaptureTime,
} from './CameraTargets';
import type { IndustrialFrameEncoder } from './IndustrialFrameEncoder';
import { WebGpuCameraPost, type WebGpuPostPassHandle } from './WebGpuCameraPost';
import type { WebGpuBackendLike, WebGpuOffscreenCaptureHandle } from './WebGpuFormat';
import { copyWebGpuRows, WebGpuReadback } from './WebGpuReadback';

type Renderer = WebGpuOffscreenCaptureHandle['renderer'];

/** A raw stream can overlap two DMA transfers. Encoded and fallback reads run one at a time. */
export class WebGpuCamera {
  private readonly post = new WebGpuCameraPost();
  private readonly readback = new WebGpuReadback();
  private offscreenFailed = false;
  private pending = false;
  private submitted = 0;
  private lastEmitted = 0;

  constructor(private readonly encoder: IndustrialFrameEncoder) {}

  get busy(): boolean { return this.pending; }

  retryOffscreen(): void { this.offscreenFailed = false; }

  reset(): void {
    this.post.reset();
    this.readback.reset();
    this.pending = false;
    this.submitted = 0;
    this.lastEmitted = 0;
  }

  capture(frame: CameraFrame, handle: WebGpuOffscreenCaptureHandle, targets: CameraTargets): void {
    const r = handle.renderer;
    const native = r.backend?.isWebGPUBackend === true;
    const direct = native && r.backend?.device && typeof r.backend.get === 'function' ? r.backend : null;
    const canRead = direct || typeof r.readRenderTargetPixelsAsync === 'function';
    if (!this.offscreenFailed && typeof r.setRenderTarget === 'function' && canRead) {
      const raw = this.encoder.codec === 'rgba' || this.encoder.codec === 'bayer_rg8';
      const overlap = !!direct && raw;
      if (overlap && this.readback.busy) return;

      const post = native ? this.post.get(targets.hdr.texture) : null;
      const prevTarget = r.getRenderTarget?.() ?? null;
      const prevExposure = r.toneMappingExposure;
      const prevToneMapping = r.toneMapping;
      const hidden = hideExcludedObjectsForIndustrialPass(frame.scene, frame.localRobotId);
      let readTarget = targets.hdr;
      try {
        r.setRenderTarget(targets.hdr);
        r.render(frame.scene, frame.camera);
        if (post) readTarget = this.grade(r, targets, post, frame.grading);
      } catch {
        this.offscreenFailed = true;
      } finally {
        restoreHiddenObjects(hidden);
        r.setRenderTarget(prevTarget);
        r.toneMapping = prevToneMapping;
        r.toneMappingExposure = prevExposure;
      }

      if (!this.offscreenFailed && this.submit(r, direct, overlap, targets, readTarget, frame)) return;
    }
    this.encoder.emitPreview(handle, targets, frame);
  }

  private grade(
    renderer: Renderer,
    targets: CameraTargets,
    post: WebGpuPostPassHandle,
    grading: IndustrialGradingParams,
  ): THREE.RenderTarget {
    try {
      post.exposureUniform.value = grading.exposure;
      post.temperatureUniform.value = grading.temperature;
      post.tintUniform.value = grading.tint;
      post.gammaUniform.value = grading.gamma;
      post.saturationUniform.value = grading.saturation;
      post.contrastUniform.value = grading.contrast;
      if (this.encoder.codec === 'bayer_rg8' && targets.packed && post.renderBayer) {
        if (post.invWidthUniform) post.invWidthUniform.value = 1 / targets.width;
        if (post.heightUniform) post.heightUniform.value = targets.height;
        renderer.setRenderTarget!(targets.packed);
        post.renderBayer(renderer);
        return targets.packed;
      }
      renderer.setRenderTarget!(targets.ldr);
      post.render(renderer);
      return targets.ldr;
    } catch {
      // Grade the untouched HDR pixels on the CPU if the device rejects the TSL pass.
      this.post.disable();
      return targets.hdr;
    }
  }

  private submit(
    renderer: Renderer,
    direct: WebGpuBackendLike | null,
    overlap: boolean,
    targets: CameraTargets,
    readTarget: THREE.RenderTarget,
    { grading, nowMs, timestampNs }: CameraFrame,
  ): boolean {
    const time = { nowMs, timestampNs };
    const seq = ++this.submitted;
    if (!overlap) this.pending = true;
    const transfer = direct && this.readback.readAligned(direct, targets, readTarget, grading);
    if (transfer) {
      void transfer.then(ready => {
        if (targets.disposed) return;
        if (ready && seq > this.lastEmitted) {
          this.lastEmitted = seq;
          this.emit(targets, readTarget, time);
        }
        if (!overlap && !targets.disposed) this.pending = false;
      }).catch(() => this.failRead(targets, overlap));
      return true;
    }

    if (typeof renderer.readRenderTargetPixelsAsync === 'function') {
      this.pending = true;
      void renderer.readRenderTargetPixelsAsync(readTarget, 0, 0, readTarget.width, targets.height)
        .then(view => {
          if (targets.disposed) return;
          if (copyWebGpuRows(view, targets, readTarget, grading)) this.emit(targets, readTarget, time);
          if (!targets.disposed) this.pending = false;
        }).catch(() => this.failRead(targets, false));
      return true;
    }

    if (!overlap) this.pending = false;
    return false;
  }

  private emit(targets: CameraTargets, readTarget: THREE.RenderTarget, time: CaptureTime): void {
    if (readTarget === targets.packed) this.encoder.emitBayer(targets, time);
    else this.encoder.emitRgba(targets, time);
  }

  private failRead(targets: CameraTargets, overlap: boolean): void {
    if (targets.disposed) return;
    this.offscreenFailed = true;
    if (!overlap) this.pending = false;
  }
}
