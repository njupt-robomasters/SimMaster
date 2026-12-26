// @vitest-environment jsdom
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_FALLBACK_SPLASHES,
  I18nProvider,
  SPLASH_LAST_STORAGE_PREFIX,
  getLastShownSplash,
  isSplashEnabledForLanguage,
  loadSplashSlogans,
  parseSplashLines,
  pickRandomSplash,
  rememberShownSplash,
  resetSplashSlogansStateForTests,
} from '@/i18n';
import { useAppStore } from '@/store';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const ZH_SPLASH_PATH = path.join(ASSETS_DIR, 'i18n', 'splashes.zh-CN.txt');
const EN_SPLASH_PATH = path.join(ASSETS_DIR, 'i18n', 'splashes.en-US.txt');
const MANIFEST_PATH = path.join(ASSETS_DIR, 'manifest.json');

const EXPECTED_ZH_SLOGANS = [
  '车还没造？没关系，先仿真 7000 次',
  '七分钟？7000 次',
  '看看你的 50W 机器人',
  '根本没有这样的机器人',
  '可曾听说，初心高于什么？',
  '☁️🎺 是谁',
  '源神，启动！',
  '天才 = 1% 的灵感 + 99% 的 Token',
  '哇，有这么好的模拟器，不早点告诉我',
  '一个舞台，等一群人',
  '98% 被打败，100% 收获成长',
  '懂你意思',
  '只要学得足够慢，就可以什么都不学',
  '别问，问就是 Vibe Coding 手搓的',
  '陪你调车的 TA 还在吗？',
  '后来，你再也没有和那群人通宵过',
  '实验室的灯还亮着，只是换了一批人',
  '青春没有重赛，但这里可以重开一局',
  '别问，再问删了',
  '我的新装甲板呢？',
  '我们进度完蛋了😭',
];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

