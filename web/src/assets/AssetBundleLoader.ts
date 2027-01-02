import type { AssetFileEntry } from '@/contracts';
import type { AssetCatalog } from './AssetCatalog';
import type { AssetFileCache } from './AssetFileCache';
import type { CachedAssetMeta } from './assetDb';
import { matchesAsset, sameAssetContent } from './assetIntegrity';
import {
  createAbortError, createBundleResult, isAbortError, linkAbortSignals,
  type AssetManagerOptions, type BundleLoadResult,
} from './assetLoad';
import { BundleProgress, type BundleRequest, type ProgressListener } from './assetProgress';

interface QueuedFile {
  entry: AssetFileEntry;
  isUpdate: boolean;
}

function countHit(result: BundleLoadResult, entry: AssetFileEntry): void {
  result.cachedFileCount += 1;
  result.cachedBytes += entry.sizeBytes;
}

function planDownloads(
  result: BundleLoadResult,
  files: readonly AssetFileEntry[],
  metaMap: ReadonlyMap<string, CachedAssetMeta>,
): QueuedFile[] {
  const queue: QueuedFile[] = [];
  for (const entry of files) {
    const meta = metaMap.get(entry.path);
    if (matchesAsset(meta, entry)) countHit(result, entry);
    else queue.push({ entry, isUpdate: Boolean(meta && meta.sha256 !== entry.sha256) });
  }
  return queue;
}

/** The foreground queue owns the overlay. Background queues only report to their caller. */
export class AssetBundleLoader {
  private active: AbortController | null = null;
  private readonly concurrency: number;
  private readonly speedWindowMs: number;

  constructor(
    private readonly catalog: AssetCatalog,
    private readonly cache: AssetFileCache,
    private readonly publish: ProgressListener,
    options: AssetManagerOptions,
  ) {
    this.concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
    this.speedWindowMs = Math.max(250, options.speedWindowMs ?? 1500);
  }

  cancel(): void {
    if (this.active && !this.active.signal.aborted) {
      this.active.abort(createAbortError('Cancelled by user'));
    }
  }

  private collectFiles(bundleIds: readonly string[]) {
    const files: AssetFileEntry[] = [];
    const paths = new Set<string>();
    for (const id of bundleIds) {
      for (const file of this.catalog.filesByBundle.get(id) ?? []) {
        if (paths.has(file.path)) continue;
        paths.add(file.path);
        files.push(file);
      }
    }
    return { files, paths };
  }

  /** Keep isolated venue paths even when a verified probe or texture is already cached. */
  private async reuseVenueFile(
    entry: AssetFileEntry, meta: ReadonlyMap<string, CachedAssetMeta>, paths: Set<string>, signal: AbortSignal,
  ): Promise<boolean> {
    if (!entry.path.startsWith('environments/')) return false;
    const alias = this.catalog.manifest?.files.find(file => file.path !== entry.path &&
      sameAssetContent(file, entry) && matchesAsset(meta.get(file.path), entry));
    if (!alias) return false;
    const cached = await this.catalog.storage.getRecord(alias.path);
    signal.throwIfAborted();
    if (!cached || !sameAssetContent(cached, entry)) return false;
    const current = this.catalog.filesByPath.get(entry.path);
    if (!current || !sameAssetContent(current, entry)) throw createAbortError('Asset version changed');
    await this.catalog.storage.put(current, cached.blob, paths);
    return true;
  }

