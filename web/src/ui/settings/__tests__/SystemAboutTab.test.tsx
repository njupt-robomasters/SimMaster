// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { OPEN_SOURCE_ASSET_ATTRIBUTIONS } from '../SystemAboutTab';
import { SystemPreferencesPage } from '../SystemPreferencesPage';

const mountedRoots: Array<{ root: Root; el: HTMLDivElement }> = [];

function mount(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): HTMLDivElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => {
    root.render(React.createElement(I18nProvider, { language, children: node }));
  });
  mountedRoots.push({ root, el });
  return el;
}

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
});

describe('SystemPreferencesPage About Tab & MainMenuPanel jump link', () => {
  it('renders open-source asset attributions strictly in order: Official Arena -> Wheel-Legged Infantry -> Tunnel Sentry', () => {
    expect(OPEN_SOURCE_ASSET_ATTRIBUTIONS.map((item) => item.id)).toEqual([
      'arena',
      'wheel_leg',
      'tunnel_sentry',
    ]);

    const el = mount(<SystemPreferencesPage onClose={() => {}} defaultTab="about" />);
    const panel = el.querySelector('[data-system-tab-panel="about"]');
    expect(panel).not.toBeNull();

    const cards = Array.from(panel!.querySelectorAll<HTMLElement>('[data-oss-attribution]'));
    expect(cards.map((c) => c.getAttribute('data-oss-attribution'))).toEqual([
      'arena',
      'wheel_leg',
      'tunnel_sentry',
    ]);

    expect(cards[0].textContent).toContain('DJI / RoboMaster 组委会');
    expect(cards[0].textContent).toContain('https://bbs.robomaster.com/article/1970956');
    expect(cards[0].textContent).toContain('CC BY-NC-SA 4.0');

    expect(cards[1].textContent).toContain('Born of Fire');
    expect(cards[1].textContent).toContain('https://bbs.robomaster.com/article/1938192');
    expect(cards[1].textContent).toContain('CC BY-NC-SA 4.0');

    expect(cards[2].textContent).toContain('华南虎战队');
    expect(cards[2].textContent).toContain('Potential');
    expect(cards[2].textContent).not.toContain('RMLAB');
    expect(cards[2].textContent).toContain('https://bbs.robomaster.com/article/1969791');
    expect(cards[2].textContent).toContain('CC BY-NC-SA 4.0');

    expect(panel!.textContent).toContain('MIT License');
  });

  it('clicking bottom-left version/attribution area on MainMenuPanel opens System Preferences directly to the About tab', () => {
    const el = mount(<MainMenuPanel />);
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
    const prefsEl = mount(<SystemPreferencesPage onClose={() => {}} />);
    expect(prefsEl.querySelector('[data-system-tab-panel="about"]')).not.toBeNull();
    expect(
      prefsEl.querySelector('[data-system-tab="about"]')?.getAttribute('aria-selected'),
    ).toBe('true');
  });
});
