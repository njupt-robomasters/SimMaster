import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offlineLogger } from '@/logging';
import { DEFAULT_STUN_SERVERS } from '../StunProbe';
import { TurnCredentialResolver } from '../TurnCredentialResolver';

vi.mock('@/logging', () => ({ offlineLogger: { info: vi.fn(), warn: vi.fn() } }));

const server = { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'example', credential: 'example' };

describe('official TURN credentials', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    vi.stubGlobal('location', { protocol: 'https:' });
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('aborts a stalled fetch at exactly 2 s and falls back to STUN', async () => {
    const aborted = vi.fn();
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => { aborted(); reject(signal!.reason); });
    }));
    const resolver = new TurnCredentialResolver();
    const prefetch = resolver.prefetch();
    expect(resolver.iceServers()).toMatchObject([{ urls: DEFAULT_STUN_SERVERS.map(s => s.url) }]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(aborted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(prefetch).resolves.toBeUndefined();
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(offlineLogger.info).toHaveBeenCalledExactlyOnceWith('NET', 'TURN unavailable, using STUN', { timeout: true });
    expect(resolver.iceServers()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces concurrent requests and refreshes at 80% of the one-hour cap', async () => {
    vi.stubGlobal('location', undefined);
    const fetch = vi.fn(async () => Response.json({ iceServers: [server], ttlSeconds: 86400 }));
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    const first = resolver.prefetch();
    expect(resolver.prefetch()).toBe(first);
    await first;
    expect(fetch).toHaveBeenCalledWith('/api/turn-credentials?optional=1', expect.objectContaining({ method: 'POST' }));
    await vi.advanceTimersByTimeAsync(2879999);
    await resolver.prefetch();
    expect(resolver.iceServers().slice(1)).toEqual([server]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(offlineLogger.info).toHaveBeenCalledExactlyOnceWith('NET', 'TURN ready', { addresses: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(resolver.iceServers()).toHaveLength(1);
    await resolver.prefetch();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds response decoding and ignores a late result even if the fetch implementation ignores abort', async () => {
    let finish!: (data: object) => void;
    const body = new Promise(resolve => { finish = resolve; });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: true, json: () => body })
      .mockResolvedValueOnce(Response.json({ iceServers: [server], ttlSeconds: 60 })));
    const resolver = new TurnCredentialResolver();
    const slow = resolver.prefetch();
    await vi.advanceTimersByTimeAsync(2000);
    await slow;
    await resolver.prefetch();
    finish({ iceServers: [{ ...server, credential: 'stale' }] });
    await vi.advanceTimersByTimeAsync(47999);
    expect(resolver.iceServers().slice(1)).toEqual([server]);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolver.iceServers()).toHaveLength(1);
  });

  it('uses simmaster.app on desktop and retains only usable TURN entries', async () => {
    vi.stubGlobal('location', { protocol: 'file:' });
    const fetch = vi.fn(async () => Response.json({ iceServers: [
      { urls: 'stun:irrelevant' }, { ...server, urls: 'bad' }, { ...server, urls: server.urls[0] }, null,
      { ...server, urls: ['turn:example:3488', 'turns:example:3488'] },
    ] }));
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    await resolver.prefetch();
    expect(fetch).toHaveBeenCalledWith('https://simmaster.app/api/turn-credentials?optional=1', expect.anything());
    expect(resolver.iceServers().slice(1)).toEqual([server, { ...server, urls: ['turn:example:3488', 'turns:example:3488'] }]);
    expect(offlineLogger.info).toHaveBeenCalledExactlyOnceWith('NET', 'TURN ready', { addresses: 3 });
  });

  it('falls back on 500, offline, or invalid responses and retries on the next prefetch', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response('<html>'))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ iceServers: [null] }))
      .mockResolvedValueOnce(Response.json({ iceServers: [] }))
      .mockResolvedValueOnce(Response.json({ iceServers: [server], ttlSeconds: 0 }))
      .mockResolvedValueOnce(Response.json({ iceServers: [server], ttlSeconds: 60 }));
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    for (let i = 0; i < 7; i++) {
      await expect(resolver.prefetch()).resolves.toBeUndefined();
      expect(resolver.iceServers()).toHaveLength(1);
    }
    expect(offlineLogger.info).toHaveBeenCalledTimes(7);
    expect(JSON.stringify(vi.mocked(offlineLogger.info).mock.calls)).not.toContain('example');
    await resolver.prefetch();
    expect(resolver.iceServers()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(resolver.iceServers()).toHaveLength(1);
  });

  it('uses STUN silently when the optional binding is absent', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    const resolver = new TurnCredentialResolver();
    await resolver.prefetch();
    expect(resolver.iceServers()).toHaveLength(1);
    expect(offlineLogger.warn).not.toHaveBeenCalled();
    expect(offlineLogger.info).not.toHaveBeenCalled();
  });

  it.each(['localhost', '127.0.0.1', '127.2.3.4', '[::1]'])('skips local HTTP on %s', async hostname => {
    vi.stubGlobal('location', { protocol: 'http:', hostname });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    await resolver.prefetch();
    expect(fetch).not.toHaveBeenCalled();
    expect(resolver.iceServers()).toHaveLength(1);
  });
});
