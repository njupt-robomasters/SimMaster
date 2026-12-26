import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { MeshoptDecoder } from 'meshoptimizer';
import { assetManager } from '@/assets';

export type AssetUrlResolver = (relPath: string) => Promise<string>;

export type CorruptAssetKind = 'glb' | 'texture' | 'json' | 'xml' | 'hdr' | 'text';

export interface AssetCorruptRecoveryHandler {
  evictCachedAsset(relPath: string): Promise<void>;
  getAssetUrl?(relPath: string): string;
  storeRepairedAsset?(relPath: string, bytes: ArrayBuffer, contentType?: string): Promise<void>;
}

export interface AssetModelLoaderOptions {
  /** Base URL prefix when no custom assetUrlResolver is supplied (default: './assets'). */
  assetBaseUrl?: string;
  /** Optional external resolver hook (e.g. IndexedDB AssetManager returning blob URLs). */
  assetUrlResolver?: AssetUrlResolver;
  /**
   * Optional corrupt-blob recovery handler. Defaults to the shared `assetManager` singleton so
   * failed cached `blob:` decodes evict the bad entry from `simmaster-assets` and retry once
   * directly from network origin (`?v=<sha8>`). Pass `null` to disable eviction hooks.
   */
  corruptAssetRecovery?: AssetCorruptRecoveryHandler | null;
  /** Optional WARN logger hook for corrupt-blob self-heal diagnostics. */
  onWarn?: (message: string, err?: unknown) => void;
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

function isBlobUrl(url: string): boolean {
  return url.startsWith('blob:');
}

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
 * Traverse all scenes in a decoded GLTF asset and dispose every unique BufferGeometry,
 * Material, and embedded Texture once.
 */
export function disposeGltfResources(gltf: GLTF | null | undefined): void {
  if (!gltf) return;
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  const collectMaterial = (mat: THREE.Material | null | undefined) => {
    if (!mat || materials.has(mat)) return;
    materials.add(mat);
    for (const value of Object.values(mat as unknown as Record<string, unknown>)) {
      if (value instanceof THREE.Texture) {
        textures.add(value);
      }
    }
  };

  const roots: THREE.Object3D[] = [];
  if (gltf.scene) roots.push(gltf.scene);
  if (Array.isArray(gltf.scenes)) {
    for (const s of gltf.scenes) {
      if (s && !roots.includes(s)) roots.push(s);
    }
  }

  for (const root of roots) {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry && typeof mesh.geometry.dispose === 'function') {
        geometries.add(mesh.geometry);
      }
      if (Array.isArray(mesh.material)) {
        for (const m of mesh.material) collectMaterial(m);
      } else if (mesh.material) {
        collectMaterial(mesh.material);
      }
    });
  }

  for (const tex of textures) {
    tex.dispose();
  }
  for (const mat of materials) {
    mat.dispose();
  }
  for (const geo of geometries) {
    geo.dispose();
  }
}

/**
 * Unified Meshopt + WebP GLB, HDR, Texture, JSON, and Text/XML asset loader.
 * Supports both standalone HTTP fetches (`./assets/...`) and IndexedDB blob resolvers,
 * with automatic single-retry corrupt-blob self-healing back to network origin (`?v=<sha8>`).
 */
export class AssetModelLoader {
  private readonly assetBaseUrl: string;
  private readonly hasCustomAssetBaseUrl: boolean;
  private readonly assetUrlResolver?: AssetUrlResolver;
  private readonly corruptAssetRecovery: AssetCorruptRecoveryHandler | null;
  private readonly onWarn?: (message: string, err?: unknown) => void;

  private readonly glbCache = new Map<string, Promise<GLTF>>();
  private readonly textureCache = new Map<string, Promise<THREE.Texture>>();
  private readonly hdrCache = new Map<string, Promise<THREE.DataTexture | null>>();
  private readonly jsonCache = new Map<string, Promise<unknown>>();
  private readonly textCache = new Map<string, Promise<string>>();
  private readonly resolvedTextures: THREE.Texture[] = [];
  private readonly resolvedGlbs = new Set<GLTF>();
  private readonly disposedGlbs = new WeakSet<GLTF>();
  private disposed = false;

  constructor(options: AssetModelLoaderOptions = {}) {
    this.hasCustomAssetBaseUrl = options.assetBaseUrl !== undefined;
    this.assetBaseUrl = (options.assetBaseUrl ?? './assets').replace(/\/+$/, '');
    this.assetUrlResolver = options.assetUrlResolver;
    this.corruptAssetRecovery =
      options.corruptAssetRecovery === undefined ? assetManager : options.corruptAssetRecovery;
    this.onWarn = options.onWarn;
  }

