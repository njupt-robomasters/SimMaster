import { useCallback, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { landscapePoint, landscapeRect } from '@/app/PhoneViewport';
import type { InputAdapter } from '@/input/InputAdapter';
import { HandheldGestures, IDLE_STICK, type FirePodZone, type StickVector } from './HandheldGestures';
import type { HandheldControlId, HandheldPreset, HandheldWidget } from './handheldLayout';
import { capturePointer, releasePointer, useTouchTermination, type PointerEnd } from './touchPointer';

type ControlEvent = PointerEvent<HTMLButtonElement>;
const point = (event: ControlEvent) => landscapePoint(event.clientX, event.clientY);

interface ActiveTarget {
  currentTarget: HTMLButtonElement;
  widget: HandheldWidget;
  knob: HTMLElement | null;
}

function detectFireZone(target: EventTarget | null): FirePodZone | undefined {
  if (!(target instanceof Element)) return undefined;
  const zone = target.closest<HTMLElement>('[data-fire-zone]')?.dataset.fireZone;
  return zone === 'fire' || zone === 'aim' ? zone : undefined;
}

function applyStickDom(button: HTMLButtonElement, knob: HTMLElement | null, stick: Readonly<StickVector>): void {
  button.dataset.stickVx = stick.vx.toFixed(3);
  button.dataset.stickVy = stick.vy.toFixed(3);
  if (knob) {
    knob.style.transform = `translate3d(${stick.x.toFixed(2)}px, ${stick.y.toFixed(2)}px, 0)`;
  }
}

export function useHandheldPointers(
  input: InputAdapter,
  preset: HandheldPreset,
  mode: 'fixed' | 'floating',
  widgets: HandheldWidget[],
) {
  const gestures = useMemo(() => new HandheldGestures(input, preset, mode), [input, preset, mode]);
  const targets = useRef(new Map<number, ActiveTarget>());
  const widgetsById = useRef(new Map<HandheldControlId, HandheldWidget>());
  const [feedback, setFeedback] = useState(() => gestures.snapshot());

  widgetsById.current.clear();
  for (const widget of widgets) widgetsById.current.set(widget.id, widget);

  const release = useCallback((pointerId: number, cancelled: boolean) => {
    const target = targets.current.get(pointerId);
    if (!target) return;
    targets.current.delete(pointerId);
    releasePointer({ currentTarget: target.currentTarget, pointerId });
    if (target.widget.id === 'move-stick') {
      applyStickDom(target.currentTarget, target.knob, IDLE_STICK);
    }
    if (gestures.finish(pointerId, cancelled)) setFeedback(gestures.snapshot());
  }, [gestures]);

  const reset = useCallback(() => {
    gestures.reset();
    for (const [pointerId, target] of targets.current) {
      if (target.widget.id === 'move-stick') {
        applyStickDom(target.currentTarget, target.knob, IDLE_STICK);
      }
      releasePointer({ currentTarget: target.currentTarget, pointerId });
    }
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

  const onPointerDown = useCallback((event: ControlEvent) => {
    event.stopPropagation();
    event.preventDefault();
    if (event.button !== 0) return;
    const { currentTarget, pointerId } = event;
    const id = currentTarget.dataset.touchId as HandheldControlId | undefined;
    const widget = id ? widgetsById.current.get(id) : undefined;
    if (!widget) return;
    const bounds = landscapeRect(currentTarget.getBoundingClientRect());
    const zoneHint = widget.id === 'btn-fire' ? detectFireZone(event.target) : undefined;
    if (!gestures.start(pointerId, widget.id, point(event), bounds.width ? bounds : widget, zoneHint)) return;
    const knob = widget.id === 'move-stick' ? currentTarget.querySelector<HTMLElement>('.htc-knob') : null;
    targets.current.set(pointerId, { currentTarget, widget, knob });
    capturePointer(event);
    if (widget.id === 'move-stick') {
      applyStickDom(currentTarget, knob, gestures.getStick());
    }
    setFeedback(gestures.snapshot());
  }, [gestures]);

  const onPointerMove = useCallback((event: ControlEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const result = gestures.move(event.pointerId, point(event));
    if (result === 'stick') {
      const target = targets.current.get(event.pointerId);
      if (target) applyStickDom(target.currentTarget, target.knob, gestures.getStick());
    } else if (result === 'state') {
      setFeedback(gestures.snapshot());
    }
  }, [gestures]);

  const finish = useCallback((event: ControlEvent) => {
    const target = targets.current.get(event.pointerId);
    if (!target || (event.type === 'lostpointercapture' && target.currentTarget !== event.currentTarget)) return;
    event.stopPropagation();
    end(event);
  }, [end]);

  // Five referentially stable handlers for the entire stage so React.memo(HandheldWidgetView) never invalidates siblings.
  const widgetHandlers = useMemo(() => ({
    onPointerDown,
    onPointerMove,
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
  }), [onPointerDown, onPointerMove, finish]);

  return { feedback, widgetHandlers };
}
