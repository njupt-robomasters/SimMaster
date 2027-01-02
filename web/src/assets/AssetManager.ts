import type { AssetCacheSummary, AssetFileEntry, AssetLoadProgress, AssetManifest } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { AssetBundleLoader } from './AssetBundleLoader';
import { AssetCatalog } from './AssetCatalog';
import { AssetFileCache } from './AssetFileCache';
import { AssetStorage, type AssetStorageBackend } from './assetDb';
import { sameAssetContent } from './assetIntegrity';
import {
  createAbortError, createBundleResult, isAbortError, linkAbortSignals,
  type AssetLoggerSink, type AssetManagerOptions, type BundleLoadResult,
  type DownloadAllBundlesOptions, type LoadBundleOptions, type PrefetchAudioOptions,
} from './assetLoad';
import { AssetProgressChannel, type ProgressListener } from './assetProgress';
import { cacheSummary, directorySnapshot } from './assetSnapshots';
import { resolveDependencies } from './manifestIndex';

export type {
  AssetLoggerSink, AssetManagerOptions, BundleLoadResult,
  DownloadAllBundlesOptions, LoadBundleOptions, PrefetchAudioOptions,
} from './assetLoad';

function scheduleIdle(fn: () => void): void {
  const g = globalThis as typeof globalThis & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof g.requestIdleCallback === 'function') {
    g.requestIdleCallback(fn, { timeout: 2500 });
  } else {
    setTimeout(fn, 250);
  }
}

/** Coordinates manifest refresh, staged loads, background downloads and cache lifetime. */
export class AssetManager {
  private readonly storage: AssetStorage;
  private readonly catalog: AssetCatalog;
  private readonly files: AssetFileCache;
  private readonly bundles: AssetBundleLoader;
  private readonly progress = new AssetProgressChannel();
  private readonly downloadAllProgress = new AssetProgressChannel();
  private readonly manifestListeners = new Set<(manifest: AssetManifest) => void>();
  private activeDownloadAllController: AbortController | null = null;
  private activeDownloadAllPromise: Promise<BundleLoadResult> | null = null;

  constructor(options: AssetManagerOptions = {}) {
    this.storage = new AssetStorage({
      dbName: options.dbName,
      forceMemory: options.forceMemory,
      indexedDB: options.indexedDB,
    });
    this.catalog = new AssetCatalog(this.storage, options);
    this.files = new AssetFileCache(this.catalog);
    this.bundles = new AssetBundleLoader(this.catalog, this.files, value => this.progress.publish(value), options);
  }

  setLogger(logger: AssetLoggerSink): void {
    this.catalog.logger = logger;
  }

  isLocalBundledMode(): boolean {
    return this.catalog.localBundledMode;
  }

  setLocalBundledMode(enabled: boolean): void {
    this.catalog.localBundledMode = enabled;
  }

  getStorageBackend(): AssetStorageBackend {
    return this.storage.getBackend();
  }

  getManifest(): AssetManifest | null {
    return this.catalog.manifest;
  }

  getAssetBaseUrl(): string {
    return this.catalog.assetBaseUrl;
  }

  getManifestUrl(): string {
    return this.catalog.manifestUrl;
  }

  getAssetUrl(relPath: string, sha256?: string): string {
    return this.catalog.getAssetUrl(relPath, sha256);
  }

  getAssetDirectorySnapshot(): ReturnType<typeof directorySnapshot> {
    return directorySnapshot(this.catalog);
  }

  getProgress(): AssetLoadProgress | null {
    return this.progress.value;
  }

  onProgress(listener: ProgressListener): () => void {
    return this.progress.subscribe(listener);
  }

  cancelActiveLoad(): void {
    this.bundles.cancel();
  }

  onManifest(listener: (manifest: AssetManifest) => void): () => void {
    this.manifestListeners.add(listener);
    if (this.catalog.manifest) listener(this.catalog.manifest);
    return () => this.manifestListeners.delete(listener);
  }

