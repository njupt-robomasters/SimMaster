import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { MeshoptDecoder } from 'meshoptimizer';
import { assetManager } from '@/assets';
import { AssetIntegrityError } from '@/assets/assetIntegrity';
import { isSharedBitmap, type DecodedAssetPool } from './DecodedAssetPool';

export type AssetUrlResolver = (relPath: string) => Promise<string>;

export type CorruptAssetKind = 'glb' | 'texture' | 'json' | 'xml' | 'hdr' | 'text';

export interface AssetCorruptRecoveryHandler {
  evictCachedAsset(relPath: string): Promise<void>;
  getAssetUrl?(relPath: string): string;
  storeRepairedAsset?(relPath: string, bytes: ArrayBuffer, contentType?: string): Promise<void>;
  /** Optional direct IndexedDB/memory buffer read bypassing `createObjectURL` + `fetch(blob:)`. */
  getArrayBuffer?(relPath: string): Promise<ArrayBuffer | null>;
  /** Optional direct IndexedDB/memory Blob read bypassing `createObjectURL` + `fetch(blob:)`. */
  getBlob?(relPath: string): Promise<Blob | null>;
  /** Optional synchronous asset manifest snapshot for cache-presence checks. */
  getManifest?(): { files?: Array<{ path: string; sha256?: string }> } | null;
}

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

export interface AssetModelLoaderOptions {
  decodedAssets?: DecodedAssetPool;
  /** A custom package must never repair a bad file from the built-in model at the same path. */
  importedRobot?: boolean;
  /** Base URL prefix when no custom assetUrlResolver is supplied (default: './assets'). */
  assetBaseUrl?: string;
  /** Optional external resolver hook (e.g. IndexedDB AssetManager returning blob URLs). */
  assetUrlResolver?: AssetUrlResolver;
  /** Optional direct ArrayBuffer resolver bypassing blob URL double-hops. */
  assetArrayBufferResolver?: (relPath: string) => Promise<ArrayBuffer | null>;
  /** Optional direct Blob resolver bypassing blob URL double-hops. */
  assetBlobResolver?: (relPath: string) => Promise<Blob | null>;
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

const GLTF_FILTERS: Record<number, THREE.TextureFilter> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9985: THREE.LinearMipmapNearestFilter,
  9986: THREE.NearestMipmapLinearFilter,
  9987: THREE.LinearMipmapLinearFilter,
};

const GLTF_WRAPPINGS: Record<number, THREE.Wrapping> = {
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
  10497: THREE.RepeatWrapping,
};

let meshoptReadyPromise: Promise<void> | null = null;
let meshoptWorkersInitialized = false;
let cachedWebpSupportPromise: Promise<boolean> | null = null;

/**
 * Configure MeshoptDecoder Web Workers so 90-135 MB GLB vertex/index WASM decompression
 * runs off the main thread across up to 4 worker threads, falling back cleanly to
 * main-thread WASM under restricted CSP or headless/jsdom test environments.
 */
export function configureMeshoptWorkers(): number {
  if (meshoptWorkersInitialized) return 0;
  if (
    !MeshoptDecoder.supported ||
    typeof Worker === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof MeshoptDecoder.useWorkers !== 'function'
  ) {
    return 0;
  }
  const hw =
    typeof navigator !== 'undefined' && Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency
      : 4;
  const workerCount = Math.min(4, Math.max(1, Math.floor(hw || 4)));
  try {
    MeshoptDecoder.useWorkers(workerCount);
    meshoptWorkersInitialized = true;
    return workerCount;
  } catch {
    try {
      MeshoptDecoder.useWorkers(0);
    } catch {
      // ignore partial worker teardown errors
    }
    meshoptWorkersInitialized = true;
    return 0;
  }
}

/** Reset cached Meshopt worker/ready initialization state (for unit tests only). */
export function resetMeshoptWorkerStateForTest(): void {
  meshoptReadyPromise = null;
  meshoptWorkersInitialized = false;
}

