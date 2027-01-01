import { useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import type { InputAdapter } from '@/input/InputAdapter';
import { computeStickOutput, type ResolvedWidgetRect } from './touchGeometry';
import { capturePointer, releasePointer } from './touchPointer';

type PadEvent = PointerEvent<HTMLDivElement>;
export type StickMode = 'floating' | 'fixed';

function padHandlers(
  owner: RefObject<number | null>,
  start: (event: PadEvent) => void,
  move: (event: PadEvent) => void,
  end: () => void,
) {
  const finish = (event: PadEvent) => {
    if (owner.current !== event.pointerId) return;
    event.stopPropagation();
    releasePointer(event);
    owner.current = null;
    end();
  };
  return {
    onPointerDown(event: PadEvent) {
      if (owner.current !== null) return;
      event.stopPropagation();
      event.preventDefault();
      owner.current = event.pointerId;
      capturePointer(event);
      start(event);
    },
    onPointerMove(event: PadEvent) {
      if (owner.current !== event.pointerId) return;
      event.stopPropagation();
      event.preventDefault();
      move(event);
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
  };
}

const IDLE_STICK = {
  ...computeStickOutput(0, 0, 48),
  active: false,
  originOffsetX: 0,
  originOffsetY: 0,
};

export function useMoveStick(
  adapter: InputAdapter,
  mode: StickMode,
  deadzone: number,
  fallback: ResolvedWidgetRect,
) {
  const owner = useRef<number | null>(null);
  const origin = useRef({ x: 0, y: 0, radius: 48 });
  const [stickUi, setStickUi] = useState(IDLE_STICK);

  useEffect(() => () => {
    owner.current = null;
    setStickUi(IDLE_STICK);
  }, [adapter]);

  function move({ clientX, clientY }: PadEvent) {
    const { x, y, radius } = origin.current;
    const output = computeStickOutput(clientX - x, clientY - y, radius, deadzone);
    setStickUi((prev) => ({ ...prev, ...output, active: true }));
    adapter.setTouchState({ moveRight: output.vx, moveForward: output.vy });
  }

  function start(event: PadEvent) {
    const rect = event.currentTarget.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : fallback.width;
    const cx = rect.width > 0 ? rect.left + width / 2 : fallback.cx;
    const cy = rect.height > 0 ? rect.top + rect.height / 2 : fallback.cy;
    const radius = Math.max(24, width * 0.36);
    if (mode === 'floating') {
      const maxShift = width * 0.2;
      const originOffsetX = Math.max(-maxShift, Math.min(maxShift, event.clientX - cx));
      const originOffsetY = Math.max(-maxShift, Math.min(maxShift, event.clientY - cy));
      origin.current = { x: cx + originOffsetX, y: cy + originOffsetY, radius };
      setStickUi({ ...IDLE_STICK, active: true, originOffsetX, originOffsetY });
      adapter.setTouchState({ moveForward: 0, moveRight: 0 });
    } else {
      origin.current = { x: cx, y: cy, radius };
      setStickUi(IDLE_STICK);
      move(event);
    }
  }

  function end() {
    setStickUi(IDLE_STICK);
    adapter.setTouchState({ moveForward: 0, moveRight: 0 });
  }

  return { stickUi, handlers: padHandlers(owner, start, move, end) };
}

export function useAimPad(adapter: InputAdapter, sensitivity: number) {
  const owner = useRef<number | null>(null);
  const last = useRef({ x: 0, y: 0 });
  const [aimActive, setAimActive] = useState(false);

  useEffect(() => () => {
    owner.current = null;
    setAimActive(false);
  }, [adapter]);

  function start({ clientX, clientY }: PadEvent) {
    last.current = { x: clientX, y: clientY };
    setAimActive(true);
  }

  function move({ clientX, clientY }: PadEvent) {
    const dx = clientX - last.current.x;
    const dy = clientY - last.current.y;
    last.current = { x: clientX, y: clientY };
    if (dx !== 0 || dy !== 0) adapter.addTouchAimDelta(dx * sensitivity, dy * sensitivity);
  }

  return { aimActive, handlers: padHandlers(owner, start, move, () => setAimActive(false)) };
}
