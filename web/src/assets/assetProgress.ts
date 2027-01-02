import type { AssetLoadProgress } from '@/contracts';
import type { BundleLoadResult, LoadBundleOptions } from './assetLoad';

export type ProgressListener = (progress: AssetLoadProgress | null) => void;

export class AssetProgressChannel {
  private readonly listeners = new Set<ProgressListener>();
  private current: AssetLoadProgress | null = null;

  get value(): AssetLoadProgress | null {
    return this.current;
  }

  subscribe(listener: ProgressListener): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => { this.listeners.delete(listener); };
  }

  publish(progress: AssetLoadProgress | null): void {
    this.current = progress;
    for (const listener of this.listeners) listener(progress);
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export interface BundleRequest extends Omit<LoadBundleOptions, 'forceManifestRefresh'> {
  blocking: boolean;
  phaseLabel: string;
  primaryBundleId: string;
  canCancel: boolean;
  background?: boolean;
  onProgress?: (progress: AssetLoadProgress) => void;
}

const PROGRESS_THROTTLE_MS = 45;

/** Per-load samples keep background downloads out of the foreground transfer rate. */
export class BundleProgress {
  private readonly samples: Array<{ time: number; bytes: number }> = [];
  private readonly maxPercent: number;
  private lastEmitMs = 0;

  constructor(
    private readonly request: BundleRequest,
    private readonly result: BundleLoadResult,
    private readonly speedWindowMs: number,
    private readonly notify?: (progress: AssetLoadProgress) => void,
  ) {
    this.maxPercent = Math.max(1, Math.min(100, request.maxPercent ?? 100));
  }

  record(bytes: number): void {
    this.result.downloadedBytes += bytes;
    if (!this.notify) return;
    const now = performance.now();
    this.samples.push({ time: now, bytes });
    this.trim(now);
  }

  private trim(now: number): void {
    const cutoff = now - this.speedWindowMs;
    while (this.samples.length && this.samples[0].time < cutoff) this.samples.shift();
  }

  private speed(now: number): number {
    this.trim(now);
    if (!this.samples.length) return 0;
    const bytes = this.samples.reduce((sum, sample) => sum + sample.bytes, 0);
    return bytes * 1000 / Math.max(100, now - this.samples[0].time);
  }

  update(currentFile: string, force: boolean, error: string | null = null, isComplete = false): void {
    if (!this.notify) return;
    const now = performance.now();
    if (!force && now - this.lastEmitMs < PROGRESS_THROTTLE_MS) return;
    this.lastEmitMs = now;
    const { downloadedBytes, cachedFileCount, downloadedFileCount, totalFileCount, updatedFileCount } = this.result;
    // A queued file may have finished elsewhere. Exclude all current cache hits from transfer bytes.
    const totalBytes = Math.max(this.result.totalBytes - this.result.cachedBytes, downloadedBytes);
    const ratio = totalBytes > 0 ? downloadedBytes / totalBytes
      : totalFileCount > 0 ? (cachedFileCount + downloadedFileCount) / totalFileCount : 1;
    const complete = isComplete || currentFile === '';
    const percent = complete ? this.maxPercent
      : Math.min(this.maxPercent, Math.round(ratio * 100 * (this.maxPercent / 100) * 10) / 10);
    this.notify({
      phaseLabel: this.request.phaseLabel,
      bundleId: this.request.primaryBundleId,
      currentFile,
      downloadedBytes,
      totalBytes,
      percent,
      speedBytesPerSec: complete ? 0 : this.speed(now),
      cachedFileCount,
      downloadedFileCount,
      totalFileCount,
      updatedFileCount,
      isBlocking: this.request.blocking,
      canCancel: !complete && this.request.canCancel,
      error,
    });
  }
}
