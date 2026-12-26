import type {
  AssetCacheSummary,
  AssetFileEntry,
  AssetLoadProgress,
  AssetManifest,
} from '@/contracts';
import {
  ASSET_CACHE_SCHEMA_VERSION,
  AssetStorage,
  type AssetStorageBackend,
  type CachedAssetMeta,
} from './assetDb';
import { normalizeAssetPath } from './format';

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
  /** Optionally verify downloaded payload SHA-256 via WebCrypto when available. */
  verifyDownloadedHash?: boolean;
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

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string | null> {
  try {
    if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle?.digest) {
      return null;
    }
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return null;
  }
}

function combineChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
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
  private readonly verifyDownloadedHash: boolean;
  private readonly speedWindowMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly storage: AssetStorage;
  private localBundledMode: boolean;
  private logger?: AssetLoggerSink;

  private manifest: AssetManifest | null = null;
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
  private readonly speedSamples: SpeedSample[] = [];
  private lastProgressEmitMs = 0;

  constructor(options: AssetManagerOptions = {}) {
    this.assetBaseUrl = (options.assetBaseUrl ?? DEFAULT_ASSET_BASE_URL).replace(/\/+$/, '');
    this.manifestUrl = options.manifestUrl ?? `${this.assetBaseUrl}/${DEFAULT_MANIFEST_FILENAME}`;
    this.concurrency = Math.max(1, Math.min(8, options.concurrency ?? DEFAULT_CONCURRENCY));
    this.verifyDownloadedHash = options.verifyDownloadedHash ?? false;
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
        : Boolean(meta && meta.sha256 === file.sha256);
      folder.totalFiles += 1;
      folder.totalBytes += file.sizeBytes;
      if (cached) {
        folder.cachedFiles += 1;
        folder.cachedBytes += this.localBundledMode ? file.sizeBytes : meta!.sizeBytes;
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
    if (this.manifest && !forceRefresh) {
      return this.manifest;
    }

    this.logger?.debug?.('AssetManager', `Fetching manifest: ${this.manifestUrl}`);
    const response = await this.fetchImpl(this.manifestUrl, {
      cache: 'no-store',
      signal,
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch asset manifest (${response.status} ${response.statusText})`);
    }

    const parsed = (await response.json()) as AssetManifest;
    if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.files) || !parsed.bundles) {
      throw new Error('Invalid asset manifest format');
    }

    this.manifest = parsed;
    this.filesByPath.clear();
    this.filesByBundle.clear();

    for (const rawFile of parsed.files) {
      const normalized = normalizeAssetPath(rawFile.path);
      const entry: AssetFileEntry = {
        ...rawFile,
        path: normalized,
      };
      this.filesByPath.set(normalized, entry);
      const list = this.filesByBundle.get(entry.bundleId);
      if (list) {
        list.push(entry);
      } else {
        this.filesByBundle.set(entry.bundleId, [entry]);
      }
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
    const ordered: string[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();

    const visit = (id: string) => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new Error(`Circular bundle dependency detected involving "${id}"`);
      }
      const bundle = this.manifest!.bundles[id];
      if (!bundle) {
        throw new Error(`Unknown asset bundle "${id}"`);
      }
      visiting.add(id);
      for (const dep of bundle.dependencies) {
        visit(dep);
      }
      visiting.delete(id);
      visited.add(id);
      ordered.push(id);
    };

    for (const id of bundleIds) {
      visit(id);
    }
    return ordered;
  }

  /** Stage 0: Blocking launch core assets (`i18n`, icons, brand, stickers, arena manifest, short SFX). */
  async loadStage0Core(options: LoadBundleOptions = {}): Promise<BundleLoadResult> {
    if (!this.localBundledMode) {
      await this.storage.init();
    }
    const forceManifestRefresh = options.forceManifestRefresh ?? true;
    await this.loadManifest(forceManifestRefresh, options.signal);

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
    if (!this.localBundledMode) {
      await this.storage.init();
    }
    const forceManifestRefresh = options.forceManifestRefresh ?? true;
    await this.loadManifest(forceManifestRefresh, options.signal);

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

  /** Stage 3: Silent low-priority background prefetch of BGM MP3 bundles. */
  async prefetchStage3Audio(options: PrefetchAudioOptions = {}): Promise<BundleLoadResult | null> {
    if (this.localBundledMode) {
      return null;
    }
    const run = async (): Promise<BundleLoadResult | null> => {
      try {
        await this.storage.init();
        if (!this.manifest) {
          await this.loadManifest(true, options.signal);
        }
        const audioBundles = Object.values(this.manifest!.bundles)
          .filter((bundle) => bundle.stage === 3)
          .map((bundle) => bundle.id);

        if (audioBundles.length === 0) return null;

        const allDeps: string[] = [];
        const seen = new Set<string>();
        for (const id of audioBundles) {
          for (const dep of this.resolveBundleDependencies(id)) {
            if (!seen.has(dep)) {
              seen.add(dep);
              allDeps.push(dep);
            }
          }
        }

        return await this.loadBundleIds(allDeps, {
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
        if (!this.localBundledMode) {
          await this.storage.init();
        }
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
      if (
        meta &&
        meta.sha256 === entry.sha256 &&
        (entry.sizeBytes === 0 || meta.sizeBytes > 0)
      ) {
        cachedFileCount += 1;
        cachedBytes += entry.sizeBytes;
      } else {
        toFetch.push({ entry, isUpdate: Boolean(meta && meta.sha256 !== entry.sha256) });
      }
    }

    const totalBytesToDownload = toFetch.reduce((sum, item) => sum + item.entry.sizeBytes, 0);
    const totalBundleBytes = cachedBytes + totalBytesToDownload;

    // Fast path: 100% cache hit, 0 network requests for asset blobs.
    if (toFetch.length === 0) {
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

    // Abort previous active load only when emitting foreground progress.
    const controller = new AbortController();
    const unlinkExternal = linkAbortSignals(opts.signal, controller);
    if (controller.signal.aborted) {
      unlinkExternal();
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

    const ownsActiveController = emitProgress;
    if (ownsActiveController) {
      this.cancelActiveLoad();
      this.activeLoadController = controller;
      this.speedSamples.length = 0;
      this.lastProgressEmitMs = 0;
    }

    let currentFile = toFetch[0].entry.path;
    const pushProgress = (force = false, error: string | null = null) => {
      if (!emitProgress && !customOnProgress) return;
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
        currentFile = entry.path;
        pushProgress(false);

        try {
          const bytes = await this.downloadWithStreaming(entry, controller.signal, (deltaBytes) => {
            downloadedBytes += deltaBytes;
            recordSpeed(deltaBytes);
            pushProgress(false);
          });

          if (this.verifyDownloadedHash) {
            const actualSha = await computeSha256Hex(bytes);
            if (actualSha && actualSha !== entry.sha256) {
              throw new Error(`SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`);
            }
          }

          const blob = new Blob([bytes], {
            type: entry.contentType || 'application/octet-stream',
          });
          const now = Date.now();
          const meta: CachedAssetMeta = {
            path: entry.path,
            sha256: entry.sha256,
            sizeBytes: bytes.byteLength,
            bundleId: entry.bundleId,
            contentType: entry.contentType || 'application/octet-stream',
            schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
            updatedAt: now,
            cachedAtMs: now,
          };
          await this.storage.put(meta, blob);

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
      if (ownsActiveController && this.activeLoadController === controller) {
        this.activeLoadController = null;
      }
    }

    if (fatalError && !opts.silent) {
      const message = fatalError instanceof Error ? fatalError.message : String(fatalError);
      this.logger?.error?.('AssetManager', `Bundle [${bundleIds.join(', ')}] failed: ${message}`);
      pushProgress(true, message);
      throw fatalError;
    }

    if (cancelled) {
      this.logger?.info?.('AssetManager', `Bundle [${bundleIds.join(', ')}] load cancelled`);
      if (emitProgress) {
        this.clearProgress();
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

  private async downloadWithStreaming(
    entry: AssetFileEntry,
    signal: AbortSignal,
    onChunkBytes: (deltaBytes: number) => void,
  ): Promise<ArrayBuffer> {
    const url = this.getAssetUrl(entry.path, entry.sha256);
    const response = await this.fetchImpl(url, {
      cache: 'no-store',
      signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} loading ${entry.path}`);
    }

    const body = response.body;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;

      try {
        while (true) {
          if (signal.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortError();
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            total += value.byteLength;
            onChunkBytes(value.byteLength);
          }
        }
      } finally {
        reader.releaseLock();
      }

      return combineChunks(chunks, total).buffer as ArrayBuffer;
    }

    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > 0) {
      onChunkBytes(buffer.byteLength);
    }
    return buffer;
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
    const entry = this.filesByPath.get(normalized);
    const cachedRecord = await this.storage.getRecord(normalized);
    if (cachedRecord && (!entry || cachedRecord.sha256 === entry.sha256)) {
      return { blob: cachedRecord.blob, sha256: cachedRecord.sha256 };
    }

    if (!entry) return null;

    const response = await this.fetchImpl(this.getAssetUrl(normalized, entry.sha256), {
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const bytes = await response.arrayBuffer();
    if (this.verifyDownloadedHash && entry.sha256) {
      const actualSha = await computeSha256Hex(bytes);
      if (actualSha && actualSha !== entry.sha256) {
        throw new Error(
          `SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualSha}`,
        );
      }
    }
    const blob = new Blob([bytes], { type: entry.contentType || 'application/octet-stream' });
    const now = Date.now();
    await this.storage.put(
      {
        path: entry.path,
        sha256: entry.sha256,
        sizeBytes: bytes.byteLength,
        bundleId: entry.bundleId,
        contentType: entry.contentType || 'application/octet-stream',
        schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
        updatedAt: now,
        cachedAtMs: now,
      },
      blob,
    );
    return { blob, sha256: entry.sha256 };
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
    this.revokeObjectUrl(normalized);
    const mime = contentType || entry.contentType || 'application/octet-stream';
    const blob = new Blob([bytes], { type: mime });
    const now = Date.now();
    await this.storage.put(
      {
        path: entry.path,
        sha256: entry.sha256,
        sizeBytes: bytes.byteLength,
        bundleId: entry.bundleId,
        contentType: mime,
        schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
        updatedAt: now,
        cachedAtMs: now,
      },
      blob,
    );
  }

  private async refetchAssetInternal(
    relPath: string,
  ): Promise<{ url: string; blob: Blob } | null> {
    const normalized = normalizeAssetPath(relPath);
    await this.evictCachedAsset(normalized);

    const entry = this.filesByPath.get(normalized);
    const originUrl = this.getAssetUrl(normalized, entry?.sha256);
    const response = await this.fetchImpl(originUrl, { cache: 'no-store' });
    if (!response.ok) {
      return null;
    }

    const bytes = await response.arrayBuffer();
    if (this.verifyDownloadedHash && entry?.sha256) {
      const actualSha = await computeSha256Hex(bytes);
      if (actualSha && actualSha !== entry.sha256) {
        throw new Error(
          `SHA-256 mismatch on refetch for ${normalized}: expected ${entry.sha256}, got ${actualSha}`,
        );
      }
    }

    const contentType =
      entry?.contentType || response.headers.get('content-type') || 'application/octet-stream';
    const blob = new Blob([bytes], { type: contentType });

    if (entry) {
      const now = Date.now();
      await this.storage.put(
        {
          path: entry.path,
          sha256: entry.sha256,
          sizeBytes: bytes.byteLength,
          bundleId: entry.bundleId,
          contentType,
          schemaVersion: ASSET_CACHE_SCHEMA_VERSION,
          updatedAt: now,
          cachedAtMs: now,
        },
        blob,
      );
    }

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
    const entry = this.filesByPath.get(normalized);
    const existingRecord = await this.storage.getRecord(normalized);
    const servedFromCache = Boolean(
      existingRecord && (!entry || existingRecord.sha256 === entry.sha256),
    );
    const initialBlob = servedFromCache ? existingRecord!.blob : await this.getBlob(normalized);
    if (!initialBlob) {
      throw new Error(`Asset "${normalized}" could not be loaded`);
    }
    try {
      return await decode(initialBlob);
    } catch (firstErr) {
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
    const existingMeta = await this.storage.getMeta(normalized);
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
    const expectedSha = this.filesByPath.get(normalized)?.sha256;
    const existing = this.objectUrls.get(normalized);
    if (existing) {
      const cachedMeta = await this.storage.getMeta(normalized);
      if (
        cachedMeta &&
        existing.sha256 === cachedMeta.sha256 &&
        (!expectedSha || cachedMeta.sha256 === expectedSha)
      ) {
        return existing.url;
      }
    }

    const resolved = await this.getRecordOrFetch(normalized);
    if (!resolved) return null;

    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return this.getAssetUrl(normalized);
    }

    if (existing) {
      URL.revokeObjectURL(existing.url);
    }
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

  async getCacheSummary(): Promise<AssetCacheSummary> {
    if (this.localBundledMode) {
      if (!this.manifest) {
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

    const metaByPath = await this.storage.getMetaMap();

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
          if (meta && meta.sha256 === file.sha256) {
            cachedFiles += 1;
            cachedBytes += meta.sizeBytes;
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

  async clearCache(bundleId?: string): Promise<number> {
    if (this.localBundledMode) {
      for (const path of Array.from(this.objectUrls.keys())) {
        this.revokeObjectUrl(path);
      }
      return 0;
    }
    if (!bundleId) {
      for (const path of Array.from(this.objectUrls.keys())) {
        this.revokeObjectUrl(path);
      }
      const removed = await this.storage.clearAll();
      this.logger?.info?.('AssetManager', `Cleared all cached assets (${removed} entries)`);
      return removed;
    }

    const allMeta = await this.storage.getAllMeta();
    const pathsToDelete = allMeta
      .filter((meta) => meta.bundleId === bundleId)
      .map((meta) => meta.path);

    for (const path of pathsToDelete) {
      this.revokeObjectUrl(path);
    }
    await this.storage.deletePaths(pathsToDelete);
    this.logger?.info?.('AssetManager', `Cleared bundle "${bundleId}" (${pathsToDelete.length} entries)`);
    return pathsToDelete.length;
  }

  dispose(): void {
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
