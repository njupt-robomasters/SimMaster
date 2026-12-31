// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { OPEN_SOURCE_ASSET_ATTRIBUTIONS } from '../SystemAboutTab';
import { SystemPreferencesPage } from '../SystemPreferencesPage';

const mountedRoots: Array<{ root: Root; el: HTMLDivElement }> = [];

async function mount(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): Promise<HTMLDivElement> {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(React.createElement(I18nProvider, { language, children: node }));
  });
  mountedRoots.push({ root, el });
  return el;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!;
    act(() => {
      entry.root.unmount();
    });
    entry.el.remove();
  }
  useAppStore.getState().closeAllOverlays();
  useAppStore.getState().setSystemPreferencesTab('general');
  useAppStore.getState().setLanguage('zh-CN');
  vi.unstubAllGlobals();
});

describe('SystemPreferencesPage About Tab & MainMenuPanel jump link', () => {
  it('renders open-source & authorized asset attributions in order with Born of Fire and South China Tigers logos', async () => {
    expect(OPEN_SOURCE_ASSET_ATTRIBUTIONS.map((item) => item.id)).toEqual([
      'arena',
      'wheel_leg',
      'tunnel_sentry',
      'bgm_robot_heart',
    ]);

    const el = await mount(<SystemPreferencesPage onClose={() => {}} defaultTab="about" />);
    const panel = el.querySelector('[data-system-tab-panel="about"]');
    expect(panel).not.toBeNull();

    const cards = Array.from(panel!.querySelectorAll<HTMLElement>('[data-oss-attribution]'));
    expect(cards.map((c) => c.getAttribute('data-oss-attribution'))).toEqual([
      'arena',
      'wheel_leg',
      'tunnel_sentry',
      'bgm_robot_heart',
    ]);

    expect(cards[0].textContent).toContain('DJI / RoboMaster 组委会');
    expect(cards[0].textContent).toContain('https://bbs.robomaster.com/article/1970956');
    expect(cards[0].textContent).toContain('CC BY-NC-SA 4.0');
    expect(cards[0].querySelector('img[data-oss-logo]')).toBeNull();

    expect(cards[1].textContent).toContain('Born of Fire');
    expect(cards[1].textContent).toContain('https://bbs.robomaster.com/article/1938192');
    expect(cards[1].textContent).toContain('CC BY-NC-SA 4.0');
    expect(cards[1].querySelector<HTMLImageElement>('img[data-oss-logo="wheel_leg"]')?.getAttribute('src')).toBe(
      './assets/images/credits/born-of-fire.png',
    );

    expect(cards[2].textContent).toContain('华南虎战队');
    expect(cards[2].textContent).toContain('Potential');
    expect(cards[2].textContent).not.toContain('RMLAB');
    expect(cards[2].textContent).toContain('https://bbs.robomaster.com/article/1969791');
    expect(cards[2].textContent).toContain('CC BY-NC-SA 4.0');
    expect(cards[2].querySelector<HTMLImageElement>('img[data-oss-logo="tunnel_sentry"]')?.getAttribute('src')).toBe(
      './assets/images/credits/south-china-tigers.png',
    );

    expect(cards[3].textContent).toContain('机甲之心');
    expect(cards[3].textContent).toContain('华南理工大学 · 华南虎战队 · RoboSouls');
    expect(cards[3].textContent).toContain('已获授权');
    expect(cards[3].querySelector<HTMLImageElement>('img[data-oss-logo="bgm_robot_heart"]')?.getAttribute('src')).toBe(
      './assets/images/credits/south-china-tigers.png',
    );

    expect(panel!.textContent).toContain('MIT License');
    expect(panel!.textContent).toContain('SimMaster 机甲全栈模拟器');
    expect(panel!.textContent).toContain('赛场对战 · 电控 · 算法一体化模拟');
  });

  it.each(['zh-CN', 'en-US'] as const)('keeps attribution links and icons inside their cards in %s', async language => {
    const page = await mount(<SystemPreferencesPage onClose={() => {}} defaultTab="about" />, language);
    const expectedUrls = OPEN_SOURCE_ASSET_ATTRIBUTIONS.map((item) => item.url).filter(
      (url): url is string => Boolean(url),
    );
    const links = page.querySelectorAll<HTMLAnchorElement>('[data-oss-attribution] a');
    expect(links).toHaveLength(expectedUrls.length);
    links.forEach((link, index) => {
      expect(link.href).toBe(expectedUrls[index]);
      expect(link.textContent).toBe(link.href);
      expect(link.classList.contains('max-w-full')).toBe(true);
      expect(link.querySelector('span')?.classList.contains('[overflow-wrap:anywhere]')).toBe(true);
      expect(link.querySelector('svg')?.classList.contains('shrink-0')).toBe(true);
    });
  });

  it('clicking bottom-left version/attribution area on MainMenuPanel opens System Preferences directly to the About tab', async () => {
    const el = await mount(<MainMenuPanel />);
    const btn = el.querySelector<HTMLButtonElement>('[data-open-about-btn]');
    expect(btn).not.toBeNull();
    expect(el.querySelector('[data-open-source-footer]')).not.toBeNull();

    act(() => {
      btn!.click();
    });

    const st = useAppStore.getState();
    expect(st.openOverlays.settings).toBe(true);
    expect(st.settingsOverlayMode).toBe('system-preferences');
    expect(st.systemPreferencesTab).toBe('about');

    // Mounting SystemPreferencesPage without defaultTab follows store.systemPreferencesTab === 'about'
    const prefsEl = await mount(<SystemPreferencesPage onClose={() => {}} />);
    expect(prefsEl.querySelector('[data-system-tab-panel="about"]')).not.toBeNull();
    expect(
      prefsEl.querySelector('[data-system-tab="about"]')?.getAttribute('aria-selected'),
    ).toBe('true');
  });
});
