import * as THREE from 'three';
import type { QualityPreset, RenderQualityConfig } from '@/contracts';

export const STUDIO_BG_HEX = 0x05080d;
// ACES-calibrated linear scene colors displaying as sRGB #142031 (zenith) -> #384557 (horizon)
export const LAB_ZENITH_HEX = 0x2a3544;
export const LAB_HORIZON_HEX = 0x444f5c;

export function shadowMapSizeForPreset(preset: QualityPreset): number {
  if (preset === 'low') return 1024;
  return preset === 'ultra' ? 4096 : 2048;
}

// Own the broadcast lighting rig and the key light's shadow camera.
// Environment textures and material bindings have an independent lifetime.
export class ArenaLights {
  private readonly keyLight: THREE.DirectionalLight;
  private readonly rimLightA: THREE.DirectionalLight;
  private readonly rimLightB: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly courtFixtures: THREE.PointLight[] = [];
  private static readonly COURT_FIXTURE_OFFSETS = [-9.0, 0.0, 9.0] as const;

  constructor(private readonly scene: THREE.Scene, private readonly isWebGpu: boolean) {
    this.scene.background = new THREE.Color(STUDIO_BG_HEX);

    // Near-vertical shadow-casting overhead key (~1.5 deg tilt -> <9cm drop shadow) + opposing softbox rims
    this.hemiLight = new THREE.HemisphereLight(0xc4dcff, 0x161f2e, 0.24);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xf0f6ff, 2.55);
    this.keyLight.position.set(0.45, 22.0, 0.35);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.bias = -0.00035;
    this.keyLight.shadow.normalBias = 0.022;
    this.keyLight.shadow.radius = 3.2;
    this.keyLight.shadow.camera.near = 4.0;
    this.keyLight.shadow.camera.far = 28.0;
    this.scene.add(this.keyLight, this.keyLight.target);

    this.rimLightA = new THREE.DirectionalLight(0xe4f0ff, 0.62);
    this.rimLightA.position.set(-10.0, 9.5, 14.0);
    this.rimLightA.castShadow = false;
    this.scene.add(this.rimLightA);

    this.rimLightB = new THREE.DirectionalLight(0xbcd8ff, 0.56);
    this.rimLightB.position.set(12.0, 9.0, -11.0);
    this.rimLightB.castShadow = false;
    this.scene.add(this.rimLightB);

