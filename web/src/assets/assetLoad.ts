import type { AssetLoadProgress } from '@/contracts';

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

export function createAbortError(message = 'Asset load cancelled'): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: string }).name === 'AbortError';
}

export function linkAbortSignals(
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

export function createBundleResult(
  bundleIds: string[],
  totalFileCount: number,
  totalBytes: number,
): BundleLoadResult {
  return {
    bundleIds,
    totalFileCount,
    cachedFileCount: 0,
    updatedFileCount: 0,
    downloadedFileCount: 0,
    downloadedBytes: 0,
    cachedBytes: 0,
    totalBytes,
    cancelled: false,
    failedFiles: [],
  };
}