  async load(bundleIds: string[], request: BundleRequest): Promise<BundleLoadResult> {
    const lifetime = this.catalog.lifetime;
    const foreground = !request.background;
    const { files, paths } = this.collectFiles(bundleIds);
    const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    const result = createBundleResult(bundleIds, files.length, totalBytes);
    const progress = new BundleProgress(
      request, result, this.speedWindowMs, foreground ? this.publish : request.onProgress,
    );
    const complete = (lastFile = '') => {
      progress.update(request.clearOnComplete === false ? lastFile : '', true, null, true);
      if (foreground && request.clearOnComplete !== false) this.publish(null);
    };
    const label = `Bundle [${bundleIds.join(', ')}]`;

    if (this.catalog.localBundledMode) {
      if (request.signal?.aborted) {
        result.cancelled = true;
        return result;
      }
      result.cachedFileCount = files.length;
      result.cachedBytes = totalBytes;
      this.catalog.logger?.info?.(
        'AssetManager', `${label} resolved directly from local bundled disk (${files.length} files, 0 IDB writes)`,
      );
      if (foreground && !request.skipEmitWhenFullyCached && !request.blocking) complete();
      return result;
    }

    const metaMap = await this.catalog.storage.getMetaMap();
    const queue = planDownloads(result, files, metaMap);
    if (lifetime.aborted || request.signal?.aborted) {
      result.cancelled = true;
      return result;
    }

    if (!queue.length) {
      if (foreground && this.active) {
        this.cancel();
        this.active = null;
        if (request.skipEmitWhenFullyCached) this.publish(null);
      }
      this.catalog.logger?.info?.(
        'AssetManager', `${label} ready from cache (${result.cachedFileCount}/${files.length} hits, 0 B transferred)`,
      );
      if ((foreground && !request.skipEmitWhenFullyCached) || request.onProgress) complete();
      return result;
    }

    const controller = new AbortController();
    const unlinkExternal = linkAbortSignals(request.signal, controller);
    const unlinkLifetime = linkAbortSignals(lifetime, controller);
    // Hold in-flight files before cancelling the old queue, including files that the new
    // queue will not request until one of its workers gets free.
    const releaseShared = foreground && this.active ? this.cache.retainTransfers(files) : undefined;
    if (foreground) {
      this.cancel();
      this.active = controller;
    }

    let currentFile = queue[0].entry.path;
    const update = (force: boolean) => {
      if (!foreground || this.active === controller) progress.update(currentFile, force);
    };
    let cursor = 0;
    let fatalError: unknown = null;
    const runWorker = async () => {
      while (cursor < queue.length) {
        if (controller.signal.aborted) {
          result.cancelled = true;
          return;
        }
        const { entry, isUpdate } = queue[cursor++];
        // Preview or playback may have completed a verified write since the first scan.
        if (matchesAsset(metaMap.get(entry.path), entry)) {
          countHit(result, entry);
          continue;
        }
        currentFile = entry.path;
        update(false);

        try {
          if (await this.reuseVenueFile(entry, metaMap, paths, controller.signal)) {
            countHit(result, entry);
            update(true);
            continue;
          }
          await this.cache.downloadAndCache(entry, controller.signal, deltaBytes => {
            progress.record(deltaBytes);
            update(false);
          }, paths, request.silent && entry.stage === 3 ? 'low' : 'auto');

          if (isUpdate) {
            this.cache.revokeObjectUrl(entry.path);
            result.updatedFileCount += 1;
          }
          result.downloadedFileCount += 1;
          update(true);
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) {
            result.cancelled = true;
            return;
          }
          result.failedFiles.push(entry.path);
          if (request.silent) {
            this.catalog.logger?.warn?.('AssetManager', `Failed to fetch ${entry.path}: ${String(error)}`);
          } else {
            fatalError = error;
            controller.abort(error);
            return;
          }
        }
      }
    };

    let superseded = false;
    try {
      update(true);
      const workerCount = Math.min(request.concurrency ?? this.concurrency, queue.length);
      await Promise.all(Array.from({ length: workerCount }, runWorker));
    } finally {
      unlinkExternal();
      unlinkLifetime();
      releaseShared?.();
      if (foreground) {
        superseded = this.active !== controller;
        if (!superseded) this.active = null;
      }
    }

    if (fatalError && !request.silent && !superseded) {
      const message = fatalError instanceof Error ? fatalError.message : String(fatalError);
      this.catalog.logger?.error?.('AssetManager', `${label} failed: ${message}`);
      progress.update(currentFile, true, message);
      throw fatalError;
    }

    if (result.cancelled || controller.signal.aborted || superseded) {
      result.cancelled = true;
      this.catalog.logger?.info?.('AssetManager', `${label} load cancelled`);
      if (foreground && !superseded) this.publish(null);
      return result;
    }

    this.catalog.logger?.info?.(
      'AssetManager',
      `${label} loaded: ${result.downloadedFileCount} fetched, ${result.updatedFileCount} updated, ${result.cachedFileCount} cached (${result.downloadedBytes} B)`,
    );
    complete(currentFile);
    return result;
  }
}
