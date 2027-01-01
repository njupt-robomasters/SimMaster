// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { InputAdapter, DEFAULT_TOUCH_SENSITIVITY } from '@/input';
import { MobileTouchControls } from '../MobileTouchControls';
import { TouchLayoutEditor } from '../TouchLayoutEditor';
import {
  activeHandheldPreset, handheldLayoutStore, HandheldLayoutStore, HANDHELD_LAYOUT_KEY,
} from '../handheldLayoutStore';
import { TOUCH_LAYOUT_STORAGE_KEY } from '../touchLayoutStorage';
import { dispatchPointer } from './touchFixtures';

const viewport = { width: 844, height: 390 };
let host: HTMLDivElement;
let root: Root;

function get(selector: string): HTMLButtonElement {
  const element = host.querySelector<HTMLButtonElement>(selector);
  if (!element) throw Error('Missing ' + selector);
  return element;
}

function edit(id: string) { return get('[data-editor-widget-id="' + id + '"]'); }
function click(selector: string) { act(() => get(selector).click()); }
function slider(name: string, next: number) {
  const slider = host.querySelector<HTMLInputElement>('[data-tune="' + name + '"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, String(next));
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function open() {
  const onClose = vi.fn();
  act(() => root.render(<TouchLayoutEditor open viewportSize={viewport} onClose={onClose} />));
  return onClose;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('innerWidth', viewport.width);
  vi.stubGlobal('innerHeight', viewport.height);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  handheldLayoutStore.save(new HandheldLayoutStore(null).getState());
  window.localStorage.removeItem(HANDHELD_LAYOUT_KEY);
  window.localStorage.setItem(TOUCH_LAYOUT_STORAGE_KEY, 'tablet');
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.localStorage.removeItem(HANDHELD_LAYOUT_KEY);
  window.localStorage.removeItem(TOUCH_LAYOUT_STORAGE_KEY);
  vi.unstubAllGlobals();
});

it('saves a three-finger drag and tuning only on Done, with identical gameplay geometry and sensitivity', () => {
  const onClose = open();
  expect(get('[data-testid=touch-layout-editor]').dataset.handheldPreset).toBe('two');
  click('[data-preset-id=three]');
  const fire = edit('btn-fire');
  const before = parseFloat(fire.style.left);
  act(() => {
    dispatchPointer(fire, 'pointerdown', { pointerId: 2, clientX: 710, clientY: 285 });
    dispatchPointer(fire, 'pointermove', { pointerId: 3, clientX: -50, clientY: -50 });
  });
  expect(parseFloat(fire.style.left)).toBe(before);
  act(() => {
    dispatchPointer(fire, 'pointermove', { pointerId: 2, clientX: 730, clientY: 277 });
    dispatchPointer(fire, 'pointerup', { pointerId: 2 });
  });
  expect(parseFloat(fire.style.left)).toBe(Math.min(before + 20, viewport.width - parseFloat(fire.style.width) - 8));
  const position = [fire.style.left, fire.style.top];
  click('[data-action=tune]');
  slider('opacity', 62);
  expect(fire.style.opacity).toBe('0.62');
  click('[data-editor-widget-id=btn-spin]');
  slider('scale', 113);
  click('[data-action=toggle-visible]');
  expect(edit('btn-spin').dataset.visible).toBe('false');
  click('[data-editor-widget-id=move-stick]');
  slider('deadzone', 18);
  click('[data-editor-widget-id=aim-pad]');
  slider('sensitivity', 155);
  click('[data-preset-id=two]');
  expect(edit('btn-spin').dataset.visible).toBe('true');
  expect(edit('btn-fire').style.opacity).toBe('0.9');
  click('[data-preset-id=three]');
  expect(window.localStorage.getItem(HANDHELD_LAYOUT_KEY)).toBeNull();
  click('[data-action=done]');
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(window.localStorage.getItem(TOUCH_LAYOUT_STORAGE_KEY)).toBe('tablet');
  const restored = new HandheldLayoutStore().getState();
  expect(activeHandheldPreset(restored)).toMatchObject({
    id: 'three', aimSensitivity: 1.55, stickDeadzone: 0.18,
    widgets: { 'btn-spin': { scale: 1.13, visible: false }, 'btn-fire': { opacity: 0.62 } },
  });
  const input = new InputAdapter();
  act(() => root.render(<MobileTouchControls handheld inputAdapter={input} viewportSize={viewport} />));
  const liveFire = get('[data-touch-id=btn-fire]');
  expect([liveFire.style.left, liveFire.style.top]).toEqual(position);
  expect(liveFire.style.opacity).toBe('0.62');
  expect(host.querySelector('[data-touch-id=btn-spin]')).toBeNull();
  expect(get('[data-testid=mobile-touch-controls]').dataset.handheldPreset).toBe('three');
  const aim = get('[data-touch-id=aim-pad]');
  act(() => {
    dispatchPointer(aim, 'pointerdown', { pointerId: 2, clientX: 350, clientY: 200 });
    dispatchPointer(aim, 'pointermove', { pointerId: 2, clientX: 390, clientY: 212 });
  });
  expect(input.poll().gimbalYawDeltaRad).toBeCloseTo(DEFAULT_TOUCH_SENSITIVITY * 40 * 1.55);
});

it('rolls back interrupted drags and a cancelled editing session without writing either preset', () => {
  const onClose = open();
  const stick = edit('move-stick');
  const before = stick.style.left;
  act(() => {
    dispatchPointer(stick, 'pointerdown', { pointerId: 7 });
    dispatchPointer(stick, 'pointermove', { pointerId: 7, clientX: 200 });
  });
  expect(stick.style.left).not.toBe(before);
  act(() => dispatchPointer(stick, 'pointercancel', { pointerId: 7 }));
  expect(stick.style.left).toBe(before);
  act(() => {
    dispatchPointer(stick, 'pointerdown', { pointerId: 8 });
    dispatchPointer(stick, 'pointermove', { pointerId: 8, clientX: 160 });
    window.dispatchEvent(new Event('resize'));
    dispatchPointer(stick, 'pointermove', { pointerId: 8, clientX: 500 });
  });
  expect(stick.style.left).toBe(before);
  act(() => {
    dispatchPointer(stick, 'pointerdown', { pointerId: 9 });
    dispatchPointer(stick, 'pointermove', { pointerId: 9, clientX: 120 });
    dispatchPointer(document.body, 'pointercancel', { pointerId: 9 });
  });
  expect(stick.style.left).toBe(before);
  click('[data-preset-id=three]');
  click('[data-action=tune]');
  slider('opacity', 50);
  click('[data-action=cancel]');
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(handheldLayoutStore.getState().activePresetId).toBe('two');
  expect(window.localStorage.getItem(HANDHELD_LAYOUT_KEY)).toBeNull();
});

it('resets only the current finger preset and keeps hidden buttons editable', () => {
  open();
  click('[data-action=tune]');
  click('[data-action=toggle-visible]');
  expect(edit('btn-fire').dataset.visible).toBe('false');
  click('[data-preset-id=three]');
  slider('opacity', 25);
  click('[data-action=reset-default]');
  expect(edit('btn-fire').style.opacity).toBe('0.9');
  click('[data-preset-id=two]');
  expect(edit('btn-fire').dataset.visible).toBe('false');
  click('[data-action=toggle-visible]');
  expect(edit('btn-fire').dataset.visible).toBe('true');
  click('[data-action=done]');
  expect(activeHandheldPreset(new HandheldLayoutStore().getState()).widgets['btn-fire']?.visible).toBe(true);
});

it('retains completed but unsaved edits through portrait and back', () => {
  const onClose = vi.fn();
  act(() => root.render(<TouchLayoutEditor open onClose={onClose} />));
  click('[data-preset-id=three]');
  const fire = edit('btn-fire');
  const before = fire.style.left;
  act(() => {
    dispatchPointer(fire, 'pointerdown', { pointerId: 12 });
    dispatchPointer(fire, 'pointermove', { pointerId: 12, clientX: 16, clientY: -8 });
    dispatchPointer(fire, 'pointerup', { pointerId: 12 });
  });
  const moved = [fire.style.left, fire.style.top];
  expect(moved[0]).not.toBe(before);
  for (const [width, height] of [[390, 844], [844, 390]]) {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(get('[data-testid=touch-layout-editor]').dataset.handheldPreset).toBe('three');
  }
  expect([edit('btn-fire').style.left, edit('btn-fire').style.top]).toEqual(moved);
  expect(onClose).not.toHaveBeenCalled();
  expect(window.localStorage.getItem(HANDHELD_LAYOUT_KEY)).toBeNull();
});
