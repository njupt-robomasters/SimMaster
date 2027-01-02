import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'meshoptimizer';
import { isBlobUrl, normalizeAssetPath, preferredTexturePath, type AssetSource } from './AssetSource';
import { canUseImageBitmapDecode, hashBufferContentKey, type DecodedImageCache } from './DecodedImageCache';
import { GltfTexturePlugins, type GlbParseTextureContext } from './GltfTexturePlugins';

let meshoptReadyPromise: Promise<void> | null = null;
let meshoptWorkersInitialized = false;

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

type QuantizedIntArray = Int16Array | Uint16Array | Int8Array | Uint8Array;

function allocatePaddedVec4Array(src: QuantizedIntArray, count: number, normalized: boolean): QuantizedIntArray {
  let dst: QuantizedIntArray;
  let wPad: number;
  if (src instanceof Int16Array) {
    dst = new Int16Array(count * 4);
    wPad = normalized ? 32767 : 1;
  } else if (src instanceof Uint16Array) {
    dst = new Uint16Array(count * 4);
    wPad = normalized ? 65535 : 1;
  } else if (src instanceof Int8Array) {
    dst = new Int8Array(count * 4);
    wPad = normalized ? 127 : 1;
  } else {
    dst = new Uint8Array(count * 4);
    wPad = normalized ? 255 : 1;
  }
  for (let i = 0; i < count; i++) {
    const si = i * 3;
    const di = i * 4;
    dst[di] = src[si];
    dst[di + 1] = src[si + 1];
    dst[di + 2] = src[si + 2];
    dst[di + 3] = wPad;
  }
  return dst;
}

/**
 * Pad tightly-packed 3-component 8/16-bit integer vertex attributes (`stride = 3` or `6` bytes)
 * into 4-lane aligned interleaved buffers (`stride = 4` or `8` bytes) while keeping `itemSize = 3`,
 * matching WebGPU's `*x4` integer vertex alignment for direct WebGL2 4-lane hardware vertex fetch.
 * Already-padded glTF quantized meshes (`InterleavedBufferAttribute` with `offset + 4 <= stride`)
 * are left untouched at zero allocation cost.
 */
