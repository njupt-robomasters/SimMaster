import type { AssetFileEntry } from '@/contracts';
import type { AssetCatalog } from './AssetCatalog';
import { matchesAsset, readAssetResponse, sameAssetContent, verifyBytes } from './assetIntegrity';
import { createAbortError } from './assetLoad';
import { AssetTransfers } from './assetTransfers';
import { normalizeAssetPath } from './format';

class AssetHttpError extends Error {}

interface ObjectUrlRecord {
  url: string;
  sha256: string;
}

/** Verified per-file reads, shared transfers, object URL ownership and one-entry repairs. */
export class AssetFileCache {
  private readonly objectUrls = new Map<string, ObjectUrlRecord>();
  private readonly transfers = new AssetTransfers();

  constructor(private readonly catalog: AssetCatalog) {}

  retainTransfers(entries: readonly AssetFileEntry[]): () => void {
    return this.transfers.retain(entries);
  }

  invalidateUrls(filesByPath: ReadonlyMap<string, AssetFileEntry>): void {
    for (const [path, existing] of this.objectUrls) {
      const next = filesByPath.get(path);
      const previous = this.catalog.filesByPath.get(path);
      if (!next || !previous || next.sha256 !== existing.sha256 || !sameAssetContent(previous, next)) {
        this.revokeObjectUrl(path);
      }
    }
  }

  revokeAll(): void {
    for (const path of Array.from(this.objectUrls.keys())) this.revokeObjectUrl(path);
  }

  downloadAndCache(
    entry: AssetFileEntry,
    signal: AbortSignal,
    onChunkBytes?: (deltaBytes: number) => void,
    protectedPaths?: ReadonlySet<string>,
    priority: RequestPriority = 'auto',
  ): Promise<Blob> {
    return this.transfers.get(entry, signal, async (transferSignal, onChunk) => {
      const response = await this.catalog.fetchImpl(this.catalog.getAssetUrl(entry.path, entry.sha256), {
        cache: 'no-store', signal: transferSignal, priority,
      });
      if (!response.ok) throw new AssetHttpError(`HTTP ${response.status} loading ${entry.path}`);
      const bytes = await readAssetResponse(entry, response, transferSignal, onChunk);
      return this.cacheVerified(entry, bytes, transferSignal, protectedPaths);
    }, onChunkBytes);
  }

  private async cacheVerified(
    entry: AssetFileEntry, bytes: ArrayBuffer, signal: AbortSignal, protectedPaths?: ReadonlySet<string>,
  ): Promise<Blob> {
    signal.throwIfAborted();
    const blob = new Blob([bytes], { type: entry.contentType });
    const current = this.catalog.filesByPath.get(entry.path);
    if (!current || !sameAssetContent(entry, current)) throw createAbortError('Asset version changed');
    await this.catalog.storage.put(current, blob, protectedPaths);
    signal.throwIfAborted();
    return blob;
  }

  private async getRecordOrFetch(
    normalized: string,
  ): Promise<{ blob: Blob; sha256: string } | null> {
    const signal = this.catalog.lifetime;
    await this.catalog.manifestReady;
    signal.throwIfAborted();
    const entry = this.catalog.filesByPath.get(normalized);
    if (this.catalog.manifest && !entry) return null;
    const cachedRecord = await this.catalog.storage.getRecord(normalized);
    signal.throwIfAborted();
    if (this.catalog.filesByPath.get(normalized) !== entry) return this.getRecordOrFetch(normalized);
    if (cachedRecord && (!entry || matchesAsset(cachedRecord, entry))) {
      return { blob: cachedRecord.blob, sha256: cachedRecord.sha256 };
    }
    if (!entry) return null;
    try {
      const blob = await this.downloadAndCache(entry, signal);
      return { blob, sha256: entry.sha256 };
    } catch (error) {
      if (error instanceof AssetHttpError) return null;
      throw error;
    }
  }

  watchFile(path: string, observer: (received: number, total: number) => void): () => void {
    return this.transfers.watch(normalizeAssetPath(path), observer);
  }

  async prefetchRobotModel(profileId: string, signal: AbortSignal): Promise<void> {
    if (this.catalog.localBundledMode) return;
    const path = `robots/${profileId}/model/robot.glb`;
    const file = this.catalog.filesByPath.get(path);
    if (!file) return;
    const lifetime = AbortSignal.any([signal, this.catalog.lifetime]);
    const cached = await this.catalog.storage.getRecord(path);
    lifetime.throwIfAborted();
    if (!cached || !matchesAsset(cached, file)) {
      await this.downloadAndCache(file, lifetime, undefined, undefined, 'low');
    }
  }

