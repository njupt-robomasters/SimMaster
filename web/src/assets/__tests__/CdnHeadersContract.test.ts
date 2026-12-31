import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  onRequest,
  onRequestOptions,
  onRequestPost,
} from '../../../../functions/api/turn-credentials';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const HEADERS_PATH = path.join(REPO_ROOT, 'web', '_headers');
const LEGACY_FUNCTIONS_HEADERS_PATH = path.join(REPO_ROOT, 'functions', '_headers');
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

function compileCloudflarePattern(pattern: string): RegExp {
  const isHostRule = /^https?:\/\//i.test(pattern);
  const slashIdx = isHostRule ? pattern.indexOf('/', pattern.indexOf('://') + 3) : -1;
  const hostPart = slashIdx >= 0 ? pattern.slice(0, slashIdx) : isHostRule ? pattern : '';
  const pathPart = slashIdx >= 0 ? pattern.slice(slashIdx) : isHostRule ? '' : pattern;
  const escapeRegex = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const hostRegex = escapeRegex(hostPart)
    .replace(/:[a-zA-Z0-9_]+/g, '[^./]+')
    .replace(/\*/g, '.*');
  const pathRegex = escapeRegex(pathPart)
    .replace(/:[a-zA-Z0-9_]+/g, '[^/]+')
    .replace(/\*/g, '.*');
  return new RegExp(`^${hostRegex}${pathRegex}$`);
}

