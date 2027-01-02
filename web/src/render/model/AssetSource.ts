import { assetManager } from '@/assets';
import { AssetIntegrityError } from '@/assets/assetIntegrity';
import type { DecodedAssetPool } from '../DecodedAssetPool';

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
  /(?:^|\/)(?:concrete|court|deck|metal|rubber)-(?:color|mr|normal)\.png$|\/matte-mr\.png$/i;

const LOSSLESS_DATA_TEXTURE_RE = /(?:^|\/)(?:floor-print|floor-nir905)\.png$/i;

// Arena and venue surface textures have WebP variants. Linear masks stay lossless.
export function preferredTexturePath(key: string): string {
  return !LOSSLESS_DATA_TEXTURE_RE.test(key) && KNOWN_WEBP_CONVERTED_TEXTURE_RE.test(key)
    ? key.replace(/\.png$/i, '.webp')
    : key;
}

export function isBlobUrl(url: string): boolean {
  return url.startsWith('blob:');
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

export function inferContentType(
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

// Centralize URL, IndexedDB and repair policy. An imported package must stay
// isolated from a built-in bundle with the same relative paths.
export class AssetSource {
  readonly decodedAssets?: DecodedAssetPool;
  private readonly importedRobot: boolean;
  private readonly assetBaseUrl: string;
  private readonly hasCustomAssetBaseUrl: boolean;
  private readonly assetUrlResolver?: AssetUrlResolver;
  private readonly assetArrayBufferResolver?: (relPath: string) => Promise<ArrayBuffer | null>;
  private readonly assetBlobResolver?: (relPath: string) => Promise<Blob | null>;
  private readonly corruptAssetRecovery: AssetCorruptRecoveryHandler | null;
  private readonly onWarn?: (message: string, err?: unknown) => void;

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

  async tryReadDirectArrayBuffer(normalizedPath: string): Promise<ArrayBuffer | null> {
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

  async tryReadDirectBlob(normalizedPath: string): Promise<Blob | null> {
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

  get hasDirectBlob(): boolean {
    return Boolean(this.assetBlobResolver || this.corruptAssetRecovery?.getBlob);
  }

  manifestFile(key: string): { path: string; sha256?: string } | undefined {
    const files = this.corruptAssetRecovery?.getManifest?.()?.files;
    return Array.isArray(files) ? files.find(file => file.path === key) : undefined;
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

  async tryStoreRepairedBytes(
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

  async tryFetchAndStoreRepaired(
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
      const contentType = inferContentType(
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

  async resolveTextureTarget(relPath: string): Promise<{ effectiveKey: string; url: string }> {
    const normalized = normalizeAssetPath(relPath);
    const webpPath = preferredTexturePath(normalized);
    if (webpPath !== normalized) {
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

  dispose(): void {
    this.disposed = true;
  }
}
