// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_FALLBACK_EN,
  BUILTIN_FALLBACK_ZH,
  I18nProvider,
  LANGUAGE_STORAGE_KEY,
  detectInitialLanguagePreference,
  formatTemplate,
  resolveLanguagePreference,
  useI18n,
  type I18nContextValue,
  type SupportedLanguage,
} from '@/i18n';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const REPO_ASSETS_I18N = path.join(REPO_ROOT, 'assets', 'i18n');
const WEB_SRC_ROOT = path.resolve(__dirname, '../..');

function readAssetDict(lang: SupportedLanguage): Record<string, string> {
  const filePath = path.join(REPO_ASSETS_I18N, `${lang}.json`);
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
}

function collectFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, acc);
    } else if (/\.(ts|tsx|json)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function extractPlaceholderIndices(template: string): string {
  return Array.from(template.matchAll(/\{(\d+)(?::[^}]+)?\}/g))
    .map((m) => m[1])
    .sort()
    .join(',');
}

describe('i18n template formatter', () => {
  it('interpolates positional placeholders {0} and {1}', () => {
    expect(formatTemplate('{0} 发 · {1} 金币', [100, 150])).toBe('100 发 · 150 金币');
    expect(formatTemplate('Hello {0}, seat #{1}', ['Pilot', 3])).toBe('Hello Pilot, seat #3');
    expect(formatTemplate('Missing {2} kept', ['a'])).toBe('Missing {2} kept');
  });

  it('supports numeric format specifiers matching SimMaster LocalizationService', () => {
    expect(formatTemplate('{0:F1} ms', [12.345])).toBe('12.3 ms');
    expect(formatTemplate('{0:F0} MB', [128.7])).toBe('129 MB');
    expect(formatTemplate('Scale {0:P0}', [1.25])).toBe('Scale 125%');
    expect(formatTemplate('Port {0:0}', [18080])).toBe('Port 18080');
  });
});

describe('bilingual dictionary 0-diff & dead-key hygiene', () => {
  it('keeps assets/i18n/zh-CN.json and en-US.json at exact 0 key diff, zero empty values, and matching placeholders', () => {
    const zhAsset = readAssetDict('zh-CN');
    const enAsset = readAssetDict('en-US');

    const zhKeys = Object.keys(zhAsset).sort();
    const enKeys = Object.keys(enAsset).sort();
    expect(zhKeys.length).toBeGreaterThanOrEqual(1416);
    expect(zhKeys).toEqual(enKeys);

    const emptyZh = zhKeys.filter((k) => typeof zhAsset[k] !== 'string' || zhAsset[k].trim() === '');
    const emptyEn = enKeys.filter((k) => typeof enAsset[k] !== 'string' || enAsset[k].trim() === '');
    expect(emptyZh).toEqual([]);
    expect(emptyEn).toEqual([]);

    const placeholderMismatches = zhKeys.filter(
      (k) => extractPlaceholderIndices(zhAsset[k]) !== extractPlaceholderIndices(enAsset[k]),
    );
    expect(placeholderMismatches).toEqual([]);

    const enWithCjk = enKeys.filter(
      (k) => k !== 'common.Chinese' && /[\u4e00-\u9fff]/.test(enAsset[k]),
    );
    expect(enWithCjk).toEqual([]);
  });

  it('keeps BUILTIN_FALLBACK_* strictly synchronized as an exact subset of assets/i18n/{zh-CN,en-US}.json with zero CJK in EN', () => {
    const zhAsset = readAssetDict('zh-CN');
    const enAsset = readAssetDict('en-US');
    const zhKeys = Object.keys(BUILTIN_FALLBACK_ZH).sort();
    const enKeys = Object.keys(BUILTIN_FALLBACK_EN).sort();
    expect(zhKeys).toEqual(enKeys);

    const emptyZh = zhKeys.filter((k) => BUILTIN_FALLBACK_ZH[k].trim() === '');
    const emptyEn = enKeys.filter((k) => BUILTIN_FALLBACK_EN[k].trim() === '');
    expect(emptyZh).toEqual([]);
    expect(emptyEn).toEqual([]);

    const placeholderMismatches = zhKeys.filter(
      (k) =>
        extractPlaceholderIndices(BUILTIN_FALLBACK_ZH[k]) !==
        extractPlaceholderIndices(BUILTIN_FALLBACK_EN[k]),
    );
    expect(placeholderMismatches).toEqual([]);

    const missingInZhAsset = zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(zhAsset, k));
    const missingInEnAsset = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(enAsset, k));
    expect(missingInZhAsset).toEqual([]);
    expect(missingInEnAsset).toEqual([]);

    const valueMismatches = zhKeys.filter(
      (k) => zhAsset[k] !== BUILTIN_FALLBACK_ZH[k] || enAsset[k] !== BUILTIN_FALLBACK_EN[k],
    );
    expect(valueMismatches).toEqual([]);

    const fallbackEnWithCjk = enKeys.filter(
      (k) => k !== 'common.Chinese' && /[\u4e00-\u9fff]/.test(BUILTIN_FALLBACK_EN[k]),
    );
    expect(fallbackEnWithCjk).toEqual([]);
  });

  it('has zero unused dead keys in BUILTIN_FALLBACK_* and resolves every literal t() call across web/src', () => {
    const zhAsset = readAssetDict('zh-CN');
    const enAsset = readAssetDict('en-US');
    const fallbackKeys = Object.keys(BUILTIN_FALLBACK_ZH);

    const prodWebFiles = collectFiles(WEB_SRC_ROOT).filter(
      (p) =>
        !p.endsWith('fallbackDictionary.ts') &&
        !p.includes(`${path.sep}i18n${path.sep}fallback${path.sep}`) &&
        !p.endsWith('I18n.test.ts') &&
        !p.includes(`${path.sep}__tests__${path.sep}`) &&
        !/\.test\.(ts|tsx)$/.test(p),
    );
    const assetNonI18nFiles = collectFiles(path.join(REPO_ROOT, 'assets')).filter(
      (p) => !p.startsWith(REPO_ASSETS_I18N),
    );

    const prodCorpus = prodWebFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
    const assetCorpus = assetNonI18nFiles.map((f) => readFileSync(f, 'utf8')).join('\n');

    const deadFallbackKeys = fallbackKeys.filter(
      (k) => !prodCorpus.includes(k) && !assetCorpus.includes(k),
    );
    expect(deadFallbackKeys).toEqual([]);

    const literalTKeys = new Set<string>();
    for (const file of prodWebFiles) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
        literalTKeys.add(match[1]);
      }
    }
    const missingLiteralKeys = Array.from(literalTKeys).filter(
      (k) =>
        !Object.prototype.hasOwnProperty.call(zhAsset, k) ||
        !Object.prototype.hasOwnProperty.call(enAsset, k),
    );
    expect(missingLiteralKeys).toEqual([]);
  });

  it('covers live Web/Electron capability and panel keys', () => {
    const required = [
      'web.room.arenaMap',
      'web.topChrome.audioSettingsAria',
      'web.audio.title',
      'web.identity.tabCreate',
      'web.lease.takeover',
      'web.capability.wakeupEngine',
    ];
    for (const k of required) {
      expect(BUILTIN_FALLBACK_ZH[k]).toBeTruthy();
      expect(BUILTIN_FALLBACK_EN[k]).toBeTruthy();
    }
  });
});

