import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const HEADERS_PATH = path.join(REPO_ROOT, 'functions', '_headers');
const WEB_SRC_ROOT = path.resolve(__dirname, '../..');

interface HeaderAction {
  detach: boolean;
  name: string;
  value?: string;
}

interface HeaderRule {
  pattern: string;
  actions: HeaderAction[];
}

function parseCloudflareHeaders(raw: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const isIndented = /^[ \t]+/.test(rawLine);
    if (!isIndented) {
      current = { pattern: trimmed, actions: [] };
      rules.push(current);
      continue;
    }

    if (!current) {
      throw new Error(`Header directive without path rule: "${rawLine}"`);
    }

    if (trimmed.startsWith('!')) {
      const name = trimmed.slice(1).trim();
      current.actions.push({ detach: true, name });
    } else {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) {
        throw new Error(`Malformed header line: "${rawLine}"`);
      }
      const name = trimmed.slice(0, colonIdx).trim();
      const value = trimmed.slice(colonIdx + 1).trim();
      current.actions.push({ detach: false, name, value });
    }
  }

  return rules;
}

function matchesCloudflarePattern(pattern: string, pathname: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(pathname);
}

/**
 * Evaluates Cloudflare Pages `_headers` top-to-bottom for a given request path,
 * honoring `! Header-Name` detach rules.
 */
function resolveEffectiveHeaders(rules: HeaderRule[], pathname: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const rule of rules) {
    if (!matchesCloudflarePattern(rule.pattern, pathname)) continue;
    for (const action of rule.actions) {
      const key = action.name.toLowerCase();
      if (action.detach) {
        out.delete(key);
      } else if (action.value !== undefined) {
        const list = out.get(key) ?? [];
        list.push(action.value);
        out.set(key, list);
      }
    }
  }
  return out;
}

function extractMaxAgeSeconds(cacheControl: string): number | null {
  const match = /max-age\s*=\s*(\d+)/i.exec(cacheControl);
  return match ? Number(match[1]) : null;
}

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      collectSourceFiles(full, acc);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

describe('Cloudflare Pages functions/_headers CDN anti-stale cache contract', () => {
  const rawHeaders = readFileSync(HEADERS_PATH, 'utf8');
  const rules = parseCloudflareHeaders(rawHeaders);

  it('forces no-cache + must-revalidate (never immutable) on /, /index.html, /assets/manifest.json, and /assets/arenas/manifest.json', () => {
    const mustRevalidatePaths = [
      '/',
      '/index.html',
      '/assets/manifest.json',
      '/assets/arenas/manifest.json',
    ];

    for (const pathname of mustRevalidatePaths) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length, `${pathname} must define exactly one Cache-Control`).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc, `${pathname} must contain no-cache`).toContain('no-cache');
      expect(cc, `${pathname} must contain must-revalidate`).toContain('must-revalidate');
      expect(cc, `${pathname} must NEVER be immutable`).not.toContain('immutable');
    }
  });

  it('marks Vite content-hashed /assets/*.js and /assets/*.css as immutable with clean header detachment', () => {
    const hashedBundlePaths = ['/assets/index-8a9b1c2d.js', '/assets/index-8a9b1c2d.css'];

    for (const pathname of hashedBundlePaths) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length, `${pathname} must detach /assets/* Cache-Control`).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc, `${pathname} must be immutable`).toContain('immutable');
      expect(extractMaxAgeSeconds(cc)).toBe(31_536_000);
    }
  });

  it('prevents generic /assets/* unhashed assets from getting immutable or 1-year max-age', () => {
    const genericRule = rules.find((r) => r.pattern === '/assets/*');
    expect(genericRule).toBeDefined();

    const genericAssetPaths = [
      '/assets/arenas/rmuc2027_7v7/field.glb',
      '/assets/textures/floor.webp',
      '/assets/robots/wheel_leg/visual.glb',
      '/assets/audio/hit.wav',
    ];

    for (const pathname of genericAssetPaths) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc, `${pathname} must NEVER be immutable`).not.toContain('immutable');
      const maxAge = extractMaxAgeSeconds(cc);
      expect(maxAge, `${pathname} must define bounded max-age`).not.toBeNull();
      expect(maxAge!, `${pathname} must NEVER use 1-year max-age`).toBeLessThan(86_400);
      expect(cc).toContain('must-revalidate');
    }
  });

  it('revalidates /assets/i18n/*.json on every load without immutable caching', () => {
    for (const pathname of ['/assets/i18n/zh-CN.json', '/assets/i18n/en-US.json']) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc).toContain('must-revalidate');
      expect(cc).not.toContain('immutable');
      expect(extractMaxAgeSeconds(cc)).toBe(0);
    }
  });

  it('enforces single-path IndexedDB hygiene: zero CacheStorage / caches.open / navigator.storage.persist in assets & logging', () => {
    const prodFiles = [
      ...collectSourceFiles(path.join(WEB_SRC_ROOT, 'assets')),
      ...collectSourceFiles(path.join(WEB_SRC_ROOT, 'logging')),
    ];
    expect(prodFiles.length).toBeGreaterThan(0);

    const forbidden = /\b(?:CacheStorage|caches\.open|caches\.match|caches\.delete|storage\.persist)\b/;
    for (const file of prodFiles) {
      const content = readFileSync(file, 'utf8');
      expect(
        forbidden.test(content),
        `Forbidden CacheStorage or storage.persist reference in ${path.relative(REPO_ROOT, file)}`,
      ).toBe(false);
    }
  });
});