export function ensureMeshoptReady(): Promise<void> {
  if (!meshoptReadyPromise) {
    configureMeshoptWorkers();
    meshoptReadyPromise = Promise.resolve(MeshoptDecoder.ready).catch(() => {
      // Allow environments without WASM SIMD to fall back gracefully if decoder already initialized
    });
  }
  return meshoptReadyPromise;
}

/**
 * Single shared WebP capability probe across all `GLTFLoader` parses, eliminating the
 * 7+ duplicate `1x1 data:image/webp` `Image` probes created by per-GLB `new GLTFLoader()`.
 */
export function detectWebpSupportOnce(): Promise<boolean> {
  if (!cachedWebpSupportPromise) {
    if (typeof Image === 'undefined') {
      cachedWebpSupportPromise = Promise.resolve(true);
    } else {
      cachedWebpSupportPromise = new Promise<boolean>((resolve) => {
        const image = new Image();
        image.onload = image.onerror = () => {
          resolve(image.height === 1);
        };
        image.src =
          'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
      });
    }
  }
  return cachedWebpSupportPromise;
}

function canUseImageBitmapDecode(): boolean {
  if (typeof createImageBitmap !== 'function') return false;
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent || '';
    const isSafari = /^((?!chrome|android).)*safari/i.test(ua);
    if (isSafari) {
      const m = ua.match(/Version\/(\d+)/);
      if (m && Number.parseInt(m[1], 10) < 17) return false;
    }
    if (ua.includes('Firefox')) {
      const m = ua.match(/Firefox\/(\d+)\./);
      if (m && Number.parseInt(m[1], 10) < 98) return false;
    }
  }
  return true;
}

