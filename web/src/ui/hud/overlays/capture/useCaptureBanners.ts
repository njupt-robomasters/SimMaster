import { useEffect, useRef, useState } from 'react';
import type { MatchSnapshot } from '@/contracts';
import { useI18n, type LanguagePreference } from '@/i18n';
import { buildSnapshotKey, evaluateFortressBanner, evaluateTerritoryBanner } from './captureProgress';
import { evaluateControlZoneCards } from './controlZones';

function sampleCaptureBanners(
  snapshot: MatchSnapshot,
  focusRobotId: number | null,
  showControlZones: boolean,
  elapsed: number,
  language: LanguagePreference,
) {
  const territory = evaluateTerritoryBanner(snapshot, focusRobotId, elapsed, language);
  const fortress = evaluateFortressBanner(snapshot, focusRobotId, elapsed, language);
  const zoneCards = showControlZones ? evaluateControlZoneCards(snapshot, elapsed, language) : [];
  const animate = Boolean(territory?.animate || fortress?.animate || zoneCards.some((card) => card.animate));
  return { territory, fortress, zoneCards, animate };
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : 0;
}

const BANNER_ANIMATION_STEP_MS = 45;

export function useCaptureBanners(
  snapshot: MatchSnapshot,
  focusRobotId: number | null,
  showControlZones: boolean,
  elapsedSecondsOverride?: number,
) {
  const { language } = useI18n();
  const snapshotKey = buildSnapshotKey(snapshot, focusRobotId);
  const snapshotRef = useRef<MatchSnapshot>(snapshot);
  const anchorMsRef = useRef(nowMs());
  const lastCommittedKeyRef = useRef<string>(snapshotKey);
  const focusRobotIdRef = useRef(focusRobotId);
  const showControlZonesRef = useRef(showControlZones);
  const languageRef = useRef(language);
  const [liveState, setLiveState] = useState<{ key: string; elapsedSec: number }>({
    key: snapshotKey,
    elapsedSec: 0,
  });

  // Synchronize refs strictly inside useEffect (zero render-phase ref mutation).
  useEffect(() => {
    snapshotRef.current = snapshot;
    focusRobotIdRef.current = focusRobotId;
    showControlZonesRef.current = showControlZones;
    languageRef.current = language;
    if (lastCommittedKeyRef.current !== snapshotKey) {
      lastCommittedKeyRef.current = snapshotKey;
      anchorMsRef.current = nowMs();
      setLiveState((prev) =>
        prev.key === snapshotKey && prev.elapsedSec === 0
          ? prev
          : { key: snapshotKey, elapsedSec: 0 },
      );
    }
  }, [snapshot, snapshotKey, focusRobotId, showControlZones, language]);

  const effectiveElapsed =
    elapsedSecondsOverride !== undefined
      ? elapsedSecondsOverride
      : liveState.key === snapshotKey
        ? liveState.elapsedSec
        : 0;
  const banners = sampleCaptureBanners(snapshot, focusRobotId, showControlZones, effectiveElapsed, language);
  const needsAnimation = elapsedSecondsOverride === undefined && banners.animate;

  // Single persistent rAF throttled to 10 Hz while animating (never torn down on 25 Hz snapshot ticks).
  useEffect(() => {
    if (!needsAnimation) return;
    if (typeof requestAnimationFrame !== 'function') return;

    let rafId = 0;
    let lastEmitMs = nowMs();
    const tick = () => {
      const now = nowMs();
      const dt = Math.max(0, (now - anchorMsRef.current) / 1000);
      if (now - lastEmitMs >= BANNER_ANIMATION_STEP_MS) {
        lastEmitMs = now;
        const activeKey = lastCommittedKeyRef.current;
        setLiveState({ key: activeKey, elapsedSec: dt });
      }
      if (
        sampleCaptureBanners(
          snapshotRef.current,
          focusRobotIdRef.current,
          showControlZonesRef.current,
          dt,
          languageRef.current,
        ).animate
      ) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [needsAnimation]);

  return banners;
}
