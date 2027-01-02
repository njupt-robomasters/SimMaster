// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import bornOfFire from '@/assets/images/credits/born-of-fire.png';
import southChinaTigers from '@/assets/images/credits/south-china-tigers.png';
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { OPEN_SOURCE_ASSET_ATTRIBUTIONS } from '../SystemAboutTab';
import { SystemPreferencesPage } from '../SystemPreferencesPage';

const mountedRoots: Array<{ root: Root; el: HTMLDivElement }> = [];

// jsdom does not decode images. Reverse the PNG row filters for just the alpha
// bytes of these non-interlaced 8-bit RGBA assets, independent of compression.
function readLogoAlpha(filename: string): Uint8Array {
  const png = readFileSync(resolve(__dirname, '../../../assets/images/credits', filename));
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect([width, height, png[24], png[25], png[28]]).toEqual([256, 256, 8, 6, 0]);
  const chunks = [];
  for (let i = 8; i < png.length; ) {
    const size = png.readUInt32BE(i);
    if (png.toString('ascii', i + 4, i + 8) === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + size));
    i += size + 12;
  }
  const rows = inflateSync(Buffer.concat(chunks));
  const stride = 1 + 4 * width;
  expect(rows.length).toBe(stride * height);
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const filter = rows[y * stride];
    if (filter > 4) throw new Error(`Invalid PNG filter ${filter} in ${filename}`);
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const left = x ? alpha[i - 1] : 0;
      const up = y ? alpha[i - width] : 0;
      const corner = x && y ? alpha[i - width - 1] : 0;
      const p = left + up - corner;
      const a = Math.abs(p - left);
      const b = Math.abs(p - up);
      const c = Math.abs(p - corner);
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      const prediction = [0, left, up, (left + up) >> 1, paeth][filter];
      alpha[i] = rows[y * stride + 4 * (x + 1)] + prediction;
    }
  }
  return alpha;
}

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
  it.each(['born-of-fire.png', 'south-china-tigers.png'])('ships %s with transparent corners and soft edges', filename => {
    const alpha = readLogoAlpha(filename);
    expect([alpha[0], alpha[255], alpha.at(-256), alpha.at(-1)]).toEqual([0, 0, 0, 0]);
    expect(alpha).toContain(255);
    expect(new Set(alpha).size).toBeGreaterThan(128);
  });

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
      bornOfFire,
    );

    expect(cards[2].textContent).toContain('华南虎战队');
    expect(cards[2].textContent).toContain('Potential');
    expect(cards[2].textContent).not.toContain('RMLAB');
    expect(cards[2].textContent).toContain('https://bbs.robomaster.com/article/1969791');
    expect(cards[2].textContent).toContain('CC BY-NC-SA 4.0');
    expect(cards[2].querySelector<HTMLImageElement>('img[data-oss-logo="tunnel_sentry"]')?.getAttribute('src')).toBe(
      southChinaTigers,
    );

    expect(cards[3].textContent).toContain('机甲之心');
    expect(cards[3].textContent).toContain('华南理工大学 · 华南虎战队 · RoboSouls');
    expect(cards[3].textContent).toContain('已获授权');
    expect(cards[3].querySelector<HTMLImageElement>('img[data-oss-logo="bgm_robot_heart"]')?.getAttribute('src')).toBe(
      southChinaTigers,
    );

    expect(panel!.textContent).toContain('MIT License');
    expect(panel!.textContent).toContain('SimMaster 机甲全栈模拟器');
    expect(panel!.textContent).toContain('赛场对战 · 电控 · 算法一体化模拟');
  });

  it.each(['zh-CN', 'en-US'] as const)('keeps each %s license above the text and transparent logo', async language => {
    const page = await mount(<SystemPreferencesPage onClose={() => {}} defaultTab="about" />, language);
    const cards = page.querySelectorAll('[data-oss-attribution]');
    expect(cards).toHaveLength(4);
    cards.forEach((card, index) => {
      const item = OPEN_SOURCE_ASSET_ATTRIBUTIONS[index];
      const header = card.querySelector(':scope > header');
      const license = header?.querySelector(':scope > [data-oss-license]');
      expect(header?.firstElementChild?.textContent).toBe(language === 'en-US' ? item.badgeEn : item.badgeZh);
      expect(header?.classList.contains('w-full')).toBe(true);
      expect(header?.classList.contains('justify-between')).toBe(true);
      expect(header?.lastElementChild).toBe(license);
      expect(license?.textContent).toBe(language === 'en-US' ? item.licenseEn : item.licenseZh);
      expect(license?.classList.contains('shrink-0')).toBe(true);
      const body = header?.nextElementSibling;
      expect(body?.firstElementChild?.textContent).toContain(language === 'en-US' ? item.titleEn : item.titleZh);
      if (item.logoPath) {
        const logo = body?.querySelector(':scope > img[data-oss-logo]');
        expect(logo?.getAttribute('src')).toBe(item.logoPath);
        expect(body?.className).not.toMatch(/bg-|border|shadow/);
        expect(logo?.className).not.toMatch(/bg-|border|shadow/);
      }
    });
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
