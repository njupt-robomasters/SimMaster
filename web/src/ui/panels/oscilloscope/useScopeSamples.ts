import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import type { OscilloscopeSample } from '@/contracts';
import { useAppStore } from '@/store';
import { FALLBACK_INTERVAL_MS, matchChanged, previewSample, ScopeSampler } from '@/sim/diagnostics/ScopeSampler';
import { sampleAtCursor, samplesInWindow } from '@/sim/diagnostics/scopeSeries';

const EMPTY_SAMPLES: readonly OscilloscopeSample[] = [];

export function useScopeSamples(isOpen: boolean, timebaseSec: number) {
  const sampleRevision = useAppStore((s) => s.oscilloscopeRevision);
  const mcuBoards = useAppStore((s) => s.mcuBoards);
  const arenaId = useAppStore((s) => s.arenaId);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const resetSequence = matchSnapshot?.resetSequence ?? null;
  const perfStats = useAppStore((s) => s.perfStats);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const controlSource = useAppStore((s) => s.controlSource);
  const pushSample = useAppStore((s) => s.pushOscilloscopeSample);
  const clearSamples = useAppStore((s) => s.clearOscilloscopeSamples);

  const [sampler] = useState(() => new ScopeSampler());
  const [paused, setPausedState] = useState(false);
  const [frozenSamples, setFrozenSamples] = useState<readonly OscilloscopeSample[]>(EMPTY_SAMPLES);
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const telemetry = useMemo(
    () => ({ matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource }),
    [matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource],
  );
  const latestTelemetry = useRef(telemetry);
  latestTelemetry.current = telemetry;

  const enrichedSamples = useMemo(() => {
    if (!isOpen) return EMPTY_SAMPLES;
    const rawSamples = useAppStore.getState().oscilloscopeSamples;
    return sampler.enrich(rawSamples, { arenaId, resetSequence }, telemetry, Date.now());
  }, [isOpen, sampler, sampleRevision, arenaId, resetSequence, telemetry]);

  const enrichedRef = useRef(enrichedSamples);
  enrichedRef.current = enrichedSamples;
  const previousMatch = useRef({ arenaId, resetSequence });

  // Capture frozen snapshot strictly when user pauses (eliminates per-sample double-render effect).
  const setPaused = useCallback((action: SetStateAction<boolean>) => {
    setPausedState((prev) => {
      const next = typeof action === 'function' ? action(prev) : action;
      if (next && !prev) {
        setFrozenSamples(enrichedRef.current.slice());
      }
      return next;
    });
  }, []);

  const handleClearSamples = useCallback(() => {
    sampler.reset();
    setFrozenSamples(EMPTY_SAMPLES);
    setCursorRatio(null);
    clearSamples();
  }, [sampler, clearSamples]);

  useEffect(() => {
    const nextMatch = { arenaId, resetSequence };
    const changed = matchChanged(previousMatch.current, nextMatch);
    previousMatch.current = nextMatch;
    if (!changed) return;
    setPausedState(false);
    handleClearSamples();
  }, [arenaId, resetSequence, handleClearSamples]);

  useEffect(() => {
    if (!isOpen || paused || controlSource === 'mcu') return;
    const timer = window.setInterval(() => {
      const samples = useAppStore.getState().oscilloscopeSamples;
      const sample = sampler.fallback(latestTelemetry.current, samples[samples.length - 1], Date.now());
      if (sample) pushSample(sample);
    }, FALLBACK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isOpen, paused, pushSample, controlSource, sampler]);

  const displaySamples = paused ? frozenSamples : enrichedSamples;
  const visibleSamples = useMemo(
    () => samplesInWindow(displaySamples, timebaseSec),
    [displaySamples, timebaseSec],
  );
  const livePreviewSample = useMemo(
    () => displaySamples[displaySamples.length - 1] ?? previewSample(telemetry),
    [displaySamples, telemetry],
  );
  const cursorSample = useMemo(
    () => sampleAtCursor(visibleSamples, timebaseSec, cursorRatio),
    [visibleSamples, timebaseSec, cursorRatio],
  );
  const latestTime =
    visibleSamples[visibleSamples.length - 1]?.timestampS ?? matchSnapshot?.elapsedSeconds ?? 0;

  return {
    paused, setPaused, cursorRatio, setCursorRatio, handleClearSamples,
    visibleSamples, cursorSample, livePreviewSample, latestTime,
  };
}