export function padPackedQuantizedVec3Attributes(gltf: GLTF | null | undefined): void {
  if (!gltf) return;
  const geometries = new Set<THREE.BufferGeometry>();
  const roots: THREE.Object3D[] = [];
  if (gltf.scene) roots.push(gltf.scene);
  if (Array.isArray(gltf.scenes)) {
    for (const s of gltf.scenes) {
      if (s && !roots.includes(s)) roots.push(s);
    }
  }
  for (const root of roots) {
    root.traverse((obj) => {
      const geo = (obj as THREE.Mesh).geometry;
      if (geo && geo.attributes) geometries.add(geo);
    });
  }
  for (const geo of geometries) {
    for (const [name, attr] of Object.entries(geo.attributes)) {
      if (!attr || attr.itemSize !== 3) continue;
      if ((attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) continue;
      const arr = attr.array;
      if (
        !(arr instanceof Int16Array) &&
        !(arr instanceof Uint16Array) &&
        !(arr instanceof Int8Array) &&
        !(arr instanceof Uint8Array)
      ) {
        continue;
      }
      const padded = allocatePaddedVec4Array(arr, attr.count, attr.normalized);
      geo.setAttribute(
        name,
        new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(padded, 4), 3, 0, attr.normalized),
      );
    }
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
    const properties: unknown[] = Object.values(mat);
    for (const value of properties) {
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

interface GlbRequest {
  key: string;
  glbDir: string;
  onDecode?: () => void;
  trackedBlobExternals: Set<string>;
}

interface ParsedGlb {
  gltf: GLTF;
  buffer: ArrayBuffer;
}

function createLoadingManager(glbDir: string, urlMap: Map<string, string>): THREE.LoadingManager {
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
  return manager;
}

export class GlbAssets {
  private readonly plugins: GltfTexturePlugins;
  private readonly glbCache = new Map<string, Promise<GLTF>>();
  private readonly resolvedGlbs = new Set<GLTF>();
  private readonly disposedGlbs = new WeakSet<GLTF>();
  private disposed = false;

  constructor(private readonly source: AssetSource, private readonly images: DecodedImageCache) {
    this.plugins = new GltfTexturePlugins(source, images);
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

    const request: GlbRequest = {
      key, onDecode, glbDir: dirnamePosix(key), trackedBlobExternals: new Set(),
    };
    const promise = this.loadWithRepair(request);
    if (!this.disposed) {
      this.glbCache.set(key, promise);
    }
    promise.catch(() => this.glbCache.delete(key));
    return promise;
  }

  private async loadWithRepair(request: GlbRequest): Promise<GLTF> {
    const { key, trackedBlobExternals } = request;
    await ensureMeshoptReady();
    // Fast path: read cached GLB ArrayBuffer directly from AssetManager (avoids createObjectURL + fetch(blob:) double-hop)
    let loadedMainFromCache = false;
    let resolvedUrl: string | null = null;
    try {
      const directBuffer = await this.source.tryReadDirectArrayBuffer(key);
      if (directBuffer) {
        loadedMainFromCache = true;
        const result = await this.parseGlbBuffer(request, directBuffer, false, true);
        return this.finalizeGlb(result.gltf);
      }
      resolvedUrl = await this.source.resolveUrl(key);
      loadedMainFromCache = isBlobUrl(resolvedUrl);
      const result = await this.fetchAndParseGlb(request, resolvedUrl, false, loadedMainFromCache);
      return this.finalizeGlb(result.gltf);
    } catch (err) {
      // The parser may still finish other images after the first rejection.
      // Eviction and writeback must address exactly the same snapshot.
      const failedExternals = Array.from(trackedBlobExternals);
      if (!loadedMainFromCache && failedExternals.length === 0) throw err;
      const retryUrl = loadedMainFromCache
        ? await this.source.recoverCorruptAssetUrl(key, 'glb', err)
        : (resolvedUrl ?? (await this.source.resolveUrl(key)));
      for (const extKey of failedExternals) {
        this.images.evictUri(extKey);
        await this.source.recoverCorruptAssetUrl(extKey, 'texture', err);
      }
      const retried = await this.fetchAndParseGlb(request, retryUrl, true);
      if (loadedMainFromCache) {
        await this.source.tryStoreRepairedBytes(key, retried.buffer, 'model/gltf-binary');
      }
      for (const extKey of failedExternals) {
        await this.source.tryFetchAndStoreRepaired(extKey, this.source.getDirectOriginUrl(extKey));
      }
      return this.finalizeGlb(retried.gltf);
    }
  }

  private async fetchAndParseGlb(
    request: GlbRequest, targetUrl: string, forceOriginExternal: boolean, loadedMainFromCache = false,
  ): Promise<ParsedGlb> {
    const resp = await fetch(targetUrl, forceOriginExternal ? { cache: 'no-store' } : undefined);
    if (!resp.ok) {
      throw new Error(`Failed to fetch GLB '${request.key}' (${resp.status} ${resp.statusText})`);
    }
    const buffer = await resp.arrayBuffer();
    return this.parseGlbBuffer(request, buffer, forceOriginExternal, loadedMainFromCache);
  }

  private async parseGlbBuffer(
    request: GlbRequest, buffer: ArrayBuffer, forceOriginExternal: boolean, loadedMainFromCache = false,
  ): Promise<ParsedGlb> {
    const { key, glbDir, trackedBlobExternals, onDecode } = request;
    onDecode?.();
    if (buffer.byteLength < 20) {
      throw new Error(`Truncated/corrupt GLB payload for '${key}' (${buffer.byteLength} B)`);
    }

    const externalUris = extractGlbExternalImageUris(buffer);
    const urlMap = new Map<string, string>();
    const externalTargets = new Map<string, { effectiveKey: string; url: string }>();
    const canDirectBlobDecode = canUseImageBitmapDecode() && this.source.hasDirectBlob;

    const ctx: GlbParseTextureContext = {
      glbDir, forceOriginExternal, loadedMainFromCache, externalTargets, trackedBlobExternals,
    };
    if (externalUris.length > 0) {
      await Promise.all(externalUris.map(uri => this.resolveExternal(uri, ctx, urlMap, canDirectBlobDecode)));
    }

    const manager = createLoadingManager(glbDir, urlMap);
    const loader = new GLTFLoader(manager);
    const pool = this.source.decodedAssets;
    loader.setMeshoptDecoder(!pool ? MeshoptDecoder : {
      ...MeshoptDecoder,
      decodeGltfBufferAsync: (count: number, size: number, source: Uint8Array, mode: string, filter?: string) => {
        // The GLTF parser creates device-local attributes over these read-only
        // bytes. Dynamic geometry is cloned before it is edited by the scene.
        const hash = hashBufferContentKey(source, [count, size, mode, filter].join(':'));
        return pool.geometry(hash, () => MeshoptDecoder.decodeGltfBufferAsync(count, size, source, mode, filter));
      },
    });
    this.plugins.register(loader, ctx);
    const gltf = await loader.parseAsync(buffer, '__simmaster_virtual__/');
    padPackedQuantizedVec3Attributes(gltf);
    return { gltf, buffer };
  }

  private async resolveExternal(
    rawUri: string, ctx: GlbParseTextureContext, urlMap: Map<string, string>, canDirectBlobDecode: boolean,
  ): Promise<void> {
    const { glbDir, forceOriginExternal, externalTargets, trackedBlobExternals } = ctx;
    const joined = normalizeAssetPath(glbDir ? `${glbDir}/${rawUri}` : rawUri);
    const preferredKey = preferredTexturePath(joined);
    if (!forceOriginExternal && canDirectBlobDecode) {
      // Let the plugin read a Blob before allocating a URL for this image.
      externalTargets.set(rawUri, { effectiveKey: preferredKey, url: '' });
      return;
    }

    try {
      const target = forceOriginExternal
        ? { effectiveKey: preferredKey, url: this.source.getDirectOriginUrl(preferredKey) }
        : await this.source.resolveTextureTarget(joined);
      if (!forceOriginExternal && isBlobUrl(target.url)) trackedBlobExternals.add(target.effectiveKey);
      externalTargets.set(rawUri, target);
      urlMap.set(rawUri, target.url);
      urlMap.set(`./${rawUri}`, target.url);
      urlMap.set(joined, target.url);
    } catch {
      // Leave unresolved references to GLTFLoader's default URL handler.
    }
  }

  private finalizeGlb(gltf: GLTF): GLTF {
    if (this.disposed) this.release(gltf);
    else this.resolvedGlbs.add(gltf);
    return gltf;
  }

  private release(gltf: GLTF): void {
    if (this.disposedGlbs.has(gltf)) return;
    this.disposedGlbs.add(gltf);
    disposeGltfResources(gltf);
  }

  dispose(): void {
    this.disposed = true;
    for (const gltf of this.resolvedGlbs) this.release(gltf);
    this.resolvedGlbs.clear();
    this.glbCache.clear();
  }
}
