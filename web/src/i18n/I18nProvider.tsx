import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  BUILTIN_FALLBACK_DICTIONARIES,
  type LanguagePreference,
  type SupportedLanguage,
} from './fallbackDictionary';
import { formatTemplate } from './format';

export type { LanguagePreference, SupportedLanguage } from './fallbackDictionary';

export const LANGUAGE_STORAGE_KEY = 'simmaster.language';

export interface I18nContextValue {
  /** Resolved effective UI language ('zh-CN' | 'en-US') */
  language: SupportedLanguage;
  /** Stored user preference ('auto' | 'zh-CN' | 'en-US') */
  languagePreference: LanguagePreference;
  setLanguage: (lang: LanguagePreference) => void;
  toggleLanguage: () => void;
  t: (key: string, ...args: unknown[]) => string;
  hasKey: (key: string) => boolean;
  isLoading: boolean;
  dictionarySize: number;
  loadedLanguages: SupportedLanguage[];
}

export interface I18nProviderProps {
  children: React.ReactNode;
  initialLanguage?: LanguagePreference;
  /** Controlled language preference override (optional, e.g. wired to Zustand store) */
  language?: LanguagePreference;
  onLanguageChange?: (lang: LanguagePreference) => void;
  /** Base URL where `zh-CN.json` and `en-US.json` live (default `./assets/i18n`) */
  baseUrl?: string;
  /** Optional custom dictionary loader for tests or embedded hosts */
  loadDictionary?: (lang: SupportedLanguage) => Promise<Record<string, string>>;
}

const I18nContext = createContext<I18nContextValue | null>(null);

let activeRuntimeLanguage: SupportedLanguage | null = null;
const runtimeDictionaries: Record<SupportedLanguage, Record<string, string>> = {
  'zh-CN': { ...BUILTIN_FALLBACK_DICTIONARIES['zh-CN'] },
  'en-US': { ...BUILTIN_FALLBACK_DICTIONARIES['en-US'] },
};

export function setActiveRuntimeLanguage(lang: LanguagePreference | null): void {
  activeRuntimeLanguage = lang === null ? null : resolveLanguagePreference(lang);
}

export function getActiveRuntimeLanguage(fallback: SupportedLanguage = 'zh-CN'): SupportedLanguage {
  return activeRuntimeLanguage ?? fallback;
}

export function detectSystemLanguage(navLanguage?: string): SupportedLanguage {
  const raw =
    navLanguage ??
    (typeof navigator !== 'undefined'
      ? navigator.language || navigator.languages?.[0]
      : undefined);
  if (raw) {
    return raw.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
  }
  return 'zh-CN';
}

export function resolveLanguagePreference(
  pref: LanguagePreference,
  navLanguage?: string
): SupportedLanguage {
  if (pref === 'zh-CN' || pref === 'en-US') return pref;
  return detectSystemLanguage(navLanguage);
}

/** Runtime notifications can arrive before the UI has loaded its language assets. */
export function createLanguageTranslator(language?: LanguagePreference): I18nContextValue['t'] {
  const resolved = language !== undefined ? resolveLanguagePreference(language) : getActiveRuntimeLanguage('zh-CN');
  const dict = runtimeDictionaries[resolved];
  const builtin = BUILTIN_FALLBACK_DICTIONARIES[resolved];
  return (key, ...args) => formatTemplate(dict[key] ?? builtin[key] ?? key, args);
}

export function detectInitialLanguagePreference(): LanguagePreference {
  if (typeof window !== 'undefined') {
    try {
      const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
      if (saved === 'auto' || saved === 'zh-CN' || saved === 'en-US') return saved;
    } catch { /* intentionally ignored: storage access errors in restricted iframes/privacy contexts */ }
  }
  return 'auto';
}

export async function loadLanguageDictionary(
  lang: SupportedLanguage,
  baseUrl = './assets/i18n'
): Promise<Record<string, string>> {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const response = await fetch(`${normalizedBase}/${lang}.json`);
  if (!response.ok) {
    throw new Error(`Failed to load i18n dictionary ${lang}: HTTP ${response.status}`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string') {
      result[k] = v;
    }
  }
  return result;
}