function hashBufferContentKey(buffer: ArrayBuffer | Uint8Array, mimeType: string): string {
  const len = buffer.byteLength;
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let h1 = 0x811c9dc5 ^ len;
  let h2 = 0x01000193 ^ (len >>> 1);
  const wordCount = len >>> 2;
  if (wordCount > 0) {
    const view = new DataView(u8.buffer, u8.byteOffset, len);
    for (let i = 0; i < wordCount; i += 1) {
      const w = view.getUint32(i << 2, true);
      h1 = Math.imul(h1 ^ w, 0x01000193);
      h2 = Math.imul(h2 ^ ((w << 13) | (w >>> 19)), 0x85ebca6b);
    }
  }
  for (let i = wordCount << 2; i < len; i += 1) {
    const b = u8[i];
    h1 = Math.imul(h1 ^ b, 0x01000193);
    h2 = Math.imul(h2 ^ (b + i), 0x85ebca6b);
  }
  return `buf:${mimeType}:${len}:${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

async function decodeBlobToBitmapTexture(
  blob: Blob,
  bitmapOptions?: ImageBitmapOptions,
): Promise<THREE.Texture> {
  const bitmap = await createImageBitmap(blob, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
    ...bitmapOptions,
  });
  const tex = new THREE.Texture(bitmap);
  tex.needsUpdate = true;
  return tex;
}

function disposeTextureAndBitmap(tex: THREE.Texture): void {
  const img = tex.image as { close?: () => void } | undefined;
  tex.dispose();
  if (img && !isSharedBitmap(img) && typeof img.close === 'function') {
    try {
      img.close();
    } catch {
      // ignore already-closed ImageBitmap
    }
  }
}

interface GltfParserLike {
  json: {
    textures?: Array<{
      name?: string;
      source?: number;
      sampler?: number;
      extensions?: Record<string, { source?: number }>;
    }>;
    images?: Array<{
      name?: string;
      uri?: string;
      bufferView?: number;
      mimeType?: string;
      extras?: Record<string, unknown>;
    }>;
    samplers?: Record<number, { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }>;
    extensionsRequired?: string[];
  };
  options?: { manager?: THREE.LoadingManager };
  textureLoader: THREE.Loader;
  textureCache?: Record<string, Promise<THREE.Texture | null>>;
  associations?: Map<unknown, unknown>;
  getDependency(type: string, index: number): Promise<unknown>;
  loadTexture(textureIndex: number): Promise<THREE.Texture | null>;
  loadTextureImage(textureIndex: number, sourceIndex: number, loader: THREE.Loader): Promise<THREE.Texture | null>;
  loadImageSource(sourceIndex: number, loader: THREE.Loader): Promise<THREE.Texture | null>;
}

interface GlbParseTextureContext {
  glbDir: string;
  forceOriginExternal: boolean;
  externalTargets: Map<string, { effectiveKey: string; url: string }>;
  trackedBlobExternals: string[];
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
  readonly decodedAssets?: DecodedAssetPool;
  private readonly importedRobot: boolean;
  private readonly assetBaseUrl: string;
  private readonly hasCustomAssetBaseUrl: boolean;
  private readonly assetUrlResolver?: AssetUrlResolver;
  private readonly assetArrayBufferResolver?: (relPath: string) => Promise<ArrayBuffer | null>;
  private readonly assetBlobResolver?: (relPath: string) => Promise<Blob | null>;
  private readonly corruptAssetRecovery: AssetCorruptRecoveryHandler | null;
  private readonly onWarn?: (message: string, err?: unknown) => void;

  private readonly glbCache = new Map<string, Promise<GLTF>>();
  private readonly textureCache = new Map<string, Promise<THREE.Texture>>();
  private readonly sharedDecodedImageCache = new Map<string, Promise<THREE.Texture>>();
  private readonly hdrCache = new Map<string, Promise<THREE.DataTexture | null>>();
  private readonly resolvedHdrs = new Map<string, THREE.DataTexture>();
  private readonly hdrInFlight = new Set<string>();
  private readonly jsonCache = new Map<string, Promise<unknown>>();
  private readonly textCache = new Map<string, Promise<string>>();
  private readonly resolvedTextures: THREE.Texture[] = [];
  private readonly resolvedSharedImages = new Set<THREE.Texture>();
  private readonly resolvedGlbs = new Set<GLTF>();
  private readonly disposedGlbs = new WeakSet<GLTF>();
  private disposed = false;

  constructor(options: AssetModelLoaderOptions = {}) {
    this.decodedAssets = options.decodedAssets;
    this.importedRobot = !!options.importedRobot;
    this.hasCustomAssetBaseUrl = options.assetBaseUrl !== undefined;
    this.assetBaseUrl = (options.assetBaseUrl ?? './assets').replace(/\/+$/, '');
    this.assetUrlResolver = options.assetUrlResolver;
    this.assetArrayBufferResolver = options.assetArrayBufferResolver;
    this.assetBlobResolver = options.assetBlobResolver;
    this.corruptAssetRecovery = this.importedRobot ? null
      : options.corruptAssetRecovery === undefined ? assetManager : options.corruptAssetRecovery;
    this.onWarn = options.onWarn;
  }

  private async tryReadDirectArrayBuffer(normalizedPath: string): Promise<ArrayBuffer | null> {
    try {
      if (this.assetArrayBufferResolver) {
        const buf = await this.assetArrayBufferResolver(normalizedPath);
        if (buf) return buf;
      }
      if (this.corruptAssetRecovery?.getArrayBuffer) {
        const buf = await this.corruptAssetRecovery.getArrayBuffer(normalizedPath);
        if (buf) return buf;
      }
    } catch (error) {
      if (error instanceof AssetIntegrityError) throw error;
      // Fall back to URL fetch path
    }
    return null;
  }

  private async tryReadDirectBlob(normalizedPath: string): Promise<Blob | null> {
    try {
      if (this.assetBlobResolver) {
        const blob = await this.assetBlobResolver(normalizedPath);
        if (blob) return blob;
      }
      if (this.corruptAssetRecovery?.getBlob) {
        const blob = await this.corruptAssetRecovery.getBlob(normalizedPath);
        if (blob) return blob;
      }
    } catch (error) {
      if (error instanceof AssetIntegrityError) throw error;
      // Fall back to URL fetch path
    }
    return null;
  }

  private getOrDecodeSharedImageTexture(
    cacheKey: string,
    decodeBaseTexture: () => Promise<THREE.Texture>,
    bypassCache = false,
  ): Promise<THREE.Texture> {
    if (bypassCache) {
      this.sharedDecodedImageCache.delete(cacheKey);
    } else {
      const existing = this.sharedDecodedImageCache.get(cacheKey);
      if (existing) return existing;
    }

    const bitmapPool = this.decodedAssets;
    const key = cacheKey.replace(/^uri:/, '').replace(/:flipY$/, '');
    const digest = bitmapPool && cacheKey.startsWith('uri:')
      ? this.corruptAssetRecovery?.getManifest?.()?.files?.find(f => f.path === key)?.sha256
      : undefined;
    const content = digest ? digest + (cacheKey.endsWith(':flipY') ? ':flipY' : '')
      : cacheKey.startsWith('buf:') ? cacheKey : null;
    const decoded = bitmapPool && content && !bypassCache && canUseImageBitmapDecode()
      ? bitmapPool.image(content, async () => {
          const texture = await decodeBaseTexture();
          const image = texture.image as ImageBitmap;
          texture.dispose();
          return image;
        }).then(image => {
          const texture = new THREE.Texture(image);
          texture.needsUpdate = true;
          return texture;
        })
      : decodeBaseTexture();
    const promise = decoded.then((tex) => {
      if (this.disposed) {
        disposeTextureAndBitmap(tex);
        return tex;
      }
      this.resolvedSharedImages.add(tex);
      return tex;
    });

    if (!this.disposed) {
      this.sharedDecodedImageCache.set(cacheKey, promise);
    }
    promise.catch(() => {
      if (this.sharedDecodedImageCache.get(cacheKey) === promise) {
        this.sharedDecodedImageCache.delete(cacheKey);
      }
    });
    return promise;
  }

  private loadCachedGltfTexture(
    parser: GltfParserLike,
    textureIndex: number,
    sourceIndex: number,
    ctx: GlbParseTextureContext,
  ): Promise<THREE.Texture | null> | null {
    const json = parser.json;
    const textureDef = json.textures?.[textureIndex];
    const sourceDef = json.images?.[sourceIndex];
    if (!textureDef || !sourceDef) return null;

    const parseCacheKey = `${sourceDef.uri ?? sourceDef.bufferView}:${textureDef.sampler ?? ''}`;
    if (parser.textureCache?.[parseCacheKey]) {
      return parser.textureCache[parseCacheKey];
    }

    const canBitmap = canUseImageBitmapDecode();

    const promise = (async (): Promise<THREE.Texture | null> => {
      let baseTex: THREE.Texture;

      if (sourceDef.bufferView !== undefined) {
        const bufferView = (await parser.getDependency(
          'bufferView',
          sourceDef.bufferView,
        )) as ArrayBuffer;
        const mimeType = sourceDef.mimeType || 'image/webp';
        const contentKey = hashBufferContentKey(bufferView, mimeType);
        baseTex = await this.getOrDecodeSharedImageTexture(
          contentKey,
          async () => {
            if (canBitmap) {
              const blob = new Blob([bufferView], { type: mimeType });
              return decodeBlobToBitmapTexture(blob);
            }
            const loaded = await parser.loadImageSource(sourceIndex, parser.textureLoader);
            if (!loaded) throw new Error(`Failed to decode embedded image ${sourceIndex}`);
            return loaded;
          },
          ctx.forceOriginExternal,
        );
      } else if (typeof sourceDef.uri === 'string') {
        const rawUri = sourceDef.uri;
        if (rawUri.startsWith('data:')) {
          return parser.loadTextureImage(textureIndex, sourceIndex, parser.textureLoader);
        }
        const extInfo = ctx.externalTargets.get(rawUri);
        const effectiveKey =
          extInfo?.effectiveKey ??
          normalizeAssetPath(ctx.glbDir ? `${ctx.glbDir}/${rawUri}` : rawUri);
        const sharedKey = `uri:${effectiveKey}`;

        baseTex = await this.getOrDecodeSharedImageTexture(
          sharedKey,
          async () => {
            if (canBitmap) {
              let blob: Blob | null = null;
              if (!ctx.forceOriginExternal) {
                blob = await this.tryReadDirectBlob(effectiveKey);
                if (blob) {
                  ctx.trackedBlobExternals.push(effectiveKey);
                }
              }
              if (!blob) {
                const targetUrl =
                  extInfo?.url ||
                  (ctx.forceOriginExternal
                    ? this.getDirectOriginUrl(effectiveKey)
                    : (await this.resolveTextureTarget(effectiveKey)).url);
                if (!ctx.forceOriginExternal && isBlobUrl(targetUrl)) {
                  ctx.trackedBlobExternals.push(effectiveKey);
                }
                const resp = await fetch(
                  targetUrl,
                  ctx.forceOriginExternal ? { cache: 'no-store' } : undefined,
                );
                if (!resp.ok) {
                  throw new Error(
                    `Failed to fetch external GLB texture '${effectiveKey}' (${resp.status})`,
                  );
                }
                blob = await resp.blob();
              }
              return decodeBlobToBitmapTexture(blob);
            }

            let texLoader = parser.textureLoader;
            const handler = parser.options?.manager?.getHandler?.(rawUri);
            if (handler !== null && handler !== undefined) texLoader = handler;
            const loaded = await parser.loadImageSource(sourceIndex, texLoader);
            if (!loaded) throw new Error(`Failed to load external image '${effectiveKey}'`);
            return loaded;
          },
          ctx.forceOriginExternal,
        );
      } else {
        return null;
      }

      // Clone lightweight THREE.Texture wrapper sharing the single decoded ImageBitmap/Source
      // so per-material colorSpace/sampler/anisotropy & GLTF disposal stay cleanly isolated.
      const texture = baseTex.clone();
      texture.flipY = false;
      texture.name =
        textureDef.name ||
        sourceDef.name ||
        (typeof sourceDef.uri === 'string' && !sourceDef.uri.startsWith('data:image/')
          ? sourceDef.uri
          : '');

      const samplers = json.samplers || {};
      const sampler =
        (textureDef.sampler !== undefined ? samplers[textureDef.sampler] : undefined) || {};
      texture.magFilter =
        (GLTF_FILTERS[sampler.magFilter ?? 0] as THREE.MagnificationTextureFilter) ||
        THREE.LinearFilter;
      texture.minFilter =
        (GLTF_FILTERS[sampler.minFilter ?? 0] as THREE.MinificationTextureFilter) ||
        THREE.LinearMipmapLinearFilter;
      texture.wrapS = GLTF_WRAPPINGS[sampler.wrapS ?? 0] || THREE.RepeatWrapping;
      texture.wrapT = GLTF_WRAPPINGS[sampler.wrapT ?? 0] || THREE.RepeatWrapping;
      texture.generateMipmaps =
        !(texture as THREE.CompressedTexture).isCompressedTexture &&
        texture.minFilter !== THREE.NearestFilter &&
        texture.minFilter !== THREE.LinearFilter;
      texture.needsUpdate = true;

      if (sourceDef.extras !== undefined) {
        texture.userData = { ...sourceDef.extras };
      }
      texture.userData.mimeType =
        sourceDef.mimeType ||
        (typeof sourceDef.uri === 'string' ? this.inferContentType(sourceDef.uri) : 'image/webp');

      parser.associations?.set?.(texture, { textures: textureIndex });
      return texture;
    })().catch((err) => {
      if (!ctx.forceOriginExternal && ctx.trackedBlobExternals.length > 0) {
        throw err;
      }
      return null;
    });

    if (parser.textureCache) {
      parser.textureCache[parseCacheKey] = promise;
    }
    return promise;
  }

  private registerSharedGltfPlugins(loader: GLTFLoader, ctx: GlbParseTextureContext): void {
    // 1. Override built-in EXT_texture_webp with module-singleton WebP probe + shared decoded cache
    loader.register((rawParser) => {
      const parser = rawParser as unknown as GltfParserLike;
      return {
        name: 'EXT_texture_webp',
        loadTexture: (textureIndex: number) => {
          const textureDef = parser.json.textures?.[textureIndex];
          const ext = textureDef?.extensions?.EXT_texture_webp;
          if (!ext || typeof ext.source !== 'number') return null;
          const sourceIndex = ext.source;
          return detectWebpSupportOnce().then((isSupported) => {
            if (isSupported) {
              return this.loadCachedGltfTexture(parser, textureIndex, sourceIndex, ctx);
            }
            if (parser.json.extensionsRequired?.includes('EXT_texture_webp')) {
              throw new Error('THREE.GLTFLoader: WebP required by asset but unsupported.');
            }
            return parser.loadTexture(textureIndex);
          }) as Promise<THREE.Texture>;
        },
      };
    });

    // 2. Deduplicate standard non-WebP GLB textures (e.g. stadium.glb / perimeter.glb shared textures)
    loader.register((rawParser) => {
      const parser = rawParser as unknown as GltfParserLike;
      return {
        name: 'SIMMASTER_shared_texture_cache',
        loadTexture: (textureIndex: number) => {
          const textureDef = parser.json.textures?.[textureIndex];
          if (!textureDef || typeof textureDef.source !== 'number') return null;
          const exts = textureDef.extensions;
          if (
            exts &&
            (exts.EXT_texture_webp || exts.KHR_texture_basisu || exts.EXT_texture_avif)
          ) {
            return null;
          }
          return this.loadCachedGltfTexture(
            parser,
            textureIndex,
            textureDef.source,
            ctx,
          ) as Promise<THREE.Texture> | null;
        },
      };
    });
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
    if (this.importedRobot) throw err ?? new Error(`Invalid imported robot file: ${relPath}`);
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
    } catch (error) {
      if (error instanceof AssetIntegrityError) throw error;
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
    } catch (error) {
      if (error instanceof AssetIntegrityError) throw error;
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
    const directBuf = await this.tryReadDirectArrayBuffer(normalized);
    if (directBuf) {
      return directBuf;
    }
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
  async loadGlb(relPath: string, onDecode?: () => void): Promise<GLTF> {
    const key = normalizeAssetPath(relPath);
    const cached = this.glbCache.get(key);
    if (cached) return cached;

    const promise = (async () => {
      await ensureMeshoptReady();
      const glbDir = dirnamePosix(key);

      const trackedBlobExternals: string[] = [];

      const parseGlbBuffer = async (
        buffer: ArrayBuffer,
        forceOriginExternal: boolean,
      ): Promise<{ gltf: GLTF; buffer: ArrayBuffer }> => {
        onDecode?.();
        if (buffer.byteLength < 20) {
          throw new Error(`Truncated/corrupt GLB payload for '${key}' (${buffer.byteLength} B)`);
        }

        const externalUris = extractGlbExternalImageUris(buffer);
        const urlMap = new Map<string, string>();
        const externalTargets = new Map<string, { effectiveKey: string; url: string }>();
        const canDirectBlobDecode =
          canUseImageBitmapDecode() &&
          Boolean(this.assetBlobResolver || this.corruptAssetRecovery?.getBlob);

        if (externalUris.length > 0) {
          await Promise.all(
            externalUris.map(async (rawUri) => {
              const joined = normalizeAssetPath(glbDir ? `${glbDir}/${rawUri}` : rawUri);
              const preferredKey =
                !LOSSLESS_DATA_TEXTURE_RE.test(joined) && KNOWN_WEBP_CONVERTED_TEXTURE_RE.test(joined)
                  ? joined.replace(/\.png$/i, '.webp')
                  : joined;
              try {
                if (forceOriginExternal) {
                  const resolved = this.getDirectOriginUrl(preferredKey);
                  externalTargets.set(rawUri, { effectiveKey: preferredKey, url: resolved });
                  urlMap.set(rawUri, resolved);
                  urlMap.set(`./${rawUri}`, resolved);
                  urlMap.set(joined, resolved);
                } else if (canDirectBlobDecode) {
                  // Defer URL creation: our GLTF texture plugin reads Blob directly via AssetManager.getBlob()
                  // and only falls back to resolveTextureTarget() if not present in cache.
                  externalTargets.set(rawUri, { effectiveKey: preferredKey, url: '' });
                } else {
                  const target = await this.resolveTextureTarget(joined);
                  if (isBlobUrl(target.url)) {
                    trackedBlobExternals.push(target.effectiveKey);
                  }
                  externalTargets.set(rawUri, target);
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
        const pool = this.decodedAssets;
        loader.setMeshoptDecoder(!pool ? MeshoptDecoder : {
          ...MeshoptDecoder,
          decodeGltfBufferAsync: (count: number, size: number, source: Uint8Array, mode: string, filter?: string) => {
            // The GLTF parser creates device-local attributes over these read-only
            // bytes. Dynamic geometry is cloned before it is edited by the scene.
            const hash = hashBufferContentKey(source, [count, size, mode, filter].join(':'));
            return pool.geometry(hash, () => MeshoptDecoder.decodeGltfBufferAsync(count, size, source, mode, filter));
          },
        });
        this.registerSharedGltfPlugins(loader, {
          glbDir,
          forceOriginExternal,
          externalTargets,
          trackedBlobExternals,
        });
        const gltf = await loader.parseAsync(buffer, '__simmaster_virtual__/');
        return { gltf, buffer };
      };

      const fetchAndParseGlb = async (
        targetUrl: string,
        forceOriginExternal: boolean,
      ): Promise<{ gltf: GLTF; buffer: ArrayBuffer }> => {
        const resp = await fetch(targetUrl, forceOriginExternal ? { cache: 'no-store' } : undefined);
        if (!resp.ok) {
          throw new Error(`Failed to fetch GLB '${key}' (${resp.status} ${resp.statusText})`);
        }
        const buffer = await resp.arrayBuffer();
        return parseGlbBuffer(buffer, forceOriginExternal);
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

      // Fast path: read cached GLB ArrayBuffer directly from AssetManager (avoids createObjectURL + fetch(blob:) double-hop)
      let loadedMainFromCache = false;
      let resolvedUrl: string | null = null;
      try {
        trackedBlobExternals.length = 0;
        const directBuffer = await this.tryReadDirectArrayBuffer(key);
        if (directBuffer) {
          loadedMainFromCache = true;
          const result = await parseGlbBuffer(directBuffer, false);
          return finalizeGlb(result.gltf);
        }
        resolvedUrl = await this.resolveUrl(key);
        loadedMainFromCache = isBlobUrl(resolvedUrl);
        const result = await fetchAndParseGlb(resolvedUrl, false);
        return finalizeGlb(result.gltf);
      } catch (err) {
        const uniqueBlobExternals = Array.from(new Set(trackedBlobExternals));
        if (!loadedMainFromCache && uniqueBlobExternals.length === 0) throw err;
        const retryUrl = loadedMainFromCache
          ? await this.recoverCorruptAssetUrl(key, 'glb', err)
          : (resolvedUrl ?? (await this.resolveUrl(key)));
        for (const extKey of uniqueBlobExternals) {
          this.sharedDecodedImageCache.delete(`uri:${extKey}`);
          await this.recoverCorruptAssetUrl(extKey, 'texture', err);
        }
        const retried = await fetchAndParseGlb(retryUrl, true);
        if (loadedMainFromCache) {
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
    options: TextureLoadOptions = {},
  ): Promise<THREE.Texture> {
    if (this.decodedAssets && canUseImageBitmapDecode()) return this.loadTextureBitmap(relPath, options);
    const key = normalizeAssetPath(relPath);
    const cacheKey = `${key}|srgb=${options.srgb !== false}|flipY=${options.flipY === true}|wrapS=${options.wrapS ?? ''}|wrapT=${options.wrapT ?? ''}|fmt=${options.preserveFormat ? 'raw' : 'auto'}`;
    const cached = this.textureCache.get(cacheKey);
    if (cached) return cached;

    const promise = (async () => {
      const target = options.preserveFormat
        ? { effectiveKey: key, url: await this.resolveUrl(key) }
        : await this.resolveTextureTarget(key);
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

    const applyTextureOptions = (tex: THREE.Texture, bakedFlipY: boolean): THREE.Texture => {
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
    };

    const promise = (async () => {
      if (!canUseImageBitmapDecode()) {
        return this.loadTexture(key, options);
      }

      const effectiveKey = preserveFormat
        ? key
        : !LOSSLESS_DATA_TEXTURE_RE.test(key) && KNOWN_WEBP_CONVERTED_TEXTURE_RE.test(key)
          ? key.replace(/\.png$/i, '.webp')
          : key;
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
        const contentType = this.inferContentType(effectiveKey, resp.headers.get('content-type'));
        const blob = new Blob([bytes], { type: contentType });
        const decoded = await decodeBlobToBitmapTexture(blob, bitmapOpts);
        await this.tryStoreRepairedBytes(effectiveKey, bytes, contentType);
        return decoded;
      };

      // The first requester can disappear during a switch. Keep both decode
      // and its one repair inside the promise shared by all waiting devices.
      const baseTex = await this.getOrDecodeSharedImageTexture(sharedKey, async () => {
        let fromCache = false;
        try {
          const directBlob = await this.tryReadDirectBlob(effectiveKey);
          if (directBlob) {
            fromCache = true;
            return await decodeBlobToBitmapTexture(directBlob, bitmapOpts);
          }
          const targetUrl = preserveFormat
            ? await this.resolveUrl(key)
            : (await this.resolveTextureTarget(key)).url;
          fromCache = isBlobUrl(targetUrl);
          const resp = await fetch(targetUrl);
          if (!resp.ok) {
            throw new Error(`Failed to fetch texture '${effectiveKey}' (${resp.status})`);
          }
          return await decodeBlobToBitmapTexture(await resp.blob(), bitmapOpts);
        } catch (err) {
          if (!fromCache) throw err;
          const originUrl = await this.recoverCorruptAssetUrl(effectiveKey, 'texture', err);
          return decodeFromOrigin(originUrl);
        }
      });

      if (this.disposed) {
        const empty = new THREE.Texture();
        empty.dispose();
        return empty;
      }
      const tex = applyTextureOptions(baseTex.clone(), true);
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
    const manifest = this.corruptAssetRecovery?.getManifest?.();
    if (manifest && Array.isArray(manifest.files)) {
      return manifest.files.some((f) => f.path === key);
    }
    return false;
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
        const directBuffer = await this.tryReadDirectArrayBuffer(key);
        if (this.disposed) return null;

        if (directBuffer) {
          try {
            hdr = parseHdrBuffer(directBuffer);
          } catch (err) {
            const originUrl = await this.recoverCorruptAssetUrl(key, 'hdr', err);
            if (this.disposed) return null;
            hdr = await loadFromUrl(originUrl);
            await this.tryFetchAndStoreRepaired(key, originUrl, 'image/vnd.radiance');
          }
        } else {
          const url = await this.resolveUrl(key);
          if (this.disposed) return null;
          try {
            hdr = await loadFromUrl(url);
          } catch (err) {
            if (!isBlobUrl(url)) throw err;
            const originUrl = await this.recoverCorruptAssetUrl(key, 'hdr', err);
            if (this.disposed) return null;
            hdr = await loadFromUrl(originUrl);
            await this.tryFetchAndStoreRepaired(key, originUrl, 'image/vnd.radiance');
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

    for (const sharedTex of this.resolvedSharedImages) disposeTextureAndBitmap(sharedTex);
    this.resolvedSharedImages.clear();

    this.glbCache.clear();
    this.textureCache.clear();
    this.sharedDecodedImageCache.clear();
    this.hdrCache.clear();
    this.resolvedHdrs.clear();
    this.hdrInFlight.clear();
    this.jsonCache.clear();
    this.textCache.clear();
  }
}
