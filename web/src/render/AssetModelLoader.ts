import type * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { DecodedAssetPool } from './DecodedAssetPool';
import {
  AssetSource, isBlobUrl, normalizeAssetPath, type AssetModelLoaderOptions, type CorruptAssetKind,
} from './model/AssetSource';
import { DecodedImageCache } from './model/DecodedImageCache';
import { GlbAssets } from './model/GlbAssets';
import { TextureAssets, type TextureLoadOptions } from './model/TextureAssets';

export {
  normalizeAssetPath, type AssetCorruptRecoveryHandler, type AssetModelLoaderOptions,
  type AssetUrlResolver, type CorruptAssetKind,
} from './model/AssetSource';
export {
  configureMeshoptWorkers, disposeGltfResources, ensureMeshoptReady, resetMeshoptWorkerStateForTest,
} from './model/GlbAssets';
export { detectWebpSupportOnce } from './model/GltfTexturePlugins';
export type { TextureLoadOptions } from './model/TextureAssets';

function assertValidXmlText(text: string, relPath: string): void {
  const cleaned = text.replace(/^\uFEFF/, '').trim();
  if (!cleaned || !cleaned.startsWith('<') || !cleaned.includes('>')) {
    throw new Error(`Corrupt XML asset '${relPath}'`);
  }
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(cleaned, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new Error(`XML parse error in '${relPath}'`);
    }
  }
}

/**
 * Unified Meshopt + WebP GLB, HDR, Texture, JSON, and Text/XML asset loader.
 * Supports both standalone HTTP fetches (`./assets/...`) and IndexedDB blob resolvers,
 * with automatic single-retry corrupt-blob self-healing back to network origin (`?v=<sha8>`).
 */
export class AssetModelLoader {
  readonly decodedAssets?: DecodedAssetPool;
  private readonly source: AssetSource;
  private readonly images: DecodedImageCache;
  private readonly textures: TextureAssets;
  private readonly models: GlbAssets;
  private readonly jsonCache = new Map<string, Promise<unknown>>();
  private readonly textCache = new Map<string, Promise<string>>();

  constructor(options: AssetModelLoaderOptions = {}) {
    this.decodedAssets = options.decodedAssets;
    this.source = new AssetSource(options);
    this.images = new DecodedImageCache(this.source);
    this.textures = new TextureAssets(this.source, this.images);
    this.models = new GlbAssets(this.source, this.images);
  }

  getDirectOriginUrl(relPath: string): string {
    return this.source.getDirectOriginUrl(relPath);
  }

  recoverCorruptAssetUrl(relPath: string, kind: CorruptAssetKind, err?: unknown): Promise<string> {
    return this.source.recoverCorruptAssetUrl(relPath, kind, err);
  }

  resolveUrl(relPath: string): Promise<string> {
    return this.source.resolveUrl(relPath);
  }

  resolveTextureUrl(relPath: string): Promise<string> {
    return this.source.resolveTextureUrl(relPath);
  }

  loadArrayBuffer(relPath: string): Promise<ArrayBuffer> {
    return this.source.loadArrayBuffer(relPath);
  }

  private storeRepairedText(key: string, text: string, contentType: string): Promise<void> {
    return this.source.tryStoreRepairedBytes(key, new TextEncoder().encode(text).buffer, contentType);
  }

  /**
   * Force-evict a cached text/XML asset and fetch it once directly from network origin (`?v=<sha8>`).
   * Used by callers such as `ArenaSceneManager` if downstream MJCF/XML parsing fails on a cached blob.
   */
  async refetchTextFromOrigin(relPath: string, err?: unknown): Promise<string> {
    const key = normalizeAssetPath(relPath);
    this.textCache.delete(key);
    this.jsonCache.delete(key);

    const isXml = key.toLowerCase().endsWith('.xml');
    const originUrl = await this.recoverCorruptAssetUrl(key, isXml ? 'xml' : 'text', err);
    const resp = await fetch(originUrl, { cache: 'no-store' });
    if (!resp.ok) {
      throw new Error(`Failed to fetch text asset '${key}' from origin (${resp.status})`);
    }
    const text = await resp.text();
    if (isXml) {
      assertValidXmlText(text, key);
    }
    await this.storeRepairedText(key, text, isXml ? 'application/xml' : 'text/plain');
    return text;
  }

