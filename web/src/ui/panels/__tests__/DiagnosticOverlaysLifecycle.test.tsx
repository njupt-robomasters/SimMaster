// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { PositionIndicatorsOverlay } from '@/ui/panels/PositionIndicatorsOverlay';
import {
  click,
  createUiTestRoot,
  makeSnapshot,
  mockNavigatorLanguage,
  renderWithI18n,
  resetAppStore,
} from '@/test';

const { mount, unmount } = createUiTestRoot();
let restoreLanguage: (() => void) | null = null;

beforeEach(() => {
  restoreLanguage = mockNavigatorLanguage('zh-CN');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  resetAppStore('zh-CN');
});

afterEach(async () => {
  await unmount();
  restoreLanguage?.();
  restoreLanguage = null;
  vi.restoreAllMocks();
  resetAppStore();
});

describe('Oscilloscope and 3D Position Indicators diagnostic overlay lifecycles', () => {
  it('resets OscilloscopeOverlay paused state and samples on arenaId or resetSequence change', async () => {
    vi.useFakeTimers();
    try {
      const store = useAppStore.getState();
      store.setArenaId('rmuc2027_7v7');
      store.setMatchSnapshot(makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 1 }));
      store.pushOscilloscopeSample({ timestampS: 15.0, values: { current_HP: 180 } });

      const container = await mount(<OscilloscopeOverlay isOpen />);
      await click(container.querySelector('[data-scope-toggle-pause]'));
      expect(container.querySelector('[data-scope-status="paused"]')).not.toBeNull();
      expect(useAppStore.getState().oscilloscopeSamples).toHaveLength(1);

      act(() => {
        useAppStore.getState().setMatchSnapshot(makeSnapshot({ arenaId: 'rmuc2027_7v7', resetSequence: 2 }));
      });
      expect(useAppStore.getState().oscilloscopeSamples).toHaveLength(0);
      expect(container.querySelector('[data-scope-status="sampling"]')).not.toBeNull();

      act(() => {
        useAppStore.getState().pushOscilloscopeSample({ timestampS: 4.0, values: { current_HP: 190 } });
      });
      expect(useAppStore.getState().oscilloscopeSamples).toHaveLength(1);

      act(() => {
        useAppStore.getState().setArenaId('rmul2027_3v3');
      });
      expect(useAppStore.getState().oscilloscopeSamples).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gates oscilloscope, positionIndicators, and vt13 to logged-in robots and auto-closes on logout', async () => {
    const scopeHtml = renderWithI18n(<OscilloscopeOverlay isOpen />);
    expect(scopeHtml).toContain('实时示波器');
    expect(scopeHtml).not.toContain('data-scope-tab');
    expect(scopeHtml).not.toContain('3D 位置指示');

    const posHtml = renderWithI18n(<PositionIndicatorsOverlay isOpen />);
    expect(posHtml).toContain('data-position-indicators-view');
    expect(posHtml).toContain('data-scope-3d-marker-tab');
    expect(posHtml).toContain('3D 位置指示');
    expect(posHtml).toContain('机器人原点');

    const st = useAppStore.getState();
    st.setSelectedTeam('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
    st.openOverlay('oscilloscope');
    st.toggleOverlay('oscilloscope');
    st.openOverlay('vt13');
    st.openOverlay('positionIndicators');
    st.toggleOverlay('positionIndicators');
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(false);

    const specPop = await mount(<QuickSimPopover onClose={() => {}} />);
    const specScopeBtn = specPop.querySelector<HTMLButtonElement>('[data-quick-sim-oscilloscope-btn]')!;
    const specPosBtn = specPop.querySelector<HTMLButtonElement>('[data-quick-sim-position-indicators-btn]')!;
    expect(specScopeBtn.disabled).toBe(true);
    expect(specPosBtn.disabled).toBe(true);
    await click(specScopeBtn);
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    await unmount();

    act(() => {
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);
    });
    const onClose = vi.fn();
    const playerPop = await mount(<QuickSimPopover onClose={onClose} />);
    const scopeBtn = playerPop.querySelector<HTMLButtonElement>('[data-quick-sim-oscilloscope-btn]')!;
    const posBtn = playerPop.querySelector<HTMLButtonElement>('[data-quick-sim-position-indicators-btn]')!;
    expect(scopeBtn.disabled).toBe(false);
    expect(posBtn.disabled).toBe(false);

    await click(posBtn);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(true);
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    await click(scopeBtn);
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(true);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(true);

    act(() => {
      useAppStore.getState().setSelectedTeam('spectator');
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(false);

    act(() => {
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);
      useAppStore.getState().openOverlay('oscilloscope');
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(true);
    act(() => {
      useAppStore.getState().setSelectedRobotId(0);
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
  });
});
