import * as THREE from 'three';
import type { AssetModelLoader } from '../AssetModelLoader';
import { isSharedBitmap, releaseSharedBitmap, retainSharedBitmap } from '../DecodedAssetPool';
import { createWebGpuFloorPrintMaterial } from '../WebGpuNodeMaterials';
import type { ArenaAssetSource } from './ArenaAssets';
import type { ArenaSurfaces } from './ArenaSurfaces';
import {
  buildFloorPrintGeometry, createWebGlFloorPrintMaterial,
  suppressLegacyFloorMarkingsForPatches, type FloorPrintManifestJson,
} from './FloorPrintGeometry';
import { SceneCache, type SceneDisposals } from './SceneResources';

/**
 * Off-main-thread `createImageBitmap` options for `floor-print.png` (8192x4096 linear SDF atlas).
 * `floor-print.png` is authored in top-left raster UV layout (`tex.flipY = false`, matching
 * `buildFloorPrintGeometry` & native D3D12/Vulkan), and its alpha channel stores signed edge
 * distance `(a - 0.5) * 4.0` rather than opacity:
 * - `imageOrientation: 'from-image'` keeps row 0 at top (`v = 0`) matching `HTMLImageElement` + `tex.flipY = false`
 *   on both WebGL2 (`UNPACK_FLIP_Y_WEBGL` ignored for `ImageBitmap`) and WebGPU (`copyExternalImageToTexture` `flipY: false`).
 * - `premultiplyAlpha: 'none'` prevents RGB paint coverage channels from being multiplied by SDF distance alpha.
 * - `colorSpaceConversion: 'none'` preserves raw linear mask values (`THREE.NoColorSpace`).
 */
export const FLOOR_PRINT_BITMAP_OPTIONS: ImageBitmapOptions = {
  imageOrientation: 'from-image',
  premultiplyAlpha: 'none',
  colorSpaceConversion: 'none',
};

export function disposeOwnedTexture(tex: THREE.Texture | null | undefined): void {
  if (!tex) return;
  const img = tex.image as { close?: () => void } | null;
  tex.dispose();
  if (!img) return;
  if (isSharedBitmap(img)) {
    releaseSharedBitmap(img);
  } else if (typeof img.close === 'function') {
    img.close();
  }
}

const FLOOR_PRINT_ATLAS_W = 8192;
const FLOOR_PRINT_ATLAS_H = 4096;

interface CachedFloorPrintEntry {
  texture: THREE.Texture;
  geometry: THREE.BufferGeometry;
}

interface FloorPrintMount {
  arenaDir: string;
  manifest: FloorPrintManifestJson | null;
  fieldClone: THREE.Object3D | null;
  arenaGroup: THREE.Group;
  surfaces: ArenaSurfaces;
  isCurrent: () => boolean;
  preloadedTex: THREE.Texture | null;
}

// The 8K atlas and geometry can outlive the field material that samples them.
// Their cache therefore has an independent lifetime from the scene cache.
export class FloorPrints {
  private readonly cache: SceneCache<CachedFloorPrintEntry>;

  constructor(
    private readonly loader: AssetModelLoader,
    private readonly assets: ArenaAssetSource,
    private readonly isWebGpu: boolean,
    private readonly maxAnisotropy: number,
    disposals: SceneDisposals,
    private readonly hasAssetFile: (path: string) => boolean,
  ) {
    this.cache = new SceneCache(entry => disposals.retire([
      entry.geometry,
      { dispose: () => disposeOwnedTexture(entry.texture) },
    ]));
  }

  touch(arenaDir: string): boolean {
    return !!this.cache.touch(arenaDir);
  }

  private configureRawLinearTexture(tex: THREE.Texture): THREE.Texture {
    tex.colorSpace = THREE.NoColorSpace;
    tex.flipY = false;
    tex.generateMipmaps = true;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = this.maxAnisotropy;
    tex.needsUpdate = true;
    return tex;
  }