  async loadText(relPath: string): Promise<string> {
    const key = normalizeAssetPath(relPath);
    const cached = this.textCache.get(key);
    if (cached) return cached;

    const isXml = key.toLowerCase().endsWith('.xml');

    const promise = (async () => {
      const url = await this.resolveUrl(key);
      const readAndValidate = async (targetUrl: string, noStore: boolean): Promise<string> => {
        const resp = await fetch(targetUrl, noStore ? { cache: 'no-store' } : undefined);
        if (!resp.ok) {
          throw new Error(`Failed to fetch text asset '${key}' (${resp.status})`);
        }
        const text = await resp.text();
        if (isXml) {
          assertValidXmlText(text, key);
        }
        return text;
      };

      try {
        return await readAndValidate(url, false);
      } catch (err) {
        if (!isBlobUrl(url)) throw err;
        const originUrl = await this.recoverCorruptAssetUrl(key, isXml ? 'xml' : 'text', err);
        const text = await readAndValidate(originUrl, true);
        await this.storeRepairedText(key, text, isXml ? 'application/xml' : 'text/plain');
        return text;
      }
    })();

    this.textCache.set(key, promise);
    promise.catch(() => this.textCache.delete(key));
    return promise;
  }

  async loadJson<T>(relPath: string): Promise<T> {
    const key = normalizeAssetPath(relPath);
    const cached = this.jsonCache.get(key);
    if (cached) return cached as Promise<T>;

    const isManifestJson = key === 'manifest.json' || key.endsWith('/manifest.json');

    const promise = (async () => {
      const url = await this.resolveUrl(key);
      const readAndParse = async (targetUrl: string, noStore: boolean): Promise<{ text: string; data: T }> => {
        const cacheMode: RequestCache | undefined = noStore
          ? 'no-store'
          : isManifestJson && !isBlobUrl(targetUrl)
            ? 'no-cache'
            : undefined;
        const resp = await fetch(targetUrl, cacheMode ? { cache: cacheMode } : undefined);
        if (!resp.ok) {
          throw new Error(`Failed to fetch JSON asset '${key}' (${resp.status})`);
        }
        const text = await resp.text();
        const data = JSON.parse(text) as T;
        return { text, data };
      };

      try {
        const { data } = await readAndParse(url, false);
        return data;
      } catch (err) {
        if (!isBlobUrl(url)) throw err;
        this.textCache.delete(key);
        const originUrl = await this.recoverCorruptAssetUrl(key, 'json', err);
        const { text, data } = await readAndParse(originUrl, true);
        await this.storeRepairedText(key, text, 'application/json');
        return data;
      }
    })();

    this.jsonCache.set(key, promise);
    promise.catch(() => this.jsonCache.delete(key));
    return promise;
  }

  loadGlb(relPath: string, onDecode?: () => void): Promise<GLTF> {
    return this.models.loadGlb(relPath, onDecode);
  }

  loadTexture(relPath: string, options: TextureLoadOptions = {}): Promise<THREE.Texture> {
    return this.textures.loadTexture(relPath, options);
  }

  loadTextureBitmap(relPath: string, options: TextureLoadOptions = {}): Promise<THREE.Texture> {
    return this.textures.loadTextureBitmap(relPath, options);
  }

  getCachedHdr(relPath: string): THREE.DataTexture | null {
    return this.textures.getCachedHdr(relPath);
  }

  canSkipProceduralPmremFallback(relPath: string): boolean {
    return this.textures.canSkipProceduralPmremFallback(relPath);
  }

  loadHdr(relPath: string): Promise<THREE.DataTexture | null> {
    return this.textures.loadHdr(relPath);
  }

  dispose(): void {
    this.source.dispose();
    this.textures.dispose();
    this.models.dispose();
    this.images.dispose();
    this.jsonCache.clear();
    this.textCache.clear();
  }
}
