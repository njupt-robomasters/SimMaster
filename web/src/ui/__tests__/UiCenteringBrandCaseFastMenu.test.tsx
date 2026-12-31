// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type SupportedLanguage } from '@/i18n';
import { useAppStore } from '@/store';
import { PageBreadcrumbBar, resolvePageBreadcrumbEyebrow } from '@/ui/common/PageBreadcrumbBar';
import { DeliveryCountdownBanner } from '@/ui/hud/overlays/DeliveryCountdownBanner';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';
import {
  menuSubpagePreloader,
  preloadMenuSubpages,
  scheduleMenuSubpagePreload,
} from '@/ui/panels/menuSubpagePreload';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function renderWithI18n(el: React.ReactElement, language: SupportedLanguage = 'zh-CN'): string {
  return renderToStaticMarkup(<I18nProvider language={language}>{el}</I18nProvider>);
}

function walkTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...walkTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extracts JSX opening tags (`<tag ...>`) cleanly enough to inspect co-located `className`
 * and inline `style` attributes on the same element.
 */
function extractJsxOpeningTags(source: string): string[] {
  const tags: string[] = [];
  let i = 0;
  while (i < source.length) {
    if (source[i] === '<' && /[A-Za-z]/.test(source[i + 1] ?? '')) {
      const start = i;
      let braceDepth = 0;
      let inSingle = false;
      let inDouble = false;
      let inTemplate = false;
      i += 1;
      while (i < source.length) {
        const ch = source[i];
        const prev = source[i - 1];
        if (inSingle) {
          if (ch === "'" && prev !== '\\') inSingle = false;
        } else if (inDouble) {
          if (ch === '"' && prev !== '\\') inDouble = false;
        } else if (inTemplate) {
          if (ch === '`' && prev !== '\\') inTemplate = false;
        } else if (ch === "'") {
          inSingle = true;
        } else if (ch === '"') {
          inDouble = true;
        } else if (ch === '`') {
          inTemplate = true;
        } else if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
        } else if (ch === '>' && braceDepth === 0) {
          tags.push(source.slice(start, i + 1));
          break;
        }
        i += 1;
      }
    }
    i += 1;
  }
  return tags;
}