  async loadManifest(forceRefresh = true, signal?: AbortSignal): Promise<AssetManifest> {
    const before = this.catalog.manifest;
    const manifest = await this.catalog.load(forceRefresh, signal, next => this.files.invalidateUrls(next));
    if (manifest !== before) {
      for (const listener of this.manifestListeners) listener(manifest);
    }
    return manifest;
  }

  resolveBundleDependencies(bundleId: string): string[] {
    return this.resolveBundlesDependencies([bundleId]);
  }

  resolveBundlesDependencies(bundleIds: readonly string[]): string[] {
    return resolveDependencies(this.requireManifest(), bundleIds);
  }

  private requireManifest(): AssetManifest {
    if (!this.catalog.manifest) throw new Error('Asset manifest not loaded');
    return this.catalog.manifest;
  }

  /** Stage 0: Blocking launch core assets (`i18n`, icons, brand). */
  async loadStage0Core(options: LoadBundleOptions = {}): Promise<BundleLoadResult> {
    const lifetime = this.catalog.lifetime;
    const forceManifestRefresh = options.forceManifestRefresh ?? true;
    await this.loadManifest(forceManifestRefresh, options.signal);
    lifetime.throwIfAborted();

    const { bundles } = this.requireManifest();
    const coreBundles = Object.values(bundles)
      .filter((bundle) => bundle.stage === 0)
      .map((bundle) => bundle.id);

    if (coreBundles.length === 0 && bundles.core) {
      coreBundles.push('core');
    }

    const t = createLanguageTranslator();
    return this.bundles.load(coreBundles, {
      blocking: options.blocking ?? true,
      signal: options.signal,
      phaseLabel: options.phaseLabel ?? t('web.assets.loadingCore'),
      concurrency: options.concurrency,
      silent: options.silent,
      primaryBundleId: options.primaryBundleId ?? coreBundles[0] ?? 'core',
      canCancel: false,
      maxPercent: options.maxPercent,
      clearOnComplete: options.clearOnComplete,
      skipEmitWhenFullyCached: options.skipEmitWhenFullyCached,
    });
  }

  /**
   * Loads multiple root bundles and all their transitive dependencies in a single
   * deduplicated transfer with unified bytes, speed, cache-hit, and percent telemetry.
   */
  async loadBundlesWithDeps(
    bundleIds: readonly string[],
    options: LoadBundleOptions = {},
  ): Promise<BundleLoadResult> {
    const lifetime = this.catalog.lifetime;
    const forceManifestRefresh = options.forceManifestRefresh ?? true;
    await this.loadManifest(forceManifestRefresh, options.signal);
    lifetime.throwIfAborted();

    const uniqueRoots = Array.from(new Set(bundleIds.filter(Boolean)));
    const resolvedIds = this.resolveBundlesDependencies(uniqueRoots);
    const blocking = options.blocking ?? true;
    const primaryBundleId =
      options.primaryBundleId ?? uniqueRoots[uniqueRoots.length - 1] ?? resolvedIds[resolvedIds.length - 1] ?? 'core';

    const t = createLanguageTranslator();
    return this.bundles.load(resolvedIds, {
      blocking,
      signal: options.signal,
      phaseLabel:
        options.phaseLabel ??
        (blocking
          ? t('web.assets.loadingBundle', primaryBundleId)
          : t('web.assets.switchingBundle', primaryBundleId)),
      concurrency: options.concurrency,
      silent: options.silent,
      primaryBundleId,
      canCancel: !blocking || Boolean(options.signal),
      maxPercent: options.maxPercent,
      clearOnComplete: options.clearOnComplete,
      skipEmitWhenFullyCached: options.skipEmitWhenFullyCached,
    });
  }

  /** Stage 1/2: Load a bundle and all transitive dependencies, supporting hot-switch cancellation. */
  async loadBundleWithDeps(
    bundleId: string,
    options: LoadBundleOptions = {},
  ): Promise<BundleLoadResult> {
    return this.loadBundlesWithDeps([bundleId], {
      ...options,
      primaryBundleId: options.primaryBundleId ?? bundleId,
    });
  }

