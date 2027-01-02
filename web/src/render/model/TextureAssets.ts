import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import {
  inferContentType, isBlobUrl, normalizeAssetPath, preferredTexturePath, type AssetSource,
} from './AssetSource';
import { canUseImageBitmapDecode, decodeBlobToBitmapTexture, type DecodedImageCache } from './DecodedImageCache';

export interface TextureLoadOptions {
  srgb?: boolean;
  flipY?: boolean;
  anisotropy?: number;
  wrapS?: THREE.Wrapping;
  wrapT?: THREE.Wrapping;
  minFilter?: THREE.MinificationTextureFilter;
  magFilter?: THREE.MagnificationTextureFilter;
  generateMipmaps?: boolean;
  /** Preserve exact source extension (skip automatic PNG -> WebP substitution). */
  preserveFormat?: boolean;
}

function applyTextureOptions(
  tex: THREE.Texture, options: TextureLoadOptions, bakedFlipY: boolean,
): THREE.Texture {
  tex.colorSpace = options.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
  tex.flipY = bakedFlipY ? false : options.flipY === true;
  if (options.wrapS !== undefined) tex.wrapS = options.wrapS;
  if (options.wrapT !== undefined) tex.wrapT = options.wrapT;
  if (options.minFilter !== undefined) tex.minFilter = options.minFilter;
  if (options.magFilter !== undefined) tex.magFilter = options.magFilter;
  if (options.generateMipmaps !== undefined) tex.generateMipmaps = options.generateMipmaps;
  if (options.anisotropy && options.anisotropy > 1) {
    tex.anisotropy = options.anisotropy;
  }
  tex.needsUpdate = true;
  return tex;
}

function disposedTexture(): THREE.Texture {
  const texture = new THREE.Texture();
  texture.dispose();
  return texture;
}

// Texture wrappers, including HDR maps, are local to one renderer.
export class TextureAssets {
  private readonly textureCache = new Map<string, Promise<THREE.Texture>>();
  private readonly hdrCache = new Map<string, Promise<THREE.DataTexture | null>>();
  private readonly resolvedHdrs = new Map<string, THREE.DataTexture>();
  private readonly hdrInFlight = new Set<string>();
  private readonly resolvedTextures: THREE.Texture[] = [];
  private disposed = false;

  constructor(private readonly source: AssetSource, private readonly images: DecodedImageCache) {}

  /** Load an image texture (PNG/WebP) with optional sRGB color space, glTF UV convention, and corrupt-blob self-heal. */
  async loadTexture(
    relPath: string,
    options: TextureLoadOptions = {},
  ): Promise<THREE.Texture> {
    if (this.source.decodedAssets && canUseImageBitmapDecode()) return this.loadTextureBitmap(relPath, options);
    const key = normalizeAssetPath(relPath);
    const cacheKey = `${key}|srgb=${options.srgb !== false}|flipY=${options.flipY === true}|wrapS=${options.wrapS ?? ''}|wrapT=${options.wrapT ?? ''}|fmt=${options.preserveFormat ? 'raw' : 'auto'}`;
    const cached = this.textureCache.get(cacheKey);
    if (cached) return cached;

    const promise = (async () => {
      const target = options.preserveFormat
        ? { effectiveKey: key, url: await this.source.resolveUrl(key) }
        : await this.source.resolveTextureTarget(key);
      if (this.disposed) return disposedTexture();
      const loadFromUrl = async (targetUrl: string): Promise<THREE.Texture> => {
        const loader = new THREE.TextureLoader();
        const tex = await loader.loadAsync(targetUrl);
        return applyTextureOptions(tex, options, false);
      };

      let tex: THREE.Texture;
      try {
        tex = await loadFromUrl(target.url);
      } catch (err) {
        if (!isBlobUrl(target.url)) throw err;
        const originUrl = await this.source.recoverCorruptAssetUrl(target.effectiveKey, 'texture', err);
        if (this.disposed) return disposedTexture();
        tex = await loadFromUrl(originUrl);
        await this.source.tryFetchAndStoreRepaired(target.effectiveKey, originUrl);
      }

      if (this.disposed) {
        tex.dispose();
      } else {
        this.resolvedTextures.push(tex);
      }
      return tex;
    })();

    if (!this.disposed) {
      this.textureCache.set(cacheKey, promise);
    }
    promise.catch(() => this.textureCache.delete(cacheKey));
    return promise;
  }

