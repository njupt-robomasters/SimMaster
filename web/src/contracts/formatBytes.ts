const KIB = 1024;
const MIB = 1024 * 1024;

export interface FormatByteCountOptions {
  /** String returned for `<= 0` or non-finite values (default: `'0 B'`). */
  zeroText?: string;
  /** Adaptive MB precision (`>=100 -> 0`, `>=10 -> 1`, else `2`). */
  adaptiveMbDecimals?: boolean;
  /** Compact MB precision (`>=10 -> 1`, else `2`) and integer KB. */
  compact?: boolean;
  /** Decimal digits for KB (default: `1`, or `0` when `compact`). */
  kbDecimals?: number;
  /** Decimal digits for MB (default: `2`). */
  mbDecimals?: number;
  /** Round sub-1KB byte counts (default: `true`). */
  roundBytes?: boolean;
}

/** Shared human-readable binary byte formatter (B / KB / MB). */
export function formatByteCount(bytes: number, options: FormatByteCountOptions = {}): string {
  const zeroText = options.zeroText ?? '0 B';
  if (!Number.isFinite(bytes) || bytes <= 0) return zeroText;
  if (bytes < KIB) {
    return `${options.roundBytes === false ? bytes : Math.round(bytes)} B`;
  }
  if (bytes < MIB) {
    const kbDigits = options.kbDecimals ?? (options.compact ? 0 : 1);
    return `${(bytes / KIB).toFixed(kbDigits)} KB`;
  }
  const mb = bytes / MIB;
  if (options.adaptiveMbDecimals) {
    return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(mb >= 10 ? 1 : 2)} MB`;
  }
  if (options.compact) {
    return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`;
  }
  return `${mb.toFixed(options.mbDecimals ?? 2)} MB`;
}

export interface FormatByteRateOptions {
  zeroText?: string;
  kbDecimals?: number;
  mbDecimals?: number;
  /** When set, sub-1KB rates are formatted in KB/s with at least `minKb` (e.g. `1 KB/s`). */
  minKb?: number;
}

/** Shared human-readable binary throughput formatter (B/s / KB/s / MB/s). */
export function formatByteRate(bytesPerSec: number, options: FormatByteRateOptions = {}): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return options.zeroText ?? '0 B/s';
  }
  if (bytesPerSec >= MIB) {
    return `${(bytesPerSec / MIB).toFixed(options.mbDecimals ?? 1)} MB/s`;
  }
  if (options.minKb !== undefined) {
    return `${Math.max(options.minKb, Math.round(bytesPerSec / KIB))} KB/s`;
  }
  if (bytesPerSec >= KIB) {
    return `${(bytesPerSec / KIB).toFixed(options.kbDecimals ?? 0)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}
