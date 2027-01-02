import * as THREE from 'three';
import { assetManager } from '@/assets';
import { DEFAULT_VENUE_ID, venueForArena } from '@/contracts/ISimulationSession';
import {
  getArenaCoordinateFrame,
  type ArenaDecodeProgress,
  type CameraImagingPreset,
  type RenderProjectileState,
  type RenderPropState,
  type RenderQualityConfig,
} from '@/contracts';
import { ArenaEnvironmentAndLighting, type PmremGeneratorLike } from './ArenaEnvironmentAndLighting';
import { createEnergyRunePatterns, type EnergyRunePatterns } from './ArenaPropMaterials';
import type { AssetModelLoader } from './AssetModelLoader';
import { installColumnOptics } from './props/towerOptics';
import { ProjectileTrailRenderer } from './ProjectileTrailRenderer';
import { ArenaAssets, type ArenaAssetSource, type AssetManifestLite } from './scene/ArenaAssets';
import { ArenaContents, computeFieldHalfExtents, type ArenaFieldBounds } from './scene/ArenaContents';
import { ArenaSurfaces } from './scene/ArenaSurfaces';
import { disposeOwnedTexture } from './scene/FloorPrints';
import { LabFloor } from './scene/LabFloor';
import { SceneCache, SceneDisposals } from './scene/SceneResources';

export type { ArenaAssetSource } from './scene/ArenaAssets';
export { computeFieldHalfExtents } from './scene/ArenaContents';
export {
  type DetachedDevicePropJoint,
  extractDevicePropJoints,
} from './scene/ArenaProps';
export {
  type FloorPrintManifestJson,
  type FloorPrintPatchJson,
  suppressLegacyFloorMarkingsForPatches,
} from './scene/FloorPrintGeometry';
export { FLOOR_PRINT_BITMAP_OPTIONS } from './scene/FloorPrints';

const DEFAULT_FIELD_BOUNDS: ArenaFieldBounds = { halfW: 14, halfD: 7.5, centerX: 14, centerZ: -7.5 };

/** Coordinates scene switches, environment binding and per-frame animation. */
export class ArenaSceneManager {
  private readonly arenaGroup = new THREE.Group();
  private readonly venueGroup = new THREE.Group();
  private readonly propsGroup = new THREE.Group();
  private readonly envAndLighting: ArenaEnvironmentAndLighting;
  private readonly projectileRenderer: ProjectileTrailRenderer;
  private readonly maxAnisotropy: number;
  private readonly catalog: ArenaAssets;
  private readonly disposals: SceneDisposals;
  private readonly venueSurfaces: ArenaSurfaces;
  private readonly arenaCache = new SceneCache<ArenaContents>(entry => entry.dispose());

  private current: ArenaContents | null = null;
  private bounds = DEFAULT_FIELD_BOUNDS;
  private labFloor: LabFloor | null = null;
  private energyRunePatterns: EnergyRunePatterns | null = null;

  private activeArenaId = '';
  private activeVenueId = '';
  private loadedVenueId = '';
  private loadEpoch = 0;
  private pendingLoad: Promise<void> | null = null;
  private venueGeneration = 0;
  private lastVenueReused = false;
  private lastArenaLoadFromCache = false;
  private disposed = false;

  constructor(
    readonly scene: THREE.Scene,
    private readonly loader: AssetModelLoader,
    private readonly isWebGpu: boolean,
    maxAnisotropy = 16,
    assets: ArenaAssetSource = assetManager,
  ) {
    this.maxAnisotropy = Math.min(16, Math.max(1, maxAnisotropy));
    this.disposals = new SceneDisposals(isWebGpu);
    this.catalog = new ArenaAssets(loader, assets, isWebGpu, this.maxAnisotropy, this.disposals);
    this.venueSurfaces = new ArenaSurfaces(this.maxAnisotropy, this.disposals, this.isWebGpu);

    this.arenaGroup.name = 'ArenaRoot';
    this.venueGroup.name = 'VenueRoot';
    this.propsGroup.name = 'PropsRoot';
    this.arenaGroup.matrixAutoUpdate = false;
    this.venueGroup.matrixAutoUpdate = false;
    this.propsGroup.matrixAutoUpdate = false;
    this.scene.add(this.arenaGroup, this.venueGroup, this.propsGroup);

    this.envAndLighting = new ArenaEnvironmentAndLighting(scene, loader, isWebGpu, () => ({
      venue: this.venueSurfaces.materials,
      court: this.current?.surfaces.courtMaterials ?? [],
      prop: this.current?.surfaces.materials ?? [],
    }));
    this.projectileRenderer = new ProjectileTrailRenderer(scene);
  }

