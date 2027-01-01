import { useEffect, useRef, useState } from 'react';
import type { MatchSnapshot } from '@/contracts';
import { buildSnapshotKey, evaluateFortressBanner, evaluateTerritoryBanner } from './captureProgress';
import { evaluateControlZoneCards } from './controlZones';

function sampleCaptureBanners(
  snapshot: MatchSnapshot,
  focusRobotId: number | null,
  showControlZones: boolean,
  elapsed: number,
) {
  const territory = evaluateTerritoryBanner(snapshot, focusRobotId, elapsed);
  const fortress = evaluateFortressBanner(snapshot, focusRobotId, elapsed);
  const zoneCards = showControlZones ? evaluateControlZoneCards(snapshot, elapsed) : [];
  const animate = Boolean(territory?.animate || fortress?.animate || zoneCards.some((card) => card.animate));
  return { territory, fortress, zoneCards, animate };
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : 0;
}

export function useCaptureBanners(
  snapshot: MatchSnapshot,
  focusRobotId: number | null,
  showControlZones: boolean,
  elapsedSecondsOverride?: number,
) {
  const snapshotKey = buildSnapshotKey(snapshot, focusRobotId);
  const snapshotRef = useRef<MatchSnapshot>(snapshot);
  snapshotRef.current = snapshot;
  const anchorMsRef = useRef(nowMs());
  const lastKeyRef = useRef<string>(snapshotKey);
  const [liveElapsedSec, setLiveElapsedSec] = useState(0);

  const keyChanged = lastKeyRef.current !== snapshotKey;
  if (keyChanged) {
    lastKeyRef.current = snapshotKey;
    anchorMsRef.current = nowMs();
  }

  const effectiveElapsed =
    elapsedSecondsOverride !== undefined
      ? elapsedSecondsOverride
      : keyChanged
        ? 0
        : liveElapsedSec;
  const banners = sampleCaptureBanners(snapshot, focusRobotId, showControlZones, effectiveElapsed);
  const needsAnimation = elapsedSecondsOverride === undefined && banners.animate;

  useEffect(() => {
    setLiveElapsedSec(0);
    if (!needsAnimation) return;
    if (typeof requestAnimationFrame !== 'function') return;

    let rafId = 0;
    const tick = () => {
      const dt = Math.max(0, (nowMs() - anchorMsRef.current) / 1000);
      setLiveElapsedSec(dt);
      if (sampleCaptureBanners(snapshotRef.current, focusRobotId, showControlZones, dt).animate) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [snapshotKey, needsAnimation, elapsedSecondsOverride, focusRobotId, showControlZones]);

  return banners;
}