async function mountMainMenu(language: 'zh-CN' | 'en-US'): Promise<HTMLDivElement> {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  await act(async () => {
    root!.render(
      React.createElement(
        I18nProvider,
        {
          language,
          loadDictionary: async () => ({}),
          children: React.createElement(MainMenuPanel),
        },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return hostEl;
}

function unmountMainMenu(): void {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
}

beforeEach(() => {
  resetSplashSlogansStateForTests();
  useAppStore.getState().resetStore();
});

afterEach(() => {
  unmountMainMenu();
  vi.restoreAllMocks();
  resetSplashSlogansStateForTests();
  useAppStore.getState().resetStore();
});

describe('splashSlogans parser, random picker & asset manifest contract', () => {
  it('parseSplashLines strips BOM, handles LF/CRLF, ignores blank & # comment lines, and deduplicates', () => {
    const raw = [
      '\uFEFF# comment header',
      '   # indented comment',
      '',
      '  第一句标语  ',
      '第二句标语',
      '   ',
      '第一句标语',
      '第三句标语',
    ].join('\r\n');

    expect(parseSplashLines(raw)).toEqual(['第一句标语', '第二句标语', '第三句标语']);
    expect(parseSplashLines('# only comments\n\n   \n')).toEqual([]);
  });

  it('pickRandomSplash avoids immediate repeat when list length > 1 and handles edge cases cleanly', () => {
    expect(pickRandomSplash([])).toBe(BUILTIN_FALLBACK_SPLASHES['zh-CN'][0]);
    expect(pickRandomSplash(['唯一标语'], { previous: '唯一标语' })).toBe('唯一标语');

    const pair = ['标语 A', '标语 B'];
    for (let i = 0; i < 20; i += 1) {
      expect(pickRandomSplash(pair, { previous: '标语 A' })).toBe('标语 B');
      expect(pickRandomSplash(pair, { previous: '标语 B' })).toBe('标语 A');
    }

    const trio = ['一', '二', '三'];
    expect(pickRandomSplash(trio, { previous: '一', random: () => 0 })).toBe('二');
    expect(pickRandomSplash(trio, { previous: '一', random: () => 0.99 })).toBe('三');
  });

  it('ships curated Chinese splashes.zh-CN.txt (no splashes.en-US.txt) and indexes it cleanly in assets/manifest.json', () => {
    expect(fs.existsSync(ZH_SPLASH_PATH)).toBe(true);
    expect(fs.existsSync(EN_SPLASH_PATH)).toBe(false);

    const rawText = fs.readFileSync(ZH_SPLASH_PATH, 'utf8');
    const canonicalLfBuf = Buffer.from(rawText.replace(/\r\n/g, '\n'), 'utf8');
    const parsed = parseSplashLines(rawText);
    expect(parsed).toEqual(EXPECTED_ZH_SLOGANS);

    const expectedSha = crypto.createHash('sha256').update(canonicalLfBuf).digest('hex');
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      totalBytes: number;
      bundles: Record<string, { fileCount: number; totalBytes: number }>;
      files: Array<{
        path: string;
        sizeBytes: number;
        sha256: string;
        contentType: string;
        bundleId: string;
        stage: number;
        compression: string;
      }>;
    };

    const entry = manifest.files.find((f) => f.path === 'i18n/splashes.zh-CN.txt');
    expect(entry).toBeDefined();
    expect(entry).toEqual({
      path: 'i18n/splashes.zh-CN.txt',
      sizeBytes: canonicalLfBuf.byteLength,
      sha256: expectedSha,
      contentType: 'text/plain',
      bundleId: 'core',
      stage: 0,
      compression: 'none',
    });
    expect(manifest.files.some((f) => f.path === 'i18n/splashes.en-US.txt')).toBe(false);

    const coreFiles = manifest.files.filter((f) => f.bundleId === 'core');
    expect(manifest.bundles.core.fileCount).toBe(coreFiles.length);
    expect(manifest.bundles.core.totalBytes).toBe(
      coreFiles.reduce((acc, f) => acc + f.sizeBytes, 0),
    );
    expect(manifest.totalBytes).toBe(manifest.files.reduce((acc, f) => acc + f.sizeBytes, 0));
  });

  it('loadSplashSlogans loads zh-CN with offline fallback and skips network entirely for en-US', async () => {
    expect(isSplashEnabledForLanguage('zh-CN')).toBe(true);
    expect(isSplashEnabledForLanguage('en-US')).toBe(false);

    const fetchSpy = vi.fn(async () => new Response('# header\n甲\n乙\n', { status: 200 }));
    const zhList = await loadSplashSlogans('zh-CN', {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(zhList).toEqual(['甲', '乙']);
    expect(fetchSpy).toHaveBeenCalledWith('./assets/i18n/splashes.zh-CN.txt');

    // en-US never fetches and returns empty
    fetchSpy.mockClear();
    const enList = await loadSplashSlogans('en-US', {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(enList).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Offline cache fallback when fetch throws
    const offlineList = await loadSplashSlogans('zh-CN', {
      fetchImpl: vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
      readFallbackText: async () => '离线标语 A\n离线标语 B\n',
    });
    expect(offlineList).toEqual(['离线标语 A', '离线标语 B']);

    // Silent built-in default fallback when both fetch and offline cache fail
    const defaultList = await loadSplashSlogans('zh-CN', {
      fetchImpl: vi.fn(async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch,
      readFallbackText: async () => null,
    });
    expect(defaultList).toEqual(BUILTIN_FALLBACK_SPLASHES['zh-CN']);
  });
});

describe('MainMenuPanel splash slogans UX (Chinese-only, click-to-cycle, no immediate repeat)', () => {
  it('renders a valid splash slogan in zh-CN, cycles on click without immediate repeat, and avoids repeating across remounts & refreshes', async () => {
    const rawTxt = fs.readFileSync(ZH_SPLASH_PATH, 'utf8');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('splashes.zh-CN.txt')) {
        return new Response(rawTxt, { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
      return new Response('Not Found', { status: 404 });
    });

    // Seed previous slogan as if before a browser refresh
    const preRefreshSlogan = EXPECTED_ZH_SLOGANS[0];
    rememberShownSplash('zh-CN', preRefreshSlogan);

    const container = await mountMainMenu('zh-CN');

    expect(fetchSpy).toHaveBeenCalledWith('./assets/i18n/splashes.zh-CN.txt');
    const splashBtn = container.querySelector<HTMLButtonElement>('[data-main-menu-splash]');
    expect(splashBtn).not.toBeNull();
    expect(splashBtn!.title).toBe('点击换一句');

    const firstShown = splashBtn!.textContent?.trim() ?? '';
    expect(EXPECTED_ZH_SLOGANS).toContain(firstShown);
    expect(firstShown).not.toBe(preRefreshSlogan);

    // Click to cycle several times -> every click MUST produce a valid slogan distinct from the previous one
    let prev = firstShown;
    for (let i = 0; i < 6; i += 1) {
      act(() => {
        splashBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      const next = splashBtn!.textContent?.trim() ?? '';
      expect(EXPECTED_ZH_SLOGANS).toContain(next);
      expect(next).not.toBe(prev);
      prev = next;
    }

    // Navigating away & remounting MainMenuPanel synchronously picks a different slogan without re-fetching
    const fetchesBeforeRemount = fetchSpy.mock.calls.length;
    unmountMainMenu();
    const remounted = await mountMainMenu('zh-CN');
    const remountBtn = remounted.querySelector<HTMLButtonElement>('[data-main-menu-splash]');
    expect(remountBtn).not.toBeNull();
    const remountShown = remountBtn!.textContent?.trim() ?? '';
    expect(EXPECTED_ZH_SLOGANS).toContain(remountShown);
    expect(remountShown).not.toBe(prev);
    expect(fetchSpy.mock.calls.length).toBe(fetchesBeforeRemount);
    expect(getLastShownSplash('zh-CN')).toBe(remountShown);
    expect(window.sessionStorage.getItem(`${SPLASH_LAST_STORAGE_PREFIX}zh-CN`)).toBe(remountShown);
  });

  it('never flashes default fallback before showing the single loaded slogan on a cold browser refresh', async () => {
    const rawTxt = fs.readFileSync(ZH_SPLASH_PATH, 'utf8');
    let resolveFetch!: (res: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    rememberShownSplash('zh-CN', EXPECTED_ZH_SLOGANS[0]);

    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);

    act(() => {
      root!.render(
        React.createElement(I18nProvider, {
          language: 'zh-CN',
          loadDictionary: async () => ({}),
          children: React.createElement(MainMenuPanel),
        }),
      );
    });

    // While splashes.zh-CN.txt is still in-flight, button reserves height without flashing fallback slogan
    const splashBtn = hostEl.querySelector<HTMLButtonElement>('[data-main-menu-splash]');
    expect(splashBtn).not.toBeNull();
    expect(splashBtn!.textContent?.trim()).toBe('');

    await act(async () => {
      resolveFetch(new Response(rawTxt, { status: 200, headers: { 'Content-Type': 'text/plain' } }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const shown = splashBtn!.textContent?.trim() ?? '';
    expect(EXPECTED_ZH_SLOGANS).toContain(shown);
    expect(shown).not.toBe(EXPECTED_ZH_SLOGANS[0]);
  });

  it('does NOT render any splash slogan line or fetch splash files in en-US locale', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response('should not be called', { status: 200 });
    });

    const container = await mountMainMenu('en-US');

    expect(container.querySelector('[data-main-menu-splash]')).toBeNull();
    expect(container.textContent).not.toContain('7,000 simulations');
    expect(container.textContent).not.toContain('先仿真 7000 次');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