  private logWarn(message: string, err?: unknown): void {
    if (this.onWarn) {
      this.onWarn(message, err);
      return;
    }
    if (err !== undefined) {
      console.warn(message, err);
    } else {
      console.warn(message);
    }
  }

  /** Build a direct network-origin URL with `?v=<sha8>` when known by the asset manifest. */
  getDirectOriginUrl(relPath: string): string {
    const normalized = normalizeAssetPath(relPath);
    const recovery = this.corruptAssetRecovery;
    if (recovery?.getAssetUrl) {
      const candidate = recovery.getAssetUrl(normalized);
      if (candidate && !isBlobUrl(candidate)) {
        if (!this.hasCustomAssetBaseUrl) {
          return candidate;
        }
        const qIdx = candidate.indexOf('?');
        const query = qIdx >= 0 ? candidate.slice(qIdx) : '';
        return `${this.assetBaseUrl}/${normalized}${query}`;
      }
    }
    return `${this.assetBaseUrl}/${normalized}`;
  }

  /**
   * Evict a single corrupt cached asset from `simmaster-assets`, emit a clean WARN,
   * and return its direct network-origin URL (`?v=<sha8>`) for a single retry.
   */
  async recoverCorruptAssetUrl(
    relPath: string,
    kind: CorruptAssetKind,
    err?: unknown,
  ): Promise<string> {
    const normalized = normalizeAssetPath(relPath);
    try {
      await this.corruptAssetRecovery?.evictCachedAsset(normalized);
    } catch {
      // Never block origin retry if cache eviction itself fails.
    }
    const originUrl = this.getDirectOriginUrl(normalized);
    this.logWarn(
      `[AssetModelLoader] Corrupt cached ${kind} "${normalized}" failed decode; evicted from simmaster-assets and retrying once from origin (${originUrl})`,
      err,
    );
    return originUrl;
  }

  private inferContentType(
    relPath: string,
    headerType?: string | null,
    fallback?: string,
  ): string {
    if (headerType) {
      const cleaned = headerType.split(';')[0]?.trim();
      if (cleaned) return cleaned;
    }
    const lower = relPath.toLowerCase();
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.hdr')) return 'image/vnd.radiance';
    if (lower.endsWith('.glb')) return 'model/gltf-binary';
    if (lower.endsWith('.json')) return 'application/json';
    if (lower.endsWith('.xml')) return 'application/xml';
    return fallback ?? 'application/octet-stream';
  }

  private async tryStoreRepairedBytes(
    normalizedPath: string,
    bytes: ArrayBuffer,
    contentType?: string,
  ): Promise<void> {
    try {
      await this.corruptAssetRecovery?.storeRepairedAsset?.(normalizedPath, bytes, contentType);
    } catch {
      // Self-heal cache writeback is best-effort and must never fail the caller.
    }
  }

  private async tryFetchAndStoreRepaired(
    normalizedPath: string,
    originUrl: string,
    fallbackContentType?: string,
  ): Promise<void> {
    if (this.disposed || !this.corruptAssetRecovery?.storeRepairedAsset) return;
    try {
      const resp = await fetch(originUrl, { cache: 'no-store' });
      if (!resp.ok) return;
      const bytes = await resp.arrayBuffer();
      if (bytes.byteLength <= 0) return;
      const contentType = this.inferContentType(
        normalizedPath,
        resp.headers.get('content-type'),
        fallbackContentType,
      );
      await this.tryStoreRepairedBytes(normalizedPath, bytes, contentType);
    } catch {
      // Self-heal cache writeback is best-effort and must never fail the caller.
    }
  }

  /** Resolve a normalized asset path into a fetchable URL (HTTP or IndexedDB blob URL). */
  async resolveUrl(relPath: string): Promise<string> {
    const normalized = normalizeAssetPath(relPath);
    if (this.assetUrlResolver) {
      return this.assetUrlResolver(normalized);
    }
    return `${this.assetBaseUrl}/${normalized}`;
  }

  private async resolveTextureTarget(relPath: string): Promise<{ effectiveKey: string; url: string }> {
    const normalized = normalizeAssetPath(relPath);
    if (!LOSSLESS_DATA_TEXTURE_RE.test(normalized) && KNOWN_WEBP_CONVERTED_TEXTURE_RE.test(normalized)) {
      const webpPath = normalized.replace(/\.png$/i, '.webp');
      try {
        return { effectiveKey: webpPath, url: await this.resolveUrl(webpPath) };
      } catch {
        // Fallback to original path below
      }
    }
    return { effectiveKey: normalized, url: await this.resolveUrl(normalized) };
  }

  /**
   * Resolve a texture path, automatically preferring compressed `.webp` variants when
   * legacy GLB external URIs reference `.png` arena textures converted by the asset pipeline.
   */
  async resolveTextureUrl(relPath: string): Promise<string> {
    const target = await this.resolveTextureTarget(relPath);
    return target.url;
  }

