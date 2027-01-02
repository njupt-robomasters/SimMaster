import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isAllowedTurnOrigin,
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

  it('forces no-cache + must-revalidate (never immutable) on /, /index.html, and the root manifest', () => {
    const mustRevalidatePaths = [
      '/',
      '/index.html',
      '/assets/manifest.json',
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
      '/assets/arenas/shared/floor.webp',
      '/assets/robots/wheel_leg/visual.glb',
      '/assets/robots/wheel_leg/local/controller.js',
      '/assets/robots/shared/drivers/dji_m3508.js',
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

describe('Cloudflare Pages Realtime TURN credentials', () => {
  const env = { CF_TURN_KEY_ID: 'key/123', CF_TURN_API_TOKEN: 'test-key-secret' };
  const trustedOrigin = 'https://simmaster.app';
  const request = (origin: string | null = trustedOrigin, suffix = '') => {
    const headers = new Headers();
    if (origin !== null) headers.set('Origin', origin);
    return new Request(`https://simmaster.app/api/turn-credentials${suffix}`, { method: 'POST', headers });
  };
  const check = (response: Response, status: number, expectedOrigin: string | null = trustedOrigin) => {
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(expectedOrigin);
    if (expectedOrigin) expect(response.headers.get('Vary')).toBe('Origin');
  };

  afterEach(() => { vi.restoreAllMocks(); });

  it('supports POST and OPTIONS only and never caches dynamic responses', async () => {
    const preflight = await onRequestOptions({ request: new Request('https://simmaster.app/api/turn-credentials', { method: 'OPTIONS', headers: { Origin: trustedOrigin } }) });
    check(preflight, 204);
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
    const unsupported = await onRequest({ request: new Request('https://simmaster.app/api/turn-credentials', { method: 'GET', headers: { Origin: trustedOrigin } }) });
    check(unsupported, 405);
    expect(unsupported.headers.get('Allow')).toBe('POST, OPTIONS');
  });

  it('enforces zero-cost Origin allowlist (simmaster.app, *.simmaster.pages.dev, loopback, desktop) and blocks third-party sites without upstream calls', async () => {
    for (const allowed of [
      null,
      'https://simmaster.app',
      'https://beta.simmaster.app',
      'https://simmaster.pages.dev',
      'https://pr-123.simmaster.pages.dev',
      'http://localhost:8080',
      'http://127.0.0.1:8080',
      'http://[::1]:8080',
      'simmaster://app',
      'file://',
      'null',
    ]) {
      expect(isAllowedTurnOrigin(allowed), String(allowed)).toBe(true);
    }
    for (const blocked of [
      'https://evil.example',
      'https://simmaster.app.evil.com',
      'https://other.pages.dev',
      'http://simmaster.app',
      'https://evil-simmaster.pages.dev',
    ]) {
      expect(isAllowedTurnOrigin(blocked), blocked).toBe(false);
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
    const rejectedPost = await onRequestPost({ request: request('https://evil.example'), env });
    check(rejectedPost, 403, null);
    expect(await rejectedPost.json()).toEqual({ error: 'ORIGIN_NOT_ALLOWED' });

    const rejectedOptions = await onRequestOptions({
      request: new Request('https://simmaster.app/api/turn-credentials', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
    });
    expect(rejectedOptions.status).toBe(403);
    expect(rejectedOptions.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('requires both bindings, without contacting the upstream when missing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
    for (const bindings of [{}, { ...env, CF_TURN_KEY_ID: ' ' }, { ...env, CF_TURN_API_TOKEN: '' }]) {
      check(await onRequestPost({ request: request(), env: bindings }), 503);
      const result = await onRequestPost({ request: request(trustedOrigin, '?optional=1'), env: bindings });
      check(result, 204);
      expect(await result.text()).toBe('');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('exchanges the key for one hour of opaque TURN credentials on allowed origins and desktop without Origin', async () => {
    const relay = {
      username: 'cf-opaque-user',
      credential: 'cf-opaque-cred',
      urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'],
    };
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      iceServers: [
        { urls: ['stun:stun.cloudflare.com:3478'] },
        { ...relay, urls: [...relay.urls, 'stun:stun.cloudflare.com:3478', relay.urls[0]], extra: 'private' },
        { ...relay, username: '' },
      ],
    }, { status: 201 }));

    const start = Math.floor(Date.now() / 1000);
    const previewOrigin = 'https://fix-108.simmaster.pages.dev';
    const result = await onRequestPost({ request: request(previewOrigin), env });
    check(result, 200, previewOrigin);
    expect(timeout).toHaveBeenCalledWith(2000);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://rtc.live.cloudflare.com/v1/turn/keys/key%2F123/credentials/generate-ice-servers',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer test-key-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 3600, customIdentifier: 'guest' }),
        signal: expect.any(AbortSignal),
      }),
    );
    const body = await result.json();
    expect(body).toEqual({ iceServers: [relay], ttlSeconds: 3600, expiresAtUnixSec: expect.any(Number) });
    expect(body.expiresAtUnixSec).toBeGreaterThanOrEqual(start + 3600);
    expect(body.expiresAtUnixSec).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);

    // Desktop / non-browser client omitting Origin succeeds without echoing Access-Control-Allow-Origin.
    const noOrigin = await onRequestPost({ request: request(null), env });
    check(noOrigin, 200, null);
  });

  it('returns no credentials or upstream details on failed or unusable responses', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('private', { status: 500 }))
      .mockResolvedValueOnce(new Response('garbled'))
      .mockResolvedValueOnce(Response.json({ iceServers: [{ urls: 'turn:host', username: 'no-password' }] }))
      .mockRejectedValue(new Error('offline'));
    for (let i = 0; i < 4; i++) {
      const result = await onRequestPost({ request: request(), env });
      check(result, 502);
      expect(await result.json()).toEqual({ error: 'TURN_UPSTREAM_ERROR' });
    }
  });
});