function matchesCloudflarePattern(pattern: string, target: string): boolean {
  const isHostPattern = /^https?:\/\//i.test(pattern);
  const isFullUrl = /^https?:\/\//i.test(target);
  if (isHostPattern) {
    if (!isFullUrl) return false;
    const url = new URL(target);
    return compileCloudflarePattern(pattern).test(`https://${url.host}${url.pathname}`);
  }
  const pathname = isFullUrl ? new URL(target).pathname : target;
  return compileCloudflarePattern(pattern).test(pathname);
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

describe('Cloudflare Pages web/_headers CDN anti-stale cache contract', () => {
  const rawHeaders = readFileSync(HEADERS_PATH, 'utf8');
  const rules = parseCloudflareHeaders(rawHeaders);

  it('keeps _headers at web/_headers (copied to publish root) and removes functions/_headers', () => {
    expect(existsSync(HEADERS_PATH)).toBe(true);
    expect(existsSync(LEGACY_FUNCTIONS_HEADERS_PATH)).toBe(false);
  });

  it('forces no-cache + must-revalidate (never immutable) on /, /index.html, the root manifest, and /assets/images/brand/*', () => {
    const mustRevalidatePaths = [
      '/',
      '/index.html',
      '/assets/manifest.json',
      '/assets/images/brand/emblem.png',
      '/assets/images/brand/app-icon.png',
      '/assets/images/brand/wordmark.svg',
      '/assets/images/brand/wordmark-white.svg',
    ];

    for (const pathname of mustRevalidatePaths) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length, `${pathname} must define exactly one Cache-Control`).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc, `${pathname} must contain no-cache`).toContain('no-cache');
      expect(cc, `${pathname} must contain must-revalidate`).toContain('must-revalidate');
      expect(cc, `${pathname} must NEVER be immutable`).not.toContain('immutable');
      if (pathname.startsWith('/assets/')) {
        expect(resolved.get('access-control-allow-origin')).toEqual(['*']);
      }
    }
  });

  it('marks Vite content-hashed /assets/*.js, /assets/*.css, and /assets/*.wasm as immutable with clean header detachment', () => {
    const hashedBundlePaths = [
      '/assets/index-8a9b1c2d.js',
      '/assets/index-8a9b1c2d.css',
      '/assets/mujoco_wasm-8a9b1c2d.wasm',
    ];

    for (const pathname of hashedBundlePaths) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length, `${pathname} must detach /assets/* Cache-Control`).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc, `${pathname} must be immutable`).toContain('immutable');
      expect(extractMaxAgeSeconds(cc)).toBe(31_536_000);
      expect(resolved.get('access-control-allow-origin')).toEqual(['*']);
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
      expect(resolved.get('access-control-allow-origin')).toEqual(['*']);
    }
  });

  it('revalidates /assets/i18n/*.json and /assets/i18n/*.txt on every load without immutable caching or duplicate CORS headers', () => {
    for (const pathname of [
      '/assets/i18n/zh-CN.json',
      '/assets/i18n/en-US.json',
      '/assets/i18n/splashes.zh-CN.txt',
    ]) {
      const resolved = resolveEffectiveHeaders(rules, pathname);
      const cacheControls = resolved.get('cache-control') ?? [];
      expect(cacheControls.length).toBe(1);
      const cc = cacheControls[0].toLowerCase();
      expect(cc).toContain('must-revalidate');
      expect(cc).not.toContain('immutable');
      expect(extractMaxAgeSeconds(cc)).toBe(0);
      expect(resolved.get('access-control-allow-origin')).toEqual(['*']);
    }
  });

  it('applies X-Robots-Tag: noindex to pages.dev and preview/canary subdomains while keeping production simmaster.app indexable', () => {
    for (const url of [
      'https://simmaster.pages.dev/',
      'https://simmaster.pages.dev/index.html',
      'https://preview.simmaster.app/',
      'https://canary.simmaster.app/index.html',
    ]) {
      const resolved = resolveEffectiveHeaders(rules, url);
      expect(resolved.get('x-robots-tag'), `${url} should be noindex`).toEqual(['noindex']);
      expect(resolved.get('cache-control')).toEqual(['no-cache, must-revalidate']);
    }

    for (const url of ['https://simmaster.app/', 'https://simmaster.app/index.html']) {
      const resolved = resolveEffectiveHeaders(rules, url);
      expect(resolved.get('x-robots-tag'), `${url} must remain indexable`).toBeUndefined();
      expect(resolved.get('cache-control')).toEqual(['no-cache, must-revalidate']);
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

describe('Cloudflare Pages Function functions/api/turn-credentials.ts Cache-Control contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets Cache-Control: no-store on every dynamic response path (200, 204, 403, 405, 502, 503)', async () => {
    const makePostReq = (body: unknown) =>
      new Request('https://simmaster.example/api/turn-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // 204 CORS preflight
    const resOptions = await onRequestOptions();
    expect(resOptions.status).toBe(204);
    expect(resOptions.headers.get('Cache-Control')).toBe('no-store');

    // 405 unsupported method
    const resMethod = await onRequest();
    expect(resMethod.status).toBe(405);
    expect(resMethod.headers.get('Cache-Control')).toBe('no-store');
    expect(resMethod.headers.get('Allow')).toBe('POST, OPTIONS');

    // 503 missing configuration
    const resUnconfigured = await onRequestPost({ request: makePostReq({}), env: {} });
    expect(resUnconfigured.status).toBe(503);
    expect(resUnconfigured.headers.get('Cache-Control')).toBe('no-store');

    // 403 missing Turnstile token
    const resTurnstileReq = await onRequestPost({
      request: makePostReq({ playerId: 'p1' }),
      env: {
        TURN_SHARED_SECRET: 'test-secret',
        TURN_URLS: 'turn:turn.example.com:3478',
        TURNSTILE_SECRET_KEY: 'ts-secret',
      },
    });
    expect(resTurnstileReq.status).toBe(403);
    expect(resTurnstileReq.headers.get('Cache-Control')).toBe('no-store');

    // 403 failed Turnstile verification
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false }), { status: 200 }),
    );
    const resTurnstileFail = await onRequestPost({
      request: makePostReq({ playerId: 'p1', turnstileToken: 'bad-token' }),
      env: {
        TURN_SHARED_SECRET: 'test-secret',
        TURN_URLS: 'turn:turn.example.com:3478',
        TURNSTILE_SECRET_KEY: 'ts-secret',
      },
    });
    expect(resTurnstileFail.status).toBe(403);
    expect(resTurnstileFail.headers.get('Cache-Control')).toBe('no-store');

    // 502 Turnstile upstream error
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network error'));
    const resTurnstileErr = await onRequestPost({
      request: makePostReq({ playerId: 'p1', turnstileToken: 'tok' }),
      env: {
        TURN_SHARED_SECRET: 'test-secret',
        TURN_URLS: 'turn:turn.example.com:3478',
        TURNSTILE_SECRET_KEY: 'ts-secret',
      },
    });
    expect(resTurnstileErr.status).toBe(502);
    expect(resTurnstileErr.headers.get('Cache-Control')).toBe('no-store');

    // 200 success (coturn HMAC-SHA1)
    const resOk = await onRequestPost({
      request: makePostReq({ playerId: 'pilot_01' }),
      env: {
        TURN_SHARED_SECRET: 'test-secret',
        TURN_URLS: 'turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp',
      },
    });
    expect(resOk.status).toBe(200);
    expect(resOk.headers.get('Cache-Control')).toBe('no-store');
    const okBody = (await resOk.json()) as { iceServers: Array<{ urls: string[]; username: string; credential: string }> };
    expect(okBody.iceServers[0].urls).toHaveLength(2);
    expect(okBody.iceServers[0].username).toContain(':pilot_01');
    expect(okBody.iceServers[0].credential.length).toBeGreaterThan(0);

    // 200 success (Cloudflare Realtime TURN array response, stripping STUN-only entries)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          iceServers: [
            { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
            {
              urls: [
                'turn:turn.cloudflare.com:3478?transport=udp',
                'turns:turn.cloudflare.com:443?transport=tcp',
              ],
              username: 'cf-opaque-user',
              credential: 'cf-opaque-cred',
            },
          ],
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const resCfOk = await onRequestPost({
      request: makePostReq({ playerId: 'pilot_cf' }),
      env: {
        CF_TURN_KEY_ID: 'key-123',
        CF_TURN_API_TOKEN: 'tok-secret',
      },
    });
    expect(resCfOk.status).toBe(200);
    expect(resCfOk.headers.get('Cache-Control')).toBe('no-store');
    const cfBody = (await resCfOk.json()) as { iceServers: Array<{ urls: string[]; username: string; credential: string }> };
    expect(cfBody.iceServers).toEqual([
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'cf-opaque-user',
        credential: 'cf-opaque-cred',
      },
    ]);

    // 502 Cloudflare Realtime TURN upstream error (no coturn fallback configured)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('bad gateway', { status: 500 }));
    const resCfErr = await onRequestPost({
      request: makePostReq({ playerId: 'pilot_cf' }),
      env: {
        CF_TURN_KEY_ID: 'key-123',
        CF_TURN_API_TOKEN: 'tok-secret',
      },
    });
    expect(resCfErr.status).toBe(502);
    expect(resCfErr.headers.get('Cache-Control')).toBe('no-store');
  });
});
