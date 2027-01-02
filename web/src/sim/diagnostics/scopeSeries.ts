import type { OscilloscopeSample } from '@/contracts';
import type { ResolvedScopeChannel } from './oscilloscopeTypes';
import { resolveSampleSignalValue } from './refereeSignalCatalog';

/** Binary search for the first index with `timestampS >= targetT`. */
function lowerBoundTime(samples: readonly OscilloscopeSample[], targetT: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].timestampS < targetT) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function samplesInWindow(
  samples: readonly OscilloscopeSample[],
  timebaseSec: number,
): readonly OscilloscopeSample[] {
  if (samples.length === 0) return [];
  const minT = samples[samples.length - 1].timestampS - timebaseSec;
  const startIdx = lowerBoundTime(samples, minT);
  if (startIdx <= 0) return samples;
  return samples.slice(startIdx);
}

/** Choose the earlier sample on a tie. The cursor spans the full timebase, including empty space. */
export function sampleAtCursor(
  samples: readonly OscilloscopeSample[],
  timebaseSec: number,
  cursorRatio: number | null,
): OscilloscopeSample | null {
  const len = samples.length;
  if (len === 0) return null;
  const latest = samples[len - 1];
  if (cursorRatio === null) return latest;
  const targetT = latest.timestampS - timebaseSec + cursorRatio * timebaseSec;
  const idx = lowerBoundTime(samples, targetT);
  if (idx <= 0) return samples[0];
  if (idx >= len) return latest;
  const prev = samples[idx - 1];
  const curr = samples[idx];
  const diffPrev = Math.abs(prev.timestampS - targetT);
  const diffCurr = Math.abs(curr.timestampS - targetT);
  return diffPrev <= diffCurr ? prev : curr;
}

export function formatScopeCsv(
  samples: readonly OscilloscopeSample[],
  channels: readonly ResolvedScopeChannel[],
): string {
  const lines = [
    ['timestamp_s', ...channels.map((channel) => channel.signal.fieldName)].join(','),
    ...samples.map((sample) => [
      sample.timestampS.toFixed(4),
      ...channels.map((channel) => resolveSampleSignalValue(sample, channel.signal)?.toString() ?? ''),
    ].join(',')),
  ];
  return lines.join('\n');
}
