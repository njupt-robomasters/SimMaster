import * as THREE from 'three';
import type { IndustrialGradingParams } from './CameraGrading';

export interface CaptureTime {
  nowMs: number;
  timestampNs: bigint;
}

export interface CameraFrame extends CaptureTime {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  grading: IndustrialGradingParams;
  localRobotId?: number | null;
}

type TargetConstructor<T> = new(width: number, height: number, options: THREE.RenderTargetOptions) => T;

/** One set of targets and top-down CPU buffers per resolution, sample count and render device. */
export class CameraTargets<T extends THREE.RenderTarget = THREE.RenderTarget> {
  readonly hdr: T;
  readonly ldr: T;
  readonly packed: T | null;
  readonly rgba: Uint8ClampedArray<ArrayBuffer>;
  readonly bayer: Uint8Array<ArrayBuffer>;
  private released = false;

  constructor(Target: TargetConstructor<T>, readonly width: number, readonly height: number, samples: number) {
    this.hdr = new Target(width, height, {
      samples,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      colorSpace: THREE.LinearSRGBColorSpace,
      depthBuffer: true,
      stencilBuffer: false,
    });
    // Write sRGB bytes once. A color-managed RGBA8 target would apply the transfer twice.
    const ldr = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      colorSpace: THREE.NoColorSpace,
      depthBuffer: false,
      stencilBuffer: false,
    } satisfies THREE.RenderTargetOptions;
    this.ldr = new Target(width, height, ldr);
    this.packed = (width & 3) === 0 && (height & 1) === 0
      ? new Target(width >> 2, height, {
          ...ldr, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        })
      : null;
    this.rgba = new Uint8ClampedArray(width * height * 4);
    this.bayer = new Uint8Array(width * height);
  }

  get disposed(): boolean { return this.released; }

  matches(width: number, height: number, samples: number): boolean {
    return this.width === width && this.height === height && this.hdr.samples === samples;
  }

  dispose(): void {
    this.released = true;
    this.hdr.dispose();
    this.ldr.dispose();
    this.packed?.dispose();
  }
}

export interface HiddenObjectRecord {
  object: THREE.Object3D;
  prevVisible: boolean;
}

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