    // Overhead ceiling truss pool fixtures at native truss height (y = 8.83m), naturally rolling off over grandstands
    for (const x of ArenaLights.COURT_FIXTURE_OFFSETS) {
      const fixture = new THREE.PointLight(0xedf4ff, 34, 18.0, 2.0);
      fixture.position.set(x, 8.83, 0);
      fixture.castShadow = false;
      this.scene.add(fixture);
      this.courtFixtures.push(fixture);
    }
  }

  private applyLightingCalibration(isLabFlat: boolean): void {
    this.hemiLight.intensity = isLabFlat ? 0.36 : 0.24;
    this.keyLight.intensity = isLabFlat ? 2.45 : 2.55;
    this.rimLightA.intensity = isLabFlat ? 0.36 : 0.62;
    this.rimLightB.intensity = isLabFlat ? 0.24 : 0.56;
    for (const fixture of this.courtFixtures) fixture.intensity = isLabFlat ? 0 : 34;
  }

  private applyShadowCalibration(preset: QualityPreset): void {
    this.keyLight.shadow.normalBias = preset === 'ultra' ? 0.014 : 0.022;
    this.keyLight.shadow.radius = preset === 'ultra' ? 2.4 : 3.2;
  }

  /** Reserve a WebGL target before the swap. WebGPU's ShadowNode owns its target
   * and must resize it in place during the preceding warm frame. */
  prepareShadowSize(quality: RenderQualityConfig, renderer: THREE.WebGLRenderer | null) {
    const shadow = this.keyLight.shadow;
    const size = shadowMapSizeForPreset(quality.preset);
    if (size === shadow.mapSize.x) return;
    const resize = (value: number) => {
      shadow.mapSize.set(value, value);
      shadow.needsUpdate = true;
    };
    if (this.isWebGpu) {
      const previous = shadow.mapSize.x;
      resize(size);
      return { cancel: () => resize(previous) };
    }
    if (!renderer || !shadow.map || size > renderer.capabilities.maxTextureSize) return;
    const target = shadow.map.clone();
    target.setSize(size, size);
    try {
      renderer.initRenderTarget(target);
    } catch (error) {
      target.dispose();
      throw error;
    }
    return {
      cancel: () => target.dispose(),
      commit: () => {
        shadow.map?.dispose();
        shadow.map = target;
        resize(size);
        shadow.camera.updateProjectionMatrix();
      },
    };
  }

  applyQuality(
    quality: RenderQualityConfig,
    isLabFlat: boolean,
    arenaHalfW: number,
    arenaHalfD: number,
    centerX = 0,
    centerZ = 0,
  ): void {
    // Keep the shadow shader variant stable when disabling shadows.
    this.keyLight.castShadow = true;
    const shadow = this.keyLight.shadow;
    shadow.intensity = quality.shadows ? 1.0 : 0.0;
    shadow.autoUpdate = quality.shadows;
    if (quality.shadows) shadow.needsUpdate = true;
    this.applyShadowCalibration(quality.preset);

    const mapSize = shadowMapSizeForPreset(quality.preset);
    if (shadow.mapSize.x !== mapSize) {
      shadow.mapSize.set(mapSize, mapSize);
      // WebGPU's ShadowNode owns the depth and color textures and resizes
      // them in place. WebGL needs a fresh target at the new size.
      if (!this.isWebGpu && shadow.map) {
        shadow.map.dispose();
        shadow.map = null;
      }
      shadow.needsUpdate = true;
    }
    this.updateShadowFrustum(isLabFlat, arenaHalfW, arenaHalfD, centerX, centerZ);
    this.applyLightingCalibration(isLabFlat);
  }

  configureLightingMode(isLabFlat: boolean): void {
    this.scene.background = new THREE.Color(isLabFlat ? LAB_ZENITH_HEX : STUDIO_BG_HEX);
    this.scene.fog = isLabFlat ? new THREE.Fog(LAB_HORIZON_HEX, 36, 115) : null;
    this.applyLightingCalibration(isLabFlat);
  }

  updateShadowFrustum(
    isLabFlat: boolean,
    arenaHalfW: number,
    arenaHalfD: number,
    centerX = 0,
    centerZ = 0,
  ): void {
    const cam = this.keyLight.shadow.camera;
    const padX = isLabFlat ? 16 : Math.max(6, arenaHalfW + 1.4);
    const padZ = isLabFlat ? 16 : Math.max(6, arenaHalfD + 1.4);
    cam.left = -padX;
    cam.right = padX;
    cam.top = padZ;
    cam.bottom = -padZ;
    cam.near = 4.0;
    cam.far = 28.0;
    cam.updateProjectionMatrix();

    this.keyLight.position.set(
      centerX + (isLabFlat ? 0.60 : 0.45),
      isLabFlat ? 18.0 : 22.0,
      centerZ + (isLabFlat ? 0.50 : 0.35),
    );
    this.keyLight.target.position.set(centerX, 0, centerZ);
    this.keyLight.target.updateMatrixWorld();

    if (!isLabFlat) {
      for (let i = 0; i < this.courtFixtures.length; i++) {
        this.courtFixtures[i].position.set(
          centerX + ArenaLights.COURT_FIXTURE_OFFSETS[i],
          8.83,
          centerZ,
        );
      }
    }
  }

  dispose(): void {
    this.scene.fog = null;

    this.keyLight.shadow.map?.dispose();
    this.keyLight.shadow.map = null;
    this.scene.remove(
      this.keyLight,
      this.keyLight.target,
      this.rimLightA,
      this.rimLightB,
      this.hemiLight,
    );
    this.keyLight.dispose();
    this.rimLightA.dispose();
    this.rimLightB.dispose();
    this.hemiLight.dispose();

    for (const f of this.courtFixtures) {
      this.scene.remove(f);
      f.dispose();
    }
    this.courtFixtures.length = 0;
  }
}
