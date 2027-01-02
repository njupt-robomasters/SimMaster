import { act, type ReactElement } from 'react';
import { createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
export { click } from '@/ui/__tests__/uiTestRoot';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { APP_BUILD_VERSION } from '@/version';

vi.mock('@/ui/ArenaViewport', () => ({
  ArenaViewport: () => <div data-mock-arena-viewport="true" />,
}));

const startLobbyDiscovery = vi.hoisted(() => vi.fn(async () => {}));
export { startLobbyDiscovery };

vi.mock('@/app/SimMasterRuntime', () => ({
  simMasterRuntime: {
    localEngine: { isPaired: () => false, getHttpClient: () => null },
    subscribeLoadProgress: () => () => {},
    bootstrap: () => Promise.resolve(),
    multiplayer: {
      startLobbyDiscovery,
      getSnapshot: () => ({ status: 'idle', allowJoin: true, publicVisible: false }),
      subscribe: () => () => {},
    },
    cancelActiveAssetLoad: () => {},
  },
}));

// One active surface per test. Explicit unmounts make transitions and portal cleanup observable.
const panel = createUiTestRoot();
let mounted = false;

// System flows exercise the real provider, including its async dictionary load.
const renderPanel = (node: ReactElement) => panel.mount(<I18nProvider language="zh-CN">{node}</I18nProvider>, null);

export async function mount(node: ReactElement): Promise<HTMLDivElement> {
  if (mounted) throw new Error('Unmount the previous panel before mounting a new one');
  mounted = true;
  return renderPanel(node);
}

export async function rerender(node: ReactElement): Promise<void> {
  if (!mounted) throw new Error('No mounted panel');
  await renderPanel(node);
}

export async function unmount(): Promise<void> {
  mounted = false;
  await panel.unmount();
}

export async function pressEscape(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
    );
  });
}

export async function setInputValue(el: HTMLInputElement | null, value: string | number): Promise<void> {
  expect(el).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, String(value));
    el!.dispatchEvent(new Event('input', { bubbles: true }));
    el!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  startLobbyDiscovery.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
  useAppStore.getState().setBootDecision({
    mode: 'instant-restore',
    skipSplash: true,
    manifestHash: 'test-hash',
    targetState: {
      schemaVersion: 2,
      appVersion: APP_BUILD_VERSION,
      manifestHash: 'test-hash',
      savedAtMs: 1_700_000_000_000,
      screen: 'menu',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 3,
      hadCompletedInitialLoad: true,
    },
  });
});

afterEach(async () => {
  try {
    await unmount();
    useAppStore.getState().resetStore();
  } finally {
    if (vi.isFakeTimers()) vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
