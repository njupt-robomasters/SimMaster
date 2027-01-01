// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, NATIVE_KEY_BINDINGS } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { PowerRuneHudCluster } from '../PowerRuneHudCluster';

const { mount, unmount } = createUiTestRoot();
const base = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
const snapshot = { ...base, rune: { ...base.rune, redOpportunities: 1, blueOpportunities: 2 } };
const infantry = snapshot.robots.find((r) => r.robotId === 3)!;
const trigger = vi.fn();
const props = { snapshot, robot: infantry, viewerTeam: 'red' as const, hudScale: 1, onTrigger: trigger };
let now = 0;
let nextId = 0;
const frames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextId, callback);
    return nextId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
  useAppStore.setState({ keyBindings: { ...NATIVE_KEY_BINDINGS } });
  now = 0;
});
afterEach(async () => {
  await unmount();
  frames.clear();
  trigger.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function advance(to: number) {
  now = to;
  const callbacks = Array.from(frames.values());
  frames.clear();
  act(() => { callbacks.forEach((callback) => callback(now)); });
}
function press(button: HTMLElement) {
  act(() => { button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })); });
}

describe('player power rune controls', () => {
  it('shows the physical pointer hold when keyboard progress is zero, fires once after 1 s and cancels on blur', async () => {
    const host = await mount(<PowerRuneHudCluster {...props} externalHoldProgress={0} />);
    const button = host.querySelector<HTMLButtonElement>('[data-power-rune-fade-strip] button')!;
    expect(button.disabled).toBe(false);
    press(button);
    advance(500);
    expect(host.querySelector<HTMLElement>('[data-rune-drain-overlay]')?.style.height).toBe('50%');
    act(() => { window.dispatchEvent(new Event('blur')); });
    advance(1000);
    expect(trigger).not.toHaveBeenCalled();
    press(button);
    advance(1999);
    expect(trigger).not.toHaveBeenCalled();
    advance(2000);
    advance(4000);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('cancels an unfinished hold when the seat changes, a dialog opens or countdown starts', async () => {
    const host = await mount(<PowerRuneHudCluster {...props} />);
    const button = () => host.querySelector<HTMLButtonElement>('[data-power-rune-fade-strip] button')!;
    press(button());
    advance(500);
    const next = { ...infantry, robotId: 4 };
    await mount(<PowerRuneHudCluster {...props} robot={next} />);
    advance(1000);
    press(button());
    await mount(<PowerRuneHudCluster {...props} robot={next} inputBlocked />);
    expect(button().disabled).toBe(true);
    advance(2100);
    await mount(<PowerRuneHudCluster {...props} />);
    press(button());
    await mount(<PowerRuneHudCluster {...props} snapshot={{ ...snapshot, stage: MatchStage.Countdown5s }} />);
    advance(4000);
    expect(host.querySelector('[data-power-rune-panel]')).toBeNull();
    expect(trigger).not.toHaveBeenCalled();
  });

  it('uses the selected binding and delegates keyboard handling when the viewport supplies progress', async () => {
    useAppStore.setState({ keyBindings: { ...NATIVE_KEY_BINDINGS, powerRuneInteract: 'KeyJ' } });
    const host = await mount(<PowerRuneHudCluster {...props} externalHoldProgress={0} />);
    expect(host.querySelector('[data-power-rune-fade-strip] button')?.textContent?.trim()).toBe('J');
    const key = (code: string) => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code })); });
    key('KeyJ');
    advance(1100);
    expect(trigger).not.toHaveBeenCalled();
    await mount(<PowerRuneHudCluster {...props} />);
    key('KeyF');
    advance(2200);
    expect(trigger).not.toHaveBeenCalled();
    key('KeyJ');
    advance(3200);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('excludes obsolete seats, manual sentries, penalty masks, opposing teams and zero opportunities', async () => {
    for (const id of [1, 2, 5, 6, 7]) {
      const host = await mount(<PowerRuneHudCluster {...props} robot={{ ...infantry, robotId: id }} />);
      expect(host.childElementCount).toBe(0);
    }
    for (const robot of [{ ...infantry, screenBlockSeconds: 2 }, { ...infantry, isRedCardEjected: true }]) {
      const host = await mount(<PowerRuneHudCluster {...props} robot={robot} />);
      expect(host.childElementCount).toBe(0);
    }
    const host = await mount(<PowerRuneHudCluster {...props} viewerTeam="blue" />);
    expect(host.childElementCount).toBe(0);
    await mount(<PowerRuneHudCluster {...props}
      snapshot={{ ...snapshot, rune: { ...snapshot.rune, redOpportunities: 0 } }} />);
    expect(host.querySelector<HTMLButtonElement>('[data-power-rune-fade-strip] button')?.disabled).toBe(true);
  });
});