  async loadArrayBuffer(relPath: string): Promise<ArrayBuffer> {
    const normalized = normalizeAssetPath(relPath);
    const url = await this.resolveUrl(normalized);
    const fetchBuf = async (targetUrl: string, noStore: boolean): Promise<ArrayBuffer> => {
      const resp = await fetch(targetUrl, noStore ? { cache: 'no-store' } : undefined);
      if (!resp.ok) {
        throw new Error(`Failed to fetch asset '${normalized}' (${resp.status} ${resp.statusText})`);
      }
      return resp.arrayBuffer();
    };

    try {
      return await fetchBuf(url, false);
    } catch (err) {
      if (!isBlobUrl(url)) throw err;
      const originUrl = await this.recoverCorruptAssetUrl(normalized, 'glb', err);
      const buffer = await fetchBuf(originUrl, true);
      await this.tryStoreRepairedBytes(normalized, buffer);
      return buffer;
    }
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
    const encoded = new TextEncoder().encode(text);
    await this.tryStoreRepairedBytes(
      key,
      encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
      isXml ? 'application/xml' : 'text/plain',
    );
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
        const encoded = new TextEncoder().encode(text);
        await this.tryStoreRepairedBytes(
          key,
          encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
          isXml ? 'application/xml' : 'text/plain',
        );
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
        const encoded = new TextEncoder().encode(text);
        await this.tryStoreRepairedBytes(
          key,
          encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
          'application/json',
        );
        return data;
      }
    })();

    this.jsonCache.set(key, promise);
    promise.catch(() => this.jsonCache.delete(key));
    return promise;
  }

  /**
   * Load and decode a Meshopt + WebP GLB asset.
   * Resolves external texture references via `assetUrlResolver` (or `./assets`) cleanly,
   * and automatically self-heals corrupt cached `blob:` GLBs by evicting the bad entry from
   * `simmaster-assets` and retrying once directly from network origin (`?v=<sha8>`).
   */
  async loadGlb(relPath: string): Promise<GLTF> {
    const key = normalizeAssetPath(relPath);
    const cached = this.glbCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      await ensureMeshoptReady();
      const glbDir = dirnamePosix(key);

      const trackedBlobExternals: string[] = [];

      const loadAndParseGlb = async (
        targetUrl: string,
        forceOriginExternal: boolean,
      ): Promise<{ gltf: GLTF; buffer: ArrayBuffer }> => {
        if (!forceOriginExternal) {
          trackedBlobExternals.length = 0;
        }
        const resp = await fetch(targetUrl, forceOriginExternal ? { cache: 'no-store' } : undefined);
        if (!resp.ok) {
          throw new Error(`Failed to fetch GLB '${key}' (${resp.status} ${resp.statusText})`);
        }
        const buffer = await resp.arrayBuffer();
        if (buffer.byteLength < 20) {
          throw new Error(`Truncated/corrupt GLB payload for '${key}' (${buffer.byteLength} B)`);
        }

        const externalUris = extractGlbExternalImageUris(buffer);
        const urlMap = new Map<string, string>();

        if (externalUris.length > 0) {
          await Promise.all(
            externalUris.map(async (rawUri) => {
              const joined = normalizeAssetPath(glbDir ? `${glbDir}/${rawUri}` : rawUri);
              try {
                if (forceOriginExternal) {
                  const preferredKey =
                    !LOSSLESS_DATA_TEXTURE_RE.test(joined) && KNOWN_WEBP_CONVERTED_TEXTURE_RE.test(joined)
                      ? joined.replace(/\.png$/i, '.webp')
                      : joined;
                  const resolved = this.getDirectOriginUrl(preferredKey);
                  urlMap.set(rawUri, resolved);
                  urlMap.set(`./${rawUri}`, resolved);
                  urlMap.set(joined, resolved);
                } else {
                  const target = await this.resolveTextureTarget(joined);
                  if (isBlobUrl(target.url)) {
                    trackedBlobExternals.push(target.effectiveKey);
                  }
                  urlMap.set(rawUri, target.url);
                  urlMap.set(`./${rawUri}`, target.url);
                  urlMap.set(joined, target.url);
                }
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
        return { gltf, buffer };
      };

      const finalizeGlb = (gltf: GLTF): GLTF => {
        if (this.disposed) {
          if (!this.disposedGlbs.has(gltf)) {
            this.disposedGlbs.add(gltf);
            disposeGltfResources(gltf);
          }
          return gltf;
        }
        this.resolvedGlbs.add(gltf);
        return gltf;
      };

      const url = await this.resolveUrl(key);
      try {
        const result = await loadAndParseGlb(url, false);
        return finalizeGlb(result.gltf);
      } catch (err) {
        const hadBlobMain = isBlobUrl(url);
        const uniqueBlobExternals = Array.from(new Set(trackedBlobExternals));
        if (!hadBlobMain && uniqueBlobExternals.length === 0) throw err;
        const retryUrl = hadBlobMain
          ? await this.recoverCorruptAssetUrl(key, 'glb', err)
          : url;
        for (const extKey of uniqueBlobExternals) {
          await this.recoverCorruptAssetUrl(extKey, 'texture', err);
        }
        const retried = await loadAndParseGlb(retryUrl, true);
        if (hadBlobMain) {
          await this.tryStoreRepairedBytes(key, retried.buffer, 'model/gltf-binary');
        }
        for (const extKey of uniqueBlobExternals) {
          await this.tryFetchAndStoreRepaired(extKey, this.getDirectOriginUrl(extKey));
        }
        return finalizeGlb(retried.gltf);
      }
    })();

    if (!this.disposed) {
      this.glbCache.set(key, promise);
    }
    promise.catch(() => this.glbCache.delete(key));
    return promise;
  }

  /** Load an image texture (PNG/WebP) with optional sRGB color space, glTF UV convention, and corrupt-blob self-heal. */
  async loadTexture(
    relPath: string,
    options: { srgb?: boolean; flipY?: boolean; anisotropy?: number } = {},
  ): Promise<THREE.Texture> {
    const key = normalizeAssetPath(relPath);
    const cacheKey = `${key}|srgb=${options.srgb !== false}|flipY=${options.flipY === true}`;
    const cached = this.textureCache.get(cacheKey);
    if (cached) return cached;

    const promise = (async () => {
      const target = await this.resolveTextureTarget(key);
      if (this.disposed) {
        const empty = new THREE.Texture();
        empty.dispose();
        return empty;
      }
      const loadFromUrl = async (targetUrl: string): Promise<THREE.Texture> => {
        const loader = new THREE.TextureLoader();
        const tex = await loader.loadAsync(targetUrl);
        tex.colorSpace = options.srgb === false ? THREE.NoColorSpace : THREE.SRGBColorSpace;
        tex.flipY = options.flipY === true;
        if (options.anisotropy && options.anisotropy > 1) {
          tex.anisotropy = options.anisotropy;
        }
        tex.needsUpdate = true;
        return tex;
      };

      let tex: THREE.Texture;
      try {
        tex = await loadFromUrl(target.url);
      } catch (err) {
        if (!isBlobUrl(target.url)) throw err;
        const originUrl = await this.recoverCorruptAssetUrl(target.effectiveKey, 'texture', err);
        if (this.disposed) {
          const empty = new THREE.Texture();
          empty.dispose();
          return empty;
        }
        tex = await loadFromUrl(originUrl);
        await this.tryFetchAndStoreRepaired(target.effectiveKey, originUrl);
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

  /** Load an RGBE `.hdr` environment map; self-heals corrupt blobs once and returns null cleanly if unavailable. */
  async loadHdr(relPath: string): Promise<THREE.DataTexture | null> {
    const key = normalizeAssetPath(relPath);
    const cached = this.hdrCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      const loadFromUrl = async (targetUrl: string): Promise<THREE.DataTexture> => {
        const loader = new RGBELoader();
        loader.setDataType(THREE.HalfFloatType);
        const hdr = await loader.loadAsync(targetUrl);
        hdr.mapping = THREE.EquirectangularReflectionMapping;
        return hdr;
      };

      try {
        const url = await this.resolveUrl(key);
        if (this.disposed) return null;
        let hdr: THREE.DataTexture;
        try {
          hdr = await loadFromUrl(url);
        } catch (err) {
          if (!isBlobUrl(url)) throw err;
          const originUrl = await this.recoverCorruptAssetUrl(key, 'hdr', err);
          if (this.disposed) return null;
          hdr = await loadFromUrl(originUrl);
          await this.tryFetchAndStoreRepaired(key, originUrl, 'image/vnd.radiance');
        }
        if (this.disposed) {
          hdr.dispose();
          return null;
        }
        this.resolvedTextures.push(hdr);
        return hdr;
      } catch {
        return null;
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

    for (const gltf of this.resolvedGlbs) {
      if (!this.disposedGlbs.has(gltf)) {
        this.disposedGlbs.add(gltf);
        disposeGltfResources(gltf);
      }
    }
    this.resolvedGlbs.clear();

    for (const glbPromise of this.glbCache.values()) {
      void glbPromise.then(
        (gltf) => {
          if (gltf && !this.disposedGlbs.has(gltf)) {
            this.disposedGlbs.add(gltf);
            disposeGltfResources(gltf);
          }
        },
        () => {},
      );
    }

    this.glbCache.clear();
    this.textureCache.clear();
    this.hdrCache.clear();
    this.jsonCache.clear();
    this.textCache.clear();
  }
}
