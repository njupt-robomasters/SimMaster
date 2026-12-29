import type {
  AssetCacheSummary,
  AssetFileEntry,
  AssetLoadProgress,
  AssetManifest,
} from '@/contracts';
import {
  AssetStorage,
  type AssetStorageBackend,
} from './assetDb';
import { normalizeAssetPath } from './format';
import { matchesAsset, readAssetResponse, sameAssetContent, verifyBytes } from './assetIntegrity';
import { indexManifest, resolveDependencies } from './manifestIndex';
import { AssetTransfers } from './assetTransfers';

class AssetHttpError extends Error {}

export interface AssetLoggerSink {
  debug?(category: string, message: string): void;
  info?(category: string, message: string): void;
  warn?(category: string, message: string): void;
  error?(category: string, message: string): void;
}

export interface AssetManagerOptions {
  manifestUrl?: string;
  assetBaseUrl?: string;
  concurrency?: number;
  dbName?: string;
  forceMemory?: boolean;
  /** Optional IndexedDB factory override for deterministic unit tests. */
  indexedDB?: IDBFactory | null;
  /** Sliding window duration in ms for real-time speed calculation. */
  speedWindowMs?: number;
  /**
   * When true (packaged Electron desktop), resolve bundled `./assets/<path>` files directly
   * off local disk without duplicating assets into IndexedDB or emitting blocking download screens.
   */
  localBundledMode?: boolean;
  fetchImpl?: typeof fetch;
  logger?: AssetLoggerSink;
}

export interface LoadBundleOptions {
  blocking?: boolean;
  signal?: AbortSignal;
  phaseLabel?: string;
  /** Re-fetch manifest with `no-store` before checking hashes (default: true). */
  forceManifestRefresh?: boolean;
  /** Override concurrency for this load (useful for low-priority Stage 3 prefetch). */
  concurrency?: number;
  /** Suppress throwing on error/abort (used for silent Stage 3 audio prefetch). */
  silent?: boolean;
  /**
   * Cap reported download percent at `maxPercent` (default: 100), leaving room
   * for a subsequent 3D GLB scene assembly stage (e.g. 0..95% download -> 96..100% mount).
   */
  maxPercent?: number;
  /**
   * Whether to emit `null` progress immediately when download finishes (default: true).
   * Pass `false` when chaining a 3D visual-ready handshake on the same progress UI.
   */
  clearOnComplete?: boolean;
  /**
   * When `true` and 100% of requested files are already locally cached, skip emitting
   * any progress event so instant switches never flicker an overlay.
   */
  skipEmitWhenFullyCached?: boolean;
  /** Optional bundleId label shown in progress telemetry when loading multiple roots together. */
  primaryBundleId?: string;
}

export interface PrefetchAudioOptions {
  signal?: AbortSignal;
  deferToIdle?: boolean;
  concurrency?: number;
}

export interface DownloadAllBundlesOptions {
  signal?: AbortSignal;
  /** Re-fetch manifest before checking hashes (default: false when manifest already loaded). */
  forceManifestRefresh?: boolean;
  /** Concurrency limit for full-cache download (default: manager concurrency). */
  concurrency?: number;
  /** Dedicated inline progress callback (never disturbs global Splash/Switch overlays). */
  onProgress?: (progress: AssetLoadProgress) => void;
}

export interface BundleLoadResult {
  bundleIds: string[];
  totalFileCount: number;
  cachedFileCount: number;
  updatedFileCount: number;
  downloadedFileCount: number;
  downloadedBytes: number;
  cachedBytes: number;
  totalBytes: number;
  cancelled: boolean;
  failedFiles: string[];
}

interface SpeedSample {
  t: number;
  bytes: number;
}

interface ObjectUrlRecord {
  url: string;
  sha256: string;
}

type ProgressListener = (progress: AssetLoadProgress | null) => void;

const DEFAULT_ASSET_BASE_URL = './assets';
const DEFAULT_MANIFEST_FILENAME = 'manifest.json';
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SPEED_WINDOW_MS = 1500;
const PROGRESS_THROTTLE_MS = 45;