  setEnvironmentListener(cb: (envMap: THREE.Texture | null) => void): void {
    this.envAndLighting.setEnvironmentListener(cb);
  }

  getEnvironmentTexture(): THREE.Texture | null {
    return this.envAndLighting.getEnvironmentTexture();
  }

  get runePatternTextures(): readonly THREE.DataTexture[] {
    const textures: THREE.DataTexture[] = [];
    for (const target of this.current?.surfaces.lights ?? []) {
      if (target.runeDisplay) textures.push(target.runeDisplay.texture);
    }
    return textures;
  }

  getActiveArenaId(): string {
    return this.activeArenaId;
  }

  getArenaCenterXZ(): { x: number; z: number } {
    return { x: this.bounds.centerX, z: this.bounds.centerZ };
  }

  wasLastVenueReused(): boolean {
    return this.lastVenueReused;
  }

  wasLastArenaLoadFromCache(): boolean {
    return this.lastArenaLoadFromCache;
  }

  getVenueGeneration(): number {
    return this.venueGeneration;
  }

  /** A frame committed, so WebGPU can begin retiring the previous scene. */
  notifyFrameRendered(): void {
    this.disposals.notifyFrameRendered();
  }

  /**
   * Initialize instant procedural PMREM studio environment lighting and asynchronously
   * upgrade to the HDR map declared by the studio environment.
   */
  initEnvironment(
    pmremGenerator: PmremGeneratorLike | null,
    venueId: string = DEFAULT_VENUE_ID,
  ): void {
    const { path, key } = this.catalog.venueEnvironment(venueId);
    this.envAndLighting.initEnvironment(pmremGenerator, path, key);
  }

  prepareShadowSize(quality: RenderQualityConfig, renderer: THREE.WebGLRenderer | null) {
    return this.envAndLighting.prepareShadowSize(quality, renderer);
  }

  applyQuality(quality: RenderQualityConfig): void {
    this.labFloor?.resetSnap();
    this.envAndLighting.applyQuality(
      quality,
      this.activeArenaId === 'lab_flat',
      this.bounds.halfW,
      this.bounds.halfD,
      this.bounds.centerX,
      this.bounds.centerZ,
    );
  }

  private updateShadowFrustum(centerX = this.bounds.centerX, centerZ = this.bounds.centerZ): void {
    this.envAndLighting.updateShadowFrustum(
      this.activeArenaId === 'lab_flat',
      this.bounds.halfW,
      this.bounds.halfD,
      centerX,
      centerZ,
    );
  }

  setIndustrialView(industrial: boolean): void {
    this.venueSurfaces.setIndustrialView(industrial);
  }

  private hasVenue(venueId: string): boolean {
    return this.loadedVenueId === venueId && this.venueGroup.children.length > 0;
  }

  private clearVenue(): void {
    this.venueGroup.clear();
    this.venueSurfaces.dispose();
    this.loadedVenueId = '';
  }

  private updateVenuePlacement(): void {
    this.venueGroup.position.set(this.bounds.centerX, 0, this.bounds.centerZ);
    this.venueGroup.updateMatrix();
    this.venueGroup.updateMatrixWorld(true);
  }

  private mountVenue(venueId: string, template: THREE.Object3D): void {
    this.venueGroup.add(this.venueSurfaces.clone(template, 'venue'));
    this.updateVenuePlacement();
    this.loadedVenueId = venueId;
    this.venueGeneration += 1;
  }

  // A venue-only change must leave the field, prop animation and 8K atlas in place.
  private async switchVenue(venueId: string, epoch: number): Promise<void> {
    this.activeVenueId = venueId;
    this.lastArenaLoadFromCache = true;
    this.lastVenueReused = venueId === 'none' || this.hasVenue(venueId);
    if (!this.lastVenueReused) {
      const venue = await this.catalog.loadVenue(venueId);
      if (epoch !== this.loadEpoch) return;
      this.clearVenue();
      this.mountVenue(venueId, venue.scene);
      this.envAndLighting.syncExplicitEnvMaps();
    }
    this.envAndLighting.selectEnvironment(this.catalog.venueEnvironment(venueId));
    this.venueGroup.visible = venueId !== 'none';
  }

  private activate(contents: ArenaContents): void {
    this.current = contents;
    this.bounds = contents.bounds;
    this.updateVenuePlacement();
  }

