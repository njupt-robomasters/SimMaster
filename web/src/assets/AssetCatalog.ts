import { registerArenaFramesFromManifest, type AssetFileEntry, type AssetManifest } from '@/contracts';
import type { AssetStorage } from './assetDb';
import { createAbortError, isAbortError, type AssetLoggerSink, type AssetManagerOptions } from './assetLoad';
import { normalizeAssetPath } from './format';
import { indexManifest } from './manifestIndex';

const DEFAULT_ASSET_BASE_URL = './assets';
const DEFAULT_MANIFEST_FILENAME = 'manifest.json';

/** Publishes a validated directory as one version. Reads wait for its cache migration. */
export class AssetCatalog {
  readonly manifestUrl: string;
  readonly assetBaseUrl: string;
  readonly fetchImpl: typeof fetch;
  localBundledMode: boolean;
  logger?: AssetLoggerSink;

  private cacheLifetime = new AbortController();
  private manifestRequest = 0;
  private current: AssetManifest | null = null;
  private index: ReturnType<typeof indexManifest> = { filesByPath: new Map(), filesByBundle: new Map() };
  private ready: Promise<void> = Promise.resolve();
  private failed = false;

  constructor(readonly storage: AssetStorage, options: AssetManagerOptions) {
    this.assetBaseUrl = (options.assetBaseUrl ?? DEFAULT_ASSET_BASE_URL).replace(/\/+$/, '');
    this.manifestUrl = options.manifestUrl ?? `${this.assetBaseUrl}/${DEFAULT_MANIFEST_FILENAME}`;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.localBundledMode = options.localBundledMode ?? false;
    this.logger = options.logger;
  }

  get manifest(): AssetManifest | null {
    return this.current;
  }

  get filesByPath(): ReadonlyMap<string, AssetFileEntry> {
    return this.index.filesByPath;
  }

  get filesByBundle(): ReadonlyMap<string, readonly AssetFileEntry[]> {
    return this.index.filesByBundle;
  }

  get manifestReady(): Promise<void> {
    return this.ready;
  }

  get migrationFailed(): boolean {
    return this.failed;
  }

  get lifetime(): AbortSignal {
    return this.cacheLifetime.signal;
  }

  resetLifetime(): void {
    this.cacheLifetime.abort();
    this.cacheLifetime = new AbortController();
  }

  dispose(): void {
    this.cacheLifetime.abort();
  }

  getLocalBundledUrl(normalized: string): string {
    return `${this.assetBaseUrl}/${normalized}`;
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

  async load(
    forceRefresh: boolean,
    signal: AbortSignal | undefined,
    invalidateUrls: (next: ReadonlyMap<string, AssetFileEntry>) => void,
  ): Promise<AssetManifest> {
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
    const next = indexManifest(parsed);
    registerArenaFramesFromManifest(parsed.arenas);
    invalidateUrls(next.filesByPath);
    this.current = parsed;
    this.index = next;
    if (!this.localBundledMode) {
      this.failed = false;
      this.ready = this.storage.reconcileManifest(next.filesByPath, lifetime).catch(error => {
        if (this.manifest === parsed) this.failed = true;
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
}
