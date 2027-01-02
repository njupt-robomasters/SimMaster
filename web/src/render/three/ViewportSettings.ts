import * as THREE from 'three';
import { measureLogicalViewportSize } from '@/platform/PhoneViewport';
import type { CameraMode, RenderCameraPose, RenderQualityConfig } from '@/contracts';
import { mujocoCameraToThree } from '../CoordinateTransform';
import { selectVenueLayers } from '../scene/VenueLayers';
import type { WebGlPost } from '../WebGlPostPipeline';
import type { UnifiedRenderer } from './ThreeDevice';

export function copyQuality(quality: RenderQualityConfig): RenderQualityConfig {
  return {
    ...quality,
    mainImaging: { ...quality.mainImaging },
    aimbotImaging: { ...quality.aimbotImaging },
  };
}

/** Keep the sky dome and lab horizon visible for the shorter first-person and chase lenses. */
export function positionCamera(
  pose: RenderCameraPose,
  camera: THREE.PerspectiveCamera,
  mode?: CameraMode,
  centerX = 0,
  centerZ = 0,
): void {
  mujocoCameraToThree(pose, camera);
  selectVenueLayers(camera, mode, centerX, centerZ);
  if (camera.far < 240) {
    camera.far = 240;
    camera.updateProjectionMatrix();
  }
}

/** Preserve lit program cache keys. Toggle shadow intensity and updates, keeping castShadow fixed. */
export function applyShadows(
  scene: THREE.Scene, renderer: UnifiedRenderer, webgl: boolean, enabled: boolean, baked: boolean,
): void {
  for (const child of scene.children) {
    const light = child as THREE.Light & { shadow?: THREE.LightShadow };
    if (!light.isLight || !light.shadow || !light.castShadow) continue;
    light.shadow.intensity = enabled ? 1 : 0;
    light.shadow.autoUpdate = enabled;
    if (enabled || !baked || !light.shadow.map) light.shadow.needsUpdate = true;
  }
  const shadow = renderer.shadowMap;
  shadow.enabled = true;
  if (webgl || 'autoUpdate' in shadow) shadow.autoUpdate = enabled;
  if (webgl && (enabled || !baked)) shadow.needsUpdate = true;
}

function clampDpr(dpr: number): number {
  return Math.max(0.5, Math.min(2, dpr || 1));
}

/** Logical dimensions remain separate from the physical render target sizes. */
export class ViewportSize {
  private viewportWidth = 1280;
  private viewportHeight = 720;
  private viewportDpr = 1;
  private bufferSize = '';

  get width(): number { return this.viewportWidth; }
  get height(): number { return this.viewportHeight; }
  get dpr(): number { return this.viewportDpr; }

  measure(canvas: HTMLCanvasElement): void {
    const measured = measureLogicalViewportSize(canvas);
    this.viewportWidth = measured?.width ?? Math.max(1, Math.round(canvas.width || 1280));
    this.viewportHeight = measured?.height ?? Math.max(1, Math.round(canvas.height || 720));
    this.viewportDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  }

  // ResizeObserver does not report pure DPR changes after a zoom or monitor switch.
  changedDpr(): number | null {
    if (typeof window === 'undefined') return null;
    const live = clampDpr(window.devicePixelRatio);
    return Math.abs(live - this.dpr) > 1e-3 ? live : null;
  }

  pixelRatio(quality: RenderQualityConfig): number {
    return Math.min(2.25, this.dpr * THREE.MathUtils.clamp(quality.renderScale || 1, 0.5, 1.5));
  }

  resize(
    width: number, height: number, dpr: number, quality: RenderQualityConfig,
    renderer: UnifiedRenderer | null, camera: THREE.PerspectiveCamera, post?: WebGlPost | null,
  ): boolean {
    this.viewportWidth = Math.max(1, Math.round(width));
    this.viewportHeight = Math.max(1, Math.round(height));
    this.viewportDpr = clampDpr(dpr);
    const ratio = this.pixelRatio(quality);
    const key = [this.width, this.height, ratio].join('|');
    if (!renderer || key === this.bufferSize) return false;
    camera.aspect = this.width / this.height;
    camera.updateProjectionMatrix();
    // Three r175 offers an atomic resize, avoiding a second setSize inside setPixelRatio.
    if (renderer.setDrawingBufferSize) {
      renderer.setDrawingBufferSize(this.width, this.height, ratio);
    } else {
      renderer.setPixelRatio(ratio);
      renderer.setSize(this.width, this.height, false);
    }
    post?.resize(this.width * ratio, this.height * ratio);
    this.bufferSize = key;
    return true;
  }
}