  /**
   * Decode a texture off the main thread via `createImageBitmap(blob)` (reading directly from
   * `AssetManager` when cached to avoid `createObjectURL` + `fetch(blob:)` double-hops),
   * sharing decoded `ImageBitmap`s across callers and falling back cleanly to `TextureLoader`
   * in jsdom/legacy environments. Ideal for large linear atlases such as 8192x4096 `floor-print.png`.
   */
  async loadTextureBitmap(
    relPath: string,
    options: TextureLoadOptions = {},
  ): Promise<THREE.Texture> {
    const key = normalizeAssetPath(relPath);
    const preserveFormat = options.preserveFormat === true;
    const cacheKey = [
      'bmp',
      key,
      `fmt=${preserveFormat ? 'raw' : 'auto'}`,
      `srgb=${options.srgb !== false}`,
      `flipY=${options.flipY === true}`,
      `wrapS=${options.wrapS ?? ''}`,
      `wrapT=${options.wrapT ?? ''}`,
      `min=${options.minFilter ?? ''}`,
      `mag=${options.magFilter ?? ''}`,
      `mip=${options.generateMipmaps ?? ''}`,
    ].join('|');
    const cached = this.textureCache.get(cacheKey);
    if (cached) return cached;

    const promise = (async () => {
      if (!canUseImageBitmapDecode()) {
        return this.loadTexture(key, options);
      }

      const effectiveKey = preserveFormat ? key : preferredTexturePath(key);
      const sharedKey = options.flipY === true ? `uri:${effectiveKey}:flipY` : `uri:${effectiveKey}`;
      const bitmapOpts: ImageBitmapOptions =
        options.flipY === true
          ? { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }
          : { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };

      const decodeFromOrigin = async (originUrl: string): Promise<THREE.Texture> => {
        const resp = await fetch(originUrl, { cache: 'no-store' });
        if (!resp.ok) {
          throw new Error(`Failed to fetch texture '${effectiveKey}' from origin (${resp.status})`);
        }
        const bytes = await resp.arrayBuffer();
        const contentType = inferContentType(effectiveKey, resp.headers.get('content-type'));
        const blob = new Blob([bytes], { type: contentType });
        const decoded = await decodeBlobToBitmapTexture(blob, bitmapOpts);
        await this.source.tryStoreRepairedBytes(effectiveKey, bytes, contentType);
        return decoded;
      };

      // The first requester can disappear during a switch. Keep both decode
      // and its one repair inside the promise shared by all waiting devices.
      const baseTex = await this.images.getOrDecode(sharedKey, async () => {
        let fromCache = false;
        try {
          const directBlob = await this.source.tryReadDirectBlob(effectiveKey);
          if (directBlob) {
            fromCache = true;
            return await decodeBlobToBitmapTexture(directBlob, bitmapOpts);
          }
          const targetUrl = preserveFormat
            ? await this.source.resolveUrl(key)
            : (await this.source.resolveTextureTarget(key)).url;
          fromCache = isBlobUrl(targetUrl);
          const resp = await fetch(targetUrl);
          if (!resp.ok) {
            throw new Error(`Failed to fetch texture '${effectiveKey}' (${resp.status})`);
          }
          return await decodeBlobToBitmapTexture(await resp.blob(), bitmapOpts);
        } catch (err) {
          if (!fromCache) throw err;
          const originUrl = await this.source.recoverCorruptAssetUrl(effectiveKey, 'texture', err);
          return decodeFromOrigin(originUrl);
        }
      });

      if (this.disposed) return disposedTexture();
      const tex = applyTextureOptions(baseTex.clone(), options, true);
      this.resolvedTextures.push(tex);
      return tex;
    })();

    if (!this.disposed) {
      this.textureCache.set(cacheKey, promise);
    }
    promise.catch(() => this.textureCache.delete(cacheKey));
    return promise;
  }

  /** Return an already-decoded RGBE HDR texture synchronously when available. */
  getCachedHdr(relPath: string): THREE.DataTexture | null {
    if (this.disposed) return null;
    return this.resolvedHdrs.get(normalizeAssetPath(relPath)) ?? null;
  }

