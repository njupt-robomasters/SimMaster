import { DEFAULT_VENUE_ID } from '@/contracts/ISimulationSession';
import type * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { ArenaDecodeProgress, AssetManifest } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { loadArmorAtlas } from '../ArmorDisplay';
import { DEFAULT_VENUE_HDR } from '../ArenaEnvironmentAndLighting';
import type { AssetModelLoader } from '../AssetModelLoader';
import { PropAssembly } from '../PropAssembly';
import type { FloorPrintManifestJson } from './FloorPrintGeometry';
import { disposeOwnedTexture, FloorPrints } from './FloorPrints';
import type { SceneDisposals } from './SceneResources';

export interface AssetManifestLite extends Pick<AssetManifest, 'arenas' | 'venues'> {
  files?: Array<{ path: string; sha256?: string }>;
}

export interface ArenaAssetSource {
  getManifest?(): AssetManifestLite | null;
  getBlob?(relPath: string): Promise<Blob | null>;
}

const PROP_GLB_NAMES = ['base', 'station', 'energy', 'core', 'outpost'] as const;
type PropGlbName = (typeof PROP_GLB_NAMES)[number];
type LoadedPropGlbs = Record<PropGlbName, GLTF | null>;

export interface PropTextures {
  armorAtlas: THREE.Texture;
  baseDart: THREE.Texture | null;
  outpostDart: THREE.Texture | null;
}

export interface ArenaBundle {
  arenaDir: string;
  fieldRelPath: string;
  fieldGltf: GLTF | null;
  perimeterGltf: GLTF | null;
  venueGltf: GLTF | null;
  floorPrintJson: FloorPrintManifestJson | null;
  preloadedFloorTex: THREE.Texture | null;
  propsXml: string;
  preloadedPropGlbs: LoadedPropGlbs | null;
  preloadedTextures: PropTextures | null;
}

export interface PropBundle {
  assembly: PropAssembly;
  loadedProps: LoadedPropGlbs;
  textures: PropTextures;
}

// Use the same manifest snapshot for model paths and optional files. When the
// file list is available, issue all independent loads before awaiting any one.
export class ArenaAssets {
  readonly floorPrints: FloorPrints;
  private manifestCache: AssetManifestLite | null = null;
  private assetManifestPaths: Set<string> | null = null;

  constructor(
    private readonly loader: AssetModelLoader, private readonly assets: ArenaAssetSource,
    isWebGpu: boolean, private readonly maxAnisotropy: number, disposals: SceneDisposals,
  ) {
    this.floorPrints = new FloorPrints(
      loader, assets, isWebGpu, maxAnisotropy, disposals, path => this.hasAssetFile(path),
    );
  }

  get manifest(): AssetManifestLite | null {
    return this.assets.getManifest?.() ?? this.manifestCache;
  }

  loadVenue(venueId: string): Promise<GLTF> {
    return this.loader.loadGlb(this.venueModelPath(venueId));
  }

  venueEnvironment(venueId: string, manifest = this.manifest) {
    const venues = manifest?.venues;
    const path = venues?.find(v => v.id === venueId)?.envPath
      ?? venues?.find(v => v.id === DEFAULT_VENUE_ID)?.envPath
      ?? DEFAULT_VENUE_HDR;
    const key = manifest?.files?.find(file => file.path === path)?.sha256 ?? path;
    return { path, key };
  }

  private hasAssetFile(relPath: string): boolean {
    if (!this.assetManifestPaths) return true;
    return this.assetManifestPaths.has(relPath);
  }

  private venueModelPath(venueId: string): string {
    return this.manifest?.venues?.find(v => v.id === venueId)?.assetPath
      ?? `environments/${venueId}/stadium.glb`;
  }

