import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { MeshoptDecoder } from 'meshoptimizer';

export type AssetUrlResolver = (relPath: string) => Promise<string>;

export interface AssetModelLoaderOptions {
  /** Base URL prefix when no custom assetUrlResolver is supplied (default: './assets'). */
  assetBaseUrl?: string;
  /** Optional external resolver hook (e.g. CacheStorage AssetManager returning blob URLs). */
  assetUrlResolver?: AssetUrlResolver;
}

const KNOWN_WEBP_CONVERTED_TEXTURE_RE =
  /(?:^|\/)(?:concrete|court|deck|metal|rubber)-(?:color|mr|normal)\.png$|\/cad-mr\.png$/i;

const LOSSLESS_DATA_TEXTURE_RE = /(?:^|\/)(?:floor-print|floor-nir905)\.png$/i;

let meshoptReadyPromise: Promise<void> | null = null;

function ensureMeshoptReady(): Promise<void> {
  if (!meshoptReadyPromise) {
    meshoptReadyPromise = Promise.resolve(MeshoptDecoder.ready).catch(() => {
      // Allow environments without WASM SIMD to fall back gracefully if decoder already initialized
    });
  }
  return meshoptReadyPromise;
}

/** Normalize a POSIX-style relative asset path, resolving '.' and '..' segments. */
export function normalizeAssetPath(relPath: string): string {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = cleaned.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function dirnamePosix(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(0, idx) : '';
}

/**
 * Inspect a GLB binary header and extract external image URIs (if any) without decoding buffers.
 */
function extractGlbExternalImageUris(buffer: ArrayBuffer): string[] {
  if (buffer.byteLength < 20) return [];
  const view = new DataView(buffer);
  // Magic 'glTF' = 0x46546C67
  if (view.getUint32(0, true) !== 0x46546c67) return [];
  const jsonLen = view.getUint32(12, true);
  // Chunk type 'JSON' = 0x4E4F534A
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > buffer.byteLength) return [];

  try {
    const jsonBytes = new Uint8Array(buffer, 20, jsonLen);
    const jsonText = new TextDecoder('utf-8').decode(jsonBytes);
    const parsed = JSON.parse(jsonText) as { images?: Array<{ uri?: string }> };
    if (!Array.isArray(parsed.images)) return [];
    const uris: string[] = [];
    for (const img of parsed.images) {
      if (typeof img?.uri === 'string' && !img.uri.startsWith('data:')) {
        uris.push(img.uri);
      }
    }
    return uris;
  } catch {
    return [];
  }
}

/**
 * Unified Meshopt + WebP GLB, HDR, Texture, JSON, and Text asset loader.
 * Supports both standalone HTTP fetches (`./assets/...`) and external CacheStorage blob resolvers.
 */
export class AssetModelLoader {
  private readonly assetBaseUrl: string;
  private readonly assetUrlResolver?: AssetUrlResolver;

  private readonly glbCache = new Map<string, Promise<GLTF>>();
  private readonly textureCache = new Map<string, Promise<THREE.Texture>>();
  private readonly hdrCache = new Map<string, Promise<THREE.DataTexture | null>>();
  private readonly jsonCache = new Map<string, Promise<unknown>>();
  private readonly textCache = new Map<string, Promise<string>>();
  private readonly resolvedTextures: THREE.Texture[] = [];
  private disposed = false;

  constructor(options: AssetModelLoaderOptions = {}) {
    this.assetBaseUrl = (options.assetBaseUrl ?? './assets').replace(/\/+$/, '');
    this.assetUrlResolver = options.assetUrlResolver;
  }

  /** Resolve a normalized asset path into a fetchable URL (HTTP or CacheStorage blob URL). */
  async resolveUrl(relPath: string): Promise<string> {
    const normalized = normalizeAssetPath(relPath);
    if (this.assetUrlResolver) {
      return this.assetUrlResolver(normalized);
    }
    return `${this.assetBaseUrl}/${normalized}`;
  }

  /**
   * Resolve a texture path, automatically preferring compressed `.webp` variants when
   * legacy GLB external URIs reference `.png` arena textures converted by the asset pipeline.
   */
  async resolveTextureUrl(relPath: string): Promise<string> {
    const normalized = normalizeAssetPath(relPath);
    if (!LOSSLESS_DATA_TEXTURE_RE.test(normalized) && KNOWN_WEBP_CONVERTED_TEXTURE_RE.test(normalized)) {
      const webpPath = normalized.replace(/\.png$/i, '.webp');
      try {
        return await this.resolveUrl(webpPath);
      } catch {
        // Fallback to original path below
      }
    }
    return this.resolveUrl(normalized);
  }

