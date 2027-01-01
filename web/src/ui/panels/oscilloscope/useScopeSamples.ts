import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '@/store';
import { FALLBACK_INTERVAL_MS, matchChanged, previewSample, ScopeSampler } from './ScopeSampler';
import { sampleAtCursor, samplesInWindow } from './scopeSeries';

export function useScopeSamples(isOpen: boolean, timebaseSec: number) {
  const samples = useAppStore((s) => s.oscilloscopeSamples);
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
  const [paused, setPaused] = useState(false);
  const [cursorRatio, setCursorRatio] = useState<number | null>(null);
  const telemetry = useMemo(
    () => ({ matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource }),
    [matchSnapshot, selectedRobotId, perfStats, mcuBoards, controlSource],
  );
  const latestTelemetry = useRef(telemetry);
  latestTelemetry.current = telemetry;

  const enrichedSamples = useMemo(
    () => sampler.enrich(samples, { arenaId, resetSequence }, telemetry, Date.now()),
    [sampler, samples, arenaId, resetSequence, telemetry],
  );
  const [frozenSamples, setFrozenSamples] = useState(enrichedSamples);
  const previousMatch = useRef({ arenaId, resetSequence });

  const handleClearSamples = useCallback(() => {
    sampler.reset();
    setFrozenSamples([]);
    setCursorRatio(null);
    clearSamples();
  }, [sampler, clearSamples]);

  useEffect(() => {
    const nextMatch = { arenaId, resetSequence };
    const changed = matchChanged(previousMatch.current, nextMatch);
    previousMatch.current = nextMatch;
    if (!changed) return;
    setPaused(false);
    handleClearSamples();
  }, [arenaId, resetSequence, handleClearSamples]);

  useEffect(() => {
    if (!paused) setFrozenSamples(enrichedSamples);
  }, [paused, enrichedSamples]);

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
