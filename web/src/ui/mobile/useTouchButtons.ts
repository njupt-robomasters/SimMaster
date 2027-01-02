import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import type { LegStance } from '@/contracts';
import { RUNE_HOLD_DURATION_MS, type InputAdapter } from '@/input/InputAdapter';
import { capturePointer, releasePointer } from './touchPointer';

type Held = 'firePrimary' | 'fireSecondary' | 'jump';
type Toggle = 'spinTop' | 'crouchOrFold';
type Feedback = 'btn-supply' | 'btn-remote' | 'btn-camera' | 'btn-rune';
type ButtonEvent = PointerEvent<HTMLButtonElement>;
const IDLE_HOLDS: Partial<Record<Held, boolean>> = {};

interface ButtonHandlers {
  onPointerDown(event: ButtonEvent): void;
  onPointerMove(event: ButtonEvent): void;
  onPointerUp(event: ButtonEvent): void;
  onPointerCancel(event: ButtonEvent): void;
  onLostPointerCapture?(event: ButtonEvent): void;
}

export interface ButtonBinding {
  active: boolean;
  flashing?: boolean;
  handlers: ButtonHandlers;
}

export interface RuneBinding {
  progress: number;
  flashing: boolean;
  handlers: ButtonHandlers;
}

function tapHandlers(tap: () => void): ButtonHandlers {
  const stop = (event: ButtonEvent) => event.stopPropagation();
  return {
    onPointerDown(event) {
      event.stopPropagation();
      event.preventDefault();
      tap();
    },
    onPointerMove: stop,
    onPointerUp: stop,
    onPointerCancel: stop,
  };
}

export function useTouchButtons(adapter: InputAdapter, visible: boolean, profileId: string) {
  const owners = useRef<Partial<Record<Held | 'rune', number>>>({});
  const runeTimer = useRef<number | null>(null);
  const flashTimers = useRef<Partial<Record<Feedback, number>>>({});
  const [runeProgress, setRuneProgress] = useState(0);
  const [flashingId, setFlashingId] = useState<Feedback | null>(null);
  const [legStance, setLegStance] = useState<LegStance>(() => adapter.getLegStance());

  const [held, setHeld] = useState(IDLE_HOLDS);
  const [spinToggled, setSpinToggled] = useState(false);
  const [foldToggled, setFoldToggled] = useState(false);

  useEffect(() => {
    setFoldToggled(false);
    setLegStance('middle');
  }, [profileId]);

  const stopRuneTimer = useCallback(() => {
    if (runeTimer.current === null) return;
    window.clearInterval(runeTimer.current);
    runeTimer.current = null;
  }, []);

  useEffect(() => {
    const clearAll = () => {
      stopRuneTimer();
      for (const timer of Object.values(flashTimers.current)) window.clearTimeout(timer);
      flashTimers.current = {};
      owners.current = {};
      adapter.resetTouchState();
      setHeld(IDLE_HOLDS);
      setSpinToggled(false);
      setFoldToggled(false);
      setRuneProgress(0);
      setFlashingId(null);
    };
    if (!visible) clearAll();
    return clearAll;
  }, [visible, adapter, stopRuneTimer]);

  function flash(id: Feedback) {
    const prev = flashTimers.current[id];
    if (prev !== undefined) window.clearTimeout(prev);
    setFlashingId(id);
    flashTimers.current[id] = window.setTimeout(() => {
      setFlashingId((cur) => (cur === id ? null : cur));
    }, 160);
  }

  function holdHandlers(key: Held | 'rune', press: () => void, release: () => void): ButtonHandlers {
    function finish(event: ButtonEvent) {
      if (owners.current[key] !== event.pointerId) return;
      if (event.type !== 'lostpointercapture' || key === 'rune') {
        event.stopPropagation();
        releasePointer(event);
      }
      delete owners.current[key];
      release();
    }
    return {
      onPointerDown(event) {
        event.stopPropagation();
        event.preventDefault();
        if (owners.current[key] !== undefined) return;
        owners.current[key] = event.pointerId;
        capturePointer(event);
        press();
      },
      onPointerMove(event) {
        if (owners.current[key] === event.pointerId) event.stopPropagation();
      },
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
    };
  }

  function hold(key: Held): ButtonBinding {
    function update(value: boolean) {
      setHeld((prev) => ({ ...prev, [key]: value }));
      adapter.setTouchState({ [key]: value });
      if (key === 'jump') {
        adapter.setTouchActionPressed('jump', value, value ? 'press' : undefined);
      }
    }
    return {
      active: Boolean(held[key]),
      handlers: holdHandlers(key, () => update(true), () => update(false)),
    };
  }

  function toggle(key: Toggle): ButtonBinding {
    const isSpin = key === 'spinTop';
    const setToggled = isSpin ? setSpinToggled : setFoldToggled;
    return {
      active: isSpin ? spinToggled : foldToggled,
      handlers: tapHandlers(() => {
        if (!adapter.canDriveRobot() || adapter.isSuspended()) return;
        setToggled((prev) => {
          const next = !prev;
          adapter.setTouchState({ [key]: next });
          if (key === 'crouchOrFold') {
            const actionId = next ? 'fold' : 'unfold';
            adapter.setTouchActionPressed(actionId, true, 'press');
            adapter.setTouchActionPressed(actionId, false);
          }
          return next;
        });
      }),
    };
  }

  function action(id: Feedback, perform: () => void): ButtonBinding {
    return {
      active: false,
      flashing: flashingId === id,
      handlers: tapHandlers(() => {
        perform();
        flash(id);
      }),
    };
  }

  function startRune() {
    const startedAt = performance.now();
    setRuneProgress(0.02);
    runeTimer.current = window.setInterval(() => {
      const progress = Math.min(1, (performance.now() - startedAt) / RUNE_HOLD_DURATION_MS);
      setRuneProgress(progress);
      if (progress < 1) return;
      stopRuneTimer();
      adapter.triggerTouchAction('trigger-power-rune');
      flash('btn-rune');
    }, 25);
  }

  function endRune() {
    stopRuneTimer();
    setRuneProgress(0);
  }

  function selectLegStance(value: LegStance) {
    if (!adapter.canDriveRobot() || adapter.isSuspended()) return;
    setLegStance(value);
    const actionId = value === 'high' ? 'leg_high' : value === 'middle' ? 'leg_mid' : 'leg_low';
    adapter.setTouchActionPressed(actionId, true, 'press');
    adapter.setTouchActionPressed(actionId, false);
  }

  const rune: RuneBinding = {
    progress: runeProgress,
    flashing: flashingId === 'btn-rune',
    handlers: holdHandlers('rune', startRune, endRune),
  };

  return {
    fire: hold('firePrimary'),
    autoAim: hold('fireSecondary'),
    jump: hold('jump'),
    spin: toggle('spinTop'),
    fold: toggle('crouchOrFold'),
    supply: action('btn-supply', () => adapter.triggerTouchAction('buy-ammo')),
    remote: action('btn-remote', () => adapter.triggerTouchAction('buy-hp')),
    camera: action('btn-camera', () => adapter.cycleCameraMode()),
    rune,
    legStance,
    selectLegStance,
  };
}
