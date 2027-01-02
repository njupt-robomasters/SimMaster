// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createUiTestRoot } from '@/test';
import { AssetCacheTree } from '../AssetCacheTree';
import { buildAssetDirTree } from '../cacheDirectory';

const { mount, unmount } = createUiTestRoot();

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('retains nested expansion across snapshots and copies from the latest directory entry', async () => {
  vi.useFakeTimers();
  const onCopy = vi.fn();
  let container!: HTMLDivElement;
  const render = async (version: number) => {
    const tree = buildAssetDirTree(['a.glb', 'data/场地/a.glb'].map(path => ({
      path, sizeBytes: 100, sha256: '01234567', compression: 'none', cached: false,
      fullUrl: '/assets/' + path + '?v=' + version,
    })));
    container = await mount(<AssetCacheTree tree={tree} onCopyUrl={onCopy} />, null);
  };
  const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
  await render(1);
  click('[data-asset-folder="data/"]');
  click('[data-asset-folder="data/场地/"]');
  click('[data-asset-file="a.glb"] button');
  expect(onCopy).toHaveBeenLastCalledWith('/assets/a.glb?v=1');
  await render(2);
  const nested = '[data-asset-file="data/场地/a.glb"]';
  expect(container.querySelector(nested)?.getAttribute('data-depth')).toBe('2');
  click(nested + ' button');
  expect(onCopy).toHaveBeenLastCalledWith('/assets/data/场地/a.glb?v=2');
  click('[data-asset-folder="data/"]');
  expect(container.querySelector(nested)).toBeNull();
  click('[data-asset-folder="data/"]');
  expect(container.querySelector(nested)).not.toBeNull();
  act(() => { vi.advanceTimersByTime(1400); });
});
