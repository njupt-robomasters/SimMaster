// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { InputAdapter } from '../InputAdapter';

function controls() {
  const pad = {
    index: 0, connected: true, axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
  };
  vi.stubGlobal('navigator', { getGamepads: () => [pad] });
  const action = vi.fn();
  const input = new InputAdapter({ callbacks: { onAction: action } });
  input.attach();
  function sample(now: number, pressed: boolean) {
    pad.buttons[3].pressed = pressed;
    input.poll(0.01, now);
  }
  return { input, pad, sample, action };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('requires a continuous second of Y and does not re-arm until release', () => {
  const { input, sample, action } = controls();
  try {
    sample(0, true);
    sample(999, false);
    expect(action).not.toHaveBeenCalled();
    sample(1000, true);
    input.injectKeyDown('KeyF', 1100);
    input.injectKeyUp('KeyF');
    input.triggerTouchAction('trigger-power-rune');
    sample(1999, true);
    expect(action).not.toHaveBeenCalled();
    expect(input.getRuneHoldProgress(1999)).toBeCloseTo(0.999);
    sample(2000, true);
    sample(4000, true);
    expect(action.mock.calls).toEqual([['trigger-power-rune']]);
    sample(4200, false);
    sample(4300, true);
    sample(5300, true);
    expect(action).toHaveBeenCalledTimes(2);
  } finally { input.dispose(); }
});

it('processes a disconnect and controller handover before testing the deadline', () => {
  const { input, pad, sample, action } = controls();
  try {
    sample(0, true);
    pad.connected = false;
    sample(1001, true);
    expect(input.getRuneHoldProgress(1001)).toBe(0);
    pad.connected = true;
    sample(1100, true);
    pad.index = 1;
    sample(2200, true);
    expect(action).not.toHaveBeenCalled();
    sample(3199, true);
    expect(action).not.toHaveBeenCalled();
    sample(3200, true);
    expect(action).toHaveBeenCalledTimes(1);
  } finally { input.dispose(); }
});

it.each(['blur', 'reset', 'suspend', 'seat'] as const)(
  'drops the hold on %s and waits for a fresh press',
  (cause) => {
    const { input, sample, action } = controls();
    try {
      sample(0, true);
      sample(500, true);
      if (cause === 'blur') window.dispatchEvent(new Event('blur'));
      if (cause === 'reset') input.clearTransientInputs();
      if (cause === 'suspend') {
        input.setSuspended(true);
        input.setSuspended(false);
      }
      if (cause === 'seat') {
        input.setDriverContext({ isLoggedInPlayer: false });
        input.setDriverContext({ isLoggedInPlayer: true });
      }
      expect(input.getRuneHoldProgress(700)).toBe(0);
      sample(1000, true);
      sample(2500, true);
      expect(action).not.toHaveBeenCalled();
      sample(2600, false);
      sample(2700, true);
      sample(3700, true);
      expect(action).toHaveBeenCalledTimes(1);
    } finally { input.dispose(); }
  },
);