describe('I18nProvider runtime loading and switching', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('loads all zh-CN and en-US asset keys, interpolates params, switches instantaneously, and persists', async () => {
    const zhAsset = readAssetDict('zh-CN');
    const enAsset = readAssetDict('en-US');
    expect(Object.keys(zhAsset).length).toBeGreaterThanOrEqual(1416);
    expect(Object.keys(enAsset).length).toBe(Object.keys(zhAsset).length);

    let captured!: I18nContextValue;
    function Probe() {
      captured = useI18n();
      return React.createElement('span', { 'data-testid': 'out' }, captured.t('app.RoundsCoins', 100, 150));
    }

    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(
          I18nProvider,
          {
            initialLanguage: 'zh-CN',
            loadDictionary: async (lang) => (lang === 'zh-CN' ? zhAsset : enAsset),
            children: React.createElement(Probe),
          }
        )
      );
    });

    // Wait one microtask flush for background loader promises
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(captured.language).toBe('zh-CN');
    expect(document.title).toBe('SimMaster 机甲全栈模拟器');
    expect(captured.dictionarySize).toBeGreaterThanOrEqual(1416);
    expect(captured.t('app.RoundsCoins', 100, 150)).toBe('100 发 · 150 金币');
    expect(captured.t('arena.rmuc2027_7v7.label')).toBe('RMUC 2027 7V7');
    expect(captured.t('web.audio.title')).toBe('音频控制');

    await act(async () => {
      captured.toggleLanguage();
    });

    expect(captured.language).toBe('en-US');
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en-US');
    expect(document.documentElement.lang).toBe('en-US');
    expect(document.title).toBe('SimMaster Full-Stack RoboMaster Simulator');
    expect(captured.t('app.RoundsCoins', 100, 150)).toBe(
      formatTemplate(enAsset['app.RoundsCoins'], [100, 150])
    );
    expect(captured.t('web.audio.title')).toBe('Audio Control');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('defaults languagePreference to auto and resolves navigator.language for zh/en', async () => {
    expect(detectInitialLanguagePreference()).toBe('auto');
    expect(resolveLanguagePreference('auto', 'zh-CN')).toBe('zh-CN');
    expect(resolveLanguagePreference('auto', 'zh-TW')).toBe('zh-CN');
    expect(resolveLanguagePreference('auto', 'en-US')).toBe('en-US');
    expect(resolveLanguagePreference('auto', 'fr-FR')).toBe('en-US');
    expect(resolveLanguagePreference('zh-CN', 'en-US')).toBe('zh-CN');
    expect(resolveLanguagePreference('en-US', 'zh-CN')).toBe('en-US');

    let captured!: I18nContextValue;
    function Probe() {
      captured = useI18n();
      return React.createElement('span', null, captured.language);
    }

    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(I18nProvider, {
          loadDictionary: async () => ({}),
          children: React.createElement(Probe),
        })
      );
    });

    expect(captured.languagePreference).toBe('auto');
    expect(['zh-CN', 'en-US']).toContain(captured.language);
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('auto');

    await act(async () => {
      captured.setLanguage('zh-CN');
    });
    expect(captured.languagePreference).toBe('zh-CN');
    expect(captured.language).toBe('zh-CN');
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('zh-CN');

    await act(async () => {
      captured.setLanguage('auto');
    });
    expect(captured.languagePreference).toBe('auto');
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('auto');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('fetches only the active language immediately and defers alternate language prefetch', async () => {
    const requested: SupportedLanguage[] = [];
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(I18nProvider, {
          initialLanguage: 'zh-CN',
          loadDictionary: async (lang) => {
            requested.push(lang);
            return {};
          },
          children: React.createElement('span', null, 'ok'),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Only active language fetched immediately; alternate language deferred to idle timer
    expect(requested).toEqual(['zh-CN']);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
