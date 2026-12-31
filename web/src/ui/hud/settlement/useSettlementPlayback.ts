import { useEffect, useRef, useState } from 'react';
import { MatchStage, type MatchSnapshot } from '@/contracts';

/** Keep observing in-progress frames even while the settlement overlay is hidden. */
export function useLastLiveAmmo(snapshot: MatchSnapshot): ReadonlyMap<number, number> {
  const history = useRef<{ resetSequence: number; ammo: Map<number, number> } | null>(null);
  if (!history.current || history.current.resetSequence !== snapshot.resetSequence) {
    history.current = { resetSequence: snapshot.resetSequence, ammo: new Map() };
  }
  if (snapshot.arenaId === 'rmul2027_1v1' && snapshot.stage === MatchStage.InProgress) {
    for (const robot of snapshot.robots) {
      history.current.ammo.set(robot.robotId, robot.ammoRemaining);
    }
  }
  return history.current.ammo;
}

export function useSettlementPlayback(
  { stage, resetSequence }: Pick<MatchSnapshot, 'stage' | 'resetSequence'>,
  stageOverride: 1 | 2 | undefined,
  onClose?: () => void,
) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const isSettled = stage === MatchStage.Settlement;
  const visible = (isSettled || stageOverride !== undefined) && !dismissed;

  useEffect(() => {
    setDismissed(false);
    setSkipped(false);
    if (!isSettled || stageOverride !== undefined) {
      setElapsedSec(0);
      return;
    }
    const startMs = performance.now();
    let rafId: number;
    const tick = () => {
      const t = (performance.now() - startMs) / 1000;
      setElapsedSec(t);
      if (t < 2.75) rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [isSettled, resetSequence, stageOverride]);

  useEffect(() => {
    if (!visible) return;
    // Capture before the arena's Escape handler can open the return-to-menu dialog.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.code !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      setDismissed(true);
      onClose?.();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [visible, onClose]);

  const effectiveTime = stageOverride === 1 ? 1.05 : stageOverride === 2 || skipped ? 3 : elapsedSec;
  const panelFade = Math.max(0, Math.min(1, (effectiveTime - 2.32) / 0.32));
  return { visible, effectiveTime, panelFade, skipBurst: () => setSkipped(true) };
}