  private detachCurrent(): void {
    const contents = this.current;
    if (contents && this.arenaCache.peek(contents.arenaId) === contents) {
      contents.park(this.arenaGroup, this.propsGroup);
      this.arenaCache.touch(contents.arenaId);
    } else {
      this.arenaGroup.clear();
      this.propsGroup.clear();
      contents?.dispose();
    }
    this.current = null;
    this.labFloor = null;
    this.projectileRenderer.reset();
  }

  private buildLabFloor(surfaces: ArenaSurfaces, isCurrent: () => boolean): Promise<void> {
    this.labFloor = new LabFloor((x, z) => this.updateShadowFrustum(x, z));
    return this.labFloor.build(
      this.arenaGroup, surfaces, this.isWebGpu, this.maxAnisotropy, isCurrent,
    );
  }

  private reveal(showVenue: boolean): void {
    this.arenaGroup.visible = true;
    this.propsGroup.visible = true;
    this.venueGroup.visible = showVenue;
  }

  loadArena(arenaId: string, venueId: string, onDecode?: ArenaDecodeProgress): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const targetVenue = venueForArena(arenaId, venueId || DEFAULT_VENUE_ID);
    if (this.activeArenaId === arenaId && this.activeVenueId === targetVenue) {
      return this.pendingLoad ?? Promise.resolve();
    }

