// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { Vt13Overlay } from '../../Vt13Overlay';

let host: HTMLDivElement;
let root: Root;
let svg: SVGSVGElement;
const state = () => useAppStore.getState().vt13State;
const control = (name: string) => svg.querySelector(`[data-vt13-control="${name}"]`)!;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.getState().resetStore();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <I18nProvider language="zh-CN" loadDictionary={async () => ({})}>
        <Vt13Overlay isOpen />
      </I18nProvider>,
    );
  });
  svg = host.querySelector<SVGSVGElement>('[data-vt13-svg]')!;
  // Offset and scale the dock to exercise local coordinate conversion.
  vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 20, 864, 576));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pointer(target: Element, type: string, x = 0, y = 0, button = 0) {
  const event = new MouseEvent(type, {
    bubbles: true, cancelable: true, button, clientX: 50 + 2 * x, clientY: 20 + 2 * y,
  });
  act(() => { target.dispatchEvent(event); });
}

describe('VT13 analog controls', () => {
  it('clamps the stick to a unit disk, points Y upward and springs back on cancellation', () => {
    pointer(control('stick_left'), 'pointerdown', 120, 61);
    expect(state()).toMatchObject({ leftX: 0, leftY: 1 });
    pointer(svg, 'pointermove', 198, 178);
    expect(state()).toMatchObject({ leftX: 0.71, leftY: -0.71 });
    pointer(svg, 'pointercancel');
    expect(state()).toMatchObject({ leftX: 0, leftY: 0 });
    pointer(svg, 'pointermove', 120, 61);
    expect(state()).toMatchObject({ leftX: 0, leftY: 0 });
  });

  it('preserves a latched stick on blur while releasing the opposite stick', () => {
    const right = control('stick_right');
    pointer(right, 'pointerdown', 273, 100, 2);
    pointer(svg, 'pointerup', 273, 100, 2);
    expect(right.getAttribute('data-vt13-latched')).toBe('true');
    pointer(control('stick_left'), 'pointerdown', 159, 100);
    expect(state()).toMatchObject({ leftX: 1, rightX: -1 });
    act(() => { window.dispatchEvent(new Event('blur')); });
    expect(state()).toMatchObject({ leftX: 0, rightX: -1 });
    pointer(right, 'pointerdown', 273, 100, 2);
    expect(right.hasAttribute('data-vt13-latched')).toBe(false);
    expect(state()).toMatchObject({ rightX: 0, rightY: 0 });
  });

  it('limits and resets the wheel and keeps mode at the last switch position', () => {
    const wheel = control('wheel_track');
    pointer(wheel, 'pointerdown', 172, 0, 2);
    pointer(svg, 'pointerup');
    expect(state().wheel).toBe(1);
    act(() => { wheel.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 12 })); });
    expect(state().wheel).toBe(0.88);
    pointer(wheel, 'dblclick');
    expect(state().wheel).toBe(0);
    expect(wheel.hasAttribute('data-vt13-latched')).toBe(false);

    pointer(control('mode_C'), 'pointerdown', 184);
    expect(state().modeSwitch).toBe('C');
    pointer(svg, 'pointermove', 200);
    expect(state().modeSwitch).toBe('N');
    pointer(svg, 'pointermove', 233);
    pointer(svg, 'pointerup');
    expect(state().modeSwitch).toBe('S');
  });
});