  async loadArrayBuffer(relPath: string): Promise<ArrayBuffer> {
    const url = await this.resolveUrl(relPath);
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch asset '${relPath}' (${resp.status} ${resp.statusText})`);
    }
    return resp.arrayBuffer();
  }

  async loadText(relPath: string): Promise<string> {
    const key = normalizeAssetPath(relPath);
    const cached = this.textCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      const url = await this.resolveUrl(key);
      const resp = await fetch(url);
      if (!resp.ok) {
        throw new Error(`Failed to fetch text asset '${key}' (${resp.status})`);
      }
      return resp.text();
    })();

    this.textCache.set(key, promise);
    promise.catch(() => this.textCache.delete(key));
    return promise;
  }

  async loadJson<T>(relPath: string): Promise<T> {
    const key = normalizeAssetPath(relPath);
    const cached = this.jsonCache.get(key);
    if (cached) return cached as Promise<T>;

    const promise = (async () => {
      const text = await this.loadText(key);
      return JSON.parse(text) as T;
    })();

    this.jsonCache.set(key, promise);
    promise.catch(() => this.jsonCache.delete(key));
    return promise;
  }

  /**
   * Load and decode a Meshopt + WebP GLB asset.
   * Resolves external texture references via `assetUrlResolver` (or `./assets`) cleanly,
   * even when the GLB itself came from a `blob:` URL.
   */
  async loadGlb(relPath: string): Promise<GLTF> {
    const key = normalizeAssetPath(relPath);
    const cached = this.glbCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      await ensureMeshoptReady();
      const buffer = await this.loadArrayBuffer(key);
      const externalUris = extractGlbExternalImageUris(buffer);
      const glbDir = dirnamePosix(key);

      // Pre-resolve every external image URI so LoadingManager can rewrite synchronously
      const urlMap = new Map<string, string>();
      if (externalUris.length > 0) {
        await Promise.all(
          externalUris.map(async (rawUri) => {
            const joined = normalizeAssetPath(glbDir ? `${glbDir}/${rawUri}` : rawUri);
            try {
              const resolved = await this.resolveTextureUrl(joined);
              urlMap.set(rawUri, resolved);
              urlMap.set(`./${rawUri}`, resolved);
              urlMap.set(joined, resolved);
            } catch {
              // If external texture is unavailable, leave default URL so loader handles fallback
            }
          }),
        );
      }

      const manager = new THREE.LoadingManager();
      manager.setURLModifier((requestedUrl: string) => {
        const direct = urlMap.get(requestedUrl);
        if (direct) return direct;
        // Strip virtual prefix if Three.js prepended one
        const stripped = requestedUrl.replace(/^__simmaster_virtual__\//, '');
        const byStripped = urlMap.get(stripped);
        if (byStripped) return byStripped;
        const normalized = normalizeAssetPath(
          glbDir && !stripped.startsWith('http') && !stripped.startsWith('blob:') && !stripped.startsWith('data:')
            ? `${glbDir}/${stripped}`
            : stripped,
        );
        return urlMap.get(normalized) ?? requestedUrl;
      });

      const loader = new GLTFLoader(manager);
      loader.setMeshoptDecoder(MeshoptDecoder);

      const gltf = await loader.parseAsync(buffer, '__simmaster_virtual__/');
      return gltf;
    })();

    this.glbCache.set(key, promise);
    promise.catch(() => this.glbCache.delete(key));
    return promise;
  }

  /** Load an image texture (PNG/WebP) with optional sRGB color space and glTF UV convention. */
  async loadTexture(
    relPath: string,
    options: { srgb?: boolean; flipY?: boolean; anisotropy?: number } = {},
  ): Promise<THREE.Texture> {
    const key = normalizeAssetPath(relPath);
    const cacheKey = `${key}|srgb=${options.srgb !== false}|flipY=${options.flipY === true}`;
    const cached = this.textureCache.get(cacheKey);
    if (cached) return cached;

    const promise = (async () => {
      const url = await this.resolveTextureUrl(key);
      const loader = new THREE.TextureLoader();
      const tex = await loader.loadAsync(url);
      tex.colorSpace = options.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      tex.flipY = options.flipY === true;
      if (options.anisotropy && options.anisotropy > 1) {
        tex.anisotropy = options.anisotropy;
      }
      tex.needsUpdate = true;
      if (!this.disposed) {
        this.resolvedTextures.push(tex);
      }
      return tex;
    })();

    this.textureCache.set(cacheKey, promise);
    promise.catch(() => this.textureCache.delete(cacheKey));
    return promise;
  }

  /** Load an RGBE `.hdr` environment map; returns null cleanly if unavailable. */
  async loadHdr(relPath: string): Promise<THREE.DataTexture | null> {
    const key = normalizeAssetPath(relPath);
    const cached = this.hdrCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      try {
        const url = await this.resolveUrl(key);
        const loader = new RGBELoader();
        loader.setDataType(THREE.HalfFloatType);
        const hdr = await loader.loadAsync(url);
        hdr.mapping = THREE.EquirectangularReflectionMapping;
        if (!this.disposed) {
          this.resolvedTextures.push(hdr);
        }
        return hdr;
      } catch {
        return null;
      }
    })();

    this.hdrCache.set(key, promise);
    return promise;
  }

  dispose(): void {
    this.disposed = true;
    for (const tex of this.resolvedTextures) {
      tex.dispose();
    }
    this.resolvedTextures.length = 0;
    this.glbCache.clear();
    this.textureCache.clear();
    this.hdrCache.clear();
    this.jsonCache.clear();
    this.textCache.clear();
  }
}
