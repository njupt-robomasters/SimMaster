import { afterEach, describe, expect, it, vi } from 'vitest';
import { minEngineApiVersion } from '@/contracts';
import { EngineHttpClient, pairedEndpoint, requestLocalSession } from '../EngineHttpClient';

describe('private local engine credentials', () => {
  afterEach(() => vi.unstubAllGlobals());
  const token = 'c1'.repeat(32);

  it('validates the session before attempting a browser WebSocket', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ token, engineApiVersion: minEngineApiVersion }))
      .mockResolvedValueOnce(Response.json({ token, engineApiVersion: minEngineApiVersion - 1 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ engineVersion: '0.13.0' }));
    vi.stubGlobal('fetch', fetch);
    await expect(requestLocalSession(51001, 100)).resolves.toEqual(token);
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:51001/v1/session', expect.objectContaining({
      method: 'POST', redirect: 'error', credentials: 'omit', headers: { 'X-SimMaster-Client': '1' },
    }));
    await expect(requestLocalSession(51001, 100)).rejects.toThrow('ENGINE_UPGRADE_REQUIRED');
    await expect(requestLocalSession(51001, 100)).rejects.toThrow('ENGINE_UPGRADE_REQUIRED');
  });

  it('never includes a pairing code in a URL or follows a redirect', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ enabled: true }));
    vi.stubGlobal('fetch', fetch);
    expect(await new EngineHttpClient('127.0.0.1:51001', token).lan(true)).toEqual({ enabled: true });
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:51001/v1/lan');
    expect(request.headers.get('Authorization')).toBe('Bearer ' + token);
    expect(request.redirect).toBe('error');
    expect(JSON.parse(request.body)).toEqual({ enabled: true });
  });

  it('only accepts an IPv4 port and the full pairing code', () => {
    expect(pairedEndpoint('10.10.0.2:18740', token)).toEqual({ host: '10.10.0.2', port: 18740, token });
    for (const address of ['10.10.0.2:65536', '1.2.3.4:0', '1.2.3.4:80@invalid', '256.1.1.1:80', '10.1:80']) {
      expect(() => pairedEndpoint(address, token)).toThrow();
    }
    expect(() => pairedEndpoint('10.10.0.2:18740', 'bad')).toThrow();
  });
});