  private async loadRawLinearTexture(relPath: string): Promise<THREE.Texture | null> {
    const loadViaTextureLoader = async (targetUrl: string): Promise<THREE.Texture> => {
      const tex = await new THREE.TextureLoader().loadAsync(targetUrl);
      return this.configureRawLinearTexture(tex);
    };

    const decodeBlobOffThread = async (blob: Blob): Promise<THREE.Texture> => {
      const pool = this.loader.decodedAssets;
      const digest = pool && this.assets.getManifest?.()?.files?.find(file => file.path === relPath)?.sha256;
      const decode = () => createImageBitmap(blob, FLOOR_PRINT_BITMAP_OPTIONS);
      const bitmap = await (pool && digest ? pool.image(digest, decode) : decode());
      if (isSharedBitmap(bitmap)) retainSharedBitmap(bitmap);
      return this.configureRawLinearTexture(new THREE.Texture(bitmap));
    };

    const loadBitmapFromUrl = async (targetUrl: string, noStore = false): Promise<THREE.Texture> => {
      const resp = await fetch(targetUrl, noStore ? { cache: 'no-store' } : undefined);
      if (!resp.ok) {
        throw new Error(`Failed to fetch linear texture '${relPath}' (${resp.status})`);
      }
      const blob = await resp.blob();
      return decodeBlobOffThread(blob);
    };

    const canUseImageBitmap = typeof createImageBitmap === 'function';

    try {
      // Fast path: decode directly from AssetManager's IndexedDB Blob off the main thread
      // (zero blob: URL indirection and zero main-thread HTMLImageElement decode stall).
      if (
        canUseImageBitmap &&
        typeof this.assets.getBlob === 'function' &&
        this.assets.getManifest?.()
      ) {
        const cachedBlob = await this.assets.getBlob(relPath).catch(() => null);
        if (cachedBlob) {
          try {
            return await decodeBlobOffThread(cachedBlob);
          } catch (err) {
            if (typeof this.loader.recoverCorruptAssetUrl === 'function' && typeof fetch === 'function') {
              const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
              return await loadBitmapFromUrl(originUrl, true);
            }
            throw err;
          }
        }
      }

      // Use resolveUrl() directly so lossless floor-print.png is never rewritten to lossy .webp
      const url = await this.loader.resolveUrl(relPath);
      if (canUseImageBitmap && typeof fetch === 'function') {
        try {
          return await loadBitmapFromUrl(url, false);
        } catch (err) {
          if (url.startsWith('blob:') && typeof this.loader.recoverCorruptAssetUrl === 'function') {
            const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
            return await loadBitmapFromUrl(originUrl, true);
          }
          try {
            return await loadViaTextureLoader(url);
          } catch {
            throw err;
          }
        }
      }

      try {
        return await loadViaTextureLoader(url);
      } catch (err) {
        if (url.startsWith('blob:') && typeof this.loader.recoverCorruptAssetUrl === 'function') {
          const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
          return await loadViaTextureLoader(originUrl);
        }
        throw err;
      }
    } catch {
      return null;
    }
  }

  async loadTexture(arenaDir: string): Promise<THREE.Texture | null> {
    const pngPath = `${arenaDir}/floor-print.png`;
    const webpPath = `${arenaDir}/floor-print.webp`;
    let floorTex: THREE.Texture | null = null;

    if (this.hasAssetFile(pngPath)) {
      floorTex = await this.loadRawLinearTexture(pngPath);
    }
    if (!floorTex && this.hasAssetFile(webpPath)) {
      floorTex = await this.loadRawLinearTexture(webpPath);
    }
    return floorTex;
  }

  async mount(options: FloorPrintMount): Promise<void> {
    const { arenaDir, manifest, fieldClone, arenaGroup, surfaces, isCurrent, preloadedTex } = options;
    if (!manifest || !Array.isArray(manifest.patches) || manifest.patches.length === 0) {
      disposeOwnedTexture(preloadedTex);
      return;
    }

    const cached = this.cache.touch(arenaDir);
    let floorTex: THREE.Texture;
    let geo: THREE.BufferGeometry;
    if (cached) {
      floorTex = cached.texture;
      geo = cached.geometry;
      if (preloadedTex && preloadedTex !== floorTex) disposeOwnedTexture(preloadedTex);
    } else {
      const loaded = preloadedTex ?? await this.loadTexture(arenaDir);
      if (!isCurrent() || !loaded) {
        disposeOwnedTexture(loaded);
        return;
      }
      floorTex = loaded;
      geo = buildFloorPrintGeometry(manifest, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H);
    }

    let mat: THREE.Material;
    if (this.isWebGpu) {
      try {
        mat = await createWebGpuFloorPrintMaterial(
          floorTex,
          FLOOR_PRINT_ATLAS_W,
          FLOOR_PRINT_ATLAS_H,
        );
      } catch (err) {
        console.warn('[ArenaSceneManager] WebGPU floor-print TSL fallback:', err);
        mat = createWebGlFloorPrintMaterial(floorTex, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H);
      }
    } else {
      mat = createWebGlFloorPrintMaterial(floorTex, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H);
    }
    if (!isCurrent()) {
      mat.dispose();
      if (!cached) {
        geo.dispose();
        disposeOwnedTexture(floorTex);
      }
      return;
    }

    if (!cached) this.cache.set(arenaDir, { texture: floorTex, geometry: geo });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'FloorPrintDecals';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 2;
    arenaGroup.add(mesh);
    surfaces.ownDecal(mat);
    if (fieldClone) surfaces.own(...suppressLegacyFloorMarkingsForPatches(fieldClone, manifest));
  }

  dispose(): void {
    this.cache.clear();
  }
}
