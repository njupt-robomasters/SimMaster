// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  OfficialControlProgressBarSvg,
  OfficialEconomyFortressBarSvg,
  OfficialScoreboardPlateSvg,
} from '../../ScoreboardPlatesSvg';

it('dispatches editable plate regions in local coordinates and preserves the default menu otherwise', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const edit = vi.fn();
  const bounds = new DOMRect(37, 15, 100, 50);
  const render = (canEdit: boolean, withCallback = true) => {
    const handler = withCallback ? edit : undefined;
    act(() => root.render(
      <>
        <OfficialScoreboardPlateSvg
          redScore={1} blueScore={0} clockText="1:00" roundText="1/3"
          phaseSubText="" phaseSubColor="#fff" isUrgent={false}
          canEdit={canEdit} onRightClickRegion={handler}
        />
        <OfficialControlProgressBarSvg
          redControl={50} blueControl={50} canEdit={canEdit} onRightClickHalf={handler}
        />
        <OfficialEconomyFortressBarSvg
          redGold={100} blueGold={200} showRed showBlue isBlueViewer={false}
          redFortressState="neutral" blueFortressState="occupied"
          canEdit={canEdit} onRightClickHalf={handler}
        />
      </>,
    ));
  };
  const click = (index: number, x: number, expected?: string) => {
    const svg = host.querySelectorAll('svg')[index];
    svg.getBoundingClientRect = () => bounds;
    const event = new MouseEvent('contextmenu', { clientX: bounds.x + x, bubbles: true, cancelable: true });
    edit.mockClear();
    act(() => { svg.querySelector('polygon')!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(Boolean(expected));
    if (expected) expect(edit).toHaveBeenCalledWith(expected, bounds);
    else expect(edit).not.toHaveBeenCalled();
  };
  try {
    render(true);
    click(0, 27, 'red-score');
    click(0, 28, 'rounds');
    click(0, 72, 'rounds');
    click(0, 73, 'blue-score');
    click(1, 49, 'red-control');
    click(1, 50, 'blue-control');
    click(2, 49, 'red-gold');
    click(2, 50, 'blue-gold');
    render(false);
    for (const index of [0, 1, 2]) click(index, 25);
    render(true, false);
    for (const index of [0, 1, 2]) click(index, 75);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
