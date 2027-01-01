import type { OscilloscopeSample } from '@/contracts';
import type { ResolvedScopeChannel } from './oscilloscopeTypes';
import { resolveSampleSignalValue } from './refereeSignalCatalog';

export function samplesInWindow(samples: readonly OscilloscopeSample[], timebaseSec: number) {
  if (samples.length === 0) return [];
  const minT = samples[samples.length - 1].timestampS - timebaseSec;
  return samples.filter((sample) => sample.timestampS >= minT);
}

/** Choose the earlier sample on a tie. The cursor spans the full timebase, including empty space. */
export function sampleAtCursor(
  samples: readonly OscilloscopeSample[],
  timebaseSec: number,
  cursorRatio: number | null,
): OscilloscopeSample | null {
  const latest = samples[samples.length - 1];
  if (!latest || cursorRatio === null) return latest ?? null;
  const targetT = latest.timestampS - timebaseSec + cursorRatio * timebaseSec;
  let best = samples[0];
  let bestDiff = Math.abs(best.timestampS - targetT);
  for (const sample of samples) {
    const diff = Math.abs(sample.timestampS - targetT);
    if (diff < bestDiff) {
      best = sample;
      bestDiff = diff;
    }
  }
  return best;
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