function createAbortError(message = 'Asset load cancelled'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

function linkAbortSignals(
  externalSignal: AbortSignal | undefined,
  internalController: AbortController,
): () => void {
  if (!externalSignal) return () => {};
  if (externalSignal.aborted) {
    internalController.abort(externalSignal.reason);
    return () => {};
  }
  const onAbort = () => internalController.abort(externalSignal.reason);
  externalSignal.addEventListener('abort', onAbort, { once: true });
  return () => externalSignal.removeEventListener('abort', onAbort);
}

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

export class AssetManager {
  private readonly manifestUrl: string;
  private readonly assetBaseUrl: string;
  private readonly concurrency: number;
  private readonly speedWindowMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly storage: AssetStorage;
  private localBundledMode: boolean;
  private logger?: AssetLoggerSink;

  private manifest: AssetManifest | null = null;
  private manifestRequest = 0;
  private manifestReady: Promise<void> = Promise.resolve();
  private migrationFailed = false;
  private filesByPath = new Map<string, AssetFileEntry>();
  private filesByBundle = new Map<string, AssetFileEntry[]>();

  private readonly progressListeners = new Set<ProgressListener>();
  private currentProgress: AssetLoadProgress | null = null;
  private activeLoadController: AbortController | null = null;

  private readonly downloadAllProgressListeners = new Set<ProgressListener>();
  private currentDownloadAllProgress: AssetLoadProgress | null = null;
  private activeDownloadAllController: AbortController | null = null;
  private activeDownloadAllPromise: Promise<BundleLoadResult> | null = null;

  private readonly objectUrls = new Map<string, ObjectUrlRecord>();
  private readonly transfers = new AssetTransfers();
  private cacheLifetime = new AbortController();
  private readonly speedSamples: SpeedSample[] = [];
  private lastProgressEmitMs = 0;

  constructor(options: AssetManagerOptions = {}) {
    this.assetBaseUrl = (options.assetBaseUrl ?? DEFAULT_ASSET_BASE_URL).replace(/\/+$/, '');
    this.manifestUrl = options.manifestUrl ?? `${this.assetBaseUrl}/${DEFAULT_MANIFEST_FILENAME}`;
    this.concurrency = Math.max(1, Math.min(8, options.concurrency ?? DEFAULT_CONCURRENCY));
    this.speedWindowMs = Math.max(250, options.speedWindowMs ?? DEFAULT_SPEED_WINDOW_MS);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.localBundledMode = options.localBundledMode ?? false;
    this.logger = options.logger;
    this.storage = new AssetStorage({
      dbName: options.dbName,
      forceMemory: options.forceMemory,
      indexedDB: options.indexedDB,
    });
  }

  setLogger(logger: AssetLoggerSink): void {
    this.logger = logger;
  }

  isLocalBundledMode(): boolean {
    return this.localBundledMode;
  }

  setLocalBundledMode(enabled: boolean): void {
    this.localBundledMode = enabled;
  }

  private getLocalBundledUrl(normalized: string): string {
    return `${this.assetBaseUrl}/${normalized}`;
  }

  getStorageBackend(): AssetStorageBackend {
    return this.storage.getBackend();
  }

  getManifest(): AssetManifest | null {
    return this.manifest;
  }

  getAssetBaseUrl(): string {
    return this.assetBaseUrl;
  }

  getManifestUrl(): string {
    return this.manifestUrl;
  }

  getAssetUrl(relPath: string, sha256?: string): string {
    const normalized = normalizeAssetPath(relPath);
    const resolvedSha = sha256 ?? this.filesByPath.get(normalized)?.sha256;
    const base = `${this.assetBaseUrl}/${normalized}`;
    if (resolvedSha && resolvedSha.length >= 8) {
      return `${base}?v=${encodeURIComponent(resolvedSha.slice(0, 8))}`;
    }
    return base;
  }

  async getAssetDirectorySnapshot(): Promise<{
    origin: string;
    manifestUrl: string;
    appVersion: string;
    generatedAtIso: string;
    storageBackend: AssetStorageBackend;
    folders: Array<{
      dirPath: string;
      cachedFiles: number;
      totalFiles: number;
      cachedBytes: number;
      totalBytes: number;
      files: Array<{
        path: string;
        sizeBytes: number;
        sha256: string;
        compression: string;
        cached: boolean;
        fullUrl: string;
      }>;
    }>;
  }> {
    const metaByPath = this.localBundledMode ? null : await this.storage.getMetaMap();

    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : this.assetBaseUrl;
    const toAbsoluteUrl = (relUrl: string): string => {
      if (typeof window !== 'undefined' && window.location?.href) {
        try {
          return new URL(relUrl, window.location.href).href;
        } catch {
          return relUrl;
        }
      }
      return relUrl;
    };

    const folderMap = new Map<
      string,
      {
        dirPath: string;
        cachedFiles: number;
        totalFiles: number;
        cachedBytes: number;
        totalBytes: number;
        files: Array<{
          path: string;
          sizeBytes: number;
          sha256: string;
          compression: string;
          cached: boolean;
          fullUrl: string;
        }>;
      }
    >();

    const entries = this.manifest?.files ?? [];
    for (const file of entries) {
      const parts = file.path.split('/');
      const dirPath =
        parts.length >= 3
          ? `${parts[0]}/${parts[1]}/`
          : parts.length === 2
            ? `${parts[0]}/`
            : './';
      let folder = folderMap.get(dirPath);
      if (!folder) {
        folder = {
          dirPath,
          cachedFiles: 0,
          totalFiles: 0,
          cachedBytes: 0,
          totalBytes: 0,
          files: [],
        };
        folderMap.set(dirPath, folder);
      }
      const meta = metaByPath?.get(file.path);
      const cached = this.localBundledMode
        ? true
        : matchesAsset(meta, file);
      folder.totalFiles += 1;
      folder.totalBytes += file.sizeBytes;
      if (cached) {
        folder.cachedFiles += 1;
        folder.cachedBytes += file.sizeBytes;
      }
      folder.files.push({
        path: file.path,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        compression: file.compression ?? 'none',
        cached,
        fullUrl: toAbsoluteUrl(
          this.localBundledMode
            ? this.getLocalBundledUrl(file.path)
            : this.getAssetUrl(file.path, file.sha256),
        ),
      });
    }

    const folders = Array.from(folderMap.values()).sort((a, b) =>
      a.dirPath.localeCompare(b.dirPath),
    );
    for (const folder of folders) {
      folder.files.sort((a, b) => a.path.localeCompare(b.path));
    }

    return {
      origin,
      manifestUrl: toAbsoluteUrl(this.getManifestUrl()),
      appVersion: this.manifest?.appVersion ?? '',
      generatedAtIso: this.manifest?.generatedAtIso ?? '',
      storageBackend: this.storage.getBackend(),
      folders,
    };
  }

  getProgress(): AssetLoadProgress | null {
    return this.currentProgress;
  }

  onProgress(listener: ProgressListener): () => void {
    this.progressListeners.add(listener);
    listener(this.currentProgress);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  cancelActiveLoad(): void {
    if (this.activeLoadController && !this.activeLoadController.signal.aborted) {
      this.activeLoadController.abort(createAbortError('Cancelled by user'));
    }
  }

  async loadManifest(forceRefresh = true, signal?: AbortSignal): Promise<AssetManifest> {
    const lifetime = this.cacheLifetime.signal;
    lifetime.throwIfAborted();
    if (this.manifest && !forceRefresh) {
      await this.manifestReady;
      return this.manifest;
    }

    const request = ++this.manifestRequest;
    this.logger?.debug?.('AssetManager', `Fetching manifest: ${this.manifestUrl}`);
    const response = await this.fetchImpl(this.manifestUrl, {
      cache: 'no-store',
      signal,
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch asset manifest (${response.status} ${response.statusText})`);
    }

    const parsed = (await response.json()) as AssetManifest;
    lifetime.throwIfAborted();
    signal?.throwIfAborted();
    if (request !== this.manifestRequest) throw createAbortError('Manifest refresh superseded');
    const { filesByPath, filesByBundle } = indexManifest(parsed);
    for (const [path, existing] of this.objectUrls) {
      const next = filesByPath.get(path);
      const previous = this.filesByPath.get(path);
      if (!next || !previous || next.sha256 !== existing.sha256 || !sameAssetContent(previous, next)) this.revokeObjectUrl(path);
    }

    this.manifest = parsed;
    this.filesByPath = filesByPath;
    this.filesByBundle = filesByBundle;
    if (!this.localBundledMode) {
      this.migrationFailed = false;
      this.manifestReady = this.storage.reconcileManifest(filesByPath, lifetime).catch(error => {
        if (this.manifest === parsed) this.migrationFailed = true;
        if (!isAbortError(error)) this.logger?.warn?.('AssetManager', 'Cache migration skipped: ' + String(error));
      });
      await this.manifestReady;
      lifetime.throwIfAborted();
      if (this.manifest !== parsed) throw createAbortError('Manifest refresh superseded');
    }
    this.logger?.info?.(
      'AssetManager',
      `Manifest v${parsed.appVersion} loaded (${parsed.files.length} files, ${Object.keys(parsed.bundles).length} bundles)`,
    );
    return parsed;
  }

  resolveBundleDependencies(bundleId: string): string[] {
    return this.resolveBundlesDependencies([bundleId]);
  }

  resolveBundlesDependencies(bundleIds: readonly string[]): string[] {
    if (!this.manifest) {
      throw new Error('Asset manifest not loaded');
    }
    return resolveDependencies(this.manifest, bundleIds);
  }

  /** Stage 0: Blocking launch core assets (`i18n`, icons, brand, stickers). */
  async loadStage0Core(options: LoadBundleOptions = {}): Promise<BundleLoadResult> {
    const lifetime = this.cacheLifetime.signal;
    const forceManifestRefresh = options.forceManifestRefresh ?? true;
    await this.loadManifest(forceManifestRefresh, options.signal);
    lifetime.throwIfAborted();

    const coreBundles = Object.values(this.manifest!.bundles)
      .filter((bundle) => bundle.stage === 0)
      .map((bundle) => bundle.id);

    if (coreBundles.length === 0 && this.manifest!.bundles.core) {
      coreBundles.push('core');
    }

    return this.loadBundleIds(coreBundles, {
      blocking: options.blocking ?? true,
      signal: options.signal,
      phaseLabel: options.phaseLabel ?? '加载核心资源',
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
    const lifetime = this.cacheLifetime.signal;
    const forceManifestRefresh = options.forceManifestRefresh ?? true;
    await this.loadManifest(forceManifestRefresh, options.signal);
    lifetime.throwIfAborted();

    const uniqueRoots = Array.from(new Set(bundleIds.filter(Boolean)));
    const resolvedIds = this.resolveBundlesDependencies(uniqueRoots);
    const blocking = options.blocking ?? true;
    const primaryBundleId =
      options.primaryBundleId ?? uniqueRoots[uniqueRoots.length - 1] ?? resolvedIds[resolvedIds.length - 1] ?? 'core';

    return this.loadBundleIds(resolvedIds, {
      blocking,
      signal: options.signal,
      phaseLabel:
        options.phaseLabel ??
        (blocking ? `加载资源包 · ${primaryBundleId}` : `后台切换资源 · ${primaryBundleId}`),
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
    if (this.localBundledMode) {
      return null;
    }
    const lifetime = this.cacheLifetime.signal;
    const run = async (): Promise<BundleLoadResult | null> => {
      try {
        lifetime.throwIfAborted();
        options.signal?.throwIfAborted();
        if (!this.manifest) {
          await this.loadManifest(true, options.signal);
        }
        lifetime.throwIfAborted();
        const audioBundles = Object.values(this.manifest!.bundles)
          .filter((bundle) => bundle.kind === 'audio' && bundle.stage === 3)
          .map((bundle) => bundle.id);

        if (audioBundles.length === 0) return null;

        return await this.loadBundleIds(this.resolveBundlesDependencies(audioBundles), {
          blocking: false,
          signal: options.signal,
          phaseLabel: '后台预取音频资源',
          concurrency: options.concurrency ?? 2,
          silent: true,
          primaryBundleId: audioBundles[0],
          canCancel: true,
          emitProgress: false,
        });
      } catch (err) {
        if (!isAbortError(err)) {
          this.logger?.warn?.('AssetManager', `Stage 3 audio prefetch skipped: ${String(err)}`);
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
    return this.currentDownloadAllProgress;
  }

  onDownloadAllProgress(listener: ProgressListener): () => void {
    this.downloadAllProgressListeners.add(listener);
    listener(this.currentDownloadAllProgress);
    return () => {
      this.downloadAllProgressListeners.delete(listener);
    };
  }

  cancelDownloadAll(): void {
    if (this.activeDownloadAllController && !this.activeDownloadAllController.signal.aborted) {
      this.activeDownloadAllController.abort(createAbortError('Cancelled by user'));
    }
  }

  private notifyDownloadAllProgress(progress: AssetLoadProgress | null): void {
    this.currentDownloadAllProgress = progress;
    for (const listener of this.downloadAllProgressListeners) {
      listener(progress);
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
        if (allBundleIds.length === 0) {
          return {
            bundleIds: [],
            totalFileCount: 0,
            cachedFileCount: 0,
            updatedFileCount: 0,
            downloadedFileCount: 0,
            downloadedBytes: 0,
            cachedBytes: 0,
            totalBytes: 0,
            cancelled: false,
            failedFiles: [],
          };
        }

        const orderedIds = this.resolveBundlesDependencies(allBundleIds);
        return await this.loadBundleIds(orderedIds, {
          blocking: false,
          signal: controller.signal,
          phaseLabel: '下载全部资源',
          concurrency: options.concurrency ?? this.concurrency,
          silent: false,
          primaryBundleId: 'all',
          canCancel: true,
          emitProgress: false,
          onProgress: (progress) => {
            this.notifyDownloadAllProgress(progress);
            options.onProgress?.(progress);
          },
        });
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) {
          return {
            bundleIds: this.manifest ? Object.keys(this.manifest.bundles) : [],
            totalFileCount: this.manifest?.files.length ?? 0,
            cachedFileCount: 0,
            updatedFileCount: 0,
            downloadedFileCount: 0,
            downloadedBytes: 0,
            cachedBytes: 0,
            totalBytes: this.manifest?.totalBytes ?? 0,
            cancelled: true,
            failedFiles: [],
          };
        }
        throw err;
      } finally {
        unlinkExternal();
        if (this.activeDownloadAllController === controller) {
          this.activeDownloadAllController = null;
          this.activeDownloadAllPromise = null;
        }
        this.notifyDownloadAllProgress(null);
      }
    })();

    this.activeDownloadAllPromise = run;
    return run;
  }

  private async loadBundleIds(
    bundleIds: string[],
    opts: {
      blocking: boolean;
      signal?: AbortSignal;
      phaseLabel: string;
      concurrency?: number;
      silent?: boolean;
      primaryBundleId: string;
      canCancel: boolean;
      emitProgress?: boolean;
      onProgress?: (progress: AssetLoadProgress) => void;
      maxPercent?: number;
      clearOnComplete?: boolean;
      skipEmitWhenFullyCached?: boolean;
    },
  ): Promise<BundleLoadResult> {
    const lifetime = this.cacheLifetime.signal;
    const emitProgress = opts.emitProgress ?? true;
    const customOnProgress = opts.onProgress;
    const maxPercent = Math.max(1, Math.min(100, opts.maxPercent ?? 100));
    const clearOnComplete = opts.clearOnComplete ?? true;
    const skipEmitWhenFullyCached = opts.skipEmitWhenFullyCached ?? false;

    const localSpeedSamples: SpeedSample[] = [];
    let lastCustomProgressEmitMs = 0;
    const recordSpeed = (bytes: number) => {
      if (emitProgress) {
        this.recordSpeedSample(bytes);
      }
      if (customOnProgress) {
        const now = performance.now();
        localSpeedSamples.push({ t: now, bytes });
        const cutoff = now - this.speedWindowMs;
        while (localSpeedSamples.length > 0 && localSpeedSamples[0].t < cutoff) {
          localSpeedSamples.shift();
        }
      }
    };
    const computeCurrentSpeed = (): number => {
      if (emitProgress) return this.computeSpeed();
      if (localSpeedSamples.length === 0) return 0;
      const now = performance.now();
      const cutoff = now - this.speedWindowMs;
      while (localSpeedSamples.length > 0 && localSpeedSamples[0].t < cutoff) {
        localSpeedSamples.shift();
      }
      if (localSpeedSamples.length === 0) return 0;
      const sampleBytes = localSpeedSamples.reduce((sum, s) => sum + s.bytes, 0);
      const spanMs = Math.max(100, now - localSpeedSamples[0].t);
      return (sampleBytes * 1000) / spanMs;
    };
    const dispatchProgress = (progress: AssetLoadProgress, force: boolean) => {
      if (emitProgress) {
        this.emitProgress(progress, force);
      }
      if (customOnProgress) {
        const now = performance.now();
        if (!force && now - lastCustomProgressEmitMs < PROGRESS_THROTTLE_MS) {
          return;
        }
        lastCustomProgressEmitMs = now;
        customOnProgress(progress);
      }
    };

    // Collect unique file entries preserving bundle order.
    const uniqueFiles: AssetFileEntry[] = [];
    const seenPaths = new Set<string>();
    for (const id of bundleIds) {
      const bundleFiles = this.filesByBundle.get(id) ?? [];
      for (const file of bundleFiles) {
        if (!seenPaths.has(file.path)) {
          seenPaths.add(file.path);
          uniqueFiles.push(file);
        }
      }
    }

    const totalFileCount = uniqueFiles.length;

    if (this.localBundledMode) {
      const totalBundleBytes = uniqueFiles.reduce((sum, file) => sum + file.sizeBytes, 0);
      if (opts.signal?.aborted) {
        return {
          bundleIds,
          totalFileCount,
          cachedFileCount: 0,
          updatedFileCount: 0,
          downloadedFileCount: 0,
          downloadedBytes: 0,
          cachedBytes: 0,
          totalBytes: totalBundleBytes,
          cancelled: true,
          failedFiles: [],
        };
      }
      this.logger?.info?.(
        'AssetManager',
        `Bundle [${bundleIds.join(', ')}] resolved directly from local bundled disk (${totalFileCount} files, 0 IDB writes)`,
      );
      if (emitProgress && !skipEmitWhenFullyCached && !opts.blocking) {
        this.emitProgress(
          {
            phaseLabel: opts.phaseLabel,
            bundleId: opts.primaryBundleId,
            currentFile: '',
            downloadedBytes: 0,
            totalBytes: 0,
            percent: maxPercent,
            speedBytesPerSec: 0,
            cachedFileCount: totalFileCount,
            downloadedFileCount: 0,
            totalFileCount,
            updatedFileCount: 0,
            isBlocking: false,
            canCancel: false,
            error: null,
          },
          true,
        );
        if (clearOnComplete) {
          this.clearProgress();
        }
      }
      return {
        bundleIds,
        totalFileCount,
        cachedFileCount: totalFileCount,
        updatedFileCount: 0,
        downloadedFileCount: 0,
        downloadedBytes: 0,
        cachedBytes: totalBundleBytes,
        totalBytes: totalBundleBytes,
        cancelled: false,
        failedFiles: [],
      };
    }

    let cachedFileCount = 0;
    let cachedBytes = 0;
    let updatedFileCount = 0;
    let downloadedFileCount = 0;
    let downloadedBytes = 0;
    const failedFiles: string[] = [];

    const toFetch: Array<{ entry: AssetFileEntry; isUpdate: boolean }> = [];

    // Phase 1: Hash freshness check against in-memory metadata index (single pass, zero per-file IDB reads).
    const metaMap = await this.storage.getMetaMap();
    for (const entry of uniqueFiles) {
      const meta = metaMap.get(entry.path);
      if (matchesAsset(meta, entry)) {
        cachedFileCount += 1;
        cachedBytes += entry.sizeBytes;
      } else {
        toFetch.push({ entry, isUpdate: Boolean(meta && meta.sha256 !== entry.sha256) });
      }
    }

    let totalBytesToDownload = toFetch.reduce((sum, item) => sum + item.entry.sizeBytes, 0);
    const totalBundleBytes = cachedBytes + totalBytesToDownload;

    if (lifetime.aborted || opts.signal?.aborted) {
      return {
        bundleIds,
        totalFileCount,
        cachedFileCount,
        updatedFileCount: 0,
        downloadedFileCount: 0,
        downloadedBytes: 0,
        cachedBytes,
        totalBytes: totalBundleBytes,
        cancelled: true,
        failedFiles: [],
      };
    }

    // Fast path: 100% cache hit, 0 network requests for asset blobs.
    if (toFetch.length === 0) {
      if (emitProgress && this.activeLoadController) {
        this.cancelActiveLoad();
        this.activeLoadController = null;
        if (skipEmitWhenFullyCached) this.clearProgress();
      }
      this.logger?.info?.(
        'AssetManager',
        `Bundle [${bundleIds.join(', ')}] ready from cache (${cachedFileCount}/${totalFileCount} hits, 0 B transferred)`,
      );
      if ((emitProgress && !skipEmitWhenFullyCached) || customOnProgress) {
        dispatchProgress(
          {
            phaseLabel: opts.phaseLabel,
            bundleId: opts.primaryBundleId,
            currentFile: '',
            downloadedBytes: 0,
            totalBytes: 0,
            percent: maxPercent,
            speedBytesPerSec: 0,
            cachedFileCount,
            downloadedFileCount: 0,
            totalFileCount,
            updatedFileCount: 0,
            isBlocking: opts.blocking,
            canCancel: false,
            error: null,
          },
          true,
        );
        if (emitProgress && clearOnComplete) {
          this.clearProgress();
        }
      }
      return {
        bundleIds,
        totalFileCount,
        cachedFileCount,
        updatedFileCount: 0,
        downloadedFileCount: 0,
        downloadedBytes: 0,
        cachedBytes,
        totalBytes: totalBundleBytes,
        cancelled: false,
        failedFiles: [],
      };
    }

    const controller = new AbortController();
    const unlinkExternal = linkAbortSignals(opts.signal, controller);
    const unlinkLifetime = linkAbortSignals(lifetime, controller);
    // An entry request can replace a menu preview while their common field is still streaming.
    // Retain the shared files before aborting the old workers, even if the new queue is narrower.
    const releaseShared = emitProgress && this.activeLoadController
      ? this.transfers.retain(uniqueFiles) : undefined;
    if (emitProgress) {
      this.cancelActiveLoad();
      this.activeLoadController = controller;
      this.speedSamples.length = 0;
      this.lastProgressEmitMs = 0;
    }

    let currentFile = toFetch[0].entry.path;
    let superseded = false;
    const pushProgress = (force = false, error: string | null = null) => {
      if (!emitProgress && !customOnProgress) return;
      if (emitProgress && this.activeLoadController !== controller && !error) return;
      const clampedTotal = Math.max(totalBytesToDownload, downloadedBytes);
      const bytePercent = clampedTotal > 0 ? (downloadedBytes / clampedTotal) * 100 : 0;
      const filePercent =
        totalFileCount > 0
          ? ((cachedFileCount + downloadedFileCount) / totalFileCount) * 100
          : 100;
      const rawPercent = clampedTotal > 0 ? bytePercent : filePercent;
      const percent = Math.min(maxPercent, Math.round(rawPercent * (maxPercent / 100) * 10) / 10);

      dispatchProgress(
        {
          phaseLabel: opts.phaseLabel,
          bundleId: opts.primaryBundleId,
          currentFile,
          downloadedBytes,
          totalBytes: clampedTotal,
          percent,
          speedBytesPerSec: computeCurrentSpeed(),
          cachedFileCount,
          downloadedFileCount,
          totalFileCount,
          updatedFileCount,
          isBlocking: opts.blocking,
          canCancel: opts.canCancel,
          error,
        },
        force,
      );
    };

    pushProgress(true);

    const workerCount = Math.min(opts.concurrency ?? this.concurrency, toFetch.length);
    let cursor = 0;
    let cancelled = false;
    let fatalError: unknown = null;

    const runWorker = async () => {
      while (cursor < toFetch.length) {
        if (controller.signal.aborted) {
          cancelled = true;
          return;
        }
        const index = cursor;
        cursor += 1;
        const { entry, isUpdate } = toFetch[index];
        // A preview may have finished writing this file while it waited in the queue.
        if (matchesAsset(metaMap.get(entry.path), entry)) {
          cachedFileCount += 1;
          cachedBytes += entry.sizeBytes;
          totalBytesToDownload -= entry.sizeBytes;
          continue;
        }
        currentFile = entry.path;
        pushProgress(false);

        try {
          await this.downloadAndCache(entry, controller.signal, (deltaBytes) => {
            downloadedBytes += deltaBytes;
            recordSpeed(deltaBytes);
            pushProgress(false);
          }, seenPaths, opts.silent && entry.stage === 3 ? 'low' : 'auto');

          // Invalidate cached blob URL if this file was updated so next read uses fresh bytes.
          if (isUpdate) {
            this.revokeObjectUrl(entry.path);
            updatedFileCount += 1;
          }
          downloadedFileCount += 1;
          pushProgress(true);
        } catch (err) {
          if (isAbortError(err) || controller.signal.aborted) {
            cancelled = true;
            return;
          }
          failedFiles.push(entry.path);
          if (opts.silent) {
            this.logger?.warn?.('AssetManager', `Failed to fetch ${entry.path}: ${String(err)}`);
          } else {
            fatalError = err;
            controller.abort(err);
            return;
          }
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } finally {
      unlinkExternal();
      unlinkLifetime();
      releaseShared?.();
      if (emitProgress) {
        superseded = this.activeLoadController !== controller;
        if (!superseded) this.activeLoadController = null;
      }
    }

    if (fatalError && !opts.silent && !superseded) {
      const message = fatalError instanceof Error ? fatalError.message : String(fatalError);
      this.logger?.error?.('AssetManager', `Bundle [${bundleIds.join(', ')}] failed: ${message}`);
      pushProgress(true, message);
      throw fatalError;
    }

    if (cancelled || controller.signal.aborted || superseded) {
      this.logger?.info?.('AssetManager', `Bundle [${bundleIds.join(', ')}] load cancelled`);
      if (emitProgress && !superseded) this.clearProgress();
      return {
        bundleIds,
        totalFileCount,
        cachedFileCount,
        updatedFileCount,
        downloadedFileCount,
        downloadedBytes,
        cachedBytes,
        totalBytes: totalBundleBytes,
        cancelled: true,
        failedFiles,
      };
    }

    this.logger?.info?.(
      'AssetManager',
      `Bundle [${bundleIds.join(', ')}] loaded: ${downloadedFileCount} fetched, ${updatedFileCount} updated, ${cachedFileCount} cached (${downloadedBytes} B)`,
    );

    if (emitProgress || customOnProgress) {
      dispatchProgress(
        {
          phaseLabel: opts.phaseLabel,
          bundleId: opts.primaryBundleId,
          currentFile: '',
          downloadedBytes,
          totalBytes: Math.max(totalBytesToDownload, downloadedBytes),
          percent: maxPercent,
          speedBytesPerSec: computeCurrentSpeed(),
          cachedFileCount,
          downloadedFileCount,
          totalFileCount,
          updatedFileCount,
          isBlocking: opts.blocking,
          canCancel: false,
          error: null,
        },
        true,
      );
      if (emitProgress && clearOnComplete) {
        this.clearProgress();
      }
    }

    return {
      bundleIds,
      totalFileCount,
      cachedFileCount,
      updatedFileCount,
      downloadedFileCount,
      downloadedBytes,
      cachedBytes,
      totalBytes: totalBundleBytes,
      cancelled: false,
      failedFiles,
    };
  }

  private downloadAndCache(
    entry: AssetFileEntry,
    signal: AbortSignal,
    onChunkBytes?: (deltaBytes: number) => void,
    protectedPaths?: ReadonlySet<string>,
    priority: RequestPriority = 'auto',
  ): Promise<Blob> {
    return this.transfers.get(entry, signal, async (transferSignal, onChunk) => {
      const response = await this.fetchImpl(this.getAssetUrl(entry.path, entry.sha256), {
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
    const current = this.filesByPath.get(entry.path);
    if (!current || !sameAssetContent(entry, current)) throw createAbortError('Asset version changed');
    await this.storage.put(current, blob, protectedPaths);
    signal.throwIfAborted();
    return blob;
  }

  private recordSpeedSample(bytes: number): void {
    const now = performance.now();
    this.speedSamples.push({ t: now, bytes });
    const cutoff = now - this.speedWindowMs;
    while (this.speedSamples.length > 0 && this.speedSamples[0].t < cutoff) {
      this.speedSamples.shift();
    }
  }

  private computeSpeed(): number {
    if (this.speedSamples.length === 0) return 0;
    const now = performance.now();
    const cutoff = now - this.speedWindowMs;
    while (this.speedSamples.length > 0 && this.speedSamples[0].t < cutoff) {
      this.speedSamples.shift();
    }
    if (this.speedSamples.length === 0) return 0;
    const totalBytes = this.speedSamples.reduce((sum, s) => sum + s.bytes, 0);
    const spanMs = Math.max(100, now - this.speedSamples[0].t);
    return (totalBytes * 1000) / spanMs;
  }

  private emitProgress(progress: AssetLoadProgress, force: boolean): void {
    const now = performance.now();
    if (!force && now - this.lastProgressEmitMs < PROGRESS_THROTTLE_MS) {
      return;
    }
    this.lastProgressEmitMs = now;
    this.currentProgress = progress;
    for (const listener of this.progressListeners) {
      listener(progress);
    }
  }

  private clearProgress(): void {
    this.currentProgress = null;
    for (const listener of this.progressListeners) {
      listener(null);
    }
  }

  private async getRecordOrFetch(
    normalized: string,
  ): Promise<{ blob: Blob; sha256: string } | null> {
    const signal = this.cacheLifetime.signal;
    await this.manifestReady;
    signal.throwIfAborted();
    const entry = this.filesByPath.get(normalized);
    if (this.manifest && !entry) return null;
    const cachedRecord = await this.storage.getRecord(normalized);
    signal.throwIfAborted();
    if (this.filesByPath.get(normalized) !== entry) return this.getRecordOrFetch(normalized);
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
    if (this.localBundledMode) return;
    const path = `robots/${profileId}/model/robot.glb`;
    const file = this.filesByPath.get(path);
    if (!file) return;
    const lifetime = AbortSignal.any([signal, this.cacheLifetime.signal]);
    const cached = await this.storage.getRecord(path);
    lifetime.throwIfAborted();
    if (!cached || !matchesAsset(cached, file)) {
      await this.downloadAndCache(file, lifetime, undefined, undefined, 'low');
    }
  }

  /** The engine requests content by digest. Prefer any cached alias before warming a cold entry. */
  async getEngineBlob(aliases: readonly AssetFileEntry[], signal: AbortSignal): Promise<Blob> {
    const lifetime = AbortSignal.any([signal, this.cacheLifetime.signal]);
    await this.manifestReady;
    lifetime.throwIfAborted();
    for (const file of aliases) {
      const current = this.filesByPath.get(normalizeAssetPath(file.path));
      if (!current || !sameAssetContent(current, file)) throw new Error('Asset manifest changed');
      const cached = await this.storage.getRecord(current.path);
      lifetime.throwIfAborted();
      if (cached && matchesAsset(cached, current)) return cached.blob;
    }
    // Firmware and newly selected vehicles may not be in the Web scene yet. Use the normal
    // coalesced, verified cache write, then read from the same store as warm-cache uploads.
    const file = this.filesByPath.get(normalizeAssetPath(aliases[0].path));
    if (!file || !sameAssetContent(file, aliases[0])) throw new Error('Asset manifest changed');
    await this.downloadAndCache(file, lifetime);
    const stored = await this.storage.getRecord(file.path);
    lifetime.throwIfAborted();
    if (!stored || !matchesAsset(stored, file)) throw new Error('Asset cache unavailable: ' + file.path);
    return stored.blob;
  }

  async getBlob(relPath: string): Promise<Blob | null> {
    const normalized = normalizeAssetPath(relPath);
    if (this.localBundledMode) {
      if (!normalized) return null;
      const entry = this.filesByPath.get(normalized);
      const response = await this.fetchImpl(this.getLocalBundledUrl(normalized));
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
    if (this.localBundledMode) return;
    await this.storage.deletePath(normalized);
    this.logger?.warn?.('AssetManager', `Evicted cached asset "${normalized}" from simmaster-assets`);
  }

  /**
   * Stores freshly fetched, validated asset bytes back into `simmaster-assets` during self-heal.
   */
  async storeRepairedAsset(
    relPath: string,
    bytes: ArrayBuffer,
    contentType?: string,
  ): Promise<void> {
    if (this.localBundledMode) return;
    const normalized = normalizeAssetPath(relPath);
    const entry = this.filesByPath.get(normalized);
    if (!entry) return;
    const signal = this.cacheLifetime.signal;
    await verifyBytes(entry, bytes, contentType);
    signal.throwIfAborted();
    this.revokeObjectUrl(normalized);
    await this.cacheVerified(entry, bytes, signal);
  }

  private async refetchAssetInternal(
    relPath: string,
  ): Promise<{ url: string; blob: Blob } | null> {
    const signal = this.cacheLifetime.signal;
    const normalized = normalizeAssetPath(relPath);
    await this.evictCachedAsset(normalized);
    signal.throwIfAborted();

    const entry = this.filesByPath.get(normalized);
    const originUrl = this.getAssetUrl(normalized, entry?.sha256);
    const response = await this.fetchImpl(originUrl, { cache: 'no-store', signal });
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
    if (this.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      return normalized ? this.getLocalBundledUrl(normalized) : null;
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
    if (this.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      return normalized ? this.getLocalBundledUrl(normalized) : null;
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
    if (this.localBundledMode) {
      const blob = await this.getBlob(normalized);
      if (!blob) {
        throw new Error(`Asset "${normalized}" could not be loaded`);
      }
      return await decode(blob);
    }
    const signal = this.cacheLifetime.signal;
    await this.manifestReady;
    signal.throwIfAborted();
    const existingRecord = await this.storage.getRecord(normalized);
    signal.throwIfAborted();
    const entry = this.filesByPath.get(normalized);
    const servedFromCache = Boolean(
      existingRecord && (!this.manifest || (entry && matchesAsset(existingRecord, entry))),
    );
    const initialBlob = servedFromCache ? existingRecord!.blob : await this.getBlob(normalized);
    if (!initialBlob) {
      throw new Error(`Asset "${normalized}" could not be loaded`);
    }
    try {
      return await decode(initialBlob);
    } catch (firstErr) {
      signal.throwIfAborted();
      if (!servedFromCache) {
        throw firstErr;
      }
      this.logger?.warn?.(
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
    if (this.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      if (!normalized) return null;
      const response = await this.fetchImpl(this.getLocalBundledUrl(normalized));
      if (!response.ok) return null;
      return response.arrayBuffer();
    }
    const blob = await this.getBlob(relPath);
    if (!blob) return null;
    return blob.arrayBuffer();
  }

  async getText(relPath: string): Promise<string | null> {
    if (this.localBundledMode) {
      const normalized = normalizeAssetPath(relPath);
      if (!normalized) return null;
      const response = await this.fetchImpl(this.getLocalBundledUrl(normalized));
      if (!response.ok) return null;
      return response.text();
    }
    const blob = await this.getBlob(relPath);
    if (!blob) return null;
    return blob.text();
  }

  async getJson<T = unknown>(relPath: string): Promise<T | null> {
    if (this.localBundledMode) {
      const text = await this.getText(relPath);
      if (text === null) return null;
      return JSON.parse(text) as T;
    }
    const normalized = normalizeAssetPath(relPath);
    const entry = this.filesByPath.get(normalized);
    const signal = this.cacheLifetime.signal;
    const existingMeta = await this.storage.getMeta(normalized);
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
    if (this.localBundledMode) {
      return normalized ? this.getLocalBundledUrl(normalized) : null;
    }
    const signal = this.cacheLifetime.signal;
    const existing = this.objectUrls.get(normalized);
    if (existing) {
      const cachedMeta = await this.storage.getMeta(normalized);
      signal.throwIfAborted();
      const expected = this.filesByPath.get(normalized);
      if (
        cachedMeta && this.objectUrls.get(normalized) === existing &&
        existing.sha256 === cachedMeta.sha256 &&
        (!this.manifest || (expected && matchesAsset(cachedMeta, expected)))
      ) {
        return existing.url;
      }
    }

    const resolved = await this.getRecordOrFetch(normalized);
    signal.throwIfAborted();
    if (!resolved) return null;

    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return this.getAssetUrl(normalized);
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

  async getCacheSummary(options: { snapshot?: boolean } = {}): Promise<AssetCacheSummary> {
    if (this.localBundledMode) {
      if (!this.manifest) {
        if (options.snapshot) throw new Error('Asset manifest unavailable');
        return {
          totalCachedBytes: 0,
          totalCachedFiles: 0,
          bundles: [],
        };
      }
      const bundleSummaries: AssetCacheSummary['bundles'] = [];
      let totalCachedBytes = 0;
      let totalCachedFiles = 0;
      for (const bundle of Object.values(this.manifest.bundles)) {
        const files = this.filesByBundle.get(bundle.id) ?? [];
        const bundleBytes =
          files.reduce((sum, file) => sum + file.sizeBytes, 0) || bundle.totalBytes;
        totalCachedFiles += files.length;
        totalCachedBytes += bundleBytes;
        bundleSummaries.push({
          bundleId: bundle.id,
          cachedFiles: files.length,
          totalFiles: files.length,
          cachedBytes: bundleBytes,
          totalBytes: bundleBytes,
          isComplete: true,
        });
      }
      return {
        totalCachedBytes,
        totalCachedFiles,
        bundles: bundleSummaries,
      };
    }

    const metaByPath = options.snapshot
      ? await this.storage.readDiagnosticMeta()
      : await this.storage.getMetaMap();

    const bundleSummaries: AssetCacheSummary['bundles'] = [];
    let totalCachedBytes = 0;
    let totalCachedFiles = 0;

    if (this.manifest) {
      for (const bundle of Object.values(this.manifest.bundles)) {
        const files = this.filesByBundle.get(bundle.id) ?? [];
        let cachedFiles = 0;
        let cachedBytes = 0;
        for (const file of files) {
          const meta = metaByPath.get(file.path);
          if (matchesAsset(meta, file)) {
            cachedFiles += 1;
            cachedBytes += file.sizeBytes;
          }
        }
        totalCachedFiles += cachedFiles;
        totalCachedBytes += cachedBytes;
        bundleSummaries.push({
          bundleId: bundle.id,
          cachedFiles,
          totalFiles: files.length,
          cachedBytes,
          totalBytes: bundle.totalBytes,
          isComplete: files.length > 0 ? cachedFiles === files.length : true,
        });
      }
    } else {
      const grouped = new Map<string, { files: number; bytes: number }>();
      for (const meta of metaByPath.values()) {
        totalCachedFiles += 1;
        totalCachedBytes += meta.sizeBytes;
        const entry = grouped.get(meta.bundleId) ?? { files: 0, bytes: 0 };
        entry.files += 1;
        entry.bytes += meta.sizeBytes;
        grouped.set(meta.bundleId, entry);
      }
      for (const [bundleId, stats] of grouped.entries()) {
        bundleSummaries.push({
          bundleId,
          cachedFiles: stats.files,
          totalFiles: stats.files,
          cachedBytes: stats.bytes,
          totalBytes: stats.bytes,
          isComplete: true,
        });
      }
    }

    return {
      totalCachedBytes,
      totalCachedFiles,
      bundles: bundleSummaries,
    };
  }

  async getCachedBundleIds(): Promise<string[]> {
    const summary = await this.getCacheSummary();
    return summary.bundles.filter((b) => b.isComplete && b.totalFiles > 0).map((b) => b.bundleId);
  }

  async clearCache(bundleId?: string, options?: { staleOnly?: boolean }): Promise<number> {
    if (this.cacheLifetime.signal.aborted) return 0;
    if (this.localBundledMode) {
      for (const path of Array.from(this.objectUrls.keys())) {
        this.revokeObjectUrl(path);
      }
      return 0;
    }
    this.cacheLifetime.abort();
    this.cacheLifetime = new AbortController();
    this.cancelDownloadAll();
    if (options?.staleOnly && this.manifest) {
      // A quota rollback leaves the source paths available for the next refresh.
      if (this.migrationFailed) return 0;
      const files = this.filesByPath;
      const stale = await this.storage.deleteMatching(meta => {
        const file = files.get(meta.path);
        return !file || !sameAssetContent(meta, file);
      });
      for (const path of stale) this.revokeObjectUrl(path);
      return stale.length;
    }
    if (!bundleId) {
      for (const path of Array.from(this.objectUrls.keys())) {
        this.revokeObjectUrl(path);
      }
      const removed = await this.storage.clearAll();
      this.logger?.info?.('AssetManager', `Cleared all cached assets (${removed} entries)`);
      return removed;
    }

    const pathsToDelete = await this.storage.deleteMatching(meta =>
      (this.filesByPath.get(meta.path)?.bundleId ?? meta.bundleId) === bundleId);

    for (const path of pathsToDelete) {
      this.revokeObjectUrl(path);
    }
    this.logger?.info?.('AssetManager', `Cleared bundle "${bundleId}" (${pathsToDelete.length} entries)`);
    return pathsToDelete.length;
  }

  dispose(): void {
    this.cacheLifetime.abort();
    this.cancelActiveLoad();
    this.cancelDownloadAll();
    for (const path of Array.from(this.objectUrls.keys())) {
      this.revokeObjectUrl(path);
    }
    this.progressListeners.clear();
    this.downloadAllProgressListeners.clear();
    this.storage.dispose();
  }
}

export const assetManager = new AssetManager();
