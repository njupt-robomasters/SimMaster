// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { TacticalActionBtn } from '../../arenaTheme';

const { mount, unmount } = createUiTestRoot();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
});

it('applies the active tint only to secondary and ghost actions', async () => {
  const variants = ['primary', 'secondary', 'ghost', 'danger', 'amber', 'success'] as const;
  const buttons = (active: boolean) => (
    <div>
      {variants.map((variant) => (
        <TacticalActionBtn key={variant} variant={variant} active={active}>{variant}</TacticalActionBtn>
      ))}
    </div>
  );
  const host = await mount(buttons(false));
  const fills = () => Array.from(host.querySelectorAll('button'), (button) => button.style.backgroundColor);
  const idle = fills();
  await mount(buttons(true));
  const active = fills();
  expect(variants.filter((_, index) => active[index] !== idle[index])).toEqual(['secondary', 'ghost']);
  expect(active[1]).toBe(active[2]);
});

it('keeps caller overrides local to one action and forwards disabled and click props', async () => {
  const action = vi.fn();
  const host = await mount(
    <div>
      <TacticalActionBtn active style={{ color: 'black' }} disabled onClick={action}>A</TacticalActionBtn>
      <TacticalActionBtn active onClick={action}>B</TacticalActionBtn>
    </div>,
  );
  const [disabled, enabled] = host.querySelectorAll('button');
  expect(disabled.style.color).toBe('black');
  expect(enabled.style.color).not.toBe('black');
  await click(disabled);
  expect(action).not.toHaveBeenCalled();
  await click(enabled);
  expect(action).toHaveBeenCalledOnce();
});
