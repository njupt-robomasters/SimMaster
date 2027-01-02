// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { SettlementOverlay } from '../../SettlementOverlay';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

it('uses the referee shot totals through crossfade, click-to-skip and reset', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const root = createRoot(document.createElement('div'));
  const panel = () => document.body.querySelector<HTMLElement>('[data-settlement-stage="2"]');
  const burst = () => document.body.querySelector<HTMLElement>('[title="点击查看详细战绩"]');
  try {
    const live = new RefereeEngine2027('rmul2027_1v1').getSnapshot();
    live.stage = MatchStage.InProgress;
    live.robots[0].ammoRemaining = 153;
    live.robots[1].ammoRemaining = 0;
    act(() => root.render(<SettlementOverlay snapshot={live} viewerTeam="red" />));
    expect(document.body.querySelector('[data-settlement-overlay]')).toBeNull();

    const settled = {
      ...live,
      stage: MatchStage.Settlement,
      redAmmoFired: 52, blueAmmoFired: 199,
      robots: live.robots.map((robot) => ({ ...robot, ammoRemaining: 0, damageDealt: 60 })),
    };
    act(() => root.render(<SettlementOverlay snapshot={settled} viewerTeam="red" />));
    expect(burst()).not.toBeNull();
    expect(panel()).toBeNull();
    act(() => {
      vi.advanceTimersByTime(2400);
    });
    expect(Number(panel()?.style.opacity)).toBeGreaterThan(0);
    expect(Number(panel()?.style.opacity)).toBeLessThan(1);
    expect(panel()?.textContent).toContain('52发弹量199');

    act(() => burst()!.click());
    expect(burst()).toBeNull();
    expect(panel()?.style.opacity).toBe('1');
    const reset = { ...settled, resetSequence: settled.resetSequence + 1, redAmmoFired: 0, blueAmmoFired: 0 };
    act(() => root.render(<SettlementOverlay snapshot={reset} viewerTeam="red" stageOverride={2} />));
    expect(panel()?.textContent).toContain('0发弹量0');
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
