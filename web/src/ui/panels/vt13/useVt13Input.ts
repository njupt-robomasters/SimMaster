import type React from 'react';
import { useCallback, useEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import type { Vt13ControlState } from '@/store/types';
import { axisAt, centerAxis, SVG_HEIGHT, SVG_WIDTH, wheelValue, type Axis } from './remoteGeometry';

export type ButtonKey = 'trigger' | 'fn1' | 'fn2' | 'pause';
type DragTarget = Axis | 'mode';
export type Vt13Latches = Record<Axis | ButtonKey, boolean>;
type Latches = Vt13Latches;

export const UNLATCHED_VT13_LATCHES: Latches = {
  left: false,
  right: false,
  wheel: false,
  trigger: false,
  fn1: false,
  fn2: false,
  pause: false,
};
const UNLATCHED = UNLATCHED_VT13_LATCHES;

/** Keep pointer-event state synchronous even when React batches down/up into one render. */
export function useVt13Input(sharedLocksRef?: React.MutableRefObject<Vt13Latches>) {
  const vt13State = useAppStore((s) => s.vt13State);
  const patchVt13State = useAppStore((s) => s.patchVt13State);
  const setVt13State = useAppStore((s) => s.setVt13State);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const drag = useRef<DragTarget | null>(null);
  const momentary = useRef(new Set<ButtonKey>());
  const [latched, setLatched] = useState<Latches>(() =>
    sharedLocksRef ? { ...sharedLocksRef.current } : UNLATCHED,
  );
  const localLocks = useRef(latched);
  const locks = sharedLocksRef ?? localLocks;

  // Reconcile local button latches whenever external resets (countdown, penalty, seat reset)
  // clear vt13State buttons so left-clicking btn_Pause/Fn1/Fn2/Trigger never deadlocks.
  useEffect(() => {
    const cur = locks.current;
    let changed = false;
    const next: Latches = { ...cur };
    for (const key of ['trigger', 'fn1', 'fn2', 'pause'] as const) {
      if (cur[key] && !vt13State[key]) {
        next[key] = false;
        changed = true;
      }
    }
    if (changed) {
      locks.current = next;
      setLatched(next);
    }
  }, [vt13State.trigger, vt13State.fn1, vt13State.fn2, vt13State.pause]);

  const setLatch = (key: keyof Latches, value: boolean) => {
    locks.current = { ...locks.current, [key]: value };
    setLatched(locks.current);
  };

  const clearAllLocalLocks = useCallback(() => {
    drag.current = null;
    momentary.current.clear();
    locks.current = UNLATCHED;
    setLatched(UNLATCHED);
  }, []);

  const release = useCallback((includeDrag: boolean) => {
    const patch: Partial<Vt13ControlState> = {};
    if (includeDrag) {
      const target = drag.current;
      drag.current = null;
      if (target && target !== 'mode' && !locks.current[target]) {
        Object.assign(patch, centerAxis(target));
      }
    }
    for (const key of momentary.current) {
      if (!locks.current[key]) patch[key] = false;
    }
    momentary.current.clear();
    if (Object.keys(patch).length) patchVt13State(patch);
  }, [patchVt13State]);

  const releaseMomentaryButtons = useCallback(() => release(false), [release]);
  const releaseAllMomentaryInputs = useCallback(() => release(true), [release]);

  function applyDragPoint(target: DragTarget, e: PointerEvent<SVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    const x = ((e.clientX - rect.left) / rect.width) * SVG_WIDTH;
    const y = ((e.clientY - rect.top) / rect.height) * SVG_HEIGHT;
    if (target === 'mode') {
      const modeSwitch = x < 200 ? 'C' : x > 232 ? 'S' : 'N';
      if (useAppStore.getState().vt13State.modeSwitch !== modeSwitch) {
        patchVt13State({ modeSwitch });
      }
    } else {
      patchVt13State(axisAt(target, x, y));
    }
  }

  function beginAxisDrag(axis: Axis, e: PointerEvent<SVGElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0 && e.button !== 2) return;

    const wasLatched = locks.current[axis];
    if (e.button === 2 || wasLatched) setLatch(axis, e.button === 2 && !wasLatched);
    if (e.button === 2 && wasLatched) {
      drag.current = null;
      patchVt13State(centerAxis(axis));
      return;
    }
    drag.current = axis;
    svgRef.current?.setPointerCapture?.(e.pointerId);
    applyDragPoint(axis, e);
  }

  function handleWheelScroll(e: WheelEvent<SVGGElement>) {
    e.preventDefault();
    e.stopPropagation();
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? -e.deltaY : e.deltaX;
    if (delta === 0) return;
    const next = useAppStore.getState().vt13State.wheel + Math.sign(delta) * 0.12;
    patchVt13State({ wheel: wheelValue(next) });
  }

  function resetWheel() {
    setLatch('wheel', false);
    patchVt13State({ wheel: 0 });
  }

  function beginModeDrag(modeSwitch: Vt13ControlState['modeSwitch'], e: PointerEvent<SVGRectElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (e.button !== 0) return;
    patchVt13State({ modeSwitch });
    drag.current = 'mode';
    svgRef.current?.setPointerCapture?.(e.pointerId);
  }

  function pressButton(key: ButtonKey, e: PointerEvent<SVGGElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (e.button === 2) {
      momentary.current.delete(key);
      setLatch(key, !locks.current[key]);
      patchVt13State({ [key]: locks.current[key] });
      return;
    }
    if (e.button !== 0 || locks.current[key]) return;
    momentary.current.add(key);
    patchVt13State({ [key]: true });
  }

  function releaseButton(key: ButtonKey, e: PointerEvent<SVGGElement>) {
    if (!momentary.current.delete(key)) return;
    e.stopPropagation();
    if (!locks.current[key]) patchVt13State({ [key]: false });
  }

  function handleSvgPointerMove(e: PointerEvent<SVGSVGElement>) {
    if (drag.current) applyDragPoint(drag.current, e);
  }

  function finishSvgDrag(e: PointerEvent<SVGSVGElement>) {
    const target = drag.current;
    if (target) {
      drag.current = null;
      if (svgRef.current?.hasPointerCapture?.(e.pointerId)) {
        svgRef.current.releasePointerCapture(e.pointerId);
      }
      if (target !== 'mode' && !locks.current[target]) patchVt13State(centerAxis(target));
    }
    releaseMomentaryButtons();
  }

  function handlePowerToggle() {
    clearAllLocalLocks();
    setVt13State({
      ...DEFAULT_VT13_STATE,
      leds: [...DEFAULT_VT13_STATE.leds],
      modeSwitch: vt13State.modeSwitch,
      power: !vt13State.power,
      pressedKeys: {},
    });
  }

  return {
    releaseAllMomentaryInputs,
    releaseMomentaryButtons,
    clearAllLocalLocks,
    remote: {
      vt13State, latched, svgRef, handleSvgPointerMove, finishSvgDrag,
      beginAxisDrag, beginModeDrag, handleWheelScroll, resetWheel,
      pressButton, releaseButton, handlePowerToggle,
    },
  };
}

export type RemoteControls = ReturnType<typeof useVt13Input>['remote'];