    // Hiding or restoring the cached venue also supersedes an older asynchronous decode.
    const epoch = ++this.loadEpoch;
    this.pendingLoad = this.assembleArena(arenaId, targetVenue, epoch, onDecode)
      .catch(error => {
        if (epoch !== this.loadEpoch) return;
        // A failed venue toggle leaves the already mounted court ready for a retry.
        if (!this.arenaGroup.visible || !this.current) this.activeArenaId = '';
        this.activeVenueId = '';
        throw error;
      })
      .finally(() => {
        if (epoch === this.loadEpoch) this.pendingLoad = null;
      });
    return this.pendingLoad;
  }

  private async assembleArena(
    arenaId: string, targetVenue: string, epoch: number, onDecode?: ArenaDecodeProgress,
  ): Promise<void> {
    const lab = arenaId === 'lab_flat';
    if (!lab && this.activeArenaId === arenaId && this.arenaGroup.visible && this.arenaGroup.children.length) {
      return this.switchVenue(targetVenue, epoch);
    }

    const isCurrent = () => epoch === this.loadEpoch && !this.disposed;
    this.activeArenaId = arenaId;
    this.activeVenueId = targetVenue;
    const wantVenue = targetVenue !== 'none';
    const reuseVenue = wantVenue && this.hasVenue(targetVenue);
    const loadVenue = wantVenue && !reuseVenue;
    this.lastVenueReused = reuseVenue;

    this.detachCurrent();
    if (loadVenue && this.venueGroup.children.length) this.clearVenue();

    const cached = !lab && this.arenaCache.peek(arenaId);
    if (lab || cached) this.envAndLighting.selectEnvironment(this.catalog.venueEnvironment(targetVenue));
    if (cached) {
      if (loadVenue) {
        this.arenaGroup.visible = this.propsGroup.visible = this.venueGroup.visible = false;
        const venue = await this.catalog.loadVenue(targetVenue);
        if (!isCurrent()) return;
        this.mountVenue(targetVenue, venue.scene);
      }
      this.arenaCache.touch(arenaId);
      this.catalog.floorPrints.touch(cached.arenaDir);
      cached.restore(this.arenaGroup, this.propsGroup);
      this.activate(cached);
      this.lastArenaLoadFromCache = true;
      this.envAndLighting.configureLightingMode(false);
      this.envAndLighting.syncExplicitEnvMaps();
      this.updateShadowFrustum();
      this.reveal(wantVenue);
      return;
    }

    // Keep the groups hidden until field, decals, props and venue can appear together.
    this.lastArenaLoadFromCache = false;
    this.arenaGroup.visible = this.propsGroup.visible = false;
    if (!reuseVenue) this.venueGroup.visible = false;

    const surfaces = new ArenaSurfaces(this.maxAnisotropy, this.disposals, this.isWebGpu);
    if (lab) {
      this.activate(new ArenaContents(arenaId, '', surfaces, { halfW: 16, halfD: 16, centerX: 0, centerZ: 0 }));
      this.envAndLighting.configureLightingMode(true);
      await this.buildLabFloor(surfaces, isCurrent);
      if (!isCurrent()) return;
      this.updateShadowFrustum();
      this.labFloor?.resetSnap(0, 0);
      this.reveal(false);
      return;
    }

    const manifest = this.catalog.manifest
      ?? await this.loader.loadJson<AssetManifestLite>('manifest.json').catch(() => null);
    if (!isCurrent()) return;
    this.envAndLighting.selectEnvironment(this.catalog.venueEnvironment(targetVenue, manifest));
    this.envAndLighting.configureLightingMode(false);
    const bundle = await this.catalog.loadWave(
      arenaId, loadVenue ? targetVenue : null, manifest, isCurrent, onDecode,
    );
    const { arenaDir, fieldGltf, perimeterGltf, venueGltf, preloadedFloorTex } = bundle;
    if (!isCurrent()) {
      disposeOwnedTexture(preloadedFloorTex);
      return;
    }

    const fieldClone = fieldGltf
      ? surfaces.clone(fieldGltf.scene, 'field', this.envAndLighting.planarReflectionsEnabled)
      : null;
    if (fieldClone) this.arenaGroup.add(fieldClone);
    const frame = getArenaCoordinateFrame(arenaId);
    const measured = fieldClone ? computeFieldHalfExtents(fieldClone) : null;
    const bounds: ArenaFieldBounds = measured
      ? {
          halfW: measured.halfW,
          halfD: measured.halfD,
          centerX: frame.arenaId === arenaId ? frame.centerYUp.x : measured.centerX,
          centerZ: frame.arenaId === arenaId ? frame.centerYUp.z : measured.centerZ,
        }
      : frame.arenaId === arenaId
        ? { halfW: frame.halfWidthX, halfD: frame.halfDepthY, centerX: frame.centerYUp.x, centerZ: frame.centerYUp.z }
        : this.bounds;
    const contents = new ArenaContents(arenaId, arenaDir, surfaces, bounds);
    this.activate(contents);
    if (!fieldClone) {
      await this.buildLabFloor(surfaces, isCurrent);
      if (!isCurrent()) {
        disposeOwnedTexture(preloadedFloorTex);
        return;
      }
    }
    if (perimeterGltf) this.arenaGroup.add(surfaces.clone(perimeterGltf.scene, 'perimeter'));
    if (venueGltf) this.mountVenue(targetVenue, venueGltf.scene);

    await Promise.all([
      this.catalog.floorPrints.mount({
        arenaDir,
        manifest: bundle.floorPrintJson,
        fieldClone,
        arenaGroup: this.arenaGroup,
        surfaces,
        isCurrent,
        preloadedTex: preloadedFloorTex,
      }),
      this.catalog.resolveProps(bundle, isCurrent).then(async props => {
        const tsl = props?.loadedProps.base && this.isWebGpu ? await import('three/tsl') : undefined;
        if (!props || !isCurrent()) return;
        contents.mountProps(this.propsGroup, props);
        installColumnOptics(surfaces.lights, tsl);
        if (props.loadedProps.energy && !this.energyRunePatterns) {
          this.energyRunePatterns = createEnergyRunePatterns();
        }
      }),
    ]);
    if (!isCurrent()) return;

    this.envAndLighting.syncExplicitEnvMaps();
    this.updateShadowFrustum();
    if (fieldGltf) this.arenaCache.set(arenaId, contents);
    this.reveal(wantVenue);
    onDecode?.(1, bundle.fieldRelPath);
  }

  /** Update camera-snapped infinite lab floor/sky, arena prop kinematics/LEDs, and instanced projectiles. */
  updateFrame(
    cameraPosThree: THREE.Vector3,
    props: RenderPropState,
    projectiles: readonly RenderProjectileState[],
    timestampMs: number,
    cameraFar?: number,
    imaging?: CameraImagingPreset,
    camera?: THREE.PerspectiveCamera,
  ): void {
    this.labFloor?.update(cameraPosThree, cameraFar);
    this.current?.update(props, timestampMs, this.energyRunePatterns);
    this.projectileRenderer.update(projectiles, cameraPosThree, timestampMs, imaging, camera);
  }

  getProjectileRenderer(): ProjectileTrailRenderer {
    return this.projectileRenderer;
  }

  dispose(): void {
    this.disposed = true;
    this.loadEpoch++;
    this.pendingLoad = null;
    this.disposals.dispose();
    this.detachCurrent();
    this.arenaCache.clear();
    this.clearVenue();
    this.energyRunePatterns = null;
    this.catalog.floorPrints.dispose();
    this.envAndLighting.dispose();
    this.projectileRenderer.dispose();
  }
}
