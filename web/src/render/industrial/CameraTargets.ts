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

const LDR_TARGET_OPTIONS = {
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  format: THREE.RGBAFormat,
  type: THREE.UnsignedByteType,
  colorSpace: THREE.NoColorSpace,
  depthBuffer: false,
  stencilBuffer: false,
} satisfies THREE.RenderTargetOptions;

/** One set of targets and top-down CPU buffers per resolution, sample count and render device.
 * Output targets and CPU staging buffers are allocated lazily per active codec/readback mode
 * to avoid ~15-20 MiB of idle allocations when streaming BayerRG8 or async PBO/WebGPU paths. */
export class CameraTargets<T extends THREE.RenderTarget = THREE.RenderTarget> {
  readonly hdr: T;
  private readonly TargetCtor: TargetConstructor<T>;
  private readonly canPackBayer: boolean;
  private _ldr: T | null = null;
  private _packed: T | null = null;
  private _rgba: Uint8ClampedArray<ArrayBuffer> | null = null;
  private _bayer: Uint8Array<ArrayBuffer> | null = null;
  private released = false;

  constructor(Target: TargetConstructor<T>, readonly width: number, readonly height: number, samples: number) {
    this.TargetCtor = Target;
    this.canPackBayer = (width & 3) === 0 && (height & 1) === 0;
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
  }

  // Write sRGB bytes once. A color-managed RGBA8 target would apply the transfer twice.
  get ldr(): T {
    return (this._ldr ??= new this.TargetCtor(this.width, this.height, LDR_TARGET_OPTIONS));
  }

  get packed(): T | null {
    if (!this.canPackBayer) return null;
    return (this._packed ??= new this.TargetCtor(this.width >> 2, this.height, {
      ...LDR_TARGET_OPTIONS,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    }));
  }

  /** Test whether the readback target is the already-allocated packed Bayer target without lazily allocating it. */
  isPackedTarget(target: THREE.RenderTarget): boolean {
    return this._packed !== null && target === this._packed;
  }

  get rgba(): Uint8ClampedArray<ArrayBuffer> {
    return (this._rgba ??= new Uint8ClampedArray(this.width * this.height * 4));
  }

  get bayer(): Uint8Array<ArrayBuffer> {
    return (this._bayer ??= new Uint8Array(this.width * this.height));
  }

  get disposed(): boolean { return this.released; }

  matches(width: number, height: number, samples: number): boolean {
    return this.width === width && this.height === height && this.hdr.samples === samples;
  }

  dispose(): void {
    this.released = true;
    this.hdr.dispose();
    this._ldr?.dispose();
    this._packed?.dispose();
    this._ldr = null;
    this._packed = null;
    this._rgba = null;
    this._bayer = null;
  }
}

export interface HiddenObjectRecord {
  object: THREE.Object3D;
  prevVisible: boolean;
}

export interface SavedShadowUpdates {
  rendererAutoUpdate?: boolean;
  lights: Array<{ shadow: THREE.LightShadow; autoUpdate: boolean }>;
}

/** Reuse the main viewport's shadow map during the offscreen industrial pass instead of re-baking 4096^2 maps. */
export function pauseShadowUpdatesForIndustrialPass(
  scene: THREE.Scene,
  renderer: { shadowMap?: { autoUpdate?: boolean } },
  saved: SavedShadowUpdates,
): void {
  saved.rendererAutoUpdate = renderer.shadowMap?.autoUpdate;
  if (renderer.shadowMap) renderer.shadowMap.autoUpdate = false;
  saved.lights.length = 0;
  for (let i = 0; i < scene.children.length; i++) {
    const child = scene.children[i] as THREE.Light & { shadow?: THREE.LightShadow };
    if (child.isLight && child.castShadow && child.shadow) {
      saved.lights.push({ shadow: child.shadow, autoUpdate: child.shadow.autoUpdate });
      child.shadow.autoUpdate = false;
    }
  }
}

export function restoreShadowUpdatesForIndustrialPass(
  renderer: { shadowMap?: { autoUpdate?: boolean } },
  saved: SavedShadowUpdates,
): void {
  if (renderer.shadowMap && saved.rendererAutoUpdate !== undefined) {
    renderer.shadowMap.autoUpdate = saved.rendererAutoUpdate;
  }
  for (let i = 0; i < saved.lights.length; i++) {
    saved.lights[i].shadow.autoUpdate = saved.lights[i].autoUpdate;
  }
  saved.lights.length = 0;
}

const SKIPPED_INDUSTRIAL_ROOTS = new Set([
  'ArenaRoot',
  'VenueRoot',
  'PropsRoot',
  'ProjectilesRoot',
]);

function visitIndustrialFilter(
  obj: THREE.Object3D,
  localRobotId: number | null | undefined,
  selfName: string | null,
  hidden: HiddenObjectRecord[],
): void {
  const ud = obj.userData as Record<string, unknown> | undefined;
  const isExcludedTag = ud?.excludeFromIndustrialCamera === true;
  const isSelfRobot =
    typeof localRobotId === 'number'
      ? ud?.robotId === localRobotId || (selfName !== null && obj.name === selfName)
      : localRobotId === undefined && ud?.isLocalPlayer === true;

  if (isExcludedTag || isSelfRobot) {
    if (obj.visible) {
      hidden.push({ object: obj, prevVisible: true });
      obj.visible = false;
    }
    return;
  }
  if (!obj.visible || ud?.industrialCameraSkipSubtree === true) return;
  const children = obj.children;
  for (let i = 0; i < children.length; i++) {
    visitIndustrialFilter(children[i], localRobotId, selfName, hidden);
  }
}

/**
 * Hide all non-camera HUD/overlay objects (`userData.excludeFromIndustrialCamera === true`) and
 * the local self-robot mesh/group (`localRobotId` / `userData.robotId` / `Robot_<id>`) before
 * rendering the offscreen industrial camera pass. Skips static arena/venue/prop/projectile subtrees
 * to avoid 60 FPS full-scene traversal, and returns exact prior-visibility records so
 * `restoreHiddenObjects` never flips already-hidden objects back to `visible = true`.
 */
export function hideExcludedObjectsForIndustrialPass(
  scene: THREE.Scene,
  localRobotId?: number | null,
  out?: HiddenObjectRecord[],
): HiddenObjectRecord[] {
  const hidden = out ?? [];
  hidden.length = 0;
  const selfName = typeof localRobotId === 'number' ? `Robot_${localRobotId}` : null;

  const topLevel = scene.children;
  for (let i = 0; i < topLevel.length; i++) {
    const child = topLevel[i];
    if ((child as THREE.Light).isLight) continue;
    const ud = child.userData as Record<string, unknown> | undefined;
    if (SKIPPED_INDUSTRIAL_ROOTS.has(child.name) && ud?.excludeFromIndustrialCamera !== true) {
      continue;
    }
    visitIndustrialFilter(child, localRobotId, selfName, hidden);
  }

  return hidden;
}

/** Restore exact prior `.visible` state for every object toggled by `hideExcludedObjectsForIndustrialPass`. */
export function restoreHiddenObjects(records: readonly HiddenObjectRecord[]): void {
  for (let i = records.length - 1; i >= 0; i--) {
    records[i].object.visible = records[i].prevVisible;
  }
}