describe('1. DeliveryCountdownBanner Centering & Full-UI Double-Translate Guard', () => {
  it('centers DeliveryCountdownBanner via left-1/2 + inline translateX(-50%) scale(...) without Tailwind -translate-x-1/2', () => {
    for (const hudScale of [1, 0.75, 1.25]) {
      const html = renderToStaticMarkup(
        React.createElement(DeliveryCountdownBanner, {
          delivery: { kind: 'hp', remainingSeconds: 5.2, totalSeconds: 6, amount: 250 },
          hudScale,
        }),
      );
      const outerTag = html.match(/<div[^>]*data-remote-delivery-banner[^>]*>/)?.[0] ?? '';
      expect(outerTag).toContain('left-1/2');
      expect(outerTag).not.toContain('-translate-x-1/2');
      expect(outerTag).toContain(`transform:translateX(-50%) scale(${hudScale})`);
      expect(outerTag).toContain('transform-origin:top center');
      expect(outerTag).toContain(`top:${Math.round(244 * hudScale)}px`);
    }
  });

  it('static source scan: no element in web/src/ui/ mixes Tailwind translate-x/y classes with inline style.transform translate', () => {
    const uiDir = path.resolve(__dirname, '..');
    const files = walkTsxFiles(uiDir);
    expect(files.length).toBeGreaterThan(20);

    const violations: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const tag of extractJsxOpeningTags(source)) {
        const hasTwTranslateX = /\b-?translate-x-/.test(tag);
        const hasTwTranslateY = /\b-?translate-y-/.test(tag);
        const hasInlineTransformTranslateX = /transform\s*:[^}]*translateX\s*\(/.test(tag);
        const hasInlineTransformTranslateY = /transform\s*:[^}]*translateY\s*\(/.test(tag);
        const hasInlineTransformTranslate2d = /transform\s*:[^}]*translate\s*\(/.test(tag);

        if (
          (hasTwTranslateX && (hasInlineTransformTranslateX || hasInlineTransformTranslate2d)) ||
          (hasTwTranslateY && (hasInlineTransformTranslateY || hasInlineTransformTranslate2d))
        ) {
          violations.push(`${path.relative(uiDir, file)} -> ${tag.slice(0, 140)}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

describe('2. Exact Mixed-Case Brand "SimMaster" Across All Sub-Pages & Static Scan', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  it('renders exact mixed-case "SimMaster" without Tailwind uppercase on PageBreadcrumbBar across SoloSetupPanel, LobbyRoomBrowserView, and SystemPreferencesPage', () => {
    const pages: Array<{ name: string; html: string }> = [
      { name: 'SoloSetupPanel (zh-CN)', html: renderWithI18n(<SoloSetupPanel />, 'zh-CN') },
      { name: 'SoloSetupPanel (en-US)', html: renderWithI18n(<SoloSetupPanel />, 'en-US') },
      {
        name: 'LobbyRoomBrowserView (zh-CN)',
        html: renderWithI18n(<UnifiedMultiplayerLobby />, 'zh-CN'),
      },
      {
        name: 'SystemPreferencesPage (zh-CN)',
        html: renderWithI18n(<SystemPreferencesPage onClose={() => {}} />, 'zh-CN'),
      },
      {
        name: 'PageBreadcrumbBar clickable eyebrow branch',
        html: renderWithI18n(
          <PageBreadcrumbBar
            breadcrumbTrail="SIMMASTER / START MATCH"
            pageTitle="Start Match"
            showBackButton={false}
            onBack={() => {}}
          />,
          'en-US',
        ),
      },
    ];

    for (const page of pages) {
      const eyebrowMatch = page.html.match(
        /<(div|button)([^>]*data-page-breadcrumb-eyebrow[^>]*)>([^<]*)<\/\1>/,
      );
      expect(eyebrowMatch, `${page.name} must render [data-page-breadcrumb-eyebrow]`).not.toBeNull();
      const attrs = eyebrowMatch![2];
      const text = eyebrowMatch![3].trim();
      expect(text, `${page.name} eyebrow text`).toBe('SimMaster');
      expect(attrs, `${page.name} eyebrow must NOT apply CSS uppercase`).not.toMatch(/\buppercase\b/);
      expect(page.html, `${page.name} must not render SIMMASTER`).not.toContain('SIMMASTER');
    }

    expect(resolvePageBreadcrumbEyebrow(undefined, '开始比赛')).toBe('SimMaster');
    expect(resolvePageBreadcrumbEyebrow('SIMMASTER  /  START MATCH', 'Start Match')).toBe(
      'SimMaster',
    );
    expect(resolvePageBreadcrumbEyebrow('simmaster / 加入比赛', '加入比赛')).toBe('SimMaster');
  });

  it('static source scan: no user-visible UI or asset overlay source renders literal "SIMMASTER"', () => {
    const srcRoot = path.resolve(__dirname, '../..');
    const scanDirs = [path.join(srcRoot, 'ui'), path.join(srcRoot, 'assets')];
    const violations: string[] = [];

    for (const dir of scanDirs) {
      for (const file of walkTsxFiles(dir)) {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (!line.includes('SIMMASTER')) return;
          // Exclude internal global/env/storage constants
          if (/__SIMMASTER|VITE_SIMMASTER|SIMMASTER_/.test(line)) return;
          violations.push(`${path.relative(srcRoot, file)}:${idx + 1}: ${line.trim()}`);
        });
      }
    }

    expect(violations).toEqual([]);
  });

  it('sets web/index.html page title and MainMenuPanel lockup to SimMaster 机甲全栈模拟器 without ROBOMASTER logo', () => {
    const indexHtmlPath = path.resolve(__dirname, '../../../index.html');
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    expect(indexHtml).toContain('<title>SimMaster 机甲全栈模拟器</title>');
    expect(indexHtml).toContain('href="./assets/images/brand/app-icon.png"');

    const zhMenuHtml = renderWithI18n(<MainMenuPanel />, 'zh-CN');
    expect(zhMenuHtml).toContain('data-brand-tagline');
    expect(zhMenuHtml).toContain('机甲全栈模拟器');
    expect(zhMenuHtml).toContain('data-brand-subtitle');
    expect(zhMenuHtml).toContain('赛场对战 · 电控 · 算法一体化模拟');
    expect(zhMenuHtml).toContain('SimMaster');
    expect(zhMenuHtml).toContain('images/brand/wordmark-white.svg');
    expect(zhMenuHtml).not.toContain('ROBOMASTER');
    expect(zhMenuHtml).not.toContain('emblem.png');
    expect(zhMenuHtml.indexOf('机甲全栈模拟器')).toBeLessThan(zhMenuHtml.indexOf('SimMaster'));
    expect(zhMenuHtml.indexOf('SimMaster')).toBeLessThan(zhMenuHtml.indexOf('赛场对战 · 电控 · 算法一体化模拟'));

    const enMenuHtml = renderWithI18n(<MainMenuPanel />, 'en-US');
    expect(enMenuHtml).toContain('Full-Stack RoboMaster Simulator');
    expect(enMenuHtml).toContain('Arena Combat · MCU · Algorithm Simulation');
    expect(enMenuHtml).not.toContain('ROBOMASTER');
    expect(enMenuHtml.indexOf('Full-Stack RoboMaster Simulator')).toBeLessThan(
      enMenuHtml.indexOf('SimMaster'),
    );
    expect(enMenuHtml.indexOf('SimMaster')).toBeLessThan(
      enMenuHtml.indexOf('Arena Combat · MCU · Algorithm Simulation'),
    );
  });
});

describe('3. Menu Sub-Page Chunk Preloading (Idle Schedule + Hover/Focus)', () => {
  let hostEl: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
  });

  it('scheduleMenuSubpagePreload uses requestIdleCallback(timeout: 300) when available and cancels cleanly', () => {
    const capturedCbs: Array<() => void> = [];
    let capturedOpts: { timeout?: number } | undefined;
    const cancelSpy = vi.fn();
    const originalRic = (window as unknown as Record<string, unknown>).requestIdleCallback;
    const originalCic = (window as unknown as Record<string, unknown>).cancelIdleCallback;

    (window as unknown as Record<string, unknown>).requestIdleCallback = vi.fn(
      (cb: () => void, opts?: { timeout?: number }) => {
        capturedCbs.push(cb);
        capturedOpts = opts;
        return 42;
      },
    );
    (window as unknown as Record<string, unknown>).cancelIdleCallback = cancelSpy;

    try {
      const runSpy = vi.fn();
      const cancel = scheduleMenuSubpagePreload(runSpy);
      expect(capturedOpts).toEqual({ timeout: 300 });
      expect(capturedCbs).toHaveLength(1);
      expect(runSpy).not.toHaveBeenCalled();

      capturedCbs[0]();
      expect(runSpy).toHaveBeenCalledTimes(1);

      cancel();
      expect(cancelSpy).toHaveBeenCalledWith(42);
    } finally {
      (window as unknown as Record<string, unknown>).requestIdleCallback = originalRic;
      (window as unknown as Record<string, unknown>).cancelIdleCallback = originalCic;
    }
  });

  it('scheduleMenuSubpagePreload falls back to setTimeout(80ms) and preloadMenuSubpages warms all 4 chunks', async () => {
    vi.useFakeTimers();
    const originalRic = (window as unknown as Record<string, unknown>).requestIdleCallback;
    (window as unknown as Record<string, unknown>).requestIdleCallback = undefined;

    const soloSpy = vi.spyOn(menuSubpagePreloader, 'soloSetup').mockResolvedValue(undefined);
    const lobbySpy = vi
      .spyOn(menuSubpagePreloader, 'unifiedMultiplayerLobby')
      .mockResolvedValue(undefined);
    const settingsSpy = vi
      .spyOn(menuSubpagePreloader, 'settingsOverlay')
      .mockResolvedValue(undefined);
    const identitySpy = vi
      .spyOn(menuSubpagePreloader, 'identityModal')
      .mockResolvedValue(undefined);

    try {
      const cancel = scheduleMenuSubpagePreload();
      expect(soloSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(80);
      await Promise.resolve();

      expect(soloSpy).toHaveBeenCalledTimes(1);
      expect(lobbySpy).toHaveBeenCalledTimes(1);
      expect(settingsSpy).toHaveBeenCalledTimes(1);
      expect(identitySpy).toHaveBeenCalledTimes(1);
      cancel();

      await preloadMenuSubpages();
      expect(soloSpy).toHaveBeenCalledTimes(2);
    } finally {
      (window as unknown as Record<string, unknown>).requestIdleCallback = originalRic;
    }
  });

  it('MainMenuPanel triggers targeted chunk preload immediately on hover/focus of 开始比赛, 加入比赛, and 系统设置', () => {
    const soloSpy = vi.spyOn(menuSubpagePreloader, 'soloSetup').mockResolvedValue(undefined);
    const lobbySpy = vi
      .spyOn(menuSubpagePreloader, 'unifiedMultiplayerLobby')
      .mockResolvedValue(undefined);
    const settingsSpy = vi
      .spyOn(menuSubpagePreloader, 'settingsOverlay')
      .mockResolvedValue(undefined);
    const identitySpy = vi
      .spyOn(menuSubpagePreloader, 'identityModal')
      .mockResolvedValue(undefined);

    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);

    act(() => {
      root!.render(
        <I18nProvider language="zh-CN">
          <MainMenuPanel />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(hostEl.querySelectorAll<HTMLButtonElement>('nav button'));
    const startBtn = buttons.find((b) => b.textContent?.includes('开始比赛'));
    const joinBtn = buttons.find((b) => b.textContent?.includes('加入比赛'));
    const settingsBtn = buttons.find((b) => b.textContent?.includes('系统设置'));

    expect(startBtn).toBeTruthy();
    expect(joinBtn).toBeTruthy();
    expect(settingsBtn).toBeTruthy();

    act(() => {
      startBtn!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    expect(soloSpy).toHaveBeenCalledTimes(1);

    act(() => {
      startBtn!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(soloSpy).toHaveBeenCalledTimes(2);

    act(() => {
      joinBtn!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    expect(lobbySpy).toHaveBeenCalledTimes(1);
    expect(identitySpy).toHaveBeenCalledTimes(1);

    act(() => {
      settingsBtn!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(settingsSpy).toHaveBeenCalledTimes(1);
  });
});
