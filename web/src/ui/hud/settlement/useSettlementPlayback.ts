import { useCallback, useEffect, useRef, useState } from 'react';
import { MatchStage, type MatchSnapshot } from '@/contracts';

const FADE_START_SEC = 2.32;
const FADE_DURATION_SEC = 0.32;

function computePanelFade(tSec: number): number {
  return Math.max(0, Math.min(1, (tSec - FADE_START_SEC) / FADE_DURATION_SEC));
}

export function useSettlementPlayback(
  { stage, resetSequence }: Pick<MatchSnapshot, 'stage' | 'resetSequence'>,
  stageOverride: 1 | 2 | undefined,
  onClose?: () => void,
) {
  const [dismissed, setDismissed] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [stage2Mounted, setStage2Mounted] = useState(false);
  const [burstDone, setBurstDone] = useState(false);

  const burstWrapRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const elapsedRef = useRef(0);
  const panelFadeRef = useRef(0);

  const isSettled = stage === MatchStage.Settlement;
  const visible = (isSettled || stageOverride !== undefined) && !dismissed;

  const dismiss = useCallback(() => {
    setDismissed(true);
    onClose?.();
  }, [onClose]);

  const skipBurst = useCallback(() => {
    elapsedRef.current = 3;
    panelFadeRef.current = 1;
    setSkipped(true);
    setStage2Mounted(true);
    setBurstDone(true);
  }, []);

  const readElapsedSec = useCallback(() => elapsedRef.current, []);

  useEffect(() => {
    setDismissed(false);
    setSkipped(false);
    if (!isSettled || stageOverride !== undefined) {
      elapsedRef.current = stageOverride === 1 ? 1.05 : stageOverride === 2 ? 3 : 0;
      panelFadeRef.current = stageOverride === 2 ? 1 : 0;
      setStage2Mounted(stageOverride === 2);
      setBurstDone(stageOverride === 2);
      return;
    }

    elapsedRef.current = 0;
    panelFadeRef.current = 0;
    setStage2Mounted(false);
    setBurstDone(false);

    const startMs = performance.now();
    let mounted2 = false;
    let finishedBurst = false;
    let rafId = 0;

    const tick = () => {
      const t = (performance.now() - startMs) / 1000;
      elapsedRef.current = t;
      const fade = computePanelFade(t);
      panelFadeRef.current = fade;

      // Mutate DOM opacity/transform directly during 2.32..2.64s crossfade -> 0 React re-renders per frame.
      if (burstWrapRef.current) {
        burstWrapRef.current.style.opacity = String(1 - fade);
      }
      if (panelRef.current) {
        panelRef.current.style.opacity = String(fade);
        panelRef.current.style.transform = `translateY(${((1 - fade) * 24).toFixed(1)}px)`;
      }

      if (!mounted2 && fade > 0) {
        mounted2 = true;
        setStage2Mounted(true);
      }
      if (!finishedBurst && fade >= 1) {
        finishedBurst = true;
        setBurstDone(true);
      }
      if (t < 2.75 && !finishedBurst) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [isSettled, resetSequence, stageOverride]);

  useEffect(() => {
    if (!visible) return;
    // Capture before the arena's Escape handler can open the return-to-menu dialog.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.code !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [visible, dismiss]);

  const showBurst = stageOverride === 1 || (stageOverride !== 2 && !skipped && !burstDone);
  const showPanel = stageOverride === 2 || (stageOverride !== 1 && (skipped || stage2Mounted));
  const initialPanelFade = stageOverride === 2 || skipped || burstDone ? 1 : panelFadeRef.current;
  const staticBurstTime = stageOverride === 1 ? 1.05 : undefined;
  const effectiveTime = stageOverride === 1 ? 1.05 : stageOverride === 2 || skipped ? 3 : elapsedRef.current;

  return {
    visible,
    showBurst,
    showPanel,
    initialPanelFade,
    panelFade: initialPanelFade,
    effectiveTime,
    staticBurstTime,
    readElapsedSec,
    burstWrapRef,
    panelRef,
    dismiss,
    skipBurst,
  };
}
