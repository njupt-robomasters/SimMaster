// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { MenuNavigation } from '../MenuNavigation';

const { mount, unmount } = createUiTestRoot();
const { clearNonIdentityWebCaches } = useAppStore.getState();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.getState().resetStore();
});

afterEach(async () => {
  await unmount();
  useAppStore.setState({ clearNonIdentityWebCaches });
  useAppStore.getState().resetStore();
  vi.unstubAllGlobals();
});

it('cancels before clearing, blocks repeated confirmation, and offers a retry on failure', async () => {
  let fail!: (err: Error) => void;
  const clear = vi.fn<typeof clearNonIdentityWebCaches>(() =>
    new Promise((_, reject) => { fail = reject; }),
  );
  useAppStore.setState({ clearNonIdentityWebCaches: clear });
  const host = await mount(<MenuNavigation isDesktopApp={false} />);
  const request = () => click(Array.from(host.querySelectorAll('button')).find(
    (button) => button.textContent?.includes('清空缓存'),
  ) ?? null);
  const confirm = () => host.querySelector<HTMLButtonElement>('[data-main-menu-confirm-clear-cache-btn]');
  const cancel = () => host.querySelector<HTMLButtonElement>('[data-main-menu-clear-cache-confirm] button:last-child');

  await request();
  await click(cancel());
  expect(clear).not.toHaveBeenCalled();
  expect(confirm()).toBeNull();

  await request();
  await click(confirm());
  expect(confirm()?.disabled).toBe(true);
  expect(cancel()?.disabled).toBe(true);
  await click(confirm());
  expect(clear).toHaveBeenCalledTimes(1);
  expect(clear).toHaveBeenCalledWith({ beforeClear: expect.any(Function), reload: false });

  await act(async () => fail(new Error('Cache unavailable')));
  expect(useAppStore.getState().toastNotifications.at(-1)?.kind).toBe('error');
  expect(confirm()).toBeNull();
  await request();
  expect(confirm()?.disabled).toBe(false);
  expect(cancel()?.disabled).toBe(false);
});
