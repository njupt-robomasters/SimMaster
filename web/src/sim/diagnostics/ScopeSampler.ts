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

/**
 * Incremental recorder owning signal history and the fallback clock.
 * Enriches ONLY newly appended tail samples in O(k) instead of mapping the full 6,001-sample
 * ring on every telemetry tick, and returns a stable reference when no new sample arrived.
 */
export class ScopeSampler {
  private readonly latch = new RefereePacketLatch();
  private cache = new WeakMap<OscilloscopeSample, OscilloscopeSample>();
  private enriched: OscilloscopeSample[] = [];
  private published: readonly OscilloscopeSample[] = [];
  private lastFirstRaw: OscilloscopeSample | null = null;
  private lastTailRaw: OscilloscopeSample | null = null;
  private lastCount = 0;
  private scope: (MatchKey & { selectedRobotId: number }) | null = null;
  private lastExternalAt = 0;
  private lastFallback: OscilloscopeSample | null = null;
  private fallbackClock = 0;

  private resetPackets(): void {
    this.latch.reset();
    this.cache = new WeakMap();
    this.enriched = [];
    this.published = [];
    this.lastFirstRaw = null;
    this.lastTailRaw = null;
    this.lastCount = 0;
  }

  reset(): void {
    this.fallbackClock = 0;
    this.lastExternalAt = 0;
    this.lastFallback = null;
    this.resetPackets();
  }

  private enrichOne(raw: OscilloscopeSample, telemetry: LiveTelemetry): OscilloscopeSample {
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
  }

  /** Only newly appended samples advance the packet latch. Continuous motor and power signals pass through. */
  enrich(
    samples: readonly OscilloscopeSample[],
    match: MatchKey,
    telemetry: LiveTelemetry,
    nowMs: number,
  ): readonly OscilloscopeSample[] {
    const { selectedRobotId } = telemetry;
    if (!this.scope || matchChanged(this.scope, match) ||
        this.scope.selectedRobotId !== selectedRobotId || samples.length === 0) {
      this.resetPackets();
    }
    this.scope = { ...match, selectedRobotId };
    const len = samples.length;
    if (len === 0) return this.published;

    const firstRaw = samples[0];
    const tailRaw = samples[len - 1];

    // Fast O(1) hit: exact same buffer contents as last call (unrelated telemetry tick).
    if (
      len === this.lastCount &&
      firstRaw === this.lastFirstRaw &&
      tailRaw === this.lastTailRaw &&
      this.enriched.length === len
    ) {
      return this.published;
    }

    if (tailRaw !== this.lastFallback) this.lastExternalAt = nowMs;

    // Detect incremental append (with optional front splice from ring cap).
    if (this.lastTailRaw !== null && this.cache.has(firstRaw)) {
      let prevTailIdx = -1;
      for (let i = len - 1; i >= 0; i -= 1) {
        if (samples[i] === this.lastTailRaw) {
          prevTailIdx = i;
          break;
        }
      }
      if (prevTailIdx >= 0) {
        const retainedCount = prevTailIdx + 1;
        const trimmedFront = this.enriched.length - retainedCount;
        if (trimmedFront > 0) {
          this.enriched.splice(0, trimmedFront);
        }
        if (this.enriched.length === retainedCount) {
          for (let i = prevTailIdx + 1; i < len; i += 1) {
            this.enriched.push(this.enrichOne(samples[i], telemetry));
          }
          this.lastFirstRaw = firstRaw;
          this.lastTailRaw = tailRaw;
          this.lastCount = len;
          this.published = this.enriched.slice();
          return this.published;
        }
      }
    }

    // Full rebuild path (buffer reset or replaced in one batch).
    if (!this.cache.has(firstRaw)) this.latch.reset();
    const next: OscilloscopeSample[] = new Array(len);
    for (let i = 0; i < len; i += 1) {
      next[i] = this.enrichOne(samples[i], telemetry);
    }
    this.enriched = next;
    this.lastFirstRaw = firstRaw;
    this.lastTailRaw = tailRaw;
    this.lastCount = len;
    this.published = this.enriched.slice();
    return this.published;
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
