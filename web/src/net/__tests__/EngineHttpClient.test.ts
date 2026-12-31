import { afterEach, describe, expect, it, vi } from 'vitest';
import { minEngineApiVersion } from '@/contracts';
import { EngineHttpClient, manualLoopbackPort, pairedEndpoint, requestLocalSession } from '../EngineHttpClient';

describe('private local engine credentials', () => {
  afterEach(() => vi.unstubAllGlobals());
  const token = 'c1'.repeat(32);

  it('validates the session before attempting a browser WebSocket', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ token, engineApiVersion: minEngineApiVersion, protocolRegistered: true }))
      .mockResolvedValueOnce(Response.json({ token, engineApiVersion: minEngineApiVersion - 1 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ engineVersion: '0.13.0' }));
    vi.stubGlobal('fetch', fetch);
    await expect(requestLocalSession(51001, 100)).resolves.toEqual({ token, protocolRegistered: true });
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:51001/v1/session', expect.objectContaining({
      method: 'POST', redirect: 'error', credentials: 'omit', headers: { 'X-SimMaster-Client': '1' },
    }));
    await expect(requestLocalSession(51001, 100)).rejects.toThrow('ENGINE_UPGRADE_REQUIRED');
    await expect(requestLocalSession(51001, 100)).rejects.toThrow('ENGINE_UPGRADE_REQUIRED');
  });

  it.each([undefined, false, 'true', 1])('does not infer registration from %j', async protocolRegistered => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      token, engineApiVersion: minEngineApiVersion, protocolRegistered,
    })));
    await expect(requestLocalSession(51001, 100)).resolves.toEqual({ token, protocolRegistered: false });
  });

  it('uses session authentication only for a literal IPv4 loopback and canonical port', () => {
    for (const port of [1, 18740, 52001, 65535]) {
      expect(manualLoopbackPort('127.0.0.1:' + port)).toBe(port);
    }
    for (const input of [
      '127.1:80', '127.0.0.2:80', '127.000.0.1:80', 'localhost:80', '[::1]:80', '192.168.1.2:80',
      '127.0.0.1:0', '127.0.0.1:01', '127.0.0.1:1e2', '127.0.0.1:0x50', '127.0.0.1:+80', '127.0.0.1:65536',
      'http://127.0.0.1:80', 'a@127.0.0.1:80', '127.0.0.1:80@host', '127.0.0.1:80/path',
      '127.0.0.1:80?x=1', '127.0.0.1:80#x', ' 127.0.0.1:80', '127.0.0.1:80 ', '127.0.0.1:80:80',
    ]) expect(manualLoopbackPort(input), input).toBeNull();
  });

  it('rejects invalid numeric ports before any request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const port of [0, -1, 65536, 80.5, Number.NaN]) {
      await expect(requestLocalSession(port, 100)).rejects.toThrow('Invalid local engine port');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never includes a pairing code in a URL or follows a redirect', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ enabled: true }));
    vi.stubGlobal('fetch', fetch);
    expect(await new EngineHttpClient('127.0.0.1:51001', token, 'active-controller').lan(true)).toEqual({ enabled: true });
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:51001/v1/lan');
    expect(request.headers.get('Authorization')).toBe('Bearer ' + token);
    expect(request.headers.get('X-SimMaster-Client')).toBe('active-controller');
    expect(request.redirect).toBe('error');
    expect(JSON.parse(request.body)).toEqual({ enabled: true });
  });

  it('cancels a LAN query when the view closes without changing the pairing configuration', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ enabled: false }));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    const http = new EngineHttpClient('127.0.0.1:51001', token, 'active-controller');
    await http.lan(undefined, controller.signal);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:51001/v1/lan');
    expect(request?.method).toBeUndefined();
    expect(request?.body).toBeUndefined();
    expect(request?.signal?.aborted).toBe(false);
    controller.abort();
    expect(request?.signal?.aborted).toBe(true);
  });

  it('shuts down through an authenticated POST and requires the standalone engine acknowledgement', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetch);
    const http = new EngineHttpClient('127.0.0.1:51001', token);
    await expect(http.shutdown()).resolves.toBeUndefined();
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:51001/v1/exit');
    expect(request).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer ' + token);
    await expect(http.shutdown()).rejects.toThrow('403');
    await expect(http.shutdown()).rejects.toThrow('not acknowledged');
  });

  it('sends raw bytes and the socket lease only to authenticated asset endpoints', async () => {
    const sha256 = 'bf'.repeat(32);
    const plan = { files: [{ path: 'imports/test.zip', sha256, size: 3 }] };
    const blob = new Blob(['zip'], { type: 'application/zip' });
    const delta = { missing: [sha256], local: true, ready: false };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(delta))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const http = new EngineHttpClient('127.0.0.1:51001', token, 'socket-lease');
    await expect(http.planAssets(plan, signal)).resolves.toEqual(delta);
    await http.putAsset(sha256, blob, signal);
    await http.commitAssets(plan, signal);
    expect(fetch.mock.calls.map(([url, req]) => [url, req.method, req.body])).toEqual([
      ['http://127.0.0.1:51001/v1/assets/plan', 'POST', JSON.stringify(plan)],
      ['http://127.0.0.1:51001/v1/assets/blobs/' + sha256, 'PUT', blob],
      ['http://127.0.0.1:51001/v1/assets/commit', 'POST', JSON.stringify(plan)],
    ]);
    for (const [, req] of fetch.mock.calls) {
      expect(req.headers.get('Authorization')).toBe('Bearer ' + token);
      expect(req.headers.get('X-SimMaster-Client')).toBe('socket-lease');
      expect(req.headers.get('Content-Type')).toBe(req.method === 'PUT' ? 'application/octet-stream' : 'application/json');
      expect(req).toMatchObject({ redirect: 'error', credentials: 'omit', cache: 'no-store' });
    }
    const unbound = new EngineHttpClient('127.0.0.1:51001', token);
    await expect(unbound.planAssets(plan, signal)).rejects.toThrow('asset session');
    await expect(http.putAsset('../lan', blob, signal)).rejects.toThrow('SHA-256');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('only accepts an IPv4 port and the full pairing code', () => {
    expect(pairedEndpoint('10.10.0.2:18740', token)).toEqual({ host: '10.10.0.2', port: 18740, token });
    for (const address of ['10.10.0.2:65536', '1.2.3.4:0', '1.2.3.4:80@invalid', '256.1.1.1:80', '10.1:80']) {
      expect(() => pairedEndpoint(address, token)).toThrow();
    }
    expect(() => pairedEndpoint('10.10.0.2:18740', 'bad')).toThrow();
  });
});