  /** Stage 3: Silent low-priority prefetch of arena music. Menu music is requested by playback. */
  async prefetchStage3Audio(options: PrefetchAudioOptions = {}): Promise<BundleLoadResult | null> {
    if (this.catalog.localBundledMode) {
      return null;
    }
    const lifetime = this.catalog.lifetime;
    const run = async (): Promise<BundleLoadResult | null> => {
      try {
        lifetime.throwIfAborted();
        options.signal?.throwIfAborted();
        if (!this.catalog.manifest) {
          await this.loadManifest(true, options.signal);
        }
        lifetime.throwIfAborted();
        const audioBundles = Object.values(this.requireManifest().bundles)
          .filter((bundle) => bundle.kind === 'audio' && bundle.stage === 3)
          .map((bundle) => bundle.id);

        if (audioBundles.length === 0) return null;

        const t = createLanguageTranslator();
        return await this.bundles.load(this.resolveBundlesDependencies(audioBundles), {
          blocking: false,
          signal: options.signal,
          phaseLabel: t('web.assets.prefetchAudio'),
          concurrency: options.concurrency ?? 2,
          silent: true,
          primaryBundleId: audioBundles[0],
          canCancel: true,
          background: true,
        });
      } catch (err) {
        if (!isAbortError(err)) {
          this.catalog.logger?.warn?.('AssetManager', `Stage 3 audio prefetch skipped: ${String(err)}`);
        }
        return null;
      }
    };

    if (options.deferToIdle) {
      return new Promise<BundleLoadResult | null>((resolve) => {
        scheduleIdle(() => {
          void run().then(resolve);
        });
      });
    }
    return run();
  }

  getDownloadAllProgress(): AssetLoadProgress | null {
    return this.downloadAllProgress.value;
  }

  onDownloadAllProgress(listener: ProgressListener): () => void {
    return this.downloadAllProgress.subscribe(listener);
  }

  cancelDownloadAll(): void {
    if (this.activeDownloadAllController && !this.activeDownloadAllController.signal.aborted) {
      this.activeDownloadAllController.abort(createAbortError('Cancelled by user'));
    }
  }

  /**
   * Incrementally downloads all uncached/outdated files across every bundle in `manifest.json`.
   * Skips already-cached files matching SHA-256, reports progress via `options.onProgress` and
   * `onDownloadAllProgress` without disturbing global Splash/Switch overlays, and supports clean
   * cancellation via `options.signal` or `cancelDownloadAll()` without corrupting cache entries.
   */
  async downloadAllBundles(
    options: DownloadAllBundlesOptions = {},
  ): Promise<BundleLoadResult> {
    if (this.activeDownloadAllPromise) {
      return this.activeDownloadAllPromise;
    }

    const controller = new AbortController();
    const unlinkExternal = linkAbortSignals(options.signal, controller);
    this.activeDownloadAllController = controller;

    const run = (async (): Promise<BundleLoadResult> => {
      try {
        const manifest = await this.loadManifest(
          options.forceManifestRefresh ?? false,
          controller.signal,
        );
        const allBundleIds = Object.keys(manifest.bundles);
        if (!allBundleIds.length) return createBundleResult([], 0, 0);

        const t = createLanguageTranslator();
        const orderedIds = this.resolveBundlesDependencies(allBundleIds);
        return await this.bundles.load(orderedIds, {
          blocking: false,
          signal: controller.signal,
          phaseLabel: t('web.assets.downloadingAll'),
          concurrency: options.concurrency,
          silent: false,
          primaryBundleId: 'all',
          canCancel: true,
          background: true,
          onProgress: (progress) => {
            this.downloadAllProgress.publish(progress);
            options.onProgress?.(progress);
          },
        });
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) {
          const manifest = this.catalog.manifest;
          const result = createBundleResult(
            manifest ? Object.keys(manifest.bundles) : [],
            manifest?.files.length ?? 0,
            manifest?.totalBytes ?? 0,
          );
          result.cancelled = true;
          return result;
        }
        throw err;
      } finally {
        unlinkExternal();
        if (this.activeDownloadAllController === controller) {
          this.activeDownloadAllController = null;
          this.activeDownloadAllPromise = null;
        }
        this.downloadAllProgress.publish(null);
      }
    })();