  async loadWave(
    arenaId: string, venueId: string | null, manifest: AssetManifestLite | null,
    isCurrent: () => boolean, onDecode?: ArenaDecodeProgress,
  ): Promise<ArenaBundle> {
    if (manifest && manifest !== this.manifestCache) {
      this.manifestCache = manifest;
      this.assetManifestPaths = manifest.files?.length ? new Set(manifest.files.map((f) => f.path)) : null;
    }

    const arenaEntry = this.manifestCache?.arenas?.find((a) => a.id === arenaId);
    const fieldRelPath = arenaEntry?.assetPath ?? `arenas/${arenaId}/field.glb`;
    const arenaDir = fieldRelPath.slice(0, fieldRelPath.lastIndexOf('/'));

    const perimPath = `${arenaDir}/perimeter.glb`;
    const propsXmlPath = `${arenaDir}/physics/props.xml`;
    const floorPrintJsonPath = `${arenaDir}/floor-print.json`;
    const floorPrintPngPath = `${arenaDir}/floor-print.png`;
    const floorPrintWebpPath = `${arenaDir}/floor-print.webp`;
    const venuePath = venueId ? this.venueModelPath(venueId) : '';

    const cachedFloorPrint = this.floorPrints.touch(arenaDir);
    const canPreloadFloorPrintTex =
      !cachedFloorPrint &&
      this.assetManifestPaths !== null &&
      this.hasAssetFile(floorPrintJsonPath) &&
      (this.hasAssetFile(floorPrintPngPath) || this.hasAssetFile(floorPrintWebpPath));
    const canPreloadProps =
      this.assetManifestPaths !== null && this.hasAssetFile(propsXmlPath);

    // Count only scheduled operations. Promise callbacks run after this entire wave is
    // registered, with the final step reserved for attaching materials and scene objects.
    let scheduled = 1;
    let decoded = 0;
    const track = <T>(task: Promise<T>, file: string): Promise<T> => {
      if (!onDecode) return task;
      scheduled += 1;
      return task.then((value) => {
        if (isCurrent()) onDecode(++decoded / scheduled, file);
        return value;
      });
    };

    let venueError: unknown;
    const [
      fieldGltf,
      perimeterGltf,
      propsXml,
      floorPrintJson,
      venueGltf,
      preloadedFloorTex,
      preloadedPropGlbs,
      preloadedTextures,
    ] = await Promise.all([
      track(this.loader.loadGlb(fieldRelPath).catch((err) => {
        console.warn(`[ArenaSceneManager] Failed to load arena field '${fieldRelPath}':`, err);
        return null;
      }), fieldRelPath),
      this.hasAssetFile(perimPath) ? track(this.loader.loadGlb(perimPath).catch(() => null), perimPath) : Promise.resolve(null),
      this.hasAssetFile(propsXmlPath) ? track(this.loader.loadText(propsXmlPath).catch(() => ''), propsXmlPath) : Promise.resolve(''),
      this.hasAssetFile(floorPrintJsonPath)
        ? track(this.loader.loadJson<FloorPrintManifestJson>(floorPrintJsonPath).catch(() => null), floorPrintJsonPath)
        : Promise.resolve(null),
      venuePath ? track(this.loader.loadGlb(venuePath).catch(error => {
        // Drain the parallel atlas decode so a failed hall cannot strand its bitmap.
        venueError = error;
        return null;
      }), venuePath) : Promise.resolve(null),
      canPreloadFloorPrintTex
        ? track(this.floorPrints.loadTexture(arenaDir), this.hasAssetFile(floorPrintPngPath) ? floorPrintPngPath : floorPrintWebpPath)
        : Promise.resolve(null),
      canPreloadProps ? track(this.loadPropGlbs(arenaDir), createLanguageTranslator()('web.renderProgress.propModels')) : Promise.resolve(null),
      canPreloadProps ? track(this.loadPropTextures(arenaDir), createLanguageTranslator()('web.renderProgress.propTextures')) : Promise.resolve(null),
    ]);
    if (venuePath && !venueGltf && isCurrent()) {
      disposeOwnedTexture(preloadedFloorTex);
      throw venueError ?? new Error('Missing venue model: ' + venuePath);
    }
    return {
      arenaDir, fieldRelPath, fieldGltf, perimeterGltf, venueGltf, floorPrintJson,
      preloadedFloorTex, propsXml, preloadedPropGlbs, preloadedTextures,
    };
  }

  private async loadPropGlbs(arenaDir: string): Promise<LoadedPropGlbs> {
    const loaded = await Promise.all(
      PROP_GLB_NAMES.map((name) => {
        const rel = `${arenaDir}/props/${name}.glb`;
        if (!this.hasAssetFile(rel)) return Promise.resolve(null);
        return this.loader.loadGlb(rel).catch((err) => {
          console.warn(`[ArenaSceneManager] Failed to load prop '${name}.glb':`, err);
          return null;
        });
      }),
    );
    return {
      base: loaded[0],
      station: loaded[1],
      energy: loaded[2],
      core: loaded[3],
      outpost: loaded[4],
    };
  }

  private async loadPropTextures(arenaDir: string): Promise<PropTextures> {
    const tryTex = (file: string) => {
      const rel = `${arenaDir}/stickers/${file}`;
      if (!this.hasAssetFile(rel)) return Promise.resolve(null);
      return this.loader
        .loadTexture(rel, {
          srgb: true,
          flipY: false,
          anisotropy: this.maxAnisotropy,
        })
        .catch(() => null);
    };

    const [armorAtlas, baseDart, outpostDart] = await Promise.all([
      loadArmorAtlas(this.loader, this.maxAnisotropy),
      tryTex('dart-base.png'),
      tryTex('dart-outpost.png'),
    ]);
    return { armorAtlas, baseDart, outpostDart };
  }

  async resolveProps(bundle: ArenaBundle, isCurrent: () => boolean): Promise<PropBundle | null> {
    const { arenaDir, propsXml, preloadedPropGlbs, preloadedTextures } = bundle;
    if (!propsXml) return null;
    let assembly: PropAssembly;
    try {
      assembly = PropAssembly.parseMjcf(propsXml);
    } catch (err) {
      if (typeof this.loader.refetchTextFromOrigin !== 'function') {
        console.warn('[ArenaSceneManager] Failed to parse props.xml:', err);
        return null;
      }
      try {
        const freshXml = await this.loader.refetchTextFromOrigin(`${arenaDir}/physics/props.xml`, err);
        if (!isCurrent()) return null;
        assembly = PropAssembly.parseMjcf(freshXml);
      } catch (retryErr) {
        console.warn('[ArenaSceneManager] Failed to parse props.xml after origin retry:', retryErr);
        return null;
      }
    }

    const [loadedProps, textures] = await Promise.all([
      preloadedPropGlbs ?? this.loadPropGlbs(arenaDir),
      preloadedTextures ?? this.loadPropTextures(arenaDir),
    ]);
    return isCurrent() ? { assembly, loadedProps, textures } : null;
  }
}
