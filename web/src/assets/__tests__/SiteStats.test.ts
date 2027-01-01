import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequest } from '../../../../functions/api/stats';
import { SiteStats } from '../../../../workers/stats/index';

const url = 'https://simmaster.app/api/stats';

describe('Pages site stats', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('degrades silently for optional probes and returns CORS on errors and preflight', async () => {
    const get = (request: Request) => onRequest({ request, env: {} });
    expect((await get(new Request(url))).status).toBe(503);
    expect((await get(new Request(url + '?optional=1'))).status).toBe(204);
    expect((await get(new Request(url, { method: 'DELETE' }))).status).toBe(405);
    const preflight = await get(new Request(url, { method: 'OPTIONS' }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

  it('uses salted visitor hashes, counts sessions for 90 s and rolls DAU at Beijing midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T15:59:59Z'));
    const db = new DatabaseSync(':memory:');
    const sql = {
      exec(query: string, ...bindings: (string | number)[]) {
        const rows = db.prepare(query).all(...bindings);
        return { one: () => rows[0] as Record<string, number> };
      },
    };
    const object = new SiteStats({ storage: { sql } });
    const env = { SITE_STATS: { idFromName: String, get: () => object }, STATS_IP_SALT: 'test-salt' };
    const heartbeat = async (ip: string, session: string) => {
      const request = new Request(url, {
        method: 'POST', headers: { 'CF-Connecting-IP': ip, 'X-Stats-Session': session },
      });
      const result = await onRequest({ request, env });
      expect(result.headers.get('Cache-Control')).toBe('no-store');
      return result.json();
    };
    const read = async () => (await onRequest({ request: new Request(url), env })).json();
    try {
      const first = crypto.randomUUID();
      await heartbeat('192.0.2.1', first);
      await heartbeat('192.0.2.1', first);
      expect(await heartbeat('192.0.2.1', crypto.randomUUID())).toEqual({ online: 2, todayDau: 1, totalUniqueVisitors: 1 });
      expect(db.prepare('SELECT hash FROM visitors').get()?.hash).toMatch(/^[a-f0-9]{64}$/);
      vi.advanceTimersByTime(1000);
      expect(await read()).toEqual({ online: 2, todayDau: 0, totalUniqueVisitors: 1 });
      await heartbeat('192.0.2.2', crypto.randomUUID());
      vi.advanceTimersByTime(89_000);
      expect(await read()).toEqual({ online: 1, todayDau: 1, totalUniqueVisitors: 2 });
      expect(await heartbeat('192.0.2.1', first)).toEqual({ online: 2, todayDau: 2, totalUniqueVisitors: 2 });
      env.STATS_IP_SALT = 'new-salt';
      expect(await heartbeat('192.0.2.1', first)).toMatchObject({ totalUniqueVisitors: 3 });
    } finally {
      db.close();
    }
  });
});