    this.activeDownloadAllPromise = run;
    return run;
  }

  watchFile(path: string, observer: (received: number, total: number) => void): () => void {
    return this.files.watchFile(path, observer);
  }

  prefetchRobotModel(profileId: string, signal: AbortSignal): Promise<void> {
    return this.files.prefetchRobotModel(profileId, signal);
  }

  getEngineBlob(aliases: readonly AssetFileEntry[], signal: AbortSignal): Promise<Blob> {
    return this.files.getEngineBlob(aliases, signal);
  }

  getBlob(relPath: string): Promise<Blob | null> {
    return this.files.getBlob(relPath);
  }

  evictCachedAsset(relPath: string): Promise<void> {
    return this.files.evictCachedAsset(relPath);
  }

  storeRepairedAsset(relPath: string, bytes: ArrayBuffer, contentType?: string): Promise<void> {
    return this.files.storeRepairedAsset(relPath, bytes, contentType);
  }

  refetchAsset(relPath: string): Promise<string | null> {
    return this.files.refetchAsset(relPath);
  }

  resolveUrl(relPath: string, options?: { forceRefresh?: boolean }): Promise<string | null> {
    return this.files.resolveUrl(relPath, options);
  }

  decodeWithSelfHeal<T>(relPath: string, decode: (blob: Blob) => Promise<T> | T): Promise<T> {
    return this.files.decodeWithSelfHeal(relPath, decode);
  }

  getArrayBuffer(relPath: string): Promise<ArrayBuffer | null> {
    return this.files.getArrayBuffer(relPath);
  }

  getText(relPath: string): Promise<string | null> {
    return this.files.getText(relPath);
  }

  getJson<T = unknown>(relPath: string): Promise<T | null> {
    return this.files.getJson<T>(relPath);
  }

  getObjectUrl(relPath: string): Promise<string | null> {
    return this.files.getObjectUrl(relPath);
  }

  revokeObjectUrl(relPath: string): void {
    this.files.revokeObjectUrl(relPath);
  }

  getCacheSummary(options: { snapshot?: boolean } = {}): Promise<AssetCacheSummary> {
    return cacheSummary(this.catalog, options.snapshot);
  }

  async getCachedBundleIds(): Promise<string[]> {
    const summary = await this.getCacheSummary();
    return summary.bundles.filter((b) => b.isComplete && b.totalFiles > 0).map((b) => b.bundleId);
  }

  async clearCache(bundleId?: string, options?: { staleOnly?: boolean }): Promise<number> {
    if (this.catalog.lifetime.aborted) return 0;
    if (this.catalog.localBundledMode) {
      this.files.revokeAll();
      return 0;
    }
    this.catalog.resetLifetime();
    this.cancelDownloadAll();
    if (options?.staleOnly && this.catalog.manifest) {
      // A quota rollback leaves the source paths available for the next refresh.
      if (this.catalog.migrationFailed) return 0;
      const files = this.catalog.filesByPath;
      const stale = await this.storage.deleteMatching(meta => {
        const file = files.get(meta.path);
        return !file || !sameAssetContent(meta, file);
      });
      for (const path of stale) this.revokeObjectUrl(path);
      return stale.length;
    }
    if (!bundleId) {
      this.files.revokeAll();
      const removed = await this.storage.clearAll();
      this.catalog.logger?.info?.('AssetManager', `Cleared all cached assets (${removed} entries)`);
      return removed;
    }

    const pathsToDelete = await this.storage.deleteMatching(meta =>
      (this.catalog.filesByPath.get(meta.path)?.bundleId ?? meta.bundleId) === bundleId);

    for (const path of pathsToDelete) {
      this.revokeObjectUrl(path);
    }
    this.catalog.logger?.info?.('AssetManager', `Cleared bundle "${bundleId}" (${pathsToDelete.length} entries)`);
    return pathsToDelete.length;
  }

  dispose(): void {
    this.catalog.dispose();
    this.manifestListeners.clear();
    this.cancelActiveLoad();
    this.cancelDownloadAll();
    this.files.revokeAll();
    this.progress.dispose();
    this.downloadAllProgress.dispose();
    this.storage.dispose();
  }
}

export const assetManager = new AssetManager();
