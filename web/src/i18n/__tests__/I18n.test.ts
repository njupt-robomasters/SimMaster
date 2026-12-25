// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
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
const REPO_ASSETS_I18N = path.resolve(__dirname, '../../../../assets/i18n');

function readAssetDict(lang: SupportedLanguage): Record<string, string> {
  const filePath = path.join(REPO_ASSETS_I18N, `${lang}.json`);
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, string>;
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

describe('builtin bilingual fallback dictionaries', () => {
  it('keeps zh-CN and en-US fallback key sets aligned', () => {
    const zhKeys = Object.keys(BUILTIN_FALLBACK_ZH).sort();
    const enKeys = Object.keys(BUILTIN_FALLBACK_EN).sort();
    expect(zhKeys).toEqual(enKeys);
  });

  it('covers new Web/Electron capability and panel keys', () => {
    const required = [
      'web.settings.renderBackend',
      'web.settings.previewAimbot',
      'web.identity.codeLabel',
      'web.controls.touchEditorBtn',
      'web.system.exportZip',
      'web.room.lanWebServerTitle',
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
    expect(captured.dictionarySize).toBeGreaterThanOrEqual(1416);
    expect(captured.t('app.RoundsCoins', 100, 150)).toBe('100 发 · 150 金币');
    expect(captured.t('arena.rmuc2027_7v7.label')).toBe('RMUC 2027 7V7');
    expect(captured.t('web.settings.previewAimbot')).toBe('预览自瞄画面（海康视角）');

    await act(async () => {
      captured.toggleLanguage();
    });

    expect(captured.language).toBe('en-US');
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en-US');
    expect(document.documentElement.lang).toBe('en-US');
    expect(captured.t('app.RoundsCoins', 100, 150)).toBe(
      formatTemplate(enAsset['app.RoundsCoins'], [100, 150])
    );
    expect(captured.t('web.settings.previewAimbot')).toBe('Preview Aimbot View (Hikvision)');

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
});