export function I18nProvider({
  children,
  initialLanguage,
  language: controlledLanguage,
  onLanguageChange,
  baseUrl = './assets/i18n',
  loadDictionary,
}: I18nProviderProps) {
  const [internalPreference, setInternalPreference] = useState<LanguagePreference>(
    () => initialLanguage ?? detectInitialLanguagePreference()
  );
  const [systemLanguage, setSystemLanguage] = useState<SupportedLanguage>(() => detectSystemLanguage());
  const languagePreference: LanguagePreference = controlledLanguage ?? internalPreference;
  const language: SupportedLanguage =
    languagePreference === 'auto' ? systemLanguage : languagePreference;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onLanguageChangeEvent = () => {
      setSystemLanguage(detectSystemLanguage());
    };
    window.addEventListener('languagechange', onLanguageChangeEvent);
    return () => window.removeEventListener('languagechange', onLanguageChangeEvent);
  }, []);

  const [dicts, setDicts] = useState<Record<SupportedLanguage, Record<string, string>>>(() => ({
    'zh-CN': { ...BUILTIN_FALLBACK_DICTIONARIES['zh-CN'] },
    'en-US': { ...BUILTIN_FALLBACK_DICTIONARIES['en-US'] },
  }));
  const [loadedLanguages, setLoadedLanguages] = useState<SupportedLanguage[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const loadingRef = useRef<Set<SupportedLanguage>>(new Set());
  const loadedRef = useRef<Set<SupportedLanguage>>(new Set());

  const ensureLoaded = useCallback(
    async (target: SupportedLanguage) => {
      if (loadedRef.current.has(target) || loadingRef.current.has(target)) return;
      loadingRef.current.add(target);
      setIsLoading(true);
      try {
        const loader = loadDictionary ?? ((l: SupportedLanguage) => loadLanguageDictionary(l, baseUrl));
        const remote = await loader(target);
        loadedRef.current.add(target);
        runtimeDictionaries[target] = {
          ...BUILTIN_FALLBACK_DICTIONARIES[target],
          ...remote,
        };
        setDicts((prev) => ({
          ...prev,
          [target]: {
            ...BUILTIN_FALLBACK_DICTIONARIES[target],
            ...remote,
          },
        }));
        setLoadedLanguages((prev) => (prev.includes(target) ? prev : [...prev, target]));
      } catch { /* intentionally ignored: keep built-in fallback dictionary active when remote asset is unreachable */ } finally {
        loadingRef.current.delete(target);
        setIsLoading(loadingRef.current.size > 0);
      }
    },
    [baseUrl, loadDictionary]
  );

  // Fetch active language immediately; defer alternate language prefetch until idle so boot
  // network and JSON parsing prioritize the visible locale.
  useEffect(() => {
    let cancelled = false;
    void ensureLoaded(language);

    const other: SupportedLanguage = language === 'zh-CN' ? 'en-US' : 'zh-CN';
    if (loadedRef.current.has(other) || loadingRef.current.has(other)) {
      return;
    }

    const runPrefetch = () => {
      if (!cancelled) {
        void ensureLoaded(other);
      }
    };

    const g = globalThis as typeof globalThis & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    if (typeof g.requestIdleCallback === 'function') {
      idleId = g.requestIdleCallback(runPrefetch, { timeout: 1500 });
    } else {
      timerId = setTimeout(runPrefetch, 1500);
    }

    return () => {
      cancelled = true;
      if (idleId !== null && typeof g.cancelIdleCallback === 'function') {
        g.cancelIdleCallback(idleId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [language, ensureLoaded]);

  useEffect(() => {
    const prevRuntimeLang = activeRuntimeLanguage;
    activeRuntimeLanguage = language;
    if (typeof document !== 'undefined') {
      document.documentElement.lang = language;
      document.title = BUILTIN_FALLBACK_DICTIONARIES[language]['web.brand.windowTitle'];
    }
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(LANGUAGE_STORAGE_KEY, languagePreference);
      } catch { /* intentionally ignored: storage errors */ }
    }
    return () => {
      if (activeRuntimeLanguage === language) {
        activeRuntimeLanguage = prevRuntimeLang;
      }
    };
  }, [language, languagePreference]);

  const setLanguage = useCallback(
    (next: LanguagePreference) => {
      const resolved = resolveLanguagePreference(next);
      activeRuntimeLanguage = resolved;
      if (controlledLanguage === undefined) {
        setInternalPreference(next);
      }
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
        } catch { /* intentionally ignored: storage errors */ }
      }
      if (typeof document !== 'undefined') {
        document.documentElement.lang = resolved;
        document.title = BUILTIN_FALLBACK_DICTIONARIES[resolved]['web.brand.windowTitle'];
      }
      onLanguageChange?.(next);
    },
    [controlledLanguage, onLanguageChange]
  );

  const toggleLanguage = useCallback(() => {
    setLanguage(language === 'zh-CN' ? 'en-US' : 'zh-CN');
  }, [language, setLanguage]);

  const activeDict = dicts[language];
  const fallbackDict = language === 'zh-CN' ? dicts['en-US'] : dicts['zh-CN'];

  const hasKey = useCallback(
    (key: string) => Object.prototype.hasOwnProperty.call(activeDict, key) || Object.prototype.hasOwnProperty.call(fallbackDict, key),
    [activeDict, fallbackDict]
  );

  const t = useCallback(
    (key: string, ...args: unknown[]) => {
      const raw =
        (Object.prototype.hasOwnProperty.call(activeDict, key) ? activeDict[key] : undefined) ??
        (Object.prototype.hasOwnProperty.call(fallbackDict, key) ? fallbackDict[key] : undefined) ??
        key;
      return formatTemplate(raw, args);
    },
    [activeDict, fallbackDict]
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      languagePreference,
      setLanguage,
      toggleLanguage,
      t,
      hasKey,
      isLoading,
      dictionarySize: Object.keys(activeDict).length,
      loadedLanguages,
    }),
    [language, languagePreference, setLanguage, toggleLanguage, t, hasKey, isLoading, activeDict, loadedLanguages]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    // Graceful standalone fallback if a component renders in an isolated preview
    const resolved = detectSystemLanguage();
    const dict = BUILTIN_FALLBACK_DICTIONARIES[resolved];
    return {
      language: resolved,
      languagePreference: 'auto',
      setLanguage: () => {},
      toggleLanguage: () => {},
      t: (key: string, ...args: unknown[]) => formatTemplate(dict[key] ?? key, args),
      hasKey: (key: string) => Object.prototype.hasOwnProperty.call(dict, key),
      isLoading: false,
      dictionarySize: Object.keys(dict).length,
      loadedLanguages: [],
    };
  }
  return ctx;
}
