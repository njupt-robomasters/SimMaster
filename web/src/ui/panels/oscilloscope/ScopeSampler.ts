import type { ArenaId, OscilloscopeSample } from '@/contracts';
import { deriveLiveRefereeValues, type LiveTelemetry } from './liveRefereeValues';
import { RefereePacketLatch } from './refereePacketLatch';
import { quantizeRefereeValues } from './refereeSignalCatalog';

interface MatchKey {
  arenaId: ArenaId;
  resetSequence: number | null;
}

export function matchChanged(previous: MatchKey, next: MatchKey): boolean {
  return previous.arenaId !== next.arenaId ||
    (previous.resetSequence !== null && next.resetSequence !== null && previous.resetSequence !== next.resetSequence);
}

export const FALLBACK_INTERVAL_MS = 50;
const EXTERNAL_SAMPLE_TIMEOUT_MS = 140;

/** The recorder owns signal history and the fallback clock. Its caller supplies both time and inputs. */
export class ScopeSampler {
  private readonly latch = new RefereePacketLatch();
  private cache = new WeakMap<OscilloscopeSample, OscilloscopeSample>();
  private scope: (MatchKey & { selectedRobotId: number }) | null = null;
  private lastExternalAt = 0;
  private lastFallback: OscilloscopeSample | null = null;
  private fallbackClock = 0;

  private resetPackets(): void {
    this.latch.reset();
    this.cache = new WeakMap();
  }

  reset(): void {
    this.fallbackClock = 0;
    this.lastExternalAt = 0;
    this.lastFallback = null;
    this.resetPackets();
  }

  /** Only newly appended samples advance the packet latch. Continuous motor and power signals pass through. */
  enrich(
    samples: readonly OscilloscopeSample[],
    match: MatchKey,
    telemetry: LiveTelemetry,
    nowMs: number,
  ): OscilloscopeSample[] {
    const { selectedRobotId } = telemetry;
    if (!this.scope || matchChanged(this.scope, match) ||
        this.scope.selectedRobotId !== selectedRobotId || samples.length === 0) {
      this.resetPackets();
    }
    this.scope = { ...match, selectedRobotId };
    if (samples.length === 0) return [];

    // The store can clear and repopulate the buffer in one React batch.
    if (!this.cache.has(samples[0])) this.latch.reset();
    if (samples[samples.length - 1] !== this.lastFallback) this.lastExternalAt = nowMs;
    return samples.map((raw) => {
      const cached = this.cache.get(raw);
      if (cached) return cached;
      if (raw.refereeCaptured) {
        this.cache.set(raw, raw);
        return raw;
      }
      const values = telemetry.matchSnapshot
        ? {
            ...deriveLiveRefereeValues({ ...telemetry, timeSec: raw.timestampS, rawSample: raw.values }),
            ...raw.values,
          }
        : raw.values;
      const latched = this.latch.processSample(raw.timestampS, values);
      this.cache.set(raw, latched);
      return latched;
    });
  }

  /** Keep the spectator chart moving when the viewport stops publishing samples. */
  fallback(
    telemetry: LiveTelemetry,
    latest: OscilloscopeSample | undefined,
    nowMs: number,
  ): OscilloscopeSample | null {
    if (telemetry.controlSource === 'mcu' || !telemetry.matchSnapshot || nowMs - this.lastExternalAt < EXTERNAL_SAMPLE_TIMEOUT_MS) return null;
    const lastT = latest?.timestampS ?? 0;
    const snapT = telemetry.matchSnapshot.elapsedSeconds;
    const nextT = snapT > lastT + 1e-4
      ? snapT
      : Math.max(lastT, this.fallbackClock) + FALLBACK_INTERVAL_MS / 1000;
    this.fallbackClock = nextT;
    this.lastFallback = {
      timestampS: nextT,
      values: deriveLiveRefereeValues({
        ...telemetry, timeSec: nextT,
        rawSample: { ...latest?.values, 'referee.shots': 0, SyncTimeStamp: Date.now() * 1000 },
      }),
    };
    return this.lastFallback;
  }
}

/** Preview the current packet fields before the first recorded sample arrives. */
export function previewSample(telemetry: LiveTelemetry): OscilloscopeSample | null {
  if (telemetry.controlSource === 'mcu' || !telemetry.matchSnapshot) return null;
  const timestampS = telemetry.matchSnapshot.elapsedSeconds;
  const values = deriveLiveRefereeValues({ ...telemetry, timeSec: timestampS });
  return { timestampS, values: quantizeRefereeValues(values) };
}