  /** The engine requests content by digest. Prefer any cached alias before warming a cold entry. */
  async getEngineBlob(aliases: readonly AssetFileEntry[], signal: AbortSignal): Promise<Blob> {
    const lifetime = AbortSignal.any([signal, this.catalog.lifetime]);
    await this.catalog.manifestReady;
    lifetime.throwIfAborted();
    for (const file of aliases) {
      const current = this.catalog.filesByPath.get(normalizeAssetPath(file.path));
      if (!current || !sameAssetContent(current, file)) throw new Error('Asset manifest changed');
      if (this.catalog.localBundledMode) {
        const url = this.catalog.getLocalBundledUrl(current.path);
        const response = await this.catalog.fetchImpl(url, { signal: lifetime });
        if (!response.ok) throw new AssetHttpError('Missing bundled asset: ' + current.path);
        return new Blob([await readAssetResponse(current, response, lifetime)], { type: current.contentType });
      }
      const cached = await this.catalog.storage.getRecord(current.path);
      lifetime.throwIfAborted();
      if (cached && matchesAsset(cached, current)) return cached.blob;
    }
    // Firmware and newly selected vehicles may not be in the Web scene yet. Use the normal
    // coalesced, verified cache write, then read from the same store as warm-cache uploads.
    const file = this.catalog.filesByPath.get(normalizeAssetPath(aliases[0].path));
    if (!file || !sameAssetContent(file, aliases[0])) throw new Error('Asset manifest changed');
    await this.downloadAndCache(file, lifetime);
    const stored = await this.catalog.storage.getRecord(file.path);
    lifetime.throwIfAborted();
    if (!stored || !matchesAsset(stored, file)) throw new Error('Asset cache unavailable: ' + file.path);
    return stored.blob;
  }

  async getBlob(relPath: string): Promise<Blob | null> {
    const normalized = normalizeAssetPath(relPath);
    if (this.catalog.localBundledMode) {
      if (!normalized) return null;
      const entry = this.catalog.filesByPath.get(normalized);
      const response = await this.catalog.fetchImpl(this.catalog.getLocalBundledUrl(normalized));
      if (!response.ok) return null;
      const bytes = await response.arrayBuffer();
      const contentType =
        entry?.contentType || response.headers.get('content-type') || 'application/octet-stream';
      return new Blob([bytes], { type: contentType });
    }
    const resolved = await this.getRecordOrFetch(normalized);
    return resolved?.blob ?? null;
  }

  /**
   * Evicts a single cached asset entry from `simmaster-assets` and revokes its active blob URL.
   */
  async evictCachedAsset(relPath: string): Promise<void> {
    const normalized = normalizeAssetPath(relPath);
    this.revokeObjectUrl(normalized);
    if (this.catalog.localBundledMode) return;
    await this.catalog.storage.deletePath(normalized);
    this.catalog.logger?.warn?.('AssetManager', `Evicted cached asset "${normalized}" from simmaster-assets`);
  }

  /**
   * Stores freshly fetched, validated asset bytes back into `simmaster-assets` during self-heal.
   */
  async storeRepairedAsset(
    relPath: string,
    bytes: ArrayBuffer,
    contentType?: string,
  ): Promise<void> {
    if (this.catalog.localBundledMode) return;
    const normalized = normalizeAssetPath(relPath);
    const entry = this.catalog.filesByPath.get(normalized);
    if (!entry) return;
    const signal = this.catalog.lifetime;
    await verifyBytes(entry, bytes, contentType);
    signal.throwIfAborted();
    this.revokeObjectUrl(normalized);
    await this.cacheVerified(entry, bytes, signal);
  }

  private async refetchAssetInternal(
    relPath: string,
  ): Promise<{ url: string; blob: Blob } | null> {
    const signal = this.catalog.lifetime;
    const normalized = normalizeAssetPath(relPath);
    await this.evictCachedAsset(normalized);
    signal.throwIfAborted();

    const entry = this.catalog.filesByPath.get(normalized);
    const originUrl = this.catalog.getAssetUrl(normalized, entry?.sha256);
    const response = await this.catalog.fetchImpl(originUrl, { cache: 'no-store', signal });
    if (!response.ok) {
      return null;
    }

    const blob = entry
      ? await this.cacheVerified(entry, await readAssetResponse(entry, response, signal), signal)
      : await response.blob();
    signal.throwIfAborted();

    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return { url: originUrl, blob };
    }

