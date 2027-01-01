// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { RefereeTerritoryKind } from '@/sim/referee/RuleSet2027';
import { UnderGoldCaptureBanners } from '../../UnderGoldCaptureBanners';

it('anchors capture interpolation to changed progress and suspends the live clock during previews and pauses', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let now = 1000;
  let nextFrame = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    pending.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
  const host = document.createElement('div');
  const root = createRoot(host);
  const base = new RefereeEngine2027('rmuc2027_7v7', () => 0.4).getSnapshot();
  const snapshot: MatchSnapshot = {
    ...base,
    stage: MatchStage.InProgress,
    territories: [{
      team: 'red', kind: RefereeTerritoryKind.Outpost, fullOwner: 'red', temporaryOwner: 'none',
      captureProgressSeconds: 2, fullControlProgressSeconds: 0, highGroundHolder: 'none',
      redActive: false, blueActive: true,
    }],
  };
  const render = (state: MatchSnapshot, override?: number) => {
    act(() => root.render(<UnderGoldCaptureBanners snapshot={state} elapsedSecondsOverride={override} />));
  };
  const progress = () => host.querySelector('[data-territory-banner]')?.getAttribute('data-progress-value');
  const tick = (ms: number) => {
    expect(pending.size).toBe(1);
    now += ms;
    const frames = [...pending.values()];
    pending.clear();
    act(() => { for (const frame of frames) frame(now); });
  };
  try {
    render(snapshot);
    tick(100);
    expect(progress()).toBe('2.10');
    render({ ...snapshot, sequence: snapshot.sequence + 1 });
    tick(150);
    expect(progress()).toBe('2.25');

    const updated = { ...snapshot, territories: [{ ...snapshot.territories[0], captureProgressSeconds: 3 }] };
    render(updated);
    expect(progress()).toBe('3.00');
    tick(50);
    expect(progress()).toBe('3.05');
    render(updated, 0.4);
    expect(progress()).toBe('3.40');
    expect(pending.size).toBe(0);
    render({ ...updated, stage: MatchStage.Paused });
    expect(progress()).toBe('3.00');
    expect(pending.size).toBe(0);
    render(updated);
    expect(pending.size).toBe(1);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
  expect(pending.size).toBe(0);
});
