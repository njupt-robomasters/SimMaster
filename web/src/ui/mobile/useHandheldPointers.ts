import { useCallback, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { landscapePoint, landscapeRect } from '@/app/PhoneViewport';
import type { InputAdapter } from '@/input/InputAdapter';
import { HandheldGestures, type FirePodZone } from './HandheldGestures';
import type { HandheldPreset, HandheldWidget } from './handheldLayout';
import { capturePointer, releasePointer, useTouchTermination, type PointerEnd } from './touchPointer';

type ControlEvent = PointerEvent<HTMLButtonElement>;
const point = (event: ControlEvent) => landscapePoint(event.clientX, event.clientY);

function detectFireZone(target: EventTarget | null): FirePodZone | undefined {
  if (!(target instanceof Element)) return undefined;
  const zone = target.closest<HTMLElement>('[data-fire-zone]')?.dataset.fireZone;
  return zone === 'fire' || zone === 'aim' ? zone : undefined;
}

export function useHandheldPointers(
  input: InputAdapter,
  preset: HandheldPreset,
  mode: 'fixed' | 'floating',
  widgets: HandheldWidget[],
) {
  const gestures = useMemo(() => new HandheldGestures(input, preset, mode), [input, preset, mode]);
  const targets = useRef(new Map<number, { currentTarget: HTMLButtonElement; widget: HandheldWidget }>());
  const [feedback, setFeedback] = useState(() => gestures.snapshot());

  const release = useCallback((pointerId: number, cancelled: boolean) => {
    const target = targets.current.get(pointerId);
    if (!target) return;
    targets.current.delete(pointerId);
    releasePointer({ currentTarget: target.currentTarget, pointerId });
    if (gestures.finish(pointerId, cancelled)) setFeedback(gestures.snapshot());
  }, [gestures]);

  const reset = useCallback(() => {
    gestures.reset();
    for (const [pointerId, { currentTarget }] of targets.current) releasePointer({ currentTarget, pointerId });
    targets.current.clear();
  }, [gestures]);

  const end = useCallback((event?: PointerEnd) => {
    if (event) release(event.pointerId, event.type !== 'pointerup');
    else {
      reset();
      setFeedback(gestures.snapshot());
    }
  }, [gestures, release, reset]);
  useTouchTermination(end);
  useLayoutEffect(() => reset, [reset]);

  useLayoutEffect(() => {
    for (const [pointerId, { widget }] of targets.current) {
      if (!widgets.includes(widget)) release(pointerId, true);
    }
  }, [widgets, release]);

  function handlers(widget: HandheldWidget) {
    const finish = (event: ControlEvent) => {
      const target = targets.current.get(event.pointerId);
      if (!target || (event.type === 'lostpointercapture' && target.currentTarget !== event.currentTarget)) return;
      event.stopPropagation();
      end(event);
    };
    return {
      onPointerDown(event: ControlEvent) {
        event.stopPropagation();
        event.preventDefault();
        if (event.button !== 0) return;
        const { currentTarget, pointerId } = event;
        const bounds = landscapeRect(currentTarget.getBoundingClientRect());
        const zoneHint = widget.id === 'btn-fire' ? detectFireZone(event.target) : undefined;
        if (!gestures.start(pointerId, widget.id, point(event), bounds.width ? bounds : widget, zoneHint)) return;
        targets.current.set(pointerId, { currentTarget, widget });
        capturePointer(event);
        setFeedback(gestures.snapshot());
      },
      onPointerMove(event: ControlEvent) {
        event.preventDefault();
        event.stopPropagation();
        if (gestures.move(event.pointerId, point(event))) setFeedback(gestures.snapshot());
      },
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
    };
  }

  return { feedback, handlers };
}
