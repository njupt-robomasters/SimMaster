import { BUILTIN_FALLBACK_ZH, type SupportedLanguage } from './fallbackDictionary';

export const DEFAULT_SPLASH_BASE_URL = './assets/i18n';
export const SPLASH_LAST_STORAGE_PREFIX = 'simmaster.splash.last.';

export const BUILTIN_FALLBACK_SPLASHES: Readonly<Record<SupportedLanguage, readonly string[]>> = {
  'zh-CN': [BUILTIN_FALLBACK_ZH['mainMenu.StillBuildingYourRobotRun7'].replace(/。$/, '')],
  'en-US': [],
};

export interface PickRandomSplashOptions {
  /** Slogan to avoid repeating when the pool has more than one distinct entry. */
  previous?: string | null;
  /** Optional deterministic RNG returning `[0, 1)` for tests. */
  random?: () => number;
}

export interface LoadSplashSlogansOptions {
  /** Directory containing `splashes.<locale>.txt` (default `./assets/i18n`). */
  baseUrl?: string;
  /** Custom `fetch` implementation for tests or embedded hosts. */
  fetchImpl?: typeof fetch;
  /** Optional offline cache reader (e.g. `assetManager.getText`) tried if `fetch` fails. */
  readFallbackText?: (relPath: string) => Promise<string | null>;
  /** Bypass the in-memory per-locale cache. */
  force?: boolean;
}

const loadedSlogansCache = new Map<SupportedLanguage, readonly string[]>();
const inflightLoads = new Map<SupportedLanguage, Promise<readonly string[]>>();
const lastShownByLocale = new Map<SupportedLanguage, string>();

/**
 * Splash slogans are shown exclusively for Chinese (`zh-CN`).
 * English (`en-US`) intentionally renders no splash slogan line.
 */
export function isSplashEnabledForLanguage(lang: SupportedLanguage): boolean {
  return lang === 'zh-CN';
}

/**
 * Parses a plain UTF-8 splash `.txt` file:
 * - Strips UTF-8 BOM if present
 * - Splits on LF / CRLF
 * - Trims whitespace and ignores blank lines and `#` comment lines
 * - Deduplicates identical lines while preserving order
 */
export function parseSplashLines(raw: string): string[] {
  const normalized = raw.replace(/^\uFEFF/, '');
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const rawLine of normalized.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    lines.push(trimmed);
  }
  return lines;
}

/**
 * Picks a random splash slogan from `slogans`, avoiding `options.previous`
 * whenever at least two distinct entries are available.
 */
export function pickRandomSplash(
  slogans: readonly string[],
  options: PickRandomSplashOptions = {},
): string {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const item of slogans) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  }

  if (candidates.length === 0) {
    return BUILTIN_FALLBACK_SPLASHES['zh-CN'][0];
  }
  if (candidates.length === 1) {
    return candidates[0];
  }

  const prev = options.previous?.trim() || null;
  const pool = prev ? candidates.filter((line) => line !== prev) : candidates;
  const effectivePool = pool.length > 0 ? pool : candidates;

  const rand = options.random ?? Math.random;
  const raw = rand();
  const clamped = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999999) : 0;
  const index = Math.floor(clamped * effectivePool.length);
  return effectivePool[index] ?? effectivePool[0];
}

export function getLastShownSplash(lang: SupportedLanguage): string | null {
  const mem = lastShownByLocale.get(lang);
  if (mem) return mem;
  if (typeof window !== 'undefined') {
    try {
      const saved = window.sessionStorage.getItem(`${SPLASH_LAST_STORAGE_PREFIX}${lang}`);
      if (saved && saved.trim()) {
        lastShownByLocale.set(lang, saved);
        return saved;
      }
    } catch {
      // Ignore storage access errors in restricted/private browsing contexts
    }
  }
  return null;
}

export function rememberShownSplash(lang: SupportedLanguage, slogan: string): void {
  const trimmed = slogan.trim();
  if (!trimmed) return;
  lastShownByLocale.set(lang, trimmed);
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(`${SPLASH_LAST_STORAGE_PREFIX}${lang}`, trimmed);
    } catch {
      // Ignore storage access errors in restricted/private browsing contexts
    }
  }
}

export function getCachedSplashSlogans(lang: SupportedLanguage): readonly string[] | null {
  if (!isSplashEnabledForLanguage(lang)) return null;
  return loadedSlogansCache.get(lang) ?? null;
}

/**
 * Loads `splashes.<locale>.txt` for splash-enabled locales (`zh-CN`) with silent fallback
 * to an optional offline cache reader and finally `BUILTIN_FALLBACK_SPLASHES`.
 * Returns an empty array without issuing network requests for disabled locales (`en-US`).
 */
export async function loadSplashSlogans(
  lang: SupportedLanguage,
  options: LoadSplashSlogansOptions = {},
): Promise<readonly string[]> {
  if (!isSplashEnabledForLanguage(lang)) {
    return [];
  }

  const useDefaultCache = !options.baseUrl && !options.fetchImpl && !options.force;
  if (useDefaultCache) {
    const cached = loadedSlogansCache.get(lang);
    if (cached) return cached;
    const inflight = inflightLoads.get(lang);
    if (inflight) return inflight;
  }

  const normalizedBase = (options.baseUrl ?? DEFAULT_SPLASH_BASE_URL).replace(/\/+$/, '');
  const relPath = `i18n/splashes.${lang}.txt`;
  const url = `${normalizedBase}/splashes.${lang}.txt`;
  const fetchFn =
    options.fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);

  const run = (async (): Promise<readonly string[]> => {
    let rawText: string | null = null;

    if (fetchFn) {
      try {
        const response = await fetchFn(url);
        if (response.ok) {
          rawText = await response.text();
        }
      } catch {
        // Silently fall through to offline cache or built-in fallback
      }
    }

    if (rawText === null && options.readFallbackText) {
      try {
        rawText = await options.readFallbackText(relPath);
      } catch {
        // Silently fall through to built-in fallback
      }
    }

    const parsed = rawText ? parseSplashLines(rawText) : [];
    if (parsed.length > 0) {
      if (useDefaultCache) {
        loadedSlogansCache.set(lang, parsed);
      }
      return parsed;
    }

    return BUILTIN_FALLBACK_SPLASHES[lang];
  })();

  if (useDefaultCache) {
    inflightLoads.set(lang, run);
    void run.finally(() => {
      if (inflightLoads.get(lang) === run) {
        inflightLoads.delete(lang);
      }
    });
  }

  return run;
}

export function resetSplashSlogansStateForTests(): void {
  loadedSlogansCache.clear();
  inflightLoads.clear();
  lastShownByLocale.clear();
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(`${SPLASH_LAST_STORAGE_PREFIX}zh-CN`);
      window.sessionStorage.removeItem(`${SPLASH_LAST_STORAGE_PREFIX}en-US`);
    } catch {
      // Ignore storage access errors
    }
  }
}