    this.revokeObjectUrl(normalized);
    const url = URL.createObjectURL(blob);
    this.objectUrls.set(normalized, { url, sha256: entry?.sha256 ?? '' });
    return { url, blob };
  }

  /**
   * Evicts a single bad entry from `simmaster-assets`, fetches fresh bytes directly from
   * network origin (`?v=<sha8>`), updates IndexedDB when present in the manifest, and returns
   * a loadable URL (fresh blob URL or direct origin URL).
   */
  async refetchAsset(relPath: string): Promise<string | null> {
    if (this.catalog.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      return normalized ? this.catalog.getLocalBundledUrl(normalized) : null;
    }
    const refetched = await this.refetchAssetInternal(relPath);
    return refetched ? refetched.url : null;
  }

  /**
   * Resolves a loadable URL for `relPath` (cached blob URL by default, or evict + network origin
   * refetch when `{ forceRefresh: true }`).
   */
  async resolveUrl(
    relPath: string,
    options?: { forceRefresh?: boolean },
  ): Promise<string | null> {
    if (this.catalog.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      return normalized ? this.catalog.getLocalBundledUrl(normalized) : null;
    }
    if (options?.forceRefresh) {
      return this.refetchAsset(relPath);
    }
    return this.getObjectUrl(relPath);
  }

  /**
   * Decodes a cached asset with automatic single-entry self-healing:
   * if `decode(blob)` fails on a locally cached copy, evicts ONLY that corrupted entry,
   * re-downloads fresh bytes from origin (`?v=<sha8>`), and retries `decode` once.
   */
  async decodeWithSelfHeal<T>(
    relPath: string,
    decode: (blob: Blob) => Promise<T> | T,
  ): Promise<T> {
    const normalized = normalizeAssetPath(relPath);
    if (this.catalog.localBundledMode) {
      const blob = await this.getBlob(normalized);
      if (!blob) {
        throw new Error(`Asset "${normalized}" could not be loaded`);
      }
      return await decode(blob);
    }
    const signal = this.catalog.lifetime;
    await this.catalog.manifestReady;
    signal.throwIfAborted();
    const existingRecord = await this.catalog.storage.getRecord(normalized);
    signal.throwIfAborted();
    const entry = this.catalog.filesByPath.get(normalized);
    const cached = existingRecord && (!this.catalog.manifest || (entry && matchesAsset(existingRecord, entry)))
      ? existingRecord.blob : null;
    const initialBlob = cached ?? await this.getBlob(normalized);
    if (!initialBlob) {
      throw new Error(`Asset "${normalized}" could not be loaded`);
    }
    try {
      return await decode(initialBlob);
    } catch (firstErr) {
      signal.throwIfAborted();
      if (!cached) {
        throw firstErr;
      }
      this.catalog.logger?.warn?.(
        'AssetManager',
        `Decode failed for cached "${normalized}", evicting and refetching fresh copy: ${String(firstErr)}`,
      );
      const refetched = await this.refetchAssetInternal(normalized);
      if (!refetched) {
        throw firstErr;
      }
      return await decode(refetched.blob);
    }
  }

  async getArrayBuffer(relPath: string): Promise<ArrayBuffer | null> {
    if (this.catalog.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      if (!normalized) return null;
      const response = await this.catalog.fetchImpl(this.catalog.getLocalBundledUrl(normalized));
      if (!response.ok) return null;
      return response.arrayBuffer();
    }
    const blob = await this.getBlob(relPath);
    if (!blob) return null;
    return blob.arrayBuffer();
  }

  async getText(relPath: string): Promise<string | null> {
    if (this.catalog.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      if (!normalized) return null;
      const response = await this.catalog.fetchImpl(this.catalog.getLocalBundledUrl(normalized));
      if (!response.ok) return null;
      return response.text();
    }
    const blob = await this.getBlob(relPath);
    if (!blob) return null;
    return blob.text();
  }

  async getJson<T = unknown>(relPath: string): Promise<T | null> {
    if (this.catalog.localBundledMode) {
      const text = await this.getText(relPath);
      if (text === null) return null;
      return JSON.parse(text) as T;
    }
    const normalized = normalizeAssetPath(relPath);
    const entry = this.catalog.filesByPath.get(normalized);
    const signal = this.catalog.lifetime;
    const existingMeta = await this.catalog.storage.getMeta(normalized);
    signal.throwIfAborted();
    if (!existingMeta && !entry) return null;
    try {
      return await this.decodeWithSelfHeal<T>(normalized, async (blob) => {
        const text = await blob.text();
        return JSON.parse(text) as T;
      });
    } catch (err) {
      if (err instanceof Error && err.message === `Asset "${normalized}" could not be loaded`) {
        return null;
      }
      throw err;
    }
  }

  async getObjectUrl(relPath: string): Promise<string | null> {
    const normalized = normalizeAssetPath(relPath);
    if (this.catalog.localBundledMode) {
      return normalized ? this.catalog.getLocalBundledUrl(normalized) : null;
    }
    const signal = this.catalog.lifetime;
    const existing = this.objectUrls.get(normalized);
    if (existing) {
      const cachedMeta = await this.catalog.storage.getMeta(normalized);
      signal.throwIfAborted();
      const expected = this.catalog.filesByPath.get(normalized);
      if (
        cachedMeta && this.objectUrls.get(normalized) === existing &&
        existing.sha256 === cachedMeta.sha256 &&
        (!this.catalog.manifest || (expected && matchesAsset(cachedMeta, expected)))
      ) {
        return existing.url;
      }
    }

    const resolved = await this.getRecordOrFetch(normalized);
    signal.throwIfAborted();
    if (!resolved) return null;

    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return this.catalog.getAssetUrl(normalized);
    }

    const current = this.objectUrls.get(normalized);
    if (current?.sha256 === resolved.sha256) return current.url;
    this.revokeObjectUrl(normalized);
    const url = URL.createObjectURL(resolved.blob);
    this.objectUrls.set(normalized, { url, sha256: resolved.sha256 });
    return url;
  }

  revokeObjectUrl(relPath: string): void {
    const normalized = normalizeAssetPath(relPath);
    const record = this.objectUrls.get(normalized);
    if (!record) return;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(record.url);
    }
    this.objectUrls.delete(normalized);
  }
}
