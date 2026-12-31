import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnCredentialResolver } from '../TurnCredentialResolver';

const server = { urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: 'example', credential: 'example' };

describe('official TURN credentials', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'true');
    vi.stubGlobal('location', { protocol: 'https:' });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('never waits on credentials in the ICE path and aborts a stalled fetch at exactly 2 s', async () => {
    const aborted = vi.fn();
    vi.stubGlobal('fetch', (_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => { aborted(); reject(signal!.reason); });
    }));
    const resolver = new TurnCredentialResolver();
    const prefetch = resolver.prefetch();
    expect(resolver.iceServers()).toMatchObject([{ urls: [expect.stringMatching(/^stun:/), expect.anything(), expect.anything(), expect.anything()] }]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(aborted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(prefetch).resolves.toBeUndefined();
    expect(aborted).toHaveBeenCalledTimes(1);
    expect(resolver.iceServers()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces concurrent requests, reuses short-lived credentials in memory for at most one hour', async () => {
    vi.stubGlobal('location', undefined);
    const fetch = vi.fn(async () => Response.json({ iceServers: [server], ttlSeconds: 86400 }));
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    await Promise.all([resolver.prefetch(), resolver.prefetch()]);
    expect(fetch).toHaveBeenCalledWith('/api/turn-credentials', expect.objectContaining({ method: 'POST' }));
    await vi.advanceTimersByTimeAsync(3599999);
    await resolver.prefetch();
    expect(resolver.iceServers().slice(1)).toEqual([server]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolver.iceServers()).toHaveLength(1);
    await resolver.prefetch();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses simmaster.app on desktop and retains only usable TURN entries', async () => {
    vi.stubGlobal('location', { protocol: 'file:' });
    const fetch = vi.fn(async () => Response.json({ iceServers: [
      { urls: 'stun:irrelevant' }, { ...server, urls: 'bad' }, { ...server, urls: server.urls[0] },
    ] }));
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    await resolver.prefetch();
    expect(fetch).toHaveBeenCalledWith('https://simmaster.app/api/turn-credentials', expect.anything());
    expect(resolver.iceServers().slice(1)).toEqual([server]);
  });

  it('stays silent on 500, offline, or invalid responses and retries on the next prefetch', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response('<html>'))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ iceServers: [null] }))
      .mockResolvedValueOnce(Response.json({ iceServers: [] }))
      .mockResolvedValueOnce(Response.json({ iceServers: [server], ttlSeconds: 60 }));
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    for (let i = 0; i < 6; i++) {
      await expect(resolver.prefetch()).resolves.toBeUndefined();
      expect(resolver.iceServers()).toHaveLength(1);
    }
    await resolver.prefetch();
    expect(resolver.iceServers()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(resolver.iceServers()).toHaveLength(1);
  });

  it('performs no request when the official service is disabled', async () => {
    vi.stubEnv('VITE_ENABLE_CF_TURN', 'false');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const resolver = new TurnCredentialResolver();
    await resolver.prefetch();
    expect(fetch).not.toHaveBeenCalled();
    expect(resolver.iceServers()).toHaveLength(1);
  });
});