  /**
   * True when `relPath` is already decoded or actively loading from a known manifest-backed
   * asset source so callers can skip a throwaway synchronous procedural PMREM bake.
   */
  canSkipProceduralPmremFallback(relPath: string): boolean {
    if (this.disposed) return false;
    const key = normalizeAssetPath(relPath);
    if (this.resolvedHdrs.has(key)) return true;
    if (!this.hdrInFlight.has(key)) return false;
    return !!this.source.manifestFile(key);
  }

  /** Load an RGBE `.hdr` environment map; reads cached bytes directly via ArrayBuffer, self-heals corrupt blobs once, and returns null cleanly if unavailable. */
  async loadHdr(relPath: string): Promise<THREE.DataTexture | null> {
    const key = normalizeAssetPath(relPath);
    const cached = this.hdrCache.get(key);
    if (cached) return cached;

    this.hdrInFlight.add(key);
    const promise = (async () => {
      const parseHdrBuffer = (buffer: ArrayBuffer): THREE.DataTexture => {
        const loader = new RGBELoader();
        loader.setDataType(THREE.HalfFloatType);
        const parsed = loader.parse(buffer);
        const hdr = new THREE.DataTexture(
          parsed.data,
          parsed.width,
          parsed.height,
          THREE.RGBAFormat,
          parsed.type,
        );
        hdr.colorSpace = THREE.LinearSRGBColorSpace;
        hdr.minFilter = THREE.LinearFilter;
        hdr.magFilter = THREE.LinearFilter;
        hdr.wrapS = THREE.ClampToEdgeWrapping;
        hdr.wrapT = THREE.ClampToEdgeWrapping;
        hdr.generateMipmaps = false;
        hdr.flipY = true;
        hdr.mapping = THREE.EquirectangularReflectionMapping;
        hdr.needsUpdate = true;
        return hdr;
      };

      const loadFromUrl = async (targetUrl: string): Promise<THREE.DataTexture> => {
        const loader = new RGBELoader();
        loader.setDataType(THREE.HalfFloatType);
        const hdr = await loader.loadAsync(targetUrl);
        hdr.mapping = THREE.EquirectangularReflectionMapping;
        return hdr;
      };

      try {
        // Fast path: read cached bytes directly from AssetManager/memory ArrayBuffer, skipping
        // `createObjectURL` + `fetch(blob:)` so `env.hdr` reliably beats the 120 ms initial boot window.
        let hdr: THREE.DataTexture;
        const directBuffer = await this.source.tryReadDirectArrayBuffer(key);
        if (this.disposed) return null;

        if (directBuffer) {
          try {
            hdr = parseHdrBuffer(directBuffer);
          } catch (err) {
            const originUrl = await this.source.recoverCorruptAssetUrl(key, 'hdr', err);
            if (this.disposed) return null;
            hdr = await loadFromUrl(originUrl);
            await this.source.tryFetchAndStoreRepaired(key, originUrl, 'image/vnd.radiance');
          }
        } else {
          const url = await this.source.resolveUrl(key);
          if (this.disposed) return null;
          try {
            hdr = await loadFromUrl(url);
          } catch (err) {
            if (!isBlobUrl(url)) throw err;
            const originUrl = await this.source.recoverCorruptAssetUrl(key, 'hdr', err);
            if (this.disposed) return null;
            hdr = await loadFromUrl(originUrl);
            await this.source.tryFetchAndStoreRepaired(key, originUrl, 'image/vnd.radiance');
          }
        }

        if (this.disposed) {
          hdr.dispose();
          return null;
        }
        this.resolvedTextures.push(hdr);
        this.resolvedHdrs.set(key, hdr);
        return hdr;
      } catch {
        this.hdrCache.delete(key);
        return null;
      } finally {
        this.hdrInFlight.delete(key);
      }
    })();

    if (!this.disposed) {
      this.hdrCache.set(key, promise);
    }
    return promise;
  }

  dispose(): void {
    this.disposed = true;
    for (const tex of this.resolvedTextures) {
      tex.dispose();
    }
    this.resolvedTextures.length = 0;
    this.textureCache.clear();
    this.hdrCache.clear();
    this.resolvedHdrs.clear();
    this.hdrInFlight.clear();
  }
}
