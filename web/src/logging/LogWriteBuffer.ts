import type { LogRecord } from '@/contracts';
import { estimateLogRecordBytes, type LogStore } from './logDb';
import type { LogPolicy } from './LogPolicy';

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH_SIZE = 50;
const PRUNE_BYTES_THRESHOLD = 256 * 1024;

export interface LogBufferOptions {
  flushIntervalMs?: number;
  maxBatchSize?: number;
}

/** A flush owns one batch. Later writes can queue while the previous batch drains. */
export class LogWriteBuffer {
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private pending: LogRecord[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private bytesSincePrune = 0;

  constructor(
    private readonly store: Pick<LogStore, 'appendBatch' | 'prune' | 'clear'>,
    private readonly policy: Readonly<Pick<LogPolicy, 'maxBytes' | 'retentionDays'>>,
    private readonly now: () => number,
    options: LogBufferOptions,
  ) {
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
  }

  get full(): boolean {
    return this.pending.length >= this.maxBatchSize;
  }

  enqueue(record: LogRecord): void {
    this.pending.push(record);
    this.bytesSincePrune += estimateLogRecordBytes(record);
  }

  scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushIntervalMs);
  }

  cancelScheduledFlush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  flush(): Promise<void> {
    this.cancelScheduledFlush();

    if (this.pending.length === 0) {
      return this.flushChain;
    }

    const batch = this.pending.splice(0, this.pending.length);
    const pruneThreshold =
      this.policy.maxBytes > 0
        ? Math.min(PRUNE_BYTES_THRESHOLD, Math.max(4096, Math.floor(this.policy.maxBytes * 0.25)))
        : PRUNE_BYTES_THRESHOLD;
    const shouldPrune = this.bytesSincePrune >= pruneThreshold;
    if (shouldPrune) {
      this.bytesSincePrune = 0;
    }

    this.flushChain = this.flushChain
      .then(async () => {
        await this.store.appendBatch(batch);
        if (shouldPrune) {
          await this.store.prune(this.policy.maxBytes, this.policy.retentionDays, this.now());
        }
      })
      .catch(() => {
        // Logger must never throw unhandled rejections into app flow.
      });

    return this.flushChain;
  }

  async clear(): Promise<void> {
    this.cancelScheduledFlush();
    this.pending = [];
    this.bytesSincePrune = 0;
    await this.flushChain;
    await this.store.clear();
  }
}
