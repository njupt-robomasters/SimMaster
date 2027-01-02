import * as THREE from 'three';
import type {
  CameraImagingPreset,
  IIndustrialCameraSource,
  IndustrialCameraConfig,
  IndustrialFramePacket,
  RenderCameraPose,
} from '@/contracts';
import type { ProjectileTrailRenderer } from './ProjectileTrailRenderer';
import { mujocoCameraToThree } from './CoordinateTransform';
import { resolveIndustrialGradingParams } from './industrial/CameraGrading';
import { CameraTargets } from './industrial/CameraTargets';
import { IndustrialFrameEncoder } from './industrial/IndustrialFrameEncoder';
import { WebGlCamera, WebGlCameraTargets } from './industrial/WebGlCamera';
import { WebGpuCamera } from './industrial/WebGpuCamera';
import type { WebGpuOffscreenCaptureHandle } from './industrial/WebGpuFormat';

export {
  acesFilmicToneMapRgb, computeIndustrialCameraExposure, gradeLinearHdrPixelToSrgb,
  linearToSrgbChannel, packRgbaToBayerRg8, resolveIndustrialGradingParams, toneMapLinearHdrToSrgbRgba,
  type IndustrialGradingParams,
} from './industrial/CameraGrading';
export {
  hideExcludedObjectsForIndustrialPass, restoreHiddenObjects, type HiddenObjectRecord,
} from './industrial/CameraTargets';
export {
  INDUSTRIAL_POST_VERTEX_SHADER, INDUSTRIAL_POST_FRAGMENT_SHADER, INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER,
} from './industrial/WebGlShaders';
export {
  computeWebGpuCopyLayout, resolveWebGpuTexelFormat, unpackAlignedWebGpuRows,
  type WebGpuBackendLike, type WebGpuBackendTextureDataLike, type WebGpuBufferLike, type WebGpuCommandEncoderLike,
  type WebGpuCopyLayout, type WebGpuDeviceLike, type WebGpuOffscreenCaptureHandle, type WebGpuTexelFormatInfo,
} from './industrial/WebGpuFormat';

const DEFAULT_INDUSTRIAL_CONFIG: IndustrialCameraConfig = {
  enabled: false,
  width: 640,
  height: 480,
  targetFps: 30,
  codec: 'mjpeg',
  jpegQuality: 0.82,
  exposureEv: -3.0,
};

interface BandwidthSample {
  timeMs: number;
  bytes: number;
}

type FrameListener = (packet: IndustrialFramePacket) => void;

/** Shares the scene and lighting with the viewport, with independent exposure, ISP and output cadence. */
export class IndustrialCameraStreamer implements IIndustrialCameraSource {
  private config: IndustrialCameraConfig = { ...DEFAULT_INDUSTRIAL_CONFIG };
  private readonly listeners = new Set<FrameListener>();
  private readonly camera = new THREE.PerspectiveCamera(60, 4 / 3, 0.04, 150);
  private readonly encoder = new IndustrialFrameEncoder(() => this.config, packet => this.emitPacket(packet));
  private readonly gl = new WebGlCamera(this.encoder);
  private readonly gpu = new WebGpuCamera(this.encoder);
  private targets: CameraTargets | null = null;
  private nextCaptureTimeMs = 0;
  private canAcceptFrame: (() => boolean) | null = null;
  private readonly bandwidthWindow: BandwidthSample[] = [];
  private disposed = false;

  setBackpressureGate(predicate: (() => boolean) | null): void {
    this.canAcceptFrame = predicate;
  }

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
    this.gpu.retryOffscreen();

    if (sizeChanged || !config.enabled) {
      this.nextCaptureTimeMs = 0;
      this.disposeCaptureBuffers();
      this.encoder.closeH264Encoder();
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
  ): boolean {
    if (this.disposed || !this.config.enabled || this.listeners.size === 0) return false;

    // Drain prior WebGL transfers on every draw, even when the next exposure isn't due.
    if (sharedWebGlRenderer && this.targets instanceof WebGlCameraTargets) {
      this.gl.poll(sharedWebGlRenderer, this.targets);
    }
    if (this.encoder.busy || this.gpu.busy) return false;
    if (this.canAcceptFrame && !this.canAcceptFrame()) return false;

    const minIntervalMs = 1000 / this.config.targetFps;
    const jitterToleranceMs = Math.min(2.0, minIntervalMs * 0.08);
    if (this.nextCaptureTimeMs > 0 && nowMs < this.nextCaptureTimeMs - jitterToleranceMs) {
      return false;
    }

    const w = this.config.width;
    const h = this.config.height;

    mujocoCameraToThree(pose, this.camera);
    if (Math.abs(this.camera.aspect - w / h) > 1e-4) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }

    if (!this.targets?.matches(w, h, samples) ||
      (this.targets instanceof WebGlCameraTargets) !== Boolean(sharedWebGlRenderer)) {
      this.disposeCaptureBuffers();
      this.targets = sharedWebGlRenderer
        ? new WebGlCameraTargets(w, h, samples)
        : new CameraTargets(THREE.RenderTarget, w, h, samples);
    }

    const hasCaptureDevice = Boolean((sharedWebGlRenderer && this.targets instanceof WebGlCameraTargets) || webGpuCapture);
    if (!hasCaptureDevice) return false;

    const reexposedTrails = Boolean(
      projectiles && (projectiles.activeStreakCount > 0 || projectiles.activeHeavyStreakCount > 0),
    );
    if (reexposedTrails) {
      projectiles!.exposeTrails(this.camera.position, aimbotImaging, this.camera);
    }
    prepareView?.(this.camera);

    const frame = {
      scene, camera: this.camera, localRobotId, nowMs,
      grading: resolveIndustrialGradingParams(aimbotImaging, this.config.exposureEv),
      timestampNs: BigInt(Math.round(nowMs * 1_000_000)),
    };
    let captured = false;
    if (sharedWebGlRenderer && this.targets instanceof WebGlCameraTargets) {
      captured = this.gl.capture(frame, sharedWebGlRenderer, this.targets);
    } else if (webGpuCapture) {
      captured = this.gpu.capture(frame, webGpuCapture, this.targets);
    }
    if (captured) {
      // Phase-accumulator cadence: preserve sub-ms VSync residual instead of drifting to nowMs.
      if (this.nextCaptureTimeMs <= 0 || nowMs - this.nextCaptureTimeMs > minIntervalMs * 2) {
        this.nextCaptureTimeMs = nowMs + minIntervalMs;
      } else {
        this.nextCaptureTimeMs += minIntervalMs;
      }
    }
    return reexposedTrails;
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

  private disposeCaptureBuffers(): void {
    this.gpu.reset();
    this.gl.reset();
    this.targets?.dispose();
    this.targets = null;
    this.encoder.releaseCanvas();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.encoder.dispose();
    this.gpu.reset();
    this.gl.dispose();
    this.targets?.dispose();
    this.targets = null;
    this.bandwidthWindow.length = 0;
  }
}
