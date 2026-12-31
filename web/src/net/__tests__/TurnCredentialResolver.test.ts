import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HOSTED_CF_TURN_ORIGIN,
  DEFAULT_STUN_URLS,
  DEFAULT_TURN_CONFIG,
  TURN_CONFIG_STORAGE_KEY,
  TurnCredentialResolver,
  defaultTurnConfig,
  loadTurnConfig,
  mintLocalTurnCredentials,
  resolveCfTurnEndpointUrl,
  resolveIceServers,
  saveTurnConfig,
} from '../TurnCredentialResolver';

describe('TurnCredentialResolver', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(['simmaster.app', 'preview.simmaster.app', 'canary.simmaster.app', 'preview.simmaster.pages.dev', 'simmaster.org'])('uses STUN on %s even after restoring old CF settings', async (hostname) => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', undefined);
    vi.stubGlobal('location', new URL(`https://${hostname}/`));
    vi.resetModules();
    const fresh = await import('../TurnCredentialResolver');
    expect(fresh.DEFAULT_TURN_CONFIG.mode).toBe('none');
    const old = { ...DEFAULT_TURN_CONFIG, mode: 'cf-functions' as const, stunUrls: ['stun:team.example'] };
    const storage = { getItem: () => JSON.stringify(old), setItem: vi.fn() };
    vi.stubGlobal('localStorage', storage);
    const fetchImpl = vi.fn();
    expect(loadTurnConfig()).toMatchObject({ mode: 'none', stunUrls: old.stunUrls });
    expect(storage.setItem).toHaveBeenCalledWith(TURN_CONFIG_STORAGE_KEY, expect.any(String));
    expect(JSON.parse(storage.setItem.mock.calls[0][1])).toMatchObject({ mode: 'none', stunUrls: old.stunUrls });
    expect(saveTurnConfig(old).mode).toBe('none');
    const resolver = new TurnCredentialResolver(old);
    expect(resolver.getConfig().mode).toBe('none');
    expect(resolver.setConfig(old, false).mode).toBe('none');
    for (const ice of [await resolveIceServers(old, { fetchImpl }), await resolver.resolve({ fetchImpl, forceRefresh: true })]) {
      expect(ice).toEqual({ iceServers: [{ urls: old.stunUrls[0] }], mode: 'none', turnActive: false, expiresAtUnixSec: null });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses three domestic STUN endpoints followed by the Cloudflare anycast fallback', () => {
    expect(DEFAULT_STUN_URLS).toEqual([
      'stun:stun.miwifi.com:3478',
      'stun:stun.hitv.com:3478',
      'stun:stun.chat.bilibili.com:3478',
      'stun:stun.cloudflare.com:3478',
    ]);
    expect(DEFAULT_STUN_URLS).not.toContain('stun:stun.qq.com:3478');
  });

  it('preserves explicitly configured STUN URLs and deduplicates exact repeats', () => {
    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      const custom = 'stun:stun.team-rm.cn:3478';
      const stunUrls = [...DEFAULT_STUN_URLS, custom, custom];
      store.set(TURN_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'none', stunUrls }));
      expect(loadTurnConfig().stunUrls).toEqual([...DEFAULT_STUN_URLS, custom]);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      });
    }
  });

  it('Mode 2 (host-local-secret): mints RFC draft-uberti-behave-turn-rest HMAC-SHA1 credentials with 1h expiry', async () => {
    const fixedNowMs = 1_760_000_000_000; // Unix sec 1760000000

    // Mint via WebCrypto HMAC-SHA1
    const mintedWebCrypto = await mintLocalTurnCredentials({
      turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      sharedSecret: 'super-secret-coturn-key',
      peerId: 'sm1_a9f4c28e1b0d',
      ttlSeconds: 3600,
      nowMs: fixedNowMs,
    });

    expect(mintedWebCrypto.expiresAtUnixSec).toBe(1_760_003_600);
    expect(mintedWebCrypto.username).toBe('1760003600:sm1_a9f4c28e1b0d');
    expect(mintedWebCrypto.ttlSeconds).toBe(3600);
    expect(mintedWebCrypto.urls).toEqual([
      'turn:turn.example.com:3478?transport=udp',
      'turns:turn.example.com:5349',
    ]);
    // SHA-1 digest is 20 bytes -> 28-char Base64 string ending with '='
    expect(mintedWebCrypto.credential).toMatch(/^[A-Za-z0-9+/]{27}=$/);

    // Verify pure-JS HMAC-SHA1 fallback (non-HTTPS LAN host) produces the exact bit-for-bit same credential
    const mintedFallback = await mintLocalTurnCredentials({
      turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      sharedSecret: 'super-secret-coturn-key',
      peerId: 'sm1_a9f4c28e1b0d',
      ttlSeconds: 3600,
      nowMs: fixedNowMs,
      subtle: null,
    });
    expect(mintedFallback.credential).toBe(mintedWebCrypto.credential);
    expect(mintedFallback.username).toBe(mintedWebCrypto.username);

    // Resolve complete ICE server list via TurnCredentialResolver and confirm caching
    const resolver = new TurnCredentialResolver({
      ...DEFAULT_TURN_CONFIG,
      mode: 'host-local-secret',
      turnUrls: ['turn:turn.example.com:3478'],
      sharedSecret: 'super-secret-coturn-key',
      ttlSeconds: 3600,
    });

    const resolved1 = await resolver.resolve({ peerId: 'sm1_a9f4c28e1b0d', nowMs: fixedNowMs });
    expect(resolved1.turnActive).toBe(true);
    expect(resolved1.expiresAtUnixSec).toBe(1_760_003_600);
    expect(resolved1.iceServers.length).toBe(DEFAULT_STUN_URLS.length + 1);
    const turnEntry = resolved1.iceServers[resolved1.iceServers.length - 1];
    expect(turnEntry.username).toBe('1760003600:sm1_a9f4c28e1b0d');
    expect(turnEntry.credential).toBe(mintedWebCrypto.credential);

    // Cached 30 minutes later -> same credential
    const resolvedCached = await resolver.resolve({
      peerId: 'sm1_a9f4c28e1b0d',
      nowMs: fixedNowMs + 1800 * 1000,
    });
    expect(resolvedCached.expiresAtUnixSec).toBe(1_760_003_600);

    // Within 60s refresh window -> freshly minted expiry
    const resolvedRefreshed = await resolver.resolve({
      peerId: 'sm1_a9f4c28e1b0d',
      nowMs: fixedNowMs + 3550 * 1000,
    });
    expect(resolvedRefreshed.expiresAtUnixSec).toBe(1_760_007_150);
  });

  it('Mode 1 (cf-functions): fetches temporary credentials and degrades safely on 503', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'true');
    const mockFetchOk = (async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('/api/turn-credentials');
      expect(init?.method).toBe('POST');
      return new Response(
        JSON.stringify({
          iceServers: [
            {
              urls: ['turn:cf.example.com:3478'],
              username: '1760003600:sm1_test',
              credential: 'abc123==',
            },
          ],
          expiresAtUnixSec: 1760003600,
          ttlSeconds: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const okRes = await resolveIceServers(
      { ...DEFAULT_TURN_CONFIG, mode: 'cf-functions', cfEndpointUrl: '/api/turn-credentials' },
      { peerId: 'sm1_test', fetchImpl: mockFetchOk }
    );
    expect(okRes.turnActive).toBe(true);
    const noRelay = await resolveIceServers({ ...DEFAULT_TURN_CONFIG, mode: 'cf-functions' }, {
      fetchImpl: async () => Response.json({ iceServers: [{ urls: 'stun:stun.example.org' }, { urls: 'turn:empty.test' }] }),
    });
    expect(noRelay.turnActive).toBe(false);
    expect(noRelay.iceServers).toHaveLength(DEFAULT_STUN_URLS.length);
    expect(okRes.iceServers.some((s) => s.username === '1760003600:sm1_test')).toBe(true);

    const mockFetch503 = (async () =>
      new Response(JSON.stringify({ error: 'TURN_NOT_CONFIGURED' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const degraded = await resolveIceServers(
      { ...DEFAULT_TURN_CONFIG, mode: 'cf-functions' },
      { peerId: 'sm1_test', fetchImpl: mockFetch503 }
    );
    expect(degraded.turnActive).toBe(false);
    expect(degraded.error).toBe('TURN_NOT_CONFIGURED');
    expect(degraded.iceServers.length).toBe(DEFAULT_STUN_URLS.length);
  });

  it('defaults to cf-functions when VITE_ENABLE_CF_TURN=true, honors explicit none, and resolves file:// origins to hosted HTTPS', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'true');
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });

    // Same-origin HTTPS deployments (custom domains + PR previews) keep relative endpoint
    for (const origin of ['https://simmaster.app/', 'https://preview.simmaster.app/', 'https://canary.simmaster.app/', 'https://abcd1234.simmaster.pages.dev/']) {
      vi.stubGlobal('location', new URL(origin));
      expect(defaultTurnConfig()).toMatchObject({
        mode: 'cf-functions',
        cfEndpointUrl: '/api/turn-credentials',
      });
      expect(loadTurnConfig()).toMatchObject({
        mode: 'cf-functions',
        cfEndpointUrl: '/api/turn-credentials',
      });
    }

    // Explicit user preference for STUN-only is preserved
    saveTurnConfig({ ...defaultTurnConfig(), mode: 'none' });
    expect(loadTurnConfig().mode).toBe('none');
    store.clear();

    // Packaged Electron file:// origin resolves relative endpoint to official simmaster.app HTTPS origin
    expect(DEFAULT_HOSTED_CF_TURN_ORIGIN).toBe('https://simmaster.app');
    vi.stubGlobal('location', new URL('file:///C:/SimMaster/resources/app/web/index.html'));
    expect(resolveCfTurnEndpointUrl('/api/turn-credentials')).toBe(
      `${DEFAULT_HOSTED_CF_TURN_ORIGIN}/api/turn-credentials`,
    );
    expect(loadTurnConfig()).toMatchObject({
      mode: 'cf-functions',
      cfEndpointUrl: `${DEFAULT_HOSTED_CF_TURN_ORIGIN}/api/turn-credentials`,
    });

    // Relative config saved earlier still fetches absolute hosted URL on file://
    const fetchUrls: string[] = [];
    const okRes = await resolveIceServers(
      { ...DEFAULT_TURN_CONFIG, mode: 'cf-functions', cfEndpointUrl: '/api/turn-credentials' },
      {
        peerId: 'desktop_pilot',
        fetchImpl: (async (url: string | URL | Request) => {
          fetchUrls.push(String(url));
          return Response.json({
            iceServers: [{ urls: ['turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' }],
            ttlSeconds: 3600,
          });
        }) as typeof fetch,
      },
    );
    expect(fetchUrls).toEqual([`${DEFAULT_HOSTED_CF_TURN_ORIGIN}/api/turn-credentials`]);
    expect(okRes.turnActive).toBe(true);

    // Custom build-time origin override is honored for non-HTTP(S) origins
    vi.stubEnv('VITE_CF_TURN_ORIGIN', 'https://custom.example.org/');
    expect(resolveCfTurnEndpointUrl('/api/turn-credentials')).toBe(
      'https://custom.example.org/api/turn-credentials',
    );
    // Explicit absolute URL is never rewritten
    expect(resolveCfTurnEndpointUrl('https://team-turn.example/api/turn')).toBe(
      'https://team-turn.example/api/turn',
    );
  });
});
